'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-nudge-'));
process.env.BOT_DELAY = '5';
process.env.BOT_FIRST_DELAY = '5';
process.env.NUDGE_AFTER_MS = '60';
process.env.NUDGE_COOLDOWN_MS = '40';
process.env.NUDGE_LIMIT = '2';
process.env.NUDGE_GRACE_MS = '100';
process.env.OFFLINE_GRACE_MS = '150';

const WebSocket = require('ws');
const { server, wss, rooms } = require('../server/index');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client(port) {
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    const w = waiters.findIndex((x) => x.pred(m));
    if (w >= 0) waiters.splice(w, 1)[0].resolve(m);
    else inbox.push(m);
  });
  return {
    ws,
    open: () => new Promise((r) => ws.on('open', r)),
    send: (m) => ws.send(JSON.stringify(m)),
    next(pred, ms = 8000) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timed out waiting for message')), ms);
        waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
      });
    },
    drain() { inbox.length = 0; },
  };
}

test.before(() => new Promise((r) => server.listen(0, r)));
test.after(async () => {
  for (const c of wss.clients) c.terminate();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
});

async function twoPlayerGame(port) {
  const a = client(port);
  const b = client(port);
  await Promise.all([a.open(), b.open()]);
  a.send({ type: 'create', name: 'Alice' });
  const ja = await a.next((m) => m.type === 'joined');
  b.send({ type: 'join', code: ja.code, name: 'Bob' });
  const jb = await b.next((m) => m.type === 'joined');
  a.send({ type: 'start' });
  await a.next((m) => m.type === 'state' && m.room.status === 'playing');
  const room = rooms.get(ja.code);
  // Make it Bob's turn, starting now.
  room.game.turn = room.game.players.findIndex((p) => p.id === jb.playerId);
  room.turnPlayer = null;
  a.drain(); b.drain();
  a.send({ type: 'chat', text: 'go Bob' }); // any broadcast-free nudge to refresh isn't needed; trackTurn runs on next broadcast
  return { a, b, ja, jb, room };
}

test('nudges: too early refused, cooldown, takeover after the limit, then take back control', async () => {
  const port = server.address().port;
  const { a, b, jb, room } = await twoPlayerGame(port);
  // first broadcast after forcing the turn starts Bob's idle clock
  a.send({ type: 'nudge' });
  // either "too early" (clock just started) — trigger a broadcast first
  const first = await a.next((m) => m.type === 'error' || m.type === 'state');
  if (first.type === 'state') {
    a.send({ type: 'nudge' });
    assert.match((await a.next((m) => m.type === 'error')).error, /little longer/);
  } else {
    assert.match(first.error, /little longer|just nudged/);
  }
  room.turnIdleSince = Date.now(); room.turnPlayer = jb.playerId; room.nudges = 0; room.lastNudgeAt = 0;

  b.send({ type: 'nudge' });
  assert.match((await b.next((m) => m.type === 'error')).error, /your turn/);

  await sleep(80);
  a.send({ type: 'nudge' });
  const n1 = await b.next((m) => m.type === 'nudged');
  assert.strictEqual(n1.target, jb.playerId);
  assert.strictEqual(n1.by, 'Alice');
  assert.strictEqual(n1.count, 1);
  a.send({ type: 'nudge' });
  assert.match((await a.next((m) => m.type === 'error')).error, /just nudged/);
  await sleep(50);
  a.send({ type: 'nudge' });
  const n2 = await b.next((m) => m.type === 'nudged');
  assert.strictEqual(n2.count, 2);
  const st = await a.next((m) => m.type === 'state' && m.room.turnInfo && m.room.turnInfo.nudges === 2);
  assert.strictEqual(st.room.turnInfo.nudgeLimit, 2);

  // No response -> the computer takes over Bob's seat and plays his turn.
  const auto = await b.next((m) => m.type === 'autoplay', 6000);
  assert.strictEqual(auto.on, true);
  const s2 = await a.next((m) => m.type === 'state' && m.room.members.find((x) => x.id === jb.playerId).autoplay && m.game.currentPlayerId !== jb.playerId, 6000);
  assert.ok(s2.game.log.some((l) => /didn't respond, so a computer player/.test(l)));

  // While autoplay is on, Bob's own moves are refused until he takes back control.
  room.game.turn = room.game.players.findIndex((p) => p.id === jb.playerId);
  b.send({ type: 'move', source: { type: 'hand', index: 0 }, target: { type: 'discard', index: 0 } });
  assert.match((await b.next((m) => m.type === 'error')).error, /Take back control/);
  b.send({ type: 'resume' });
  const back = await b.next((m) => m.type === 'autoplay' && m.on === false);
  assert.strictEqual(back.on, false);
  assert.strictEqual(room.members.find((x) => x.id === jb.playerId).autoplay, false);
  a.ws.close(); b.ws.close();
});

test('offline on your turn: computer takes over, and reconnecting hands control back', async () => {
  const port = server.address().port;
  const { a, b, ja, jb, room } = await twoPlayerGame(port);
  room.turnIdleSince = Date.now(); room.turnPlayer = jb.playerId;
  b.ws.close();
  await a.next((m) => m.type === 'state' && m.room.members.some((x) => x.id === jb.playerId && !x.connected));
  const st = await a.next((m) => m.type === 'state' && m.room.members.find((x) => x.id === jb.playerId).autoplay, 6000);
  assert.ok(st.game.log.some((l) => /went offline/.test(l)));
  // Bob comes back with his seat token -> control returns to him
  const b2 = client(port);
  await b2.open();
  b2.send({ type: 'join', code: ja.code, name: 'Bob', token: jb.token });
  await b2.next((m) => m.type === 'joined');
  const s3 = await a.next((m) => m.type === 'state' && m.room.members.find((x) => x.id === jb.playerId && x.connected && !x.autoplay));
  assert.ok(s3);
  a.ws.close(); b2.ws.close();
});

test('solo game: an idle player is never taken over (no one is waiting)', async () => {
  const port = server.address().port;
  const s = client(port);
  await s.open();
  s.send({ type: 'createSolo', name: 'Solo', bots: 1, level: 'easy' });
  const j = await s.next((m) => m.type === 'joined');
  const room = rooms.get(j.code);
  await s.next((m) => m.type === 'state' && m.game && m.game.currentPlayerId === j.playerId, 8000);
  room.nudges = 5; room.lastNudgeAt = 0; room.turnIdleSince = 0;
  await sleep(2300);
  assert.strictEqual(room.members.find((m) => m.id === j.playerId).autoplay, undefined);
  s.ws.close();
});
