'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const game = require('./game');
const { Store, publicProfile } = require('./store');
const { handleApi, cleanAvatar, cleanName, profileOut, clientIp } = require('./accounts');
const { createGifs } = require('./gifs');
const gifs = createGifs();
const bot = require('./bot');
const { rigTutorial } = require('./tutorial');
const shop = require('./shop');
const progress = require('./progress');
const { createHealth } = require('./health');
const { createPush } = require('./push');
const { isOffensiveName, NAME_MESSAGE } = require('./names');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const ROOM_IDLE_MS = 1000 * 60 * 60 * 2; // drop rooms idle for 2 hours
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
// Shown next to the logo: the release from package.json plus the git commit it was built from.
const VERSION = {
  version: require('../package.json').version,
  commit: (process.env.APP_COMMIT || '').trim().slice(0, 12) || null,
};
// "What's new": the changelog, read once at start-up and served to the game's What's New popup.
function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}
function loadChangelog() {
  try {
    const text = fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
    const entries = [];
    for (const line of text.split('\n')) {
      const h = /^##\s+(\d+\.\d+\.\d+)/.exec(line);
      if (h) entries.push({ version: h[1], items: [] });
      else if (entries.length && /^\s*-\s+/.test(line)) entries[entries.length - 1].items.push(line.replace(/^\s*-\s+/, '').trim());
    }
    return entries.filter((e) => e.items.length);
  } catch {
    return [];
  }
}
const CHANGELOG = loadChangelog();
/** Changelog entries newer than `since` (most recent first), or the latest few if `since` is unknown. */
function whatsNew(since) {
  const newer = since && /^\d+\.\d+\.\d+$/.test(since) ? CHANGELOG.filter((e) => cmpVersion(e.version, since) > 0) : CHANGELOG.slice(0, 3);
  return newer.slice(0, 6);
}
const DEFAULT_AVATAR = { type: 'emoji', emoji: '🙂', bg: '#4d96ff' };
// How long a computer player "thinks" before each card (ms). BOT_SPEED=0 in tests.
const BOT_DELAY = Number(process.env.BOT_DELAY ?? 850);
const BOT_FIRST_DELAY = Number(process.env.BOT_FIRST_DELAY ?? 1200);
// Nudging slow players, and a computer player taking over for anyone who doesn't respond.
const NUDGE_AFTER_MS = Number(process.env.NUDGE_AFTER_MS ?? 30_000); // idle time before others can nudge
const NUDGE_COOLDOWN_MS = Number(process.env.NUDGE_COOLDOWN_MS ?? 10_000); // gap between nudges
const NUDGE_LIMIT = Number(process.env.NUDGE_LIMIT ?? 3); // nudges before a takeover can happen
const NUDGE_GRACE_MS = Number(process.env.NUDGE_GRACE_MS ?? 20_000); // time to respond after the last nudge
const OFFLINE_GRACE_MS = Number(process.env.OFFLINE_GRACE_MS ?? 30_000); // offline on their turn this long -> takeover
const store = new Store(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const health = createHealth(store);
const push = createPush(store, { onError: health.recordError });
const REACTIONS = ['👏', '😂', '😮', '😱', '🔥', '😤', '🎉', '👋'];
const TURN_PUSH_DELAY_MS = Number(process.env.TURN_PUSH_DELAY_MS ?? 5000);
// Self-hosted Android app: drop a signed APK at DATA_DIR/downloads/wildstack.apk (see ANDROID.md).
const DOWNLOAD_DIR = path.join(store.dir, 'downloads');
const APK_PATH = path.join(DOWNLOAD_DIR, 'wildstack.apk');
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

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

/**
 * What other players see for a signed-in member: their username, or their first name if they chose
 * that and every other person at the table is signed in too (computer players don't count).
 */
function tableNameFor(room, member) {
  const user = member.accountId && store.getUser(member.accountId);
  if (!user) return null;
  const othersSignedIn = room.members.every((m) => m === member || m.isBot || (m.accountId && store.getUser(m.accountId)));
  return user.showName === 'first' && user.firstName && othersSignedIn ? user.firstName : user.username;
}
function refreshNames(room) {
  for (const m of room.members) {
    const name = tableNameFor(room, m);
    if (!name || name === m.name) continue;
    m.name = name;
    if (room.game) game.renamePlayer(room.game, m.id, name, { silent: true });
  }
}

/** Level, pinned badge and Player of the Week crown for a signed-in member (others see these). */
function accountExtras(member) {
  const user = member.accountId && store.getUser(member.accountId);
  if (!user) return {};
  const potw = store.playerOfWeek();
  return { level: shop.progress(user).level, badge: progress.badgeFor(user), potw: !!potw && potw.id === user.id };
}

function broadcastRoom(room) {
  refreshNames(room);
  room.lastActive = Date.now();
  trackTurn(room);
  scheduleBot(room);
  updateAutoStart(room);
  if (room.async) saveAsyncRooms();
  if (room.settings.teams && room.status !== 'playing') assignTeams(room);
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
        tutorial: !!room.tutorial,
        public: !!room.public,
        autoStartAt: room.autoStartAt,
        async: room.async ? { hours: room.async.hours, deadline: room.async.deadline, missed: room.async.missed || {} } : null,
        serverNow: Date.now(),
        turnInfo: room.status === 'playing' ? {
          idleSince: room.turnIdleSince || Date.now(),
          nudges: room.nudges || 0,
          lastNudgeAt: room.lastNudgeAt || 0,
          nudgeAfterMs: NUDGE_AFTER_MS,
          nudgeCooldownMs: NUDGE_COOLDOWN_MS,
          nudgeLimit: NUDGE_LIMIT,
        } : null,
        members: room.members.map((x) => ({
          id: x.id, name: x.name, connected: x.connected, avatar: x.avatar, registered: !!x.accountId, left: !!x.left,
          ...accountExtras(x),
          autoplay: !!x.autoplay,
          isBot: !!x.isBot, level: x.level || null,
          team: room.settings.teams && room.teamOf ? room.teamOf[x.id] ?? null : null,
          dropped: !!x.dropped,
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
  return cleanAvatar(requested, []) || DEFAULT_AVATAR;
}

function joinRoom(ws, room, name, token, avatar) {
  // Reconnect with an existing seat? (Turn-based games: a signed-in player's seat follows their
  // account, so they can carry on from any device.)
  let member = (token && room.members.find((m) => m.token === token)) ||
    (room.async && ws.userId && room.members.find((m) => m.accountId === ws.userId)) || null;
  if (!member && room.async) {
    if (!ws.userId) return send(ws, { type: 'error', error: 'Sign in to play turn-based games.' });
    if (room.status !== 'lobby') return send(ws, { type: 'error', error: 'That turn-based game has already started.' });
    if (asyncCountFor(ws.userId) >= ASYNC_MAX) return send(ws, { type: 'error', error: `You're already in ${ASYNC_MAX} turn-based games. Finish one first.` });
  }
  if (member) {
    if (member.ws && member.ws !== ws) member.ws.close(4000, 'Replaced by new connection');
    member.ws = ws;
    member.connected = true;
    member.left = false;
    if (member.autoplay) stopAutoplay(room, member); // they're back: hand control back
    if (room.async) { member.asyncTurnOnly = false; member.dropped = false; if (room.async.missed) room.async.missed[member.id] = 0; }
    if (ws.userId) member.accountId = ws.userId;
    member.avatar = member.accountId ? avatarFor(ws, avatar) : cleanAvatar(avatar) || member.avatar;
  } else {
    // New players can join in the lobby or between rounds (they'll be asked to play the next round).
    // Mid-round they watch as spectators and are asked to join when the round ends.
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
  send(ws, { type: 'chatHistory', messages: room.chat.filter((x) => !store.blockedEither(chatAuthors.get(x.id), member.accountId)) });
  broadcastRoom(room);
}

/** Start a round with the given members (in seat order). Returns an error string or null. */
function startRound(room, members) {
  if (members.length < game.MIN_PLAYERS) return `Need at least ${game.MIN_PLAYERS} players.`;
  if (!members.some((m) => !m.isBot)) return 'At least one person needs to play.';
  const problem = game.checkSettings(room.settings, members.length);
  if (problem) return problem;
  // Players who left during the last round (and didn't come back) give up their seat now.
  const gone = room.members.filter((m) => m.left && !members.includes(m));
  if (gone.length) {
    room.members = room.members.filter((m) => !gone.includes(m));
    for (const m of gone) delete room.wins[m.id];
  }
  // Teams: seat players so the teams alternate (partners opposite each other).
  let seated = members;
  if (room.settings.teams) {
    assignTeams(room, members);
    const t0 = members.filter((m) => room.teamOf[m.id] === 0);
    const t1 = members.filter((m) => room.teamOf[m.id] === 1);
    if (t0.length !== 2 || t1.length !== 2) return 'Each team needs 2 players.';
    seated = [t0[0], t1[0], t0[1], t1[1]];
  }
  room.game = game.createGame(seated.map((m) => ({ id: m.id, name: m.name })), { settings: room.settings });
  for (const m of room.members) { m.autoplayUsed = false; if (m.autoplay && members.includes(m)) m.autoplay = false; }
  room.turnPlayer = null;
  room.status = 'playing';
  room.round += 1;
  room.turnPlayer = null; // so the first turn of every round counts as a new turn
  setTimeout(() => { if (room.status === 'playing' && room.game) pushFriendGame(room); }, 0);
  room.rematch = {};
  return null;
}

/** Teams: give everyone at the table a team, keeping choices the host made and evening them up. */
function assignTeams(room, members = room.members) {
  room.teamOf = room.teamOf || {};
  for (const id of Object.keys(room.teamOf)) if (!members.some((m) => m.id === id)) delete room.teamOf[id];
  const count = (t) => members.filter((m) => room.teamOf[m.id] === t).length;
  for (const m of members) {
    if (room.teamOf[m.id] === 0 || room.teamOf[m.id] === 1) continue;
    room.teamOf[m.id] = count(0) <= count(1) ? 0 : 1;
  }
  // Too many on one side (e.g. after someone left): move the most recent arrivals across.
  for (const t of [0, 1]) {
    while (count(t) > 2 && count(1 - t) < 2) {
      const last = [...members].reverse().find((m) => room.teamOf[m.id] === t);
      room.teamOf[last.id] = 1 - t;
    }
  }
}

/** Call after any move/leave: if the round just ended, mark it finished and credit the winner. */
function checkRoundOver(room) {
  if (room.status === 'playing' && room.game && room.game.over) {
    room.status = 'finished';
    room.rematch = {};

    // Computer players are always up for another round.
    for (const m of room.members) if (m.isBot) room.rematch[m.id] = true;
    const wasTutorial = room.tutorial;
    room.tutorial = false; // the coach only runs during the first round
    // Rounds won: the winner, or both winners in a teams game.
    const winners = room.game.players.filter((p) => game.placeOf(room.game, p.id) === 1);
    for (const w of winners) room.wins[w.id] = (room.wins[w.id] || 0) + 1;
    // Save stats and award XP to signed-in players who played this round to the end.
    for (const p of room.game.players) {
      const m = room.members.find((x) => x.id === p.id);
      if (!m || !m.accountId) continue;
      const place = game.placeOf(room.game, p.id);
      // In teams games your opponents are the other team (your partner doesn't count).
      const opponents = room.game.players
        .filter((o) => o.id !== p.id && !(room.game.settings.teams && o.team === p.team))
        .map((o) => room.members.find((x) => x.id === o.id) || { isBot: false });
      // Events can multiply round XP (double XP in Wildstack's birthday week).
      const mult = progress.xpMultiplier();
      let xp = Math.round(shop.xpFor({ place, opponents }) * mult);
      let tutorialBonus = 0;
      if (wasTutorial && store.completeTutorial(m.accountId)) tutorialBonus = shop.XP.tutorial;
      xp += tutorialBonus;
      // If a computer player had to take over their seat, the round doesn't earn XP or a win.
      const helped = !!m.autoplayUsed;
      if (helped) xp = 0;
      const before = store.getUser(m.accountId);
      const levelBefore = before ? shop.progress(before).level : 1;
      const won = place === 1 && !helped;
      store.recordGame(m.accountId, { won, cardsPlayed: p.cardsPlayed, stockPlayed: p.stockPlayed, xp });
      const user = store.getUser(m.accountId);
      // Daily challenge, first win of the day, achievements and seasonal items (not for rounds a
      // computer had to finish for you).
      let prog = { bonuses: [], achievements: [], eventItems: [], extraXp: 0 };
      if (user && !helped) {
        const bots = opponents.filter((o) => o.isBot).map((o) => o.level);
        const order = ['easy', 'normal', 'hard'];
        prog = progress.applyRound(user, {
          won, place, players: room.game.players.length,
          vsHuman: opponents.some((o) => !o.isBot),
          toughestBot: bots.sort((a, b) => order.indexOf(b) - order.indexOf(a))[0] || null,
          stockPlayed: p.stockPlayed, cardsPlayed: p.cardsPlayed, wildsPlayed: p.wildsPlayed || 0,
          bombsPlayed: p.bombsPlayed || 0, biggestBomb: p.biggestBomb || 0, bestTurn: p.bestStreakTurn || 0,
          tutorial: wasTutorial, winXp: won ? xp - Math.round(shop.XP.finish * mult) - tutorialBonus : 0,
        }, {
          grantItem: (id) => {
            user.owned ||= [];
            if (user.owned.includes(id)) return false;
            user.owned.push(id);
            return true;
          },
          ownsAllDecks: () => {
            const owned = shop.ownedIds(user);
            return shop.ITEMS.filter((i) => i.kind === 'deck').every((i) => owned.includes(i.id));
          },
        });
        store.save();
      }
      const levelAfter = user ? shop.progress(user).level : levelBefore;
      const unlocked = [
        ...(levelAfter > levelBefore ? shop.ITEMS.filter((i) => i.level > levelBefore && i.level <= levelAfter) : []),
        ...shop.ITEMS.filter((i) => i.achievement && prog.achievements.some((a) => a.id === i.achievement)),
        ...prog.eventItems.map((id) => shop.BY_ID[id]).filter(Boolean),
      ].map((i) => ({ id: i.id, kind: i.kind, name: i.name }));
      send(m.ws, {
        type: 'reward', xp: xp + prog.extraXp, baseXp: xp, tutorialBonus, bonuses: prog.bonuses, achievements: prog.achievements,
        present: prog.present || null,
        levelUp: levelAfter > levelBefore ? levelAfter : null, unlocked, profile: user ? profileOut(user) : null,
      });
    }
    // Turn-based games: tell everyone who's away how it ended.
    if (room.async) {
      const names = winners.map((x) => x.name).join(' & ');
      for (const m of room.members) {
        if (m.isBot || !m.accountId || m.left) continue;
        const iWon = winners.some((x) => x.id === m.id);
        pushIfAway(m.accountId, 'turn', {
          title: iWon ? '🏆 You won your turn-based game!' : `🏁 ${names} won your turn-based game`,
          body: 'Tap to see the result and play again.', url: '/join/' + room.code, tag: 'turn-' + room.code, ttl: 3 * 86400,
        });
      }
    }
    // Remember who finished this round together, for everyone's "Recent players" list.
    store.notePlayedWith(room.game.players
      .map((p) => room.members.find((x) => x.id === p.id))
      .filter((m) => m && m.accountId && !m.isBot && !m.left)
      .map((m) => m.accountId));
    // Computer players are good sports.
    for (const m of room.members) {
      if (!m.isBot) continue;
      const won = winners.some((x) => x.id === m.id);
      if (won || Math.random() < 0.5) {
        const lines = won ? ['Yes! 🎉', 'Got there! gg', 'Victory! 🤖'] : ['gg!', 'Good game!', 'Well played 👏', 'Nice one!'];
        setTimeout(() => postChat(room, m, lines[Math.floor(Math.random() * lines.length)]), 600 + Math.random() * 1200).unref?.();
      }
    }
  }
}

// ---------- chat ----------
const CHAT_MAX = 200;
const CHAT_HISTORY = 50;

const chatAuthors = new Map(); // chat message id -> author's account (kept on the server only)
function postChat(room, member, text, gif = null) {
  if (!rooms.has(room.code)) return;
  const message = {
    id: crypto.randomUUID(),
    from: member.id,
    name: member.name,
    avatar: member.avatar,
    bot: !!member.isBot,
    text,
    at: Date.now(),
  };
  if (gif) message.gif = gif;
  room.chat.push(message);
  if (room.chat.length > CHAT_HISTORY) room.chat.shift();
  chatAuthors.set(message.id, member.accountId || null);
  for (const m of room.members) {
    if (m.connected && !store.blockedEither(member.accountId, m.accountId)) send(m.ws, { type: 'chat', message });
  }
}

/**
 * Between rounds: start the next one automatically once every connected member has
 * said they'll play again (and at least two have).
 */
function maybeStartNextRound(room) {
  if (room.status !== 'finished') return false;
  const connected = room.members.filter((m) => m.connected && !m.autoplay);
  const ready = room.members.filter((m) => room.rematch[m.id]);
  if (ready.length < game.MIN_PLAYERS || !connected.every((m) => room.rematch[m.id])) return false;
  if (!ready.some((m) => !m.isBot)) return false;
  return !startRound(room, ready);
}

// ---------- computer players ----------
function humans(room) {
  return room.members.filter((m) => !m.isBot);
}

function makeBot(room, level) {
  const used = new Set(room.members.map((m) => m.name));
  // Pick a random name that nobody at the table is using yet.
  const free = bot.BOT_NAMES.map((n) => `CPU ${n}`).filter((n) => !used.has(n));
  const name = free.length ? free[crypto.randomInt(free.length)] : `CPU ${room.members.length + 1}`;
  const botCount = room.members.filter((m) => m.isBot).length;
  return {
    id: crypto.randomUUID(),
    token: null,
    name,
    ws: null,
    connected: true,
    isBot: true,
    level: bot.LEVELS.includes(level) ? level : 'normal',
    accountId: null,
    avatar: { type: 'emoji', emoji: '🤖', bg: bot.BOT_COLORS[botCount % bot.BOT_COLORS.length] },
  };
}

/** If it's a computer player's turn, have it play its next card after a short pause. */
function scheduleBot(room) {
  if (room.botTimer || room.status !== 'playing' || !room.game || room.game.over) return;
  const cur = room.game.players[room.game.turn];
  const member = cur && room.members.find((m) => m.id === cur.id);
  if (!member || !(member.isBot || member.autoplay)) return;
  const firstOfTurn = room.botTurnOf !== cur.id;
  room.botTurnOf = cur.id;
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    botAct(room, member);
  }, firstOfTurn ? BOT_FIRST_DELAY : BOT_DELAY);
  room.botTimer.unref?.();
}

function botAct(room, member) {
  if (!rooms.has(room.code) || room.status !== 'playing' || !room.game || room.game.over) return;
  const g = room.game;
  const cur = g.players[g.turn];
  if (!cur || cur.id !== member.id) return;
  if (!member.isBot && !member.autoplay) return; // the player took back control
  const action = bot.chooseMove(g, member.id, member.level || 'normal');
  let res = { ok: false };
  if (action && action.type === 'move') res = game.applyMove(g, member.id, action.source, action.target);
  else if (action && action.type === 'pass') res = game.passTurn(g, member.id);
  if (!res.ok) {
    // Shouldn't happen, but never let a bot stall the table: discard or pass.
    res = cur.hand.length
      ? game.applyMove(g, member.id, { type: 'hand', index: 0 }, { type: 'discard', index: 0 })
      : game.passTurn(g, member.id);
    if (!res.ok) console.error('Bot could not move', res.error);
  }
  if (g.players[g.turn] && g.players[g.turn].id !== member.id) room.botTurnOf = null;
  checkRoundOver(room);
  broadcastRoom(room);
}

// ---------- nudges & takeover ----------
/** Notice when the turn moves to someone new: restart their idle clock and nudge count. */
function trackTurn(room) {
  if (room.status !== 'playing' || !room.game || room.game.over) return;
  const cur = room.game.players[room.game.turn];
  if (!cur) return;
  if (room.turnPlayer !== cur.id) {
    room.turnPlayer = cur.id;
    room.turnIdleSince = Date.now();
    room.nudges = 0;
    room.lastNudgeAt = 0;
    room.turnSeq = (room.turnSeq || 0) + 1;
    if (room.async) asyncNewTurn(room, cur.id);
    maybePushTurn(room, cur.id);
  }
}

// ---------- push notifications ----------
/** Is this signed-in player away from the game (no open connection with the game on screen)? */
function isAway(userId) {
  for (const c of wss.clients) if (c.userId === userId && c.readyState === WebSocket.OPEN && !c.hidden) return false;
  return true;
}
/** Send a push notification if the player is away (they see things in the game otherwise). */
function pushIfAway(userId, kind, payload) {
  if (!userId || !isAway(userId)) return Promise.resolve(0);
  return push.notify(userId, kind, payload).catch((e) => { health.recordError('push', e); return 0; });
}
/** "It's your turn" for a person who's away, a few seconds after their turn starts. */
function maybePushTurn(room, playerId) {
  const m = room.members.find((x) => x.id === playerId);
  if (!m || m.isBot || !m.accountId || m.autoplay || m.left) return;
  const seq = room.turnSeq;
  if (room.async && m.dropped) return;
  setTimeout(() => {
    const g = room.game;
    // Still the same turn (not a later one), and nobody has taken over.
    if (room.turnSeq !== seq || room.status !== 'playing' || !g || g.over || g.players[g.turn]?.id !== playerId || m.autoplay) return;
    const now = Date.now();
    if (!room.async && now - (m.lastTurnPush || 0) < 120_000) return; // at most every 2 minutes
    if (!isAway(m.accountId)) return;
    m.lastTurnPush = now;
    if (room.async) {
      const others = room.members.filter((x) => x.id !== m.id && !x.isBot).map((x) => x.name);
      pushIfAway(m.accountId, 'turn', {
        title: "⏳ It's your turn", body: `Your turn-based game${others.length ? ` with ${others.slice(0, 2).join(' and ')}` : ''}: you have ${room.async.hours} hours.`,
        url: '/join/' + room.code, tag: 'turn-' + room.code, ttl: room.async.hours * 3600, urgency: 'normal',
      });
      return;
    }
    const others = room.members.filter((x) => x.id !== m.id && !x.isBot).map((x) => x.name);
    pushIfAway(m.accountId, 'turn', {
      title: "🃏 It's your turn!", body: others.length ? `${others.slice(0, 2).join(' and ')} ${others.length > 1 ? 'are' : 'is'} waiting for you in game ${room.code}.` : `Your game ${room.code} is waiting for you.`,
      url: '/join/' + room.code, tag: 'turn-' + room.code, ttl: 120, urgency: 'high',
    });
  }, room.async ? 0 : TURN_PUSH_DELAY_MS).unref?.();
}
/** When someone starts playing, let friends who asked for it know (at most every 30 minutes per pair). */
function pushFriendGame(room) {
  const now = Date.now();
  for (const m of room.members) {
    if (m.isBot || !m.accountId || !room.game.players.some((p) => p.id === m.id)) continue;
    const u = store.getUser(m.accountId);
    if (!u || u.allowSpectate === false) continue;
    for (const fid of u.friends || []) {
      if (room.members.some((x) => x.accountId === fid)) continue;
      const k = m.accountId + '>' + fid;
      if (now - (friendGamePushed.get(k) || 0) < 30 * 60_000) continue;
      friendGamePushed.set(k, now);
      pushIfAway(fid, 'friendGames', {
        title: `🎮 ${u.username} is playing Wildstack`, body: 'Tap to watch, then join the next round.',
        url: '/?watch=' + room.code, tag: 'friendgame-' + m.accountId, ttl: 900,
      });
    }
  }
}
const friendGamePushed = new Map();

/** A computer player takes over a seat whose person has gone quiet or offline. */
function startAutoplay(room, member, reason) {
  if (member.autoplay || member.isBot) return;
  member.autoplay = true;
  member.autoplayUsed = true;
  if (room.game) {
    game.addLog(room.game, reason === 'offline'
      ? `${member.name} went offline, so a computer player is taking their turns.`
      : reason === 'left'
        ? `${member.name} left the table. A computer player is taking their turns until they rejoin.`
        : `${member.name} didn't respond, so a computer player is taking their turns.`);
  }
  send(member.ws, { type: 'autoplay', on: true });
  broadcastRoom(room);
}

function stopAutoplay(room, member) {
  if (!member.autoplay) return;
  member.autoplay = false;
  if (room.game && room.status === 'playing') game.addLog(room.game, `${member.name} is back and playing again.`);
  room.turnIdleSince = Date.now();
  room.nudges = 0;
  send(member.ws, { type: 'autoplay', on: false });
}

/** Checked every couple of seconds: take over for anyone who ignored nudges or dropped offline. */
function checkIdlePlayers() {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.status !== 'playing' || !room.game || room.game.over || room.tutorial || room.async) continue;
    const cur = room.game.players[room.game.turn];
    const m = cur && room.members.find((x) => x.id === cur.id);
    if (!m || m.isBot || m.autoplay) continue;
    // Only when other people are waiting (in a solo game there's no one to hold up).
    const othersWaiting = room.members.some((x) => x.id !== m.id && !x.isBot && x.connected);
    if (!othersWaiting && m.connected) continue;
    const idle = now - (room.turnIdleSince || now);
    if (!m.connected && idle >= OFFLINE_GRACE_MS) startAutoplay(room, m, 'offline');
    else if ((room.nudges || 0) >= NUDGE_LIMIT && now - (room.lastNudgeAt || 0) >= NUDGE_GRACE_MS) startAutoplay(room, m, 'nudges');
  }
}

function stopBots(room) {
  clearTimeout(room.botTimer);
  room.botTimer = null;
}

function newRoom() {
  const code = makeCode();
  const room = {
    code, hostId: null, status: 'lobby', members: [], game: null, lastActive: Date.now(),
    settings: { ...game.DEFAULT_SETTINGS },
    round: 0,
    createdAt: Date.now(),
    rematch: {}, // memberId -> true once they've said "play again"
    wins: {}, // memberId -> rounds won in this room
    botTimer: null,
    tutorial: false,
    chat: [], // last CHAT_HISTORY messages
    public: false, // listed for "Find a game"
    autoStartAt: null, // public tables start by themselves once two people are waiting
  };
  rooms.set(code, room);
  return room;
}

// ---------- turn-based games (played over hours or days) ----------
const ASYNC_HOURS = [12, 24, 48];
const ASYNC_MAX = 10; // turn-based games one player can be in at once
const ASYNC_MISSES = 3; // missed turns in a row before a computer player keeps the seat
const ASYNC_FILE = path.join(store.dir, 'turn-games.json');
const ASYNC_REMIND_MS = Number(process.env.ASYNC_REMIND_MS ?? 4 * 3600_000);
const asyncHoursMs = (room) => Number(process.env.ASYNC_TURN_MS) || room.async.hours * 3600_000;
function asyncCountFor(userId) {
  let n = 0;
  for (const r of rooms.values()) if (r.async && r.status !== 'finished' && r.members.some((m) => m.accountId === userId && !m.left)) n++;
  return n;
}
/** A new turn in a turn-based game: start its clock, and hand back a seat a computer filled in for one turn. */
function asyncNewTurn(room, playerId) {
  for (const m of room.members) if (m.asyncTurnOnly && m.id !== playerId) { m.autoplay = false; m.asyncTurnOnly = false; }
  const m = room.members.find((x) => x.id === playerId);
  room.async.deadline = m && !m.isBot && !m.dropped ? Date.now() + asyncHoursMs(room) : null;
  room.async.reminded = false;
}
/** Checked every 30 seconds: reminders, and a computer player takes a turn that ran out of time. */
function checkAsyncDeadlines() {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!room.async || room.status !== 'playing' || !room.game || room.game.over || !room.async.deadline) continue;
    const cur = room.game.players[room.game.turn];
    const m = cur && room.members.find((x) => x.id === cur.id);
    if (!m || m.isBot || m.autoplay) continue;
    const left = room.async.deadline - now;
    if (left > 0) {
      if (!room.async.reminded && left <= ASYNC_REMIND_MS && asyncHoursMs(room) > ASYNC_REMIND_MS) {
        room.async.reminded = true;
        pushIfAway(m.accountId, 'turn', { title: '⏳ Your turn is running out', body: `About ${Math.max(1, Math.round(left / 3600_000))} hours left to play your turn, or a computer player will take it.`, url: '/join/' + room.code, tag: 'turn-' + room.code, ttl: Math.round(left / 1000) });
        saveAsyncRooms();
      }
      continue;
    }
    // Out of time.
    room.async.missed[m.id] = (room.async.missed[m.id] || 0) + 1;
    m.autoplay = true;
    if (room.async.missed[m.id] >= ASYNC_MISSES) {
      m.dropped = true;
      m.autoplayUsed = true; // no XP for a round a computer finished
      game.addLog(room.game, `${m.name} missed ${ASYNC_MISSES} turns in a row, so a computer player has taken their seat.`);
    } else {
      m.asyncTurnOnly = true;
      game.addLog(room.game, `${m.name} ran out of time, so a computer player took this turn.`);
    }
    room.async.deadline = null;
    broadcastRoom(room);
  }
}
/** Save every turn-based game, so they survive restarts and updates (written at most twice a second). */
let asyncSaveTimer = null;
function saveAsyncRooms() {
  if (asyncSaveTimer) return;
  asyncSaveTimer = setTimeout(() => {
    asyncSaveTimer = null;
    const list = [...rooms.values()].filter((r) => r.async).map(serializeRoom);
    try {
      const tmp = ASYNC_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(list));
      fs.renameSync(tmp, ASYNC_FILE);
    } catch (e) { health.recordError('save turn-based games', e); }
  }, 500);
  asyncSaveTimer.unref?.();
}
const SKIP_KEYS = new Set(['ws', 'botTimer', 'rng']);
function serializeRoom(room) {
  return JSON.parse(JSON.stringify(room, (k, v) => (SKIP_KEYS.has(k) || typeof v === 'function' ? undefined : v)));
}
function loadAsyncRooms() {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(ASYNC_FILE, 'utf8')); } catch { return; }
  for (const r of list) {
    if (!r || !r.code || rooms.has(r.code)) continue;
    r.botTimer = null;
    r.autoStartAt = null;
    for (const m of r.members) { m.ws = null; m.connected = !!m.isBot; }
    if (r.game) r.game.rng = Math.random;
    rooms.set(r.code, r);
    scheduleBot(r);
  }
  if (list.length) console.log(`Loaded ${list.length} turn-based game${list.length === 1 ? '' : 's'}.`);
}
/** A signed-in player's turn-based games, for their home screen. */
function asyncGamesFor(userId) {
  const out = [];
  for (const r of rooms.values()) {
    if (!r.async) continue;
    const meM = r.members.find((m) => m.accountId === userId && !m.left);
    if (!meM) continue;
    const g = r.game;
    const cur = g && !g.over && r.status === 'playing' ? g.players[g.turn] : null;
    const curM = cur && r.members.find((m) => m.id === cur.id);
    const won = g && g.over ? game.placeOf(g, meM.id) === 1 : null;
    out.push({
      code: r.code, status: r.status, round: r.round, hours: r.async.hours,
      players: r.members.filter((m) => m.id !== meM.id).map((m) => ({ name: m.name, avatar: m.avatar, isBot: !!m.isBot })),
      yourTurn: !!(cur && cur.id === meM.id),
      waitingFor: cur && cur.id !== meM.id ? cur.name : null,
      waitingIsBot: !!(curM && (curM.isBot || curM.autoplay)),
      deadline: r.async.deadline, result: won === null ? null : won ? 'won' : 'lost',
      answered: r.status === 'finished' ? !!r.rematch[meM.id] : null,
      isHost: r.hostId === meM.id, updatedAt: r.lastActive,
    });
  }
  const rank = (x) => (x.yourTurn ? 0 : x.status === 'lobby' ? 1 : x.status === 'playing' ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
}

// ---------- quick match ----------
const AUTO_START_MS = Number(process.env.AUTO_START_MS ?? 30_000);
const humansWaiting = (room) => room.members.filter((m) => !m.isBot && m.connected && !m.left).length;
/** The best public table for someone using "Find a game": the fullest one still waiting, then the oldest. */
function findOpenTable(ws) {
  const open = [...rooms.values()].filter((r) => r.public && !r.tutorial && r.status === 'lobby' &&
    r.members.length < game.MAX_PLAYERS && humansWaiting(r) > 0 &&
    !(ws.userId && r.members.some((m) => m.accountId === ws.userId)) && !isBlockedFrom(ws.userId, r));
  open.sort((a, b) => humansWaiting(b) - humansWaiting(a) || a.createdAt - b.createdAt);
  return open[0] || null;
}
/** Don't seat someone at a table with a player either of them has blocked. */
function isBlockedFrom(userId, room) {
  return !!userId && room.members.some((m) => m.accountId && store.blockedEither(userId, m.accountId));
}
/** Public tables start by themselves 30 seconds after a second person sits down. */
function updateAutoStart(room) {
  const ready = room.public && room.status === 'lobby' && humansWaiting(room) >= 2;
  if (ready && !room.autoStartAt) room.autoStartAt = Date.now() + AUTO_START_MS;
  if (!ready) room.autoStartAt = null;
}
function checkAutoStarts() {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!room.autoStartAt || now < room.autoStartAt || room.status !== 'lobby') continue;
    room.autoStartAt = null;
    const problem = startRound(room, room.members);
    if (problem) {
      for (const m of room.members) if (m.connected) send(m.ws, { type: 'error', error: `Couldn't start: ${problem}` });
    } else game.addLog(room.game, 'The table started automatically.');
    broadcastRoom(room);
  }
}
/** For the home screen: how many people are waiting at public tables. */
function publicStats() {
  let tables = 0; let waiting = 0;
  for (const r of rooms.values()) {
    if (!r.public || r.tutorial || r.status !== 'lobby' || r.members.length >= game.MAX_PLAYERS) continue;
    const h = humansWaiting(r);
    if (h) { tables++; waiting += h; }
  }
  let playing = 0;
  for (const r of rooms.values()) if (r.public && r.status !== 'lobby') playing += humansWaiting(r);
  return { tables, waiting, playing };
}

