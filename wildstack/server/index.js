'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const game = require('./game');
const { Store, publicProfile } = require('./store');
const { handleApi, cleanAvatar, cleanName } = require('./accounts');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const ROOM_IDLE_MS = 1000 * 60 * 60 * 2; // drop rooms idle for 2 hours
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
const DEFAULT_AVATAR = { type: 'emoji', emoji: '🙂', bg: '#4d96ff' };
const store = new Store(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));

/** @type {Map<string, Room>} */
const rooms = new Map();

/*
 Room shape:
 { code, hostId, status: 'lobby'|'playing'|'finished',
   members: [{id, name, token, ws, connected}], game, lastActive }
*/

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 5 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function broadcastRoom(room) {
  room.lastActive = Date.now();
  for (const m of room.members) {
    if (!m.connected) continue;
    send(m.ws, {
      type: 'state',
      room: {
        code: room.code,
        hostId: room.hostId,
        status: room.status,
        settings: room.settings,
        round: room.round,
        rematch: room.rematch,
        wins: room.wins,
        members: room.members.map((x) => ({
          id: x.id, name: x.name, connected: x.connected, avatar: x.avatar, registered: !!x.accountId,
        })),
      },
      game: room.game ? game.viewFor(room.game, m.id) : null,
    });
  }
}

/** The avatar a member shows: their saved profile avatar if signed in, else what they built as a guest. */
function avatarFor(ws, requested) {
  const user = ws.userId && store.getUser(ws.userId);
  if (user) return user.avatar;
  return cleanAvatar(requested) || DEFAULT_AVATAR;
}

function joinRoom(ws, room, name, token, avatar) {
  // Reconnect with an existing seat?
  let member = token && room.members.find((m) => m.token === token);
  if (member) {
    if (member.ws && member.ws !== ws) member.ws.close(4000, 'Replaced by new connection');
    member.ws = ws;
    member.connected = true;
    if (ws.userId) member.accountId = ws.userId;
    member.avatar = member.accountId ? avatarFor(ws, avatar) : cleanAvatar(avatar) || member.avatar;
  } else {
    // New players can join in the lobby, or between rounds (they'll be asked to play the next round).
    if (room.status === 'playing') {
      return send(ws, { type: 'error', error: 'A round is in progress. Try again when it ends.' });
    }
    if (room.members.length >= game.MAX_PLAYERS) return send(ws, { type: 'error', error: 'That game is full.' });
    member = {
      id: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      name: cleanName(name),
      ws,
      connected: true,
      accountId: ws.userId || null,
      avatar: avatarFor(ws, avatar),
    };
    room.members.push(member);
    if (!room.hostId) room.hostId = member.id;
  }
  ws.ctx = { code: room.code, memberId: member.id };
  send(ws, { type: 'joined', code: room.code, playerId: member.id, token: member.token });
  broadcastRoom(room);
}

/** Start a round with the given members (in seat order). Returns an error string or null. */
function startRound(room, members) {
  if (members.length < game.MIN_PLAYERS) return `Need at least ${game.MIN_PLAYERS} players.`;
  const problem = game.checkSettings(room.settings, members.length);
  if (problem) return problem;
  room.game = game.createGame(members.map((m) => ({ id: m.id, name: m.name })), { settings: room.settings });
  room.status = 'playing';
  room.round += 1;
  room.rematch = {};
  return null;
}

/** Call after any move/leave: if the round just ended, mark it finished and credit the winner. */
function checkRoundOver(room) {
  if (room.status === 'playing' && room.game && room.game.over) {
    room.status = 'finished';
    room.rematch = {};
    const w = room.game.places[0];
    if (w) room.wins[w.id] = (room.wins[w.id] || 0) + 1;
    // Save stats for signed-in players who played this round to the end.
    for (const p of room.game.players) {
      const m = room.members.find((x) => x.id === p.id);
      if (m && m.accountId) {
        store.recordGame(m.accountId, { won: !!w && w.id === p.id, cardsPlayed: p.cardsPlayed, stockPlayed: p.stockPlayed });
      }
    }
  }
}

/**
 * Between rounds: start the next one automatically once every connected member has
 * said they'll play again (and at least two have).
 */
