'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-rejoin-'));
process.env.BOT_DELAY = '5';
process.env.BOT_FIRST_DELAY = '5';

const WebSocket = require('ws');
const { server, wss, rooms, store } = require('../server/index');

function client(port) {
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    const w = waiters.findIndex((x) => x.pred(m));
    if (w >= 0) waiters.splice(w, 1)[0].resolve(m);
    else { inbox.push(m); if (inbox.length > 500) inbox.shift(); }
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
  };
}

test.before(() => new Promise((r) => server.listen(0, r)));
test.after(async () => {
  for (const c of wss.clients) c.terminate();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.flush();
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
});

test('spectate a round in progress; leave mid-round keeps your seat (CPU plays); rejoin takes it back', async () => {
  const port = server.address().port;
  const a = client(port); const b = client(port); const c = client(port);
  await Promise.all([a.open(), b.open(), c.open()]);
  a.send({ type: 'create', name: 'Ann' });
  const ja = await a.next((m) => m.type === 'joined');
  b.send({ type: 'join', code: ja.code, name: 'Ben' });
  await b.next((m) => m.type === 'joined');
  a.send({ type: 'start' });
  await a.next((m) => m.type === 'state' && m.room.status === 'playing');
  const room = rooms.get(ja.code);

  // Someone joins mid-round: they watch.
  c.send({ type: 'join', code: ja.code, name: 'Cat' });
  const jc = await c.next((m) => m.type === 'joined');
  const sc = await c.next((m) => m.type === 'state' && m.game);
  assert.ok(!sc.game.players.some((p) => p.id === jc.playerId), 'spectator is not dealt in');
  assert.strictEqual(sc.room.members.length, 3);

  // Ann leaves mid-round: her seat is kept and a computer plays for her.
  a.send({ type: 'leave' });
  const left = await a.next((m) => m.type === 'left');
  assert.strictEqual(left.seatKept, true);
  const ann = room.members.find((m) => m.id === ja.playerId);
  assert.ok(ann && ann.left && ann.autoplay, 'seat kept, computer playing');
  assert.notStrictEqual(room.hostId, ja.playerId, 'host passed on');
  assert.ok(room.game.log.some((l) => /Ann left the table/.test(l)));

  // She comes back with her seat token.
  const a2 = client(port);
  await a2.open();
  a2.send({ type: 'join', code: ja.code, name: 'Ann', token: ja.token });
  const back = await a2.next((m) => m.type === 'joined');
  assert.strictEqual(back.playerId, ja.playerId, 'same seat');
  assert.ok(!ann.left && !ann.autoplay, 'control handed back');
  assert.strictEqual(room.game.players.filter((p) => p.id === ja.playerId).length, 1);

  // Everyone leaves: seats are kept while someone is still here, then the table closes.
  a2.send({ type: 'leave' });
  assert.strictEqual((await a2.next((m) => m.type === 'left')).seatKept, true);
  b.send({ type: 'leave' });
  assert.strictEqual((await b.next((m) => m.type === 'left')).seatKept, true, 'the spectator is still here');
  c.send({ type: 'leave' });
  await c.next((m) => m.type === 'left');
  assert.ok(!rooms.has(ja.code), 'table closed when nobody is left');
  [a, a2, b, c].forEach((x) => x.ws.close());
});

test('a player who left gives up their seat when the next round starts; the spectator plays', async () => {
  const port = server.address().port;
  const a = client(port); const b = client(port); const c = client(port);
  await Promise.all([a.open(), b.open(), c.open()]);
  a.send({ type: 'create', name: 'Ada' });
  const ja = await a.next((m) => m.type === 'joined');
  b.send({ type: 'join', code: ja.code, name: 'Bo' });
  const jb = await b.next((m) => m.type === 'joined');
  a.send({ type: 'start' });
  await b.next((m) => m.type === 'state' && m.room.status === 'playing');
  const room = rooms.get(ja.code);
  c.send({ type: 'join', code: ja.code, name: 'Cy' });
  const jc = await c.next((m) => m.type === 'joined');
  a.send({ type: 'leave' });
  await a.next((m) => m.type === 'left');
  // Finish the round: give Bo a winning stockpile.
  const bo = room.game.players.find((p) => p.id === jb.playerId);
  await b.next((m) => m.type === 'state' && m.game && m.game.currentPlayerId === jb.playerId, 15000);
  bo.stock = ['W'];
  const idx = room.game.build.findIndex((p) => p.length < 12);
  b.send({ type: 'move', source: { type: 'stock' }, target: { type: 'build', index: idx } });
  await b.next((m) => m.type === 'state' && m.room.status === 'finished');
  b.send({ type: 'rematch', join: true });
  c.send({ type: 'rematch', join: true });
  const r2 = await c.next((m) => m.type === 'state' && m.room.status === 'playing' && m.room.round === 2);
  assert.ok(r2.game.players.some((p) => p.id === jc.playerId), 'the spectator is dealt in');
  assert.ok(!room.members.some((m) => m.id === ja.playerId), 'the player who left gave up their seat');
  [a, b, c].forEach((x) => x.ws.close());
});

test('resume after closing the app: the server says whether your seat is still in a live game', async () => {
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const a = client(port); const b = client(port);
  await Promise.all([a.open(), b.open()]);
  a.send({ type: 'create', name: 'Ada' });
  const ja = await a.next((m) => m.type === 'joined');
  b.send({ type: 'join', code: ja.code, name: 'Bo' });
  await b.next((m) => m.type === 'joined');
  a.send({ type: 'start' });
  await a.next((m) => m.type === 'state' && m.room.status === 'playing');
  const room = rooms.get(ja.code);

  // A quick "are you still there?" check.
  a.send({ type: 'ping' });
  await a.next((m) => m.type === 'pong');

  // Ada closes the app mid-round.
  a.ws.close();
  await new Promise((r) => setTimeout(r, 100));
  const st = await (await fetch(`${base}/api/resume?code=${ja.code.toLowerCase()}&token=${ja.token}`)).json();
  assert.strictEqual(st.active, true);
  assert.strictEqual(st.status, 'playing');
  assert.strictEqual(st.inRound, true);
  assert.strictEqual(st.yourTurn, room.game.players[room.game.turn].id === ja.playerId);
  assert.deepStrictEqual(st.others, ['Bo']);
  // Wrong or missing token, or an unknown game: nothing to resume (and nothing about the game is given away).
  assert.deepStrictEqual(await (await fetch(`${base}/api/resume?code=${ja.code}&token=nope`)).json(), { active: false });
  assert.deepStrictEqual(await (await fetch(`${base}/api/resume?code=${ja.code}`)).json(), { active: false });
  assert.deepStrictEqual(await (await fetch(`${base}/api/resume?code=ZZZZZ&token=${ja.token}`)).json(), { active: false });

  // Resuming with the token takes the same seat back.
  const a2 = client(port);
  await a2.open();
  a2.send({ type: 'join', code: ja.code, name: 'Ada', token: ja.token });
  const back = await a2.next((m) => m.type === 'joined');
  assert.strictEqual(back.playerId, ja.playerId);
  assert.strictEqual(room.members.filter((m) => m.name === 'Ada').length, 1);
  [a2, b].forEach((x) => x.ws.close());
});
