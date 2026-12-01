'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-async-'));
process.env.ASYNC_TURN_MS = '400'; // a "24 hour" turn lasts 0.4s here
process.env.ASYNC_CHECK_MS = '50';
process.env.ASYNC_REMIND_MS = '0';
process.env.BOT_DELAY = '5';
process.env.BOT_FIRST_DELAY = '5';

const WebSocket = require('ws');
const { server, wss, rooms, store, loadAsyncRooms } = require('../server/index');

function client(port) {
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  const inbox = []; const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    const w = waiters.findIndex((x) => x.pred(m));
    if (w >= 0) waiters.splice(w, 1)[0].resolve(m); else inbox.push(m);
  });
  return {
    ws, open: () => new Promise((r) => ws.on('open', r)), send: (m) => ws.send(JSON.stringify(m)),
    next(pred, ms = 5000) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timed out')), ms);
        waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
      });
    },
  };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test.before(() => new Promise((r) => server.listen(0, r)));
test.after(async () => {
  for (const c of wss.clients) c.terminate();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.flush();
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
});

test('turn-based games: deadlines, a computer covers missed turns, saved to disk, seat follows your account', async () => {
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const users = {};
  for (const n of ['xan', 'yas']) {
    const u = store.register(n, 'secret123');
    users[n] = { id: u.id, token: store.createSession(u.id) };
  }
  const games = async (t) => (await (await fetch(base + '/api/games', { headers: { Authorization: 'Bearer ' + t } })).json()).games;
  const signedIn = async (n) => {
    const c = client(port);
    await c.open();
    c.send({ type: 'auth', session: users[n].token });
    await c.next((m) => m.type === 'auth' && m.ok);
    return c;
  };
  const x = await signedIn('xan');
  x.send({ type: 'createAsync', name: 'Xan', hours: 24 });
  const jx = await x.next((m) => m.type === 'joined');
  const lobby = await x.next((m) => m.type === 'state');
  assert.deepStrictEqual(lobby.room.async.hours, 24);
  // Guests can't join a turn-based game.
  const guest = client(port);
  await guest.open();
  guest.send({ type: 'join', code: jx.code, name: 'Gus' });
  assert.match((await guest.next((m) => m.type === 'error')).error, /Sign in to play turn-based/);
  const y = await signedIn('yas');
  y.send({ type: 'join', code: jx.code, name: 'Yas' });
  const jy = await y.next((m) => m.type === 'joined');
  x.send({ type: 'start' });
  const st = await x.next((m) => m.type === 'state' && m.room.status === 'playing');
  assert.ok(st.room.async.deadline > Date.now(), 'the turn has a deadline');
  // No nudging in turn-based games.
  x.send({ type: 'nudge' });
  assert.match((await x.next((m) => m.type === 'error')).error, /turn-based game/);

  // Both go back to their home screens (seats kept, no takeover).
  x.send({ type: 'away' });
  assert.strictEqual((await x.next((m) => m.type === 'left')).async, true);
  y.send({ type: 'away' });
  await y.next((m) => m.type === 'left');
  const room = rooms.get(jx.code);
  const first = room.game.players[room.game.turn].id;
  const firstName = first === jx.playerId ? 'xan' : 'yas';
  const list = await games(users.xan.token);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].yourTurn, first === jx.playerId);
  assert.strictEqual(list[0].players[0].name, 'yas'); // signed-in players show their username

  // Time runs out: a computer player takes that one turn, then hands the seat back.
  await wait(900);
  assert.match(room.game.log.join('\n'), new RegExp(`${firstName} ran out of time`));
  assert.ok(room.game.turns >= 2, 'play moved on');
  const firstMember = room.members.find((m) => m.id === first);
  assert.ok(!firstMember.dropped);
  assert.ok(!firstMember.autoplayUsed, 'one missed turn still earns XP');

  // Saved to disk: a "restart" brings it back with the cards intact.
  await wait(700);
  const file = path.join(process.env.DATA_DIR, 'turn-games.json');
  assert.ok(fs.existsSync(file));
  const before = JSON.stringify(room.game.players.map((p) => p.stock));
  rooms.delete(jx.code);
  loadAsyncRooms();
  const back = rooms.get(jx.code);
  assert.ok(back && back.async, 'restored');
  assert.strictEqual(JSON.stringify(back.game.players.map((p) => p.stock)), before);

  // Yas comes back on a new device (no seat token): the seat follows the account.
  const y2 = await signedIn('yas');
  y2.send({ type: 'join', code: jx.code, name: 'Yas' });
  assert.strictEqual((await y2.next((m) => m.type === 'joined')).playerId, jy.playerId);
  y2.send({ type: 'away' });
  await y2.next((m) => m.type === 'left');

  // Three missed turns in a row: the computer keeps the seat (and that player earns no XP this round).
  const r2 = rooms.get(jx.code);
  for (const m of r2.members) r2.async.missed[m.id] = 2;
  await wait(1200);
  const droppedOne = r2.members.find((m) => m.dropped);
  assert.ok(droppedOne, 'someone was replaced after 3 misses');
  assert.ok(droppedOne.autoplayUsed);
  [x, y, y2, guest].forEach((c) => c.ws.close());
});
