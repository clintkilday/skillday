'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-teams-'));
process.env.BOT_DELAY = '60000'; // computer players stay still while we look
process.env.BOT_FIRST_DELAY = '60000';

const WebSocket = require('ws');
const { server, wss, rooms, store, broadcastRoom } = require('../server/index');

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
      const where = new Error().stack.split('\n')[2];
      const i = inbox.findIndex(pred);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timed out at ' + where)), ms);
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

test('teams table: host picks teams, partners sit opposite, both winners get the win', async () => {
  const port = server.address().port;
  const u = store.register('wren', 'secret123');
  const a = client(port);
  await a.open();
  a.send({ type: 'auth', session: store.createSession(u.id) });
  await a.next((m) => m.type === 'auth' && m.ok);
  a.send({ type: 'create', name: 'Wren' });
  const ja = await a.next((m) => m.type === 'joined');
  a.send({ type: 'settings', settings: { teams: true } });
  a.send({ type: 'addBot', level: 'easy' });
  // Teams need exactly 4.
  await a.next((m) => m.type === 'state' && m.room.members.length === 2);
  a.send({ type: 'start' });
  assert.match((await a.next((m) => m.type === 'error')).error, /exactly 4 players/);
  a.send({ type: 'addBot', level: 'easy' });
  a.send({ type: 'addBot', level: 'easy' });
  const lobby = await a.next((m) => m.type === 'state' && m.room.members.length === 4);
  const teams = lobby.room.members.map((m) => m.team);
  assert.deepStrictEqual([...teams].sort(), [0, 0, 1, 1], 'two even teams, assigned automatically');
  // The host moves themselves to the other team: someone swaps back so it stays 2 v 2.
  const myTeam = lobby.room.members.find((m) => m.id === ja.playerId).team;
  a.send({ type: 'setTeam', id: ja.playerId, team: 1 - myTeam });
  const swapped = await a.next((m) => m.type === 'state' && m.room.members.find((x) => x.id === ja.playerId).team === 1 - myTeam);
  assert.deepStrictEqual(swapped.room.members.map((m) => m.team).sort(), [0, 0, 1, 1]);
  const partnerId = swapped.room.members.find((m) => m.id !== ja.playerId && m.team === 1 - myTeam).id;

  a.send({ type: 'start' });
  const st = await a.next((m) => m.type === 'state' && m.room.status === 'playing');
  assert.ok(st.game.teams);
  const seats = st.game.players;
  assert.deepStrictEqual(seats.map((p) => p.team), [0, 1, 0, 1], 'teams alternate around the table');
  const meIdx = seats.findIndex((p) => p.id === ja.playerId);
  assert.strictEqual(seats[(meIdx + 2) % 4].id, partnerId, 'partner sits opposite');

  // Finish it for Wren's team: Wren plays the partner's last stockpile card with both nearly empty.
  const room = rooms.get(ja.code);
  const g = room.game;
  const wren = g.players.find((p) => p.id === ja.playerId);
  const mate = g.players.find((p) => p.id === partnerId);
  g.turn = g.players.indexOf(wren);
  g.build = [[], [], [], []];
  wren.stock = [];
  mate.stock = ['W'];
  if (!wren.hand.length) wren.hand = [5, 6, 7];
  broadcastRoom(room);
  a.send({ type: 'move', source: { type: 'stock', owner: 'partner' }, target: { type: 'build', index: 0 } });
  const done = await a.next((m) => (m.type === 'state' && m.room.status === 'finished') || m.type === 'error');
  assert.ok(!done.error, done.error);
  assert.strictEqual(done.game.winningTeam, wren.team);
  assert.strictEqual(done.room.wins[ja.playerId], 1);
  assert.strictEqual(done.room.wins[partnerId], 1, 'the partner is credited too');
  const reward = await a.next((m) => m.type === 'reward');
  assert.ok(reward.xp >= 30 + 45, 'win XP for the team win');
  assert.strictEqual(store.getUser(u.id).stats.wins, 1);
  a.ws.close();
});