function maybeStartNextRound(room) {
  if (room.status !== 'finished') return false;
  const connected = room.members.filter((m) => m.connected);
  const ready = room.members.filter((m) => room.rematch[m.id]);
  if (ready.length < game.MIN_PLAYERS || !connected.every((m) => room.rematch[m.id])) return false;
  return !startRound(room, ready);
}

function leaveRoom(room, memberId) {
  const idx = room.members.findIndex((m) => m.id === memberId);
  if (idx === -1) return;
  room.members.splice(idx, 1);
  delete room.rematch[memberId];
  delete room.wins[memberId];
  if (room.game && room.status === 'playing') {
    game.removePlayer(room.game, memberId);
    checkRoundOver(room);
  }
  if (room.hostId === memberId) room.hostId = room.members[0] ? room.members[0].id : null;
  if (room.members.length === 0) return rooms.delete(room.code);
  maybeStartNextRound(room);
  broadcastRoom(room);
}

function handle(ws, msg) {
  const ctxRoom = ws.ctx && rooms.get(ws.ctx.code);
  const me = ctxRoom && ctxRoom.members.find((m) => m.id === ws.ctx.memberId);
  const err = (e) => send(ws, { type: 'error', error: e });

  switch (msg.type) {
    case 'auth': {
      // Link this connection to an account (or sign out with session: null).
      const user = msg.session ? store.userForSession(msg.session) : null;
      ws.userId = user ? user.id : null;
      if (me) {
        me.accountId = ws.userId;
        if (user) me.avatar = user.avatar;
        broadcastRoom(ctxRoom);
      }
      return send(ws, { type: 'auth', ok: !!user, profile: user ? publicProfile(user) : null });
    }
    case 'avatar': {
      // A guest changed their built avatar (signed-in players change it via the profile API).
      if (!me) return;
      if (me.accountId) {
        const u = store.getUser(me.accountId);
        if (u) me.avatar = u.avatar;
      } else {
        const a = cleanAvatar(msg.avatar);
        if (!a) return err('That avatar is not valid.');
        me.avatar = a;
      }
      return broadcastRoom(ctxRoom);
    }
    case 'create': {
      const code = makeCode();
      const room = {
        code, hostId: null, status: 'lobby', members: [], game: null, lastActive: Date.now(),
        settings: { ...game.DEFAULT_SETTINGS },
        round: 0,
        rematch: {}, // memberId -> true once they've said "play again"
        wins: {}, // memberId -> rounds won in this room
      };
      rooms.set(code, room);
      return joinRoom(ws, room, msg.name, null, msg.avatar);
    }
    case 'join': {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return err(`No game found with code ${code || '(blank)'}.`);
      return joinRoom(ws, room, msg.name, msg.token, msg.avatar);
    }
    case 'start': {
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can start the game.');
      if (ctxRoom.status !== 'lobby') return err('The game is already running.');
      const problem = startRound(ctxRoom, ctxRoom.members);
      if (problem) return err(problem);
      return broadcastRoom(ctxRoom);
    }
    case 'settings': {
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can change the game setup.');
      if (ctxRoom.status === 'playing') return err('You can only change the setup between games.');
      ctxRoom.settings = game.normalizeSettings({ ...ctxRoom.settings, ...(msg.settings || {}) });
      return broadcastRoom(ctxRoom);
    }
    case 'rename': {
      if (!me) return err('You are not in a game.');
      const name = cleanName(msg.name);
      if (ctxRoom.members.some((m) => m.id !== me.id && m.name.toLowerCase() === name.toLowerCase())) {
        return err(`Someone here is already called ${name}.`);
      }
      me.name = name;
      if (ctxRoom.game) game.renamePlayer(ctxRoom.game, me.id, name);
      if (me.accountId) store.updateProfile(me.accountId, { displayName: name });
      return broadcastRoom(ctxRoom);
    }
    case 'move': {
      if (!me || !ctxRoom.game || ctxRoom.status !== 'playing') return err('No game in progress.');
      const res = game.applyMove(ctxRoom.game, me.id, msg.source, msg.target);
      if (!res.ok) return err(res.error);
      checkRoundOver(ctxRoom);
      return broadcastRoom(ctxRoom);
    }
    case 'pass': {
      if (!me || !ctxRoom.game || ctxRoom.status !== 'playing') return err('No game in progress.');
      const res = game.passTurn(ctxRoom.game, me.id);
      if (!res.ok) return err(res.error);
      return broadcastRoom(ctxRoom);
    }
    case 'rematch': {
      // A player answers "play another round?" at the end of a round.
      if (!me) return err('You are not in a game.');
      if (ctxRoom.status !== 'finished') return err('The round is still being played.');
      if (msg.join === false) {
        leaveRoom(ctxRoom, me.id);
        ws.ctx = null;
        return send(ws, { type: 'left' });
      }
      ctxRoom.rematch[me.id] = true;
      maybeStartNextRound(ctxRoom);
      return broadcastRoom(ctxRoom);
    }
    case 'nextRound': {
      // Host starts the next round now with everyone who has said yes; the rest sit this one out.
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can do that.');
      if (ctxRoom.status !== 'finished') return err('The round is still being played.');
      const ready = ctxRoom.members.filter((m) => ctxRoom.rematch[m.id]);
      const problem = startRound(ctxRoom, ready);
      if (problem) return err(problem);
      return broadcastRoom(ctxRoom);
    }
    case 'lobby': {
      // Host takes everyone back to the waiting room (e.g. to change the setup).
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can do that.');
      if (ctxRoom.status !== 'finished') return err('The game is still running.');
      ctxRoom.status = 'lobby';
      ctxRoom.game = null;
      ctxRoom.rematch = {};
      return broadcastRoom(ctxRoom);
    }
    case 'leave': {
      if (!me) return;
      leaveRoom(ctxRoom, me.id);
      ws.ctx = null;
      return send(ws, { type: 'left' });
    }
    default:
      return err('Unknown message.');
  }
}

