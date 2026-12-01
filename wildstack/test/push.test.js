'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-push-'));
process.env.PUSH_SUBJECT = 'mailto:test@example.com';
process.env.TURN_PUSH_DELAY_MS = '30';
process.env.BOT_DELAY = '5000'; // keep the computer player from moving during the test
process.env.BOT_FIRST_DELAY = '5000';

const WebSocket = require('ws');
const { server, wss, rooms, store, push } = require('../server/index');
const { createPush } = require('../server/push');

const SUB = (n) => ({ endpoint: `https://push.example.com/send/${n}`, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });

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
    next(pred, ms = 6000) {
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

test('push module: subscriptions, choices, expired devices removed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-push-unit-'));
  const { Store } = require('../server/store');
  const s = new Store(dir);
  const u = s.register('nia', 'secret123');
  const sent = [];
  let fail = null;
  const p = createPush(s, { send: async (sub, body, o) => { if (fail && sub.endpoint.endsWith(fail.n)) throw fail.e; sent.push({ sub, body: JSON.parse(body), o }); } });
  const user = s.getUser(u.id);
  assert.throws(() => p.subscribe(user, { endpoint: 'http://insecure', keys: {} }), /doesn't look right/);
  p.subscribe(user, SUB(1)); p.subscribe(user, SUB(2)); p.subscribe(user, SUB(1));
  assert.strictEqual(user.pushSubs.length, 2, 'the same device only once');
  assert.match(p.publicKey(), /^[A-Za-z0-9_-]{80,}$/);
  assert.ok(fs.existsSync(path.join(dir, 'vapid.json')), 'keys are saved and reused');
  assert.deepStrictEqual(p.prefs(user), { invites: true, friends: true, turn: true, friendGames: false });
  assert.strictEqual(await p.notify(u.id, 'friendGames', { title: 'x' }), 0, 'off by default');
  assert.strictEqual(await p.notify(u.id, 'turn', { title: "It's your turn", url: '/join/ABCDE', tag: 'turn-ABCDE' }), 2);
  assert.strictEqual(sent[0].body.title, "It's your turn");
  assert.strictEqual(sent[0].o.vapidDetails.subject, 'mailto:test@example.com');
  // A device that has gone away (410) is forgotten.
  fail = { n: '2', e: Object.assign(new Error('gone'), { statusCode: 410 }) };
  assert.strictEqual(await p.notify(u.id, 'turn', { title: 'again' }), 1);
  assert.deepStrictEqual(user.pushSubs.map((x) => x.endpoint), [SUB(1).endpoint]);
  // Choices.
  s.updateProfile(u.id, { pushPrefs: { turn: false, bogus: true } });
  assert.deepStrictEqual(s.getUser(u.id).pushPrefs, { turn: false });
  assert.strictEqual(await p.notify(u.id, 'turn', { title: 'nope' }), 0);
  s.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('notifications in the game: offline invites, your turn while away, friend requests', async () => {
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const sent = [];
  push.setSender(async (sub, body) => { sent.push({ to: sub.endpoint, ...JSON.parse(body) }); });
  const users = {};
  for (const n of ['oli', 'pip', 'quin']) {
    const u = store.register(n, 'secret123');
    users[n] = { id: u.id, token: store.createSession(u.id) };
  }
  const call = async (p, t, body) => (await fetch(base + p, body
    ? { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { headers: { Authorization: 'Bearer ' + t } })).json();
  assert.match((await (await fetch(base + '/api/push/key')).json()).key, /^[A-Za-z0-9_-]+$/);
  await call('/api/push/subscribe', users.pip.token, { subscription: SUB('pip') });
  await call('/api/push/subscribe', users.quin.token, { subscription: SUB('quin') });
  assert.strictEqual((await call('/api/me', users.pip.token)).profile.pushDevices, 1);
  await call('/api/friends/request', users.oli.token, { username: 'pip' });
  await wait(50);
  assert.ok(sent.some((x) => x.to.endsWith('pip') && /oli sent you a friend request/.test(x.title) && x.url === '/?friends=requests'));
  await call('/api/friends/respond', users.pip.token, { userId: users.oli.id, accept: true });

  // Oli invites Pip, who is offline: a notification instead of "isn't online".
  const o = client(port);
  await o.open();
  o.send({ type: 'auth', session: users.oli.token });
  await o.next((m) => m.type === 'auth' && m.ok);
  o.send({ type: 'create', name: 'Oli' });
  const jo = await o.next((m) => m.type === 'joined');
  sent.length = 0;
  o.send({ type: 'inviteUser', userId: users.pip.id });
  assert.strictEqual((await o.next((m) => m.type === 'inviteSent')).viaPush, true);
  assert.ok(sent.some((x) => x.to.endsWith('pip') && /oli invited you to play/.test(x.title) && x.url === '/join/' + jo.code));

  // Pip joins; while the game is on Pip's screen there's no "your turn" notification, but when it's hidden there is.
  const p = client(port);
  await p.open();
  p.send({ type: 'auth', session: users.pip.token });
  await p.next((m) => m.type === 'auth' && m.ok);
  p.send({ type: 'join', code: jo.code, name: 'Pip' });
  const jp = await p.next((m) => m.type === 'joined');
  o.send({ type: 'start' });
  await o.next((m) => m.type === 'state' && m.room.status === 'playing');
  const room = rooms.get(jo.code);
  // Make it Oli's turn, then hand the turn to Pip while Pip's app is in the background.
  room.game.turn = room.game.players.findIndex((x) => x.id === jo.playerId);
  room.turnPlayer = jo.playerId;
  const oliSeat = room.game.players.find((x) => x.id === jo.playerId);
  if (!oliSeat.hand.length) oliSeat.hand = [3, 4, 5, 6, 7]; // hands are dealt at the start of each turn
  p.send({ type: 'visibility', hidden: true });
  await wait(30);
  sent.length = 0;
  // Oli ends the turn by discarding: now it's Pip's turn.
  o.send({ type: 'move', source: { type: 'hand', index: 0 }, target: { type: 'discard', index: 0 } });
  await o.next((m) => m.type === 'state' && m.game && m.game.currentPlayerId === jp.playerId);
  await wait(120);
  const turn = sent.find((x) => x.to.endsWith('pip') && /your turn/.test(x.title));
  assert.ok(turn, 'Pip was told it is their turn');
  assert.strictEqual(turn.url, '/join/' + jo.code);
  [o, p].forEach((x) => x.ws.close());
});