function deleteRoom(room) {
  stopBots(room);
  rooms.delete(room.code);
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
  if (room.hostId === memberId) room.hostId = humans(room)[0] ? humans(room)[0].id : null;
  // A table with nobody left (only computer players, or seats kept for people who left) closes.
  if (humans(room).filter((m) => !m.left).length === 0) return deleteRoom(room);
  maybeStartNextRound(room);
  broadcastRoom(room);
}

function handle(ws, msg) {
  const ctxRoom = ws.ctx && rooms.get(ws.ctx.code);
  const me = ctxRoom && ctxRoom.members.find((m) => m.id === ws.ctx.memberId);
  const err = (e) => send(ws, { type: 'error', error: e });

  // Table names (guests included) can't be offensive.
  if (['create', 'join', 'quickMatch', 'createSolo', 'createTutorial', 'rename'].includes(msg.type) && msg.name && isOffensiveName(msg.name)) {
    return err(NAME_MESSAGE);
  }

  switch (msg.type) {
    case 'ping':
      // The app checking its connection is still alive after being in the background.
      return send(ws, { type: 'pong' });
    case 'visibility':
      // Whether the game is on screen: notifications only go to players who are away.
      ws.hidden = !!msg.hidden;
      return;
    case 'auth': {
      // Link this connection to an account (or sign out with session: null).
      const user = msg.session ? store.userForSession(msg.session) : null;
      ws.userId = user ? user.id : null;
      if (me) {
        me.accountId = ws.userId;
        if (user) me.avatar = user.avatar;
        broadcastRoom(ctxRoom);
      }
      return send(ws, { type: 'auth', ok: !!user, profile: user ? profileOut(user) : null });
    }
    case 'inviteUser': {
      // Invite someone you've played with to this table. They get a pop-up if they're online.
      if (!me) return err('You are not in a game.');
      if (!me.accountId || !store.getUser(me.accountId)) return err('Sign in to invite people.');
      const target = store.getUser(String(msg.userId || ''));
      if (!target || !(store.playedWith(me.accountId, target.id) || store.areFriends(me.accountId, target.id))) {
        return err('You can only invite your friends or people you have played with.');
      }
      if (target.allowInvites === false || store.blockedEither(me.accountId, target.id)) return err(`${target.username} isn't taking game invites. Send them the invite link instead.`);
      if (ctxRoom.members.some((m) => m.accountId === target.id && !m.left)) return err(`${target.username} is already at this table.`);
      const now = Date.now();
      me.inviteTimes = (me.inviteTimes || []).filter((t) => now - t < 60_000);
      if (me.inviteTimes.length >= 8) return err('Slow down a little: too many invites. Try again in a minute.');
      const sockets = [...wss.clients].filter((c) => c.userId === target.id && c.readyState === WebSocket.OPEN);
      const from = store.getUser(me.accountId);
      const pushInvite = () => pushIfAway(target.id, 'invites', ctxRoom.async ? {
        title: `⏳ ${from.username} challenged you to a turn-based game`, body: `${ctxRoom.async.hours} hours per turn. Tap to join.`,
        url: '/join/' + ctxRoom.code, tag: 'invite-' + ctxRoom.code, ttl: 2 * 86400,
      } : {
        title: `📨 ${from.username} invited you to play`, body: `Tap to join their Wildstack table (game ${ctxRoom.code}).`,
        url: '/join/' + ctxRoom.code, tag: 'invite-' + ctxRoom.code, ttl: 600, urgency: 'high',
      });
      if (!sockets.length) {
        // Offline: a notification on their phone, if they've turned those on.
        return pushInvite().then((n) => {
          if (!n) return err(`${target.username} isn't online right now. Send them the invite link instead.`);
          me.inviteTimes.push(now);
          send(ws, { type: 'inviteSent', name: target.username, viaPush: true });
        });
      }
      me.inviteTimes.push(now);
      for (const c of sockets) {
        send(c, { type: 'gameInvite', code: ctxRoom.code, from: { name: from.username, avatar: me.avatar }, playing: ctxRoom.status === 'playing', async: ctxRoom.async ? { hours: ctxRoom.async.hours } : null });
      }
      pushInvite(); // also buzz their phone if the game isn't on their screen
      return send(ws, { type: 'inviteSent', name: target.username });
    }
    case 'block': {
      // Block the account behind someone at this table (from the chat menu).
      if (!me || !me.accountId) return err('Sign in to block players.');
      const target = ctxRoom.members.find((x) => x.id === msg.memberId);
      if (!target || !target.accountId) return err("Guests can't be blocked, but you can mute them.");
      try { store.block(me.accountId, target.accountId); } catch (e) { return err(e.message); }
      return send(ws, { type: 'blocked', memberId: target.id, name: target.name });
    }
    case 'react': {
      // A one-tap emoji reaction that floats up from your avatar (anyone at the table, guests too:
      // it's a fixed set, so there's nothing to moderate).
      if (!me) return err('You are not in a game.');
      if (!REACTIONS.includes(msg.emoji)) return err('Unknown reaction.');
      const now = Date.now();
      me.reactTimes = (me.reactTimes || []).filter((t) => now - t < 10_000);
      if (me.reactTimes.length >= 5 || now - (me.reactTimes[me.reactTimes.length - 1] || 0) < 700) return; // quietly drop spam
      me.reactTimes.push(now);
      for (const m of ctxRoom.members) {
        if (m.connected && !store.blockedEither(me.accountId, m.accountId)) send(m.ws, { type: 'reaction', from: me.id, name: me.name, emoji: msg.emoji });
      }
      return;
    }
    case 'chat': {
      if (!me) return err('You are not in a game.');
      // Only signed-in players (and computer players) can chat: accounts make muting and
      // reporting meaningful, and keep anonymous visitors out of the conversation.
      if (!me.accountId || !store.getUser(me.accountId)) return err('Sign in to chat. Guests can read the chat but not send messages.');
      const text = String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, CHAT_MAX);
      // GIFs must be ones our own (rating-filtered) search returned.
      const gif = msg.gif ? gifs.resolve(msg.gif) : null;
      if (msg.gif && !gif) return err('That GIF has expired. Search for it again.');
      if (!text && !gif) return;
      // At most 5 messages per 10 seconds per player.
      const now = Date.now();
      me.chatTimes = (me.chatTimes || []).filter((t) => now - t < 10_000);
      if (me.chatTimes.length >= 5) return err('Slow down a little: too many messages.');
      me.chatTimes.push(now);
      return postChat(ctxRoom, me, text, gif);
    }
    case 'report': {
      // Report a chat message for review. Saved to DATA_DIR/reports.jsonl.
      if (!me) return err('You are not in a game.');
      const now = Date.now();
      me.reportTimes = (me.reportTimes || []).filter((t) => now - t < 60_000);
      if (me.reportTimes.length >= 10) return err('Too many reports. Try again in a minute.');
      me.reportTimes.push(now);
      const m = ctxRoom.chat.find((x) => x.id === msg.messageId);
      if (!m) return err('That message is no longer available to report.');
      const reportedMember = ctxRoom.members.find((x) => x.id === m.from);
      const account = (id) => (id && store.getUser(id) ? store.getUser(id).username : null);
      store.appendReport({
        at: new Date(now).toISOString(),
        room: ctxRoom.code,
        reason: String(msg.reason || '').slice(0, 200),
        reporter: { name: me.name, account: account(me.accountId) },
        reported: { name: m.name, account: account(reportedMember && reportedMember.accountId) },
        text: m.text,
        gif: m.gif ? m.gif.url : undefined,
      });
      return send(ws, { type: 'reported', messageId: m.id });
    }
    case 'avatar': {
      // A guest changed their built avatar (signed-in players change it via the profile API).
      if (!me) return;
      if (me.accountId) {
        const u = store.getUser(me.accountId);
        if (u) me.avatar = u.avatar;
      } else {
        const a = cleanAvatar(msg.avatar, []);
        if (!a) return err('That avatar is not valid.');
        me.avatar = a;
      }
      return broadcastRoom(ctxRoom);
    }
    case 'create': {
      return joinRoom(ws, newRoom(), msg.name, null, msg.avatar);
    }
    case 'quickMatch': {
      // "Find a game": sit at a public table that's waiting for players, or open a new one.
      if (ws.ctx && rooms.get(ws.ctx.code)) return err('Leave your current table first.');
      const room = findOpenTable(ws) || Object.assign(newRoom(), { public: true });
      return joinRoom(ws, room, msg.name, null, msg.avatar);
    }
    case 'createAsync': {
      // A turn-based game: create the table, then the creator invites friends to it.
      if (!ws.userId) return err('Sign in to play turn-based games.');
      if (ws.ctx && rooms.get(ws.ctx.code)) return err('Leave your current table first.');
      if (asyncCountFor(ws.userId) >= ASYNC_MAX) return err(`You're already in ${ASYNC_MAX} turn-based games. Finish one first.`);
      const room = newRoom();
      room.async = { hours: ASYNC_HOURS.includes(Number(msg.hours)) ? Number(msg.hours) : 24, deadline: null, missed: {} };
      return joinRoom(ws, room, msg.name, null, msg.avatar);
    }
    case 'setAsync': {
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can change this.');
      if (ctxRoom.status !== 'lobby') return err('Choose this before the game starts.');
      if (ctxRoom.tutorial) return err("The tutorial can't be turn-based.");
      if (msg.on) {
        if (ctxRoom.members.some((m) => !m.isBot && !m.accountId)) return err('Everyone needs to be signed in for a turn-based game.');
        const hours = ASYNC_HOURS.includes(Number(msg.hours)) ? Number(msg.hours) : (ctxRoom.async ? ctxRoom.async.hours : 24);
        ctxRoom.async = { hours, deadline: null, missed: {} };
        ctxRoom.public = false;
      } else {
        ctxRoom.async = null;
        saveAsyncRooms();
      }
      return broadcastRoom(ctxRoom);
    }
    case 'away': {
      // Turn-based games: go back to the home screen without giving up your seat (no computer takeover).
      if (!me || !ctxRoom.async) return err('This is not a turn-based game.');
      me.connected = false;
      me.ws = null;
      ws.ctx = null;
      send(ws, { type: 'left', seatKept: true, async: true, code: ctxRoom.code });
      return broadcastRoom(ctxRoom);
    }
    case 'setTeam': {
      // The host moves a player to the other team (teams games, between rounds).
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can change the teams.');
      if (!ctxRoom.settings.teams) return err('Turn on teams first.');
      if (ctxRoom.status === 'playing') return err('Change teams between rounds.');
      const who = ctxRoom.members.find((x) => x.id === msg.id);
      if (!who) return err('That player has left.');
      assignTeams(ctxRoom);
      const to = msg.team === 1 ? 1 : 0;
      if (ctxRoom.teamOf[who.id] !== to) {
        // Swap with someone on the other team if it's full, so both stay at two.
        const full = ctxRoom.members.filter((x) => ctxRoom.teamOf[x.id] === to);
        if (full.length >= 2) ctxRoom.teamOf[full[full.length - 1].id] = ctxRoom.teamOf[who.id];
        ctxRoom.teamOf[who.id] = to;
      }
      return broadcastRoom(ctxRoom);
    }
    case 'setPublic': {
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can change this.');
      if (ctxRoom.tutorial) return err("The tutorial can't be public.");
      if (ctxRoom.async && msg.public) return err("Turn-based games are for friends: they can't be public.");
      ctxRoom.public = !!msg.public;
      return broadcastRoom(ctxRoom);
    }
    case 'createSolo': {
      // One player against N computer players, starting straight away.
      const n = Math.min(game.MAX_PLAYERS - 1, Math.max(1, Math.round(Number(msg.bots) || 1)));
      const room = newRoom();
      joinRoom(ws, room, msg.name, null, msg.avatar);
      for (let i = 0; i < n; i++) room.members.push(makeBot(room, msg.level));
      const problem = startRound(room, room.members);
      if (problem) return err(problem);
      return broadcastRoom(room);
    }
    case 'createTutorial': {
      const room = newRoom();
      joinRoom(ws, room, msg.name, null, msg.avatar);
      const human = room.members[0];
      const coachBot = makeBot(room, 'easy');
      room.members.push(coachBot);
      room.tutorial = true;
      room.settings = { ...room.settings, stockSize: 10 };
      const problem = startRound(room, room.members);
      if (problem) return err(problem);
      rigTutorial(room.game, human.id);
      return broadcastRoom(room);
    }
    case 'addBot': {
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can add computer players.');
      if (ctxRoom.status === 'playing') return err('Add computer players between rounds.');
      if (ctxRoom.members.length >= game.MAX_PLAYERS) return err(`A table holds at most ${game.MAX_PLAYERS} players.`);
      const b = makeBot(ctxRoom, msg.level);
      ctxRoom.members.push(b);
      if (ctxRoom.status === 'finished') ctxRoom.rematch[b.id] = true;
      maybeStartNextRound(ctxRoom);
      return broadcastRoom(ctxRoom);
    }
    case 'removeBot': {
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can remove computer players.');
      if (ctxRoom.status === 'playing') return err('Remove computer players between rounds.');
      const b = ctxRoom.members.find((m) => m.id === msg.id && m.isBot);
      if (!b) return err('No such computer player.');
      leaveRoom(ctxRoom, b.id);
      return;
    }
    case 'botLevel': {
      if (!me) return err('You are not in a game.');
      if (ctxRoom.hostId !== me.id) return err('Only the host can change difficulty.');
      const b = ctxRoom.members.find((m) => m.id === msg.id && m.isBot);
      if (!b) return err('No such computer player.');
      if (!bot.LEVELS.includes(msg.level)) return err('Unknown difficulty.');
      b.level = msg.level;
      return broadcastRoom(ctxRoom);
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
      if (me.accountId) return err('Signed-in players are shown by their username or first name. Choose which in your profile.');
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
      if (me.autoplay) return err('A computer player is playing for you. Tap "Take back control" first.');
      const res = game.applyMove(ctxRoom.game, me.id, msg.source, msg.target);
      if (!res.ok) return err(res.error);
      if (ctxRoom.async && ctxRoom.async.missed) ctxRoom.async.missed[me.id] = 0; // they're playing their own turns
      ctxRoom.turnIdleSince = Date.now(); // they're active
      ctxRoom.nudges = 0;
      checkRoundOver(ctxRoom);
      return broadcastRoom(ctxRoom);
    }
    case 'nudge': {
      if (!me || !ctxRoom.game || ctxRoom.status !== 'playing') return err('No game in progress.');
      if (ctxRoom.async) return err(`This is a turn-based game: everyone has ${ctxRoom.async.hours} hours for their turn.`);
      const g = ctxRoom.game;
      const cur = g.players[g.turn];
      const target = cur && ctxRoom.members.find((x) => x.id === cur.id);
      if (!target || target.id === me.id) return err("It's your turn!");
      if (target.isBot || target.autoplay) return err('A computer player is taking this turn.');
      const now = Date.now();
      if (now - (ctxRoom.turnIdleSince || now) < NUDGE_AFTER_MS) return err(`Give ${target.name} a little longer first.`);
      if (now - (ctxRoom.lastNudgeAt || 0) < NUDGE_COOLDOWN_MS) return err('They were just nudged. Give them a moment.');
      ctxRoom.nudges = (ctxRoom.nudges || 0) + 1;
      ctxRoom.lastNudgeAt = now;
      game.addLog(g, `${me.name} nudged ${target.name} (${ctxRoom.nudges}/${NUDGE_LIMIT}).`);
      for (const m of ctxRoom.members) {
        if (m.connected) send(m.ws, { type: 'nudged', by: me.name, target: target.id, targetName: target.name, count: ctxRoom.nudges, limit: NUDGE_LIMIT });
      }
      return broadcastRoom(ctxRoom);
    }
    case 'resume': {
      if (!me) return err('You are not in a game.');
      stopAutoplay(ctxRoom, me);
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
      if (me.autoplay) stopAutoplay(ctxRoom, me);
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
      // Leaving mid-round keeps your seat: a computer player takes over until you rejoin (or the
      // round ends). Only when nobody else is left at the table does the game close.
      const inRound = ctxRoom.status === 'playing' && ctxRoom.game && !ctxRoom.game.over &&
        ctxRoom.game.players.some((p) => p.id === me.id) && !ctxRoom.game.places.some((x) => x.id === me.id);
      const othersHere = ctxRoom.members.some((m) => m !== me && !m.isBot && !m.left);
      if (inRound && othersHere) {
        me.left = true;
        me.connected = false;
        me.ws = null;
        if (ctxRoom.hostId === me.id) {
          const next = ctxRoom.members.find((m) => !m.isBot && !m.left);
          if (next) ctxRoom.hostId = next.id;
        }
        ws.ctx = null;
        send(ws, { type: 'left', seatKept: true, code: ctxRoom.code });
        if (me.autoplay) broadcastRoom(ctxRoom);
        else startAutoplay(ctxRoom, me, 'left');
        return;
      }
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
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

/** Signed-in players who are connected right now: userId -> { playing } (in a round in progress). */
function presence() {
  const out = new Map();
  for (const ws of wss.clients) {
    if (!ws.userId || ws.readyState !== WebSocket.OPEN) continue;
    const room = ws.ctx && rooms.get(ws.ctx.code);
    const seat = room && room.status === 'playing' && room.game && !room.game.over && room.game.players.find((p) => p.id === ws.ctx.memberId);
    const playing = !!seat;
    const prev = out.get(ws.userId);
    if (prev && prev.playing) continue;
    // The game they're playing in, so friends can watch it (if there's room for one more at the table).
    out.set(ws.userId, { playing, code: playing ? room.code : null, roomFull: playing && room.members.length >= game.MAX_PLAYERS });
  }
  return out;
}

/** Send a message to every open connection of a signed-in user (friend requests etc.). */
function notifyUser(userId, msg) {
  for (const c of wss.clients) if (c.userId === userId && c.readyState === WebSocket.OPEN) send(c, msg);
}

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

/** Live snapshot for the admin dashboard: tables and who is sitting at them. */
function onlineInfo() {
  const tables = [...rooms.values()].map((r) => ({
    code: r.code,
    status: r.status,
    round: r.round,
    tutorial: !!r.tutorial,
    players: r.members.map((m) => ({
      name: m.name,
      kind: m.isBot ? 'cpu' : m.accountId ? 'account' : 'guest',
      username: m.accountId && store.getUser(m.accountId) ? store.getUser(m.accountId).username : null,
      connected: m.connected,
    })),
  }));
  const people = tables.flatMap((t) => t.players.filter((p) => p.kind !== 'cpu' && p.connected));
  return {
    tables,
    playersOnline: people.length,
    guestsOnline: people.filter((p) => p.kind === 'guest').length,
    accountsOnline: people.filter((p) => p.kind === 'account').length,
  };
}

/** A signed-in player deleted their account: anyone seated with it carries on as a guest. */
function onAccountDeleted(userId) {
  for (const room of rooms.values()) {
    for (const m of room.members) {
      if (m.accountId !== userId) continue;
      m.accountId = null;
      if (m.avatar && m.avatar.type === 'image') m.avatar = DEFAULT_AVATAR;
      if (m.ws) m.ws.userId = null;
    }
    broadcastRoom(room);
  }
}

// ---------- Android app (Trusted Web Activity) & policy pages ----------
// ANDROID_PACKAGE=com.example.wildstack  ANDROID_SHA256=AA:BB:...,CC:DD:...  (comma-separated)
function assetLinks() {
  const pkg = (process.env.ANDROID_PACKAGE || '').trim();
  const fps = (process.env.ANDROID_SHA256 || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
  if (!pkg || !fps.length) return [];
  return [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: fps },
  }];
}

function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** Policy pages are templates with {{CONTACT}} filled from the CONTACT_EMAIL setting. */
function servePolicyPage(res, file) {
  fs.readFile(path.join(PUBLIC_DIR, file), 'utf8', (e, html) => {
    if (e) {
      res.writeHead(404);
      return res.end();
    }
    const email = (process.env.CONTACT_EMAIL || '').trim();
    const contact = email
      ? `<a href="mailto:${escHtml(email)}">${escHtml(email)}</a>`
      : '<em>the contact email listed on the app\'s Google Play page</em>';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html.replaceAll('{{CONTACT}}', contact));
  });
}