// ---------- HTTP static server ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** When a profile changes (avatar/name via the API), refresh it at any table that player sits at. */
function onProfileChange(user) {
  for (const room of rooms.values()) {
    let changed = false;
    for (const m of room.members) {
      if (m.accountId === user.id) {
        m.avatar = user.avatar;
        changed = true;
      }
    }
    if (changed) broadcastRoom(room);
  }
}

const AVATAR_RE = /^\/avatars\/([0-9a-f-]{36})\.jpg$/;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, store, { onProfileChange }).catch((e) => {
      console.error(e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    return;
  }
  const av = AVATAR_RE.exec(url.pathname);
  if (av) {
    return fs.readFile(store.avatarPath(av[1]), (e, data) => {
      if (e) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' });
      res.end(data);
    });
  }
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  let p = decodeURIComponent(url.pathname);
  if (p === '/' || p.startsWith('/join/')) p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end();
  }
  fs.readFile(file, (e, data) => {
    if (e) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

// Save account data on shutdown.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    try { store.flush(); } catch (e) { console.error(e); }
    process.exit(0);
  });
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return send(ws, { type: 'error', error: 'Bad message.' });
    }
    try {
      handle(ws, msg || {});
    } catch (e) {
      console.error(e);
      send(ws, { type: 'error', error: 'Server error.' });
    }
  });
  ws.on('close', () => {
    const room = ws.ctx && rooms.get(ws.ctx.code);
    if (!room) return;
    const m = room.members.find((x) => x.id === ws.ctx.memberId);
    if (!m || m.ws !== ws) return;
    m.connected = false;
    m.ws = null;
    // In the lobby, drop disconnected players so seats free up; in a game, keep their seat for reconnects.
    if (room.status === 'lobby') {
      setTimeout(() => {
        if (!m.connected && room.status === 'lobby') leaveRoom(room, m.id);
      }, 30_000);
    }
    // Between rounds, don't let a dropped connection hold up everyone else.
    maybeStartNextRound(room);
    broadcastRoom(room);
  });
});

// Heartbeat + idle room cleanup
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.lastActive > ROOM_IDLE_MS) rooms.delete(code);
  }
}, 30_000).unref();

if (require.main === module) {
  const HOST = process.env.HOST || '0.0.0.0';
  server.listen(PORT, HOST, () => console.log(`Wildstack running at http://${HOST}:${PORT} (data: ${store.dir})`));
}

module.exports = { server, wss, rooms, store };
