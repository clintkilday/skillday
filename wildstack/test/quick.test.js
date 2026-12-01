'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-quick-'));
process.env.AUTO_START_MS = '400';
process.env.BOT_DELAY = '5000';
process.env.BOT_FIRST_DELAY = '5000';

const WebSocket = require('ws');
const { server, wss, rooms, store } = require('../server/index');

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

test.before(() => new Promise((r) => server.listen(0, r)));
test.after(async () => {
  for (const c of wss.clients) c.terminate();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.flush();
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
});

test('quick match: strangers meet at a public table, which starts by itself', async () => {
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const [a, b, c, d] = [client(port), client(port), client(port), client(port)];
  await Promise.all([a.open(), b.open(), c.open(), d.open()]);
  // A private table is never matched.
  d.send({ type: 'create', name: 'Dot' });
  const jd = await d.next((m) => m.type === 'joined');
  assert.deepStrictEqual(await (await fetch(base + '/api/public-tables')).json(), { tables: 0, waiting: 0, playing: 0 });

  a.send({ type: 'quickMatch', name: 'Ava' });
  const ja = await a.next((m) => m.type === 'joined');
  assert.notStrictEqual(ja.code, jd.code);
  const sa = await a.next((m) => m.type === 'state');
  assert.strictEqual(sa.room.public, true);
  assert.strictEqual(sa.room.autoStartAt, null, 'one person: no countdown');
  assert.deepStrictEqual(await (await fetch(base + '/api/public-tables')).json(), { tables: 1, waiting: 1, playing: 0 });

  b.send({ type: 'quickMatch', name: 'Bo' });
  const jb = await b.next((m) => m.type === 'joined');
  assert.strictEqual(jb.code, ja.code, 'joins the waiting table');
  const sb = await b.next((m) => m.type === 'state' && m.room.autoStartAt);
  assert.ok(sb.room.autoStartAt > Date.now() - 1000, 'two people: countdown starts');
  // Only the host can make it private.
  b.send({ type: 'setPublic', public: false });
  assert.match((await b.next((m) => m.type === 'error')).error, /Only the host/);
  // It starts by itself.
  await a.next((m) => m.type === 'state' && m.room.status === 'playing', 3000);
  assert.strictEqual(rooms.get(ja.code).game.players.length, 2);
  // Someone else looking now gets a new table (games in progress aren't joined).
  c.send({ type: 'quickMatch', name: 'Cy' });
  const jc = await c.next((m) => m.type === 'joined');
  assert.notStrictEqual(jc.code, ja.code);
  // The host can make a table private, which stops it being found and stops the countdown.
  c.send({ type: 'setPublic', public: false });
  const sc = await c.next((m) => m.type === 'state' && m.room.public === false);
  assert.strictEqual(sc.room.autoStartAt, null);
  [a, b, c, d].forEach((x) => x.ws.close());
});
