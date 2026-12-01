'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-invite-'));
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

test('recent players: remembered after a round together; invite them back with a pop-up', async () => {
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const users = {};
  for (const n of ['amy', 'bob', 'cal']) {
    const u = store.register(n, 'secret123');
    users[n] = { id: u.id, token: store.createSession(u.id) };
  }
  const get = async (p, t) => (await fetch(base + p, { headers: { Authorization: 'Bearer ' + t } })).json();
  const a = client(port); const b = client(port); const c = client(port);
  await Promise.all([a.open(), b.open(), c.open()]);
  for (const [x, n] of [[a, 'amy'], [b, 'bob'], [c, 'cal']]) {
    x.send({ type: 'auth', session: users[n].token });
    await x.next((m) => m.type === 'auth' && m.ok);
  }
  // Amy and Bob finish a round together.
  a.send({ type: 'create', name: 'Amy' });
  const ja = await a.next((m) => m.type === 'joined');
  b.send({ type: 'join', code: ja.code, name: 'Bob' });
  await b.next((m) => m.type === 'joined');
  a.send({ type: 'start' });
  await a.next((m) => m.type === 'state' && m.room.status === 'playing');
  const room = rooms.get(ja.code);
  const cur = room.game.players[room.game.turn];
  cur.stock = ['W'];
  const who = cur.id === ja.playerId ? a : b;
  who.send({ type: 'move', source: { type: 'stock' }, target: { type: 'build', index: 0 } });
  await a.next((m) => m.type === 'state' && m.room.status === 'finished');
  assert.ok(store.playedWith(users.amy.id, users.bob.id) && store.playedWith(users.bob.id, users.amy.id));
  assert.ok(!store.playedWith(users.amy.id, users.cal.id));

  // Amy sees Bob in her recent players, online.
  const recent = await get('/api/recent', users.amy.token);
  assert.deepStrictEqual(recent.players.map((p) => [p.name, p.online, p.rounds]), [['bob', true, 1]]);
  assert.ok(!('firstName' in recent.players[0]), 'only public details');

  // Amy starts a new table and invites Bob: he gets a pop-up.
  a.send({ type: 'leave' });
  await a.next((m) => m.type === 'left');
  b.send({ type: 'leave' });
  await b.next((m) => m.type === 'left');
  a.send({ type: 'create', name: 'Amy' });
  const ja2 = await a.next((m) => m.type === 'joined');
  a.send({ type: 'inviteUser', userId: users.bob.id });
  const inv = await b.next((m) => m.type === 'gameInvite');
  assert.strictEqual(inv.code, ja2.code);
  assert.strictEqual(inv.from.name, 'amy');
  assert.strictEqual((await a.next((m) => m.type === 'inviteSent')).name, 'bob');

  // Can't invite strangers; respects "no invites"; offline players need the link.
  a.send({ type: 'inviteUser', userId: users.cal.id });
  assert.match((await a.next((m) => m.type === 'error')).error, /friends or people you have played with/);
  store.updateProfile(users.bob.id, { allowInvites: false });
  a.send({ type: 'inviteUser', userId: users.bob.id });
  assert.match((await a.next((m) => m.type === 'error')).error, /isn't taking game invites/);
  store.updateProfile(users.bob.id, { allowInvites: true });
  b.ws.close();
  await new Promise((r) => setTimeout(r, 100));
  a.send({ type: 'inviteUser', userId: users.bob.id });
  assert.match((await a.next((m) => m.type === 'error')).error, /isn't online/);
  assert.strictEqual((await get('/api/recent', users.amy.token)).players[0].online, false);
  [a, c].forEach((x) => x.ws.close());
});

test('friends: request, auto-accept, decline, remove, and inviting a friend you have never played with', async () => {
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const users = {};
  for (const n of ['dee', 'eli', 'fay']) {
    const u = store.register(n, 'secret123');
    users[n] = { id: u.id, token: store.createSession(u.id) };
  }
  const call = async (p, t, body) => {
    const r = await fetch(base + p, body
      ? { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { headers: { Authorization: 'Bearer ' + t } });
    return { status: r.status, ...(await r.json()) };
  };
  const d = client(port); const e = client(port);
  await Promise.all([d.open(), e.open()]);
  for (const [x, n] of [[d, 'dee'], [e, 'eli']]) {
    x.send({ type: 'auth', session: users[n].token });
    await x.next((m) => m.type === 'auth' && m.ok);
  }

  // Dee asks Eli; Eli is told live and sees it waiting.
  const sent = await call('/api/friends/request', users.dee.token, { username: 'ELI' });
  assert.strictEqual(sent.accepted, false);
  assert.match((await e.next((m) => m.type === 'friendUpdate')).text, /dee sent you a friend request/);
  let fe = await call('/api/friends', users.eli.token);
  assert.deepStrictEqual(fe.incoming.map((r) => r.name), ['dee']);
  assert.strictEqual((await call('/api/me', users.eli.token)).profile.friendRequests, 1);
  assert.deepStrictEqual((await call('/api/friends', users.dee.token)).outgoing.map((r) => r.name), ['eli']);
  assert.match((await call('/api/friends/request', users.dee.token, { username: 'eli' })).error, /already sent/);

  // Eli asking back accepts it.
  const back = await call('/api/friends/request', users.eli.token, { username: 'dee' });
  assert.strictEqual(back.accepted, true);
  assert.ok(store.areFriends(users.dee.id, users.eli.id) && store.areFriends(users.eli.id, users.dee.id));
  fe = await call('/api/friends', users.eli.token);
  assert.deepStrictEqual(fe.friends.map((f) => [f.name, f.online]), [['dee', true]]);
  assert.strictEqual(fe.incoming.length, 0);

  // Friends can invite each other without having played together.
  assert.ok(!store.playedWith(users.dee.id, users.eli.id));
  d.send({ type: 'create', name: 'Dee' });
  const jd = await d.next((m) => m.type === 'joined');
  d.send({ type: 'inviteUser', userId: users.eli.id });
  assert.strictEqual((await e.next((m) => m.type === 'gameInvite')).code, jd.code);

  // Fay: declined, then blocked by the setting.
  await call('/api/friends/request', users.fay.token, { username: 'dee' });
  await call('/api/friends/respond', users.dee.token, { userId: users.fay.id, accept: false });
  assert.ok(!store.areFriends(users.dee.id, users.fay.id));
  assert.strictEqual((await call('/api/friends', users.dee.token)).incoming.length, 0);
  await call('/api/profile', users.dee.token, { allowFriendRequests: false });
  assert.match((await call('/api/friends/request', users.fay.token, { username: 'dee' })).error, /isn't taking friend requests/);
  assert.match((await call('/api/friends/request', users.fay.token, { username: 'nobody' })).error, /No player has that username/);

  // Removing works both ways.
  await call('/api/friends/remove', users.eli.token, { userId: users.dee.id });
  assert.ok(!store.areFriends(users.dee.id, users.eli.id) && !store.areFriends(users.eli.id, users.dee.id));
  [d, e].forEach((x) => x.ws.close());
});

test("friends: watch a friend's game in progress (friends only, and only if they allow it)", async () => {
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const users = {};
  for (const n of ['gus', 'hal', 'ivy']) {
    const u = store.register(n, 'secret123');
    users[n] = { id: u.id, token: store.createSession(u.id) };
  }
  const call = async (p, t, body) => {
    const r = await fetch(base + p, body
      ? { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { headers: { Authorization: 'Bearer ' + t } });
    return r.json();
  };
  await call('/api/friends/request', users.gus.token, { username: 'hal' });
  await call('/api/friends/respond', users.hal.token, { userId: users.gus.id, accept: true });
  const g = client(port); const h = client(port);
  await Promise.all([g.open(), h.open()]);
  for (const [x, n] of [[g, 'gus'], [h, 'hal']]) {
    x.send({ type: 'auth', session: users[n].token });
    await x.next((m) => m.type === 'auth' && m.ok);
  }
  // In the lobby there's nothing to watch yet.
  h.send({ type: 'create', name: 'Hal' });
  const jh = await h.next((m) => m.type === 'joined');
  h.send({ type: 'addBot', level: 'easy' });
  await h.next((m) => m.type === 'state' && m.room.members.length === 2);
  assert.strictEqual((await call('/api/friends', users.gus.token)).friends[0].watch, null);
  // Hal starts playing: Gus can watch.
  h.send({ type: 'start' });
  await h.next((m) => m.type === 'state' && m.room.status === 'playing');
  const f = (await call('/api/friends', users.gus.token)).friends[0];
  assert.deepStrictEqual([f.name, f.inGame, f.watch], ['hal', true, jh.code]);
  // Not friends: no game code.
  assert.ok(!(await call('/api/friends', users.ivy.token)).friends.length);
  // Watching joins as a spectator, not a player.
  g.send({ type: 'join', code: f.watch, name: 'Gus' });
  const jg = await g.next((m) => m.type === 'joined');
  const sg = await g.next((m) => m.type === 'state' && m.game);
  assert.ok(!sg.game.players.some((p) => p.id === jg.playerId), 'watching, not dealt in');
  // Hal can turn watching off.
  await call('/api/profile', users.hal.token, { allowSpectate: false });
  assert.strictEqual((await call('/api/friends', users.gus.token)).friends[0].watch, null);
  [g, h].forEach((x) => x.ws.close());
});