// ---------- self-hosted APK ----------
let apkCache = null; // { mtimeMs, size, sha256 }
function apkInfo() {
  let st;
  try { st = fs.statSync(APK_PATH); } catch { return null; }
  if (!st.isFile() || st.size === 0) return null;
  if (!apkCache || apkCache.mtimeMs !== st.mtimeMs || apkCache.size !== st.size) {
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(APK_PATH)).digest('hex');
    apkCache = { mtimeMs: st.mtimeMs, size: st.size, sha256, updated: st.mtime };
  }
  return apkCache;
}

function serveApk(req, res) {
  const info = apkInfo();
  if (!info) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('The Android app has not been uploaded yet.');
  }
  res.writeHead(200, {
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Length': info.size,
    'Content-Disposition': 'attachment; filename="wildstack.apk"',
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(APK_PATH).pipe(res);
}

function serveDownloadPage(res) {
  fs.readFile(path.join(PUBLIC_DIR, 'download.html'), 'utf8', (e, html) => {
    if (e) {
      res.writeHead(404);
      return res.end();
    }
    const info = apkInfo();
    const apkBlock = info
      ? `<a class="btn primary" href="/download/wildstack.apk" download>⬇️ Download Wildstack.apk (${(info.size / 1048576).toFixed(1)} MB)</a>
         <p class="muted small-print">Updated ${escHtml(info.updated.toISOString().slice(0, 10))} · SHA-256 <code>${escHtml(info.sha256)}</code></p>`
      : '<p class="muted"><em>The APK hasn\'t been uploaded yet. Use option 1 for now, it works the same way.</em></p>';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(html.replace('{{APK_BLOCK}}', apkBlock));
  });
}

const gifHits = new Map(); // ip -> recent GIF search times
const AVATAR_RE = /^\/avatars\/([0-9a-f-]{36})\.jpg$/;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (url.pathname === '/api/whats-new') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    return res.end(JSON.stringify({ version: VERSION.version, entries: whatsNew(url.searchParams.get('since')) }));
  }
  if (url.pathname === '/api/public-tables') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(publicStats()));
  }
  if (url.pathname === '/api/resume') {
    // "Is my game still going?" for a player reopening the app. Needs the seat token they were given.
    const room = rooms.get(String(url.searchParams.get('code') || '').toUpperCase());
    const token = String(url.searchParams.get('token') || '');
    const m = room && token && room.members.find((x) => x.token === token);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    if (!m) return res.end(JSON.stringify({ active: false }));
    const g = room.game;
    const seat = g && g.players.find((p) => p.id === m.id);
    const playing = room.status === 'playing' && g && !g.over;
    return res.end(JSON.stringify({
      active: true, code: room.code, status: room.status, round: room.round || 0,
      inRound: !!(playing && seat && !seat.place),
      yourTurn: !!(playing && g.players[g.turn] && g.players[g.turn].id === m.id),
      autoplay: !!m.autoplay,
      others: room.members.filter((x) => x.id !== m.id).map((x) => x.name).slice(0, 4),
    }));
  }
  if (url.pathname === '/api/gifs/config') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    return res.end(JSON.stringify({ enabled: gifs.enabled }));
  }
  if (url.pathname === '/api/gifs') {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/, '').trim();
    if (!token || !store.userForSession(token)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end('{"error":"Sign in to send GIFs."}');
    }
    const ip = clientIp(req);
    const now = Date.now();
    const hits = (gifHits.get(ip) || []).filter((t) => now - t < 60_000);
    if (hits.length >= 30) { res.writeHead(429, { 'Content-Type': 'application/json' }); return res.end('{"error":"Too many GIF searches. Wait a moment."}'); }
    hits.push(now); gifHits.set(ip, hits);
    if (gifHits.size > 5000) gifHits.clear();
    gifs.search(url.searchParams.get('q'), url.searchParams.get('offset'))
      .then((results) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ results })); })
      .catch((e) => { res.writeHead(gifs.enabled ? 502 : 404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, store, {
      onProfileChange, onAccountDeleted, onlineInfo, presence, notifyUser,
      onError: health.recordError, health: health.status, push, pushIfAway, asyncGamesFor,
    }).catch((e) => {
      health.recordError('api', e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    return;
  }
  if (url.pathname === '/.well-known/assetlinks.json') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' });
    return res.end(JSON.stringify(assetLinks(), null, 2));
  }
  if (url.pathname === '/privacy' || url.pathname === '/privacy.html') return servePolicyPage(res, 'privacy.html');
  if (url.pathname === '/download' || url.pathname === '/download/') return serveDownloadPage(res);
  if (url.pathname === '/download/wildstack.apk') return serveApk(req, res);
  if (url.pathname === '/version.json') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(VERSION));
  }
  if (url.pathname === '/app-info.json') {
    const info = apkInfo();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ apk: !!info, size: info ? info.size : 0 }));
  }
  if (url.pathname === '/delete-account' || url.pathname === '/delete-account.html') return servePolicyPage(res, 'delete-account.html');
  if (url.pathname === '/sw.js') res.setHeader('Cache-Control', 'no-cache');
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
  if (p === '/admin' || p === '/admin/') p = '/admin.html';
  if (p === '/leaderboard' || p === '/leaderboard/') p = '/index.html';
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
      health.recordError('game ' + String(msg && msg.type).slice(0, 20), e);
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
    if (room.status === 'lobby' && !room.async) {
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
setInterval(checkIdlePlayers, 2000).unref();
setInterval(checkAutoStarts, 1000).unref();
setInterval(checkAsyncDeadlines, Number(process.env.ASYNC_CHECK_MS) || 30_000).unref();
loadAsyncRooms();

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
    if (room.async) {
      // Turn-based games wait much longer: a lobby or finished game for 3 days, a game in play for 14.
      const keep = room.status === 'playing' ? 14 * 86400_000 : 3 * 86400_000;
      if (now - room.lastActive > keep) { deleteRoom(room); saveAsyncRooms(); }
      continue;
    }
    if (now - room.lastActive > ROOM_IDLE_MS) deleteRoom(room);
  }
}, 30_000).unref();

if (require.main === module) {
  health.start();
  const HOST = process.env.HOST || '0.0.0.0';
  server.listen(PORT, HOST, () => console.log(`Wildstack v${VERSION.version}${VERSION.commit ? ' (' + VERSION.commit + ')' : ''} running at http://${HOST}:${PORT} (data: ${store.dir})`));
}

module.exports = { server, wss, rooms, store, broadcastRoom, gifs, whatsNew, cmpVersion, health, push, loadAsyncRooms, saveAsyncRooms };
