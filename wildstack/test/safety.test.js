'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-safety-'));
process.env.AUTO_START_MS = '60000';

const WebSocket = require('ws');
const { server, wss, store } = require('../server/index');
const { isOffensiveName } = require('../server/names');

function client(port) {
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  const inbox = []; const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    const w = waiters.findIndex((x) => x.pred(m));
    if (w >= 0) waiters.splice(w, 1)[0].resolve(m); else inbox.push(m);
  });
  return {
    ws, inbox, open: () => new Promise((r) => ws.on('open', r)), send: (m) => ws.send(JSON.stringify(m)),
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

test('name filter: catches disguised offensive names without blocking ordinary ones', () => {
  for (const n of ['fuckface', 'F.U.C.K', 'sh1t_lord', 'b1tchhh', 'big_dick', 'Dick 99', 'assHat', 'r4pe', 'KKK_member', 'c u n t']) assert.ok(isOffensiveName(n), n);
  for (const n of ['Scunthorpe', 'Cassandra', 'Dickens', 'Assassin', 'grapes', 'therapist', 'torpedo', 'Hancock', 'Cocktail', 'Hello Kitty', 'Pumpkin', 'Titan', 'Sextant', 'Nigel', 'Mia', 'Sam_22']) assert.ok(!isOffensiveName(n), n);
  assert.throws(() => store.register('sh1thead', 'secret123'), /isn't allowed/);
  assert.throws(() => store.register('decent_name', 'secret123', 'Bitch'), /isn't allowed/);
});

test('table names are checked too (guests included)', async () => {
  const a = client(server.address().port);
  await a.open();
  a.send({ type: 'create', name: 'Fuk_U' });
  assert.match((await a.next((m) => m.type === 'error')).error, /isn't allowed/);
  a.send({ type: 'create', name: 'Polly' });
  await a.next((m) => m.type === 'joined');
  a.send({ type: 'rename', name: 'xXwankerXx' });
  assert.match((await a.next((m) => m.type === 'error')).error, /isn't allowed/);
  a.ws.close();
});

test('blocking: no chat, reactions, invites, friend requests or quick-match tables together', async () => {
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const users = {};
  for (const n of ['uma', 'vic']) {
    const u = store.register(n, 'secret123');
    users[n] = { id: u.id, token: store.createSession(u.id) };
  }
  const call = async (p, t, body) => (await fetch(base + p, body
    ? { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { headers: { Authorization: 'Bearer ' + t } })).json();
  store.notePlayedWith([users.uma.id, users.vic.id]);
  assert.strictEqual((await call('/api/recent', users.uma.token)).players.length, 1);
  await call('/api/friends/request', users.uma.token, { username: 'vic' });
  await call('/api/friends/respond', users.vic.token, { userId: users.uma.id, accept: true });
  assert.ok(store.areFriends(users.uma.id, users.vic.id));

  const u = client(port); const v = client(port);
  await Promise.all([u.open(), v.open()]);
  for (const [x, n] of [[u, 'uma'], [v, 'vic']]) {
    x.send({ type: 'auth', session: users[n].token });
    await x.next((m) => m.type === 'auth' && m.ok);
  }
  u.send({ type: 'create', name: 'Uma' });
  const ju = await u.next((m) => m.type === 'joined');
  v.send({ type: 'join', code: ju.code, name: 'Vic' });
  const jv = await v.next((m) => m.type === 'joined');
  v.send({ type: 'chat', text: 'hi before' });
  await u.next((m) => m.type === 'chat' && m.message.text === 'hi before');

  // Uma blocks Vic from the chat menu.
  u.send({ type: 'block', memberId: jv.playerId });
  assert.strictEqual((await u.next((m) => m.type === 'blocked')).name, 'vic'); // signed-in players show their username
  assert.ok(!store.areFriends(users.uma.id, users.vic.id), 'friendship ends');
  v.send({ type: 'chat', text: 'can you see me' });
  v.send({ type: 'react', emoji: '😂' });
  await wait(200);
  assert.ok(!u.inbox.some((m) => (m.type === 'chat' && m.message.text === 'can you see me') || m.type === 'reaction'), 'nothing from Vic reaches Uma');
  // Uma's chat history (rejoining) leaves Vic's messages out.
  const u2 = client(port);
  await u2.open();
  u2.send({ type: 'auth', session: users.uma.token });
  await u2.next((m) => m.type === 'auth' && m.ok);
  u2.send({ type: 'join', code: ju.code, name: 'Uma', token: ju.token });
  const hist = await u2.next((m) => m.type === 'chatHistory');
  assert.ok(!hist.messages.some((m) => m.from === jv.playerId));
  // Friend requests and invites are refused (without saying why).
  assert.match((await call('/api/friends/request', users.vic.token, { username: 'uma' })).error, /isn't taking friend requests/);
  v.send({ type: 'leave' });
  await v.next((m) => m.type === 'left');
  v.send({ type: 'create', name: 'Vic' });
  await v.next((m) => m.type === 'joined');
  v.send({ type: 'inviteUser', userId: users.uma.id });
  assert.match((await v.next((m) => m.type === 'error')).error, /isn't taking game invites/);
  assert.deepStrictEqual((await call('/api/recent', users.uma.token)).players, []);
  assert.deepStrictEqual((await call('/api/blocked', users.uma.token)).players.map((p) => p.name), ['vic']);
  // Quick match never seats them together.
  v.send({ type: 'leave' });
  await v.next((m) => m.type === 'left');
  u2.send({ type: 'leave' });
  await u2.next((m) => m.type === 'left');
  v.send({ type: 'quickMatch', name: 'Vic' });
  const qv = await v.next((m) => m.type === 'joined');
  u2.send({ type: 'quickMatch', name: 'Uma' });
  const qu = await u2.next((m) => m.type === 'joined');
  assert.notStrictEqual(qu.code, qv.code);
  // Unblocking lets requests through again.
  await call('/api/unblock', users.uma.token, { userId: users.vic.id });
  assert.strictEqual((await call('/api/friends/request', users.vic.token, { username: 'uma' })).accepted, false);
  [u, u2, v].forEach((x) => x.ws.close());
});
