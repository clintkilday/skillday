'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const game = require('./game');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const ROOM_IDLE_MS = 1000 * 60 * 60 * 2; // drop rooms idle for 2 hours
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion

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

function cleanName(name) {
  const n = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 20);
  return n || 'Player';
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
        members: room.members.map((x) => ({ id: x.id, name: x.name, connected: x.connected })),
      },
      game: room.game ? game.viewFor(room.game, m.id) : null,
    });
  }
}

function joinRoom(ws, room, name, token) {
  // Reconnect with an existing seat?
  let member = token && room.members.find((m) => m.token === token);
  if (member) {
    if (member.ws && member.ws !== ws) member.ws.close(4000, 'Replaced by new connection');
    member.ws = ws;
    member.connected = true;
  } else {
    if (room.status !== 'lobby') return send(ws, { type: 'error', error: 'That game has already started.' });
    if (room.members.length >= game.MAX_PLAYERS) return send(ws, { type: 'error', error: 'That game is full.' });
    member = {
      id: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      name: cleanName(name),
      ws,
      connected: true,
    };
    room.members.push(member);
    if (!room.hostId) room.hostId = member.id;
  }
  ws.ctx = { code: room.code, memberId: member.id };
  send(ws, { type: 'joined', code: room.code, playerId: member.id, token: member.token });
  broadcastRoom(room);
}

function leaveRoom(room, memberId) {
  const idx = room.members.findIndex((m) => m.id === memberId);
  if (idx === -1) return;
  room.members.splice(idx, 1);
  if (room.game && room.status === 'playing') {
    game.removePlayer(room.game, memberId);
    if (room.game.winner) room.status = 'finished';
  }
  if (room.hostId === memberId) room.hostId = room.members[0] ? room.members[0].id : null;
  if (room.members.length === 0) rooms.delete(room.code);
  else broadcastRoom(room);
}

function handle(ws, msg) {
  const ctxRoom = ws.ctx && rooms.get(ws.ctx.code);
  const me = ctxRoom && ctxRoom.members.find((m) => m.id === ws.ctx.memberId);
  const err = (e) => send(ws, { type: 'error', error: e });

  switch (msg.type) {
    case 'create': {
      const code = makeCode();
      const room = {
        code, hostId: null, status: 'lobby', members: [], game: null, lastActive: Date.now(),
        settings: { ...game.DEFAULT_SETTINGS },
      };
      rooms.set(code, room);
      return joinRoom(ws, room, msg.name, null);
    }
    case 'join': {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return err(`No game found with code ${code || '(blank)'}.`);
      return joinRoom(ws, room, msg.name, msg.token);
    }
    case 'start': {
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can start the game.');
      if (ctxRoom.status === 'playing') return err('The game is already running.');
      if (ctxRoom.members.length < game.MIN_PLAYERS) return err(`Need at least ${game.MIN_PLAYERS} players.`);
      const problem = game.checkSettings(ctxRoom.settings, ctxRoom.members.length);
      if (problem) return err(problem);
      ctxRoom.game = game.createGame(
        ctxRoom.members.map((m) => ({ id: m.id, name: m.name })),
        { settings: ctxRoom.settings },
      );
      ctxRoom.status = 'playing';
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
      return broadcastRoom(ctxRoom);
    }
    case 'move': {
      if (!me || !ctxRoom.game || ctxRoom.status !== 'playing') return err('No game in progress.');
      const res = game.applyMove(ctxRoom.game, me.id, msg.source, msg.target);
      if (!res.ok) return err(res.error);
      if (ctxRoom.game.winner) ctxRoom.status = 'finished';
      return broadcastRoom(ctxRoom);
    }
    case 'pass': {
      if (!me || !ctxRoom.game || ctxRoom.status !== 'playing') return err('No game in progress.');
      const res = game.passTurn(ctxRoom.game, me.id);
      if (!res.ok) return err(res.error);
      return broadcastRoom(ctxRoom);
    }
    case 'lobby': {
      // Host returns everyone to the lobby for a rematch.
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can do that.');
      if (ctxRoom.status !== 'finished') return err('The game is still running.');
      ctxRoom.status = 'lobby';
      ctxRoom.game = null;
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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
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
  server.listen(PORT, () => console.log(`Wildstack running at http://localhost:${PORT}`));
}

module.exports = { server, wss, rooms };
