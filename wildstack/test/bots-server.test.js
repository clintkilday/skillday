'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-bots-'));
process.env.BOT_DELAY = '1';
process.env.BOT_FIRST_DELAY = '1';

const WebSocket = require('ws');
const { server, wss, rooms } = require('../server/index');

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
    next(pred, ms = 10000) {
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

test('solo game: 1 human vs 3 CPUs; bots take their turns and hand play back to the human', async () => {
  const port = server.address().port;
  const a = client(port);
  await a.open();
  a.send({ type: 'createSolo', name: 'Solo', bots: 3, level: 'hard' });
  const j = await a.next((m) => m.type === 'joined');
  const st = await a.next((m) => m.type === 'state' && m.room.status === 'playing');
  assert.strictEqual(st.game.players.length, 4);
  assert.strictEqual(st.room.members.filter((m) => m.isBot).length, 3);
  assert.ok(st.room.members.filter((m) => m.isBot).every((m) => m.level === 'hard' && m.avatar.emoji === '🤖'));

  // Whoever starts, eventually it's the human's turn (bots played theirs).
  const mine = st.game.currentPlayerId === j.playerId
    ? st
    : await a.next((m) => m.type === 'state' && m.game && m.game.currentPlayerId === j.playerId);
  assert.ok(mine.game.hand.length > 0);
  // Human discards; the 3 bots each take a turn and it comes back round.
  a.drain();
  a.send({ type: 'move', source: { type: 'hand', index: 0 }, target: { type: 'discard', index: 0 } });
  await a.next((m) => m.type === 'state' && m.game && m.game.currentPlayerId !== j.playerId);
  const back = await a.next((m) => m.type === 'state' && m.game && m.game.currentPlayerId === j.playerId);
  assert.ok(back.game.log.some((l) => /CPU [\w-]+ (played|discarded)/.test(l)), 'bots played cards');

  // Bot count is clamped to the table size.
  const b = client(port);
  await b.open();
  b.send({ type: 'createSolo', name: 'Many', bots: 99, level: 'nope' });
  const sb = await b.next((m) => m.type === 'state' && m.room.status === 'playing');
  assert.strictEqual(sb.game.players.length, 6);
  assert.ok(sb.room.members.filter((m) => m.isBot).every((m) => m.level === 'normal'));

  a.ws.close();
  b.ws.close();
});

test('multiplayer lobby: host adds/removes/re-levels CPUs; others cannot; humans + CPUs play together', async () => {
  const port = server.address().port;
  const h = client(port);
  const g = client(port);
  await Promise.all([h.open(), g.open()]);
  h.send({ type: 'create', name: 'Host' });
  const jh = await h.next((m) => m.type === 'joined');
  g.send({ type: 'join', code: jh.code, name: 'Guest' });
  await g.next((m) => m.type === 'joined');

  g.send({ type: 'addBot', level: 'easy' });
  assert.match((await g.next((m) => m.type === 'error')).error, /host/i);

  h.send({ type: 'addBot', level: 'easy' });
  h.send({ type: 'addBot', level: 'hard' });
  const s1 = await g.next((m) => m.type === 'state' && m.room.members.length === 4);
  const bots = s1.room.members.filter((m) => m.isBot);
  assert.deepStrictEqual(bots.map((b) => b.level), ['easy', 'hard']);
  assert.notStrictEqual(bots[0].name, bots[1].name);

  h.send({ type: 'botLevel', id: bots[0].id, level: 'normal' });
  await g.next((m) => m.type === 'state' && m.room.members.find((x) => x.id === bots[0].id)?.level === 'normal');
  h.send({ type: 'removeBot', id: bots[1].id });
  await g.next((m) => m.type === 'state' && m.room.members.length === 3);

  h.send({ type: 'start' });
  const st = await h.next((m) => m.type === 'state' && m.room.status === 'playing');
  assert.strictEqual(st.game.players.length, 3);

  // Bots can't be added mid-round.
  h.send({ type: 'addBot' });
  assert.match((await h.next((m) => m.type === 'error')).error, /between rounds/);

  // Force the round to end: bots auto-opt in to the next round, humans still decide.
  const room = rooms.get(jh.code);
  const cur = room.game.players[room.game.turn];
  if (room.members.find((m) => m.id === cur.id).isBot) {
    // wait for a human turn
    await h.next((m) => m.type === 'state' && m.game && !room.members.find((x) => x.id === m.game.currentPlayerId).isBot);
  }
  const human = room.game.players[room.game.turn];
  human.stock = ['W'];
  const who = human.id === jh.playerId ? h : g;
  const idx = room.game.build.findIndex((p) => p.length < 12);
  who.send({ type: 'move', source: { type: 'stock' }, target: { type: 'build', index: idx } });
  const fin = await h.next((m) => m.type === 'state' && m.room.status === 'finished');
  const botId = fin.room.members.find((m) => m.isBot).id;
  assert.strictEqual(fin.room.rematch[botId], true, 'bots opt in automatically');
  h.send({ type: 'rematch', join: true });
  g.send({ type: 'rematch', join: true });
  const r2 = await h.next((m) => m.type === 'state' && m.room.status === 'playing' && m.room.round === 2);
  assert.strictEqual(r2.game.players.length, 3);

  // When all humans leave, the room (and its bots) is removed.
  h.send({ type: 'leave' });
  await h.next((m) => m.type === 'left');
  g.send({ type: 'leave' });
  await g.next((m) => m.type === 'left');
  assert.ok(!rooms.has(jh.code));
  h.ws.close();
  g.ws.close();
});

test('tutorial: scripted deal, human starts, coach flag only for the first round', async () => {
  const port = server.address().port;
  const t = client(port);
  await t.open();
  t.send({ type: 'createTutorial', name: 'Learner' });
  const j = await t.next((m) => m.type === 'joined');
  const st = await t.next((m) => m.type === 'state' && m.room.status === 'playing');
  assert.strictEqual(st.room.tutorial, true);
  assert.strictEqual(st.game.currentPlayerId, j.playerId);
  assert.deepStrictEqual(st.game.hand, [2, 3, 'W', 9, 6]);
  const me = st.game.players.find((p) => p.id === j.playerId);
  assert.strictEqual(me.stockTop, 1);
  assert.strictEqual(st.room.members.find((m) => m.isBot).level, 'easy');

  // Follow the script: 1 (stock), 2, 3, W, 5 (stock), 6, discard 9.
  const play = async (source, expectCount) => {
    t.send({ type: 'move', source, target: { type: 'build', index: 0 } });
    return t.next((m) => m.type === 'state' && m.game && m.game.build[0].count === expectCount);
  };
  await play({ type: 'stock' }, 1);
  await play({ type: 'hand', index: 0 }, 2); // 2
  await play({ type: 'hand', index: 0 }, 3); // 3
  await play({ type: 'hand', index: 0 }, 4); // W
  const s5 = await play({ type: 'stock' }, 5);
  assert.deepStrictEqual(s5.game.hand, [9, 6]);
  await play({ type: 'hand', index: 1 }, 6); // 6
  t.send({ type: 'move', source: { type: 'hand', index: 0 }, target: { type: 'discard', index: 0 } });
  const back = await t.next((m) => m.type === 'state' && m.game && m.game.currentPlayerId === j.playerId && m.game.hand.length === 5);
  assert.ok(back.game.log.some((l) => l.startsWith('CPU')), 'the computer took its turn');

  // Finish the round -> tutorial flag clears for later rounds.
  const room = rooms.get(j.code);
  room.game.players.find((p) => p.id === j.playerId).stock = ['W'];
  t.send({ type: 'move', source: { type: 'stock' }, target: { type: 'build', index: 1 } });
  const fin = await t.next((m) => m.type === 'state' && m.room.status === 'finished');
  assert.strictEqual(fin.room.tutorial, false);
  t.ws.close();
});
