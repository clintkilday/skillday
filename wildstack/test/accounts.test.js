'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Use a throwaway data directory for this test process.
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-test-'));
process.env.DATA_DIR = DATA_DIR;

const WebSocket = require('ws');
const { Store } = require('../server/store');
const { cleanAvatar } = require('../server/accounts');
const { server, wss, rooms, store } = require('../server/index');

test.after(() => {
  store.flush(); // write any pending save before removing the folder
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('store: register, login, wrong password, duplicate, validation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-store-'));
  const s = new Store(dir);
  const u = s.register('Alice_1', 'secret123');
  assert.notStrictEqual(u.passHash, 'secret123');
  assert.ok(!JSON.stringify(u).includes('secret123'));
  assert.strictEqual(s.login('alice_1', 'secret123').id, u.id, 'usernames are case-insensitive');
  assert.throws(() => s.login('Alice_1', 'nope'), /Wrong username or password/);
  assert.throws(() => s.login('nobody', 'secret123'), /Wrong username or password/);
  assert.throws(() => s.register('ALICE_1', 'another1'), /taken/);
  assert.throws(() => s.register('a', 'secret123'), /3–20/);
  assert.throws(() => s.register('bad name', 'secret123'), /3–20/);
  assert.throws(() => s.register('bob', '123'), /at least 6/);

  const tok = s.createSession(u.id);
  assert.strictEqual(s.userForSession(tok).id, u.id);
  assert.ok(!JSON.stringify(s.data.sessions).includes(tok), 'session tokens are stored hashed');
  s.deleteSession(tok);
  assert.strictEqual(s.userForSession(tok), null);

  s.recordGame(u.id, { won: true, cardsPlayed: 10, stockPlayed: 4 });
  s.recordGame(u.id, { won: true, cardsPlayed: 5, stockPlayed: 1 });
  s.recordGame(u.id, { won: false, cardsPlayed: 2, stockPlayed: 0 });
  assert.deepStrictEqual(
    { ...s.getUser(u.id).stats, lastPlayed: null },
    { gamesPlayed: 3, wins: 2, cardsPlayed: 17, stockPlayed: 5, currentStreak: 0, bestStreak: 2, lastPlayed: null },
  );

  // Persists to disk and reloads
  s.flush();
  const s2 = new Store(dir);
  assert.strictEqual(s2.login('Alice_1', 'secret123').stats.wins, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('avatar validation: free items for everyone, others only when unlocked', () => {
  assert.deepStrictEqual(cleanAvatar({ type: 'emoji', emoji: '🦊', bg: '#FF8FD1' }), { type: 'emoji', emoji: '🦊', bg: '#ff8fd1' });
  assert.strictEqual(cleanAvatar({ type: 'emoji', emoji: '<img>', bg: '#ff0000' }), null);
  assert.strictEqual(cleanAvatar({ type: 'emoji', emoji: '🍞', bg: '#ffd93d' }).emoji, '🍞', 'bread is a free avatar');
  for (const e of ['art:catloaf', 'art:muffin', '🐰', '🧟', '🚗', '💲']) assert.ok(cleanAvatar({ type: 'emoji', emoji: e, bg: '#ffd93d' }), e);
  assert.strictEqual(cleanAvatar({ type: 'emoji', emoji: 'art:../../etc', bg: '#ffd93d' }), null, 'unknown art rejected');
  assert.strictEqual(cleanAvatar({ type: 'image', url: 'http://evil' }), null, 'photos only via upload');
  assert.strictEqual(cleanAvatar({ type: 'emoji', emoji: '🦊', bg: 'red;x' }).bg, '#4d96ff');
  // shop items
  assert.strictEqual(cleanAvatar({ type: 'emoji', emoji: '🧙', bg: '#4d96ff' }), null, 'wizard needs unlocking');
  assert.ok(cleanAvatar({ type: 'emoji', emoji: '🧙', bg: '#4d96ff' }, ['emoji-wizard']));
  assert.strictEqual(cleanAvatar({ type: 'emoji', emoji: '🦊', bg: 'galaxy' }).bg, '#4d96ff', 'galaxy bg needs unlocking');
  assert.strictEqual(cleanAvatar({ type: 'emoji', emoji: '🦊', bg: 'galaxy' }, ['bg-galaxy']).bg, 'galaxy');
  assert.strictEqual(cleanAvatar({ type: 'emoji', emoji: '🦊', bg: '#4d96ff', frame: 'gold' }).frame, undefined);
  assert.strictEqual(cleanAvatar({ type: 'emoji', emoji: '🦊', bg: '#4d96ff', frame: 'gold' }, ['frame-gold']).frame, 'gold');
});

test('XP rules and levels', () => {
  const { xpFor, XP, levelFor, xpForLevel } = require('../server/shop');
  const human = { isBot: false };
  assert.strictEqual(xpFor({ place: 1, opponents: [human] }), XP.finish + 120);
  assert.strictEqual(xpFor({ place: null, opponents: [human] }), XP.finish);
  assert.strictEqual(xpFor({ place: 1, opponents: [{ isBot: true, level: 'easy' }] }), XP.finish + 45);
  assert.strictEqual(xpFor({ place: 1, opponents: [{ isBot: true, level: 'easy' }, { isBot: true, level: 'hard' }] }), XP.finish + 120);
  assert.strictEqual(xpFor({ place: 2, opponents: [human, human] }), XP.finish + 48);
  assert.deepStrictEqual([0, 59, 60, 149, 150, 420, 3570].map(levelFor), [1, 1, 2, 2, 3, 5, 15]);
  for (let l = 2; l < 40; l++) assert.ok(xpForLevel(l) > xpForLevel(l - 1));
});

test('store: items unlock by level; old purchases and points carry over', () => {
  const shop = require('../server/shop');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-shop-'));
  const s = new Store(dir);
  const u = s.register('player', 'secret123');
  assert.deepStrictEqual(shop.ownedIds(s.getUser(u.id)), [], 'new players start at level 1 with only free items');
  s.recordGame(u.id, { won: true, xp: 100 });
  const owned = shop.ownedIds(s.getUser(u.id));
  assert.ok(owned.includes('deck-cat') && owned.includes('emoji-wizard'), 'level 2 unlocks');
  assert.ok(!owned.includes('deck-animal'), 'level 4 item still locked');
  assert.strictEqual(shop.progress(s.getUser(u.id)).level, 2);
  // An account from the old points shop: points + what they spent becomes XP, and purchases are kept.
  const old = { points: 150, owned: ['deck-galaxy'] };
  assert.strictEqual(shop.xpOf(old), 550);
  assert.ok(shop.ownedIds(old).includes('deck-galaxy'), 'bought items stay unlocked');
  assert.ok(shop.ownedIds(old).includes('table-velvet'), 'level 4 unlocks from converted XP');
  assert.strictEqual(s.completeTutorial(u.id), true);
  assert.strictEqual(s.completeTutorial(u.id), false, 'tutorial bonus only once');
  s.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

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
    next(pred) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
  };
}

// A tiny valid JPEG (1x1 pixel)
const JPEG_1PX =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

test('HTTP API + WebSocket: sign up, profile, photo, avatar at the table, stats saved', async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const post = async (p, body, token) => {
    const res = await fetch(base + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    // register + bad attempts
    const r1 = await post('/api/register', { username: 'casey', password: 'hunter22' });
    assert.strictEqual(r1.status, 200);
    assert.ok(r1.body.token);
    assert.strictEqual(r1.body.profile.username, 'casey');
    assert.ok(!('passHash' in r1.body.profile) && !('salt' in r1.body.profile));
    assert.strictEqual((await post('/api/register', { username: 'casey', password: 'hunter22' })).status, 400);
    assert.strictEqual((await post('/api/login', { username: 'casey', password: 'wrong!!' })).status, 400);
    const { body: login } = await post('/api/login', { username: 'Casey', password: 'hunter22' });
    const token = login.token;

    // auth required
    assert.strictEqual((await fetch(base + '/api/me')).status, 401);
    const me = await (await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + token } })).json();
    assert.strictEqual(me.profile.username, 'casey');

    // profile update
    const up = await post('/api/profile', { displayName: '  Casey  Jones ', avatar: { type: 'emoji', emoji: '🐼', bg: '#6bcb77' } }, token);
    assert.strictEqual(up.body.profile.displayName, 'Casey Jones');
    assert.deepStrictEqual(up.body.profile.avatar, { type: 'emoji', emoji: '🐼', bg: '#6bcb77' });
    assert.strictEqual((await post('/api/profile', { avatar: { type: 'image', url: 'x' } }, token)).status, 400);

    // photo upload: rejects non-JPEG, accepts JPEG, served with image/jpeg
    assert.strictEqual((await post('/api/avatar', { image: 'data:image/png;base64,iVBORw0KGgo=' }, token)).status, 400);
    assert.strictEqual((await post('/api/avatar', { image: 'data:image/jpeg;base64,' + Buffer.from('notjpeg').toString('base64') }, token)).status, 400);
    const ph = await post('/api/avatar', { image: 'data:image/jpeg;base64,' + JPEG_1PX }, token);
    assert.strictEqual(ph.status, 200);
    assert.match(ph.body.profile.avatar.url, /^\/avatars\/[0-9a-f-]{36}\.jpg\?v=1$/);
    const img = await fetch(base + ph.body.profile.avatar.url);
    assert.strictEqual(img.headers.get('content-type'), 'image/jpeg');
    assert.strictEqual(img.headers.get('x-content-type-options'), 'nosniff');

    // At the table: signed-in player shows their saved photo; guest shows their built avatar.
    const a = client(port);
    const g = client(port);
    await Promise.all([a.open(), g.open()]);
    a.send({ type: 'auth', session: token });
    const au = await a.next((m) => m.type === 'auth');
    assert.strictEqual(au.ok, true);
    a.send({ type: 'create', name: 'Casey Jones', avatar: { type: 'emoji', emoji: '🤖', bg: '#000000' } });
    const ja = await a.next((m) => m.type === 'joined');
    g.send({ type: 'join', code: ja.code, name: 'Guest', avatar: { type: 'emoji', emoji: '🦊', bg: '#ff9f43' } });
    await g.next((m) => m.type === 'joined');
    const lobby = await a.next((m) => m.type === 'state' && m.room.members.length === 2);
    const [ma, mg] = lobby.room.members;
    assert.strictEqual(ma.avatar.type, 'image');
    assert.strictEqual(ma.registered, true);
    assert.deepStrictEqual(mg.avatar, { type: 'emoji', emoji: '🦊', bg: '#ff9f43' });
    assert.strictEqual(mg.registered, false);

    // guest changes avatar live; profile change via API is pushed to the table too
    g.send({ type: 'avatar', avatar: { type: 'emoji', emoji: '🐸', bg: '#6bcb77' } });
    await a.next((m) => m.type === 'state' && m.room.members[1]?.avatar.emoji === '🐸');
    await post('/api/profile', { avatar: { type: 'emoji', emoji: '👑', bg: '#ffd93d' } }, token);
    await g.next((m) => m.type === 'state' && m.room.members[0]?.avatar.emoji === '👑');
    assert.ok(!fs.existsSync(store.avatarPath(ma.id)), 'photo removed when switching back to emoji');

    // Play a round to the end -> stats recorded for the signed-in player only
    a.send({ type: 'start' });
    await a.next((m) => m.type === 'state' && m.room.status === 'playing');
    const room = rooms.get(ja.code);
    const caseyId = ja.playerId;
    const casey = room.game.players.find((p) => p.id === caseyId);
    room.game.turn = room.game.players.indexOf(casey);
    casey.hand = [];
    casey.stock = [5, 'W'];
    a.send({ type: 'move', source: { type: 'stock' }, target: { type: 'build', index: 0 } }); // W as 1
    await a.next((m) => m.type === 'state' && m.game && m.game.build[0].count === 1);
    // casey's hand emptied -> refilled; force the stock 5 to be unplayable and just finish with a wild
    casey.stock = ['W'];
    a.send({ type: 'move', source: { type: 'stock' }, target: { type: 'build', index: 1 } });
    await a.next((m) => m.type === 'state' && m.room.status === 'finished');
    const reward = await a.next((m) => m.type === 'reward');
    assert.strictEqual(reward.baseXp, require('../server/shop').XP.finish + require('../server/shop').XP.win.human, 'won against a human: finish + win XP');
    assert.ok(reward.bonuses.some((b) => /First win of the day/.test(b.label) && b.xp === require('../server/shop').XP.win.human), 'first win of the day doubles the win XP');
    assert.ok(reward.achievements.some((a) => a.id === 'first_win') && reward.achievements.some((a) => a.id === 'people'), 'achievements earned');
    assert.strictEqual(reward.profile.xp, reward.xp, 'all of it is saved');
    assert.ok(reward.profile.progress.daily.firstWinDone);
    assert.ok(reward.levelUp >= 2, 'levelled up');
    assert.ok(reward.unlocked.some((u) => u.id === 'deck-cat'), 'told what was unlocked');
    assert.ok(reward.profile.owned.includes('deck-cat'));
    const stats = store.findByUsername('casey').stats;
    assert.strictEqual(stats.gamesPlayed, 1);
    assert.strictEqual(stats.wins, 1);
    assert.strictEqual(stats.stockPlayed, 2);
    assert.strictEqual(stats.cardsPlayed, 2);

    // Unlocks: catalog is public; items unlock by level; buying is gone.
    const cat = await (await fetch(base + '/api/shop')).json();
    assert.strictEqual(cat.items.find((i) => i.id === 'frame-gold').level, 5);
    assert.strictEqual((await post('/api/buy', { itemId: 'frame-gold' }, token)).status, 410, 'no more buying');
    assert.strictEqual((await post('/api/profile', { frame: 'gold' }, token)).status, 400, 'gold ring needs level 5');
    store.findByUsername('casey').xp = 700; // level 5
    const framed = await post('/api/profile', { frame: 'gold' }, token);
    assert.strictEqual(framed.body.profile.avatar.frame, 'gold');
    assert.strictEqual((await post('/api/profile', { frame: 'flame' }, token)).status, 400);
    await g.next((m) => m.type === 'state' && m.room.members[0]?.avatar.frame === 'gold');

    // Chat: everyone at the table sees it; text is trimmed and length-limited.
    a.send({ type: 'chat', text: '   hello    table  ' });
    const c1 = await g.next((m) => m.type === 'chat');
    assert.strictEqual(c1.message.text, 'hello table');
    assert.strictEqual(c1.message.name, 'casey', 'signed-in players are shown by their username');
    // Guests can read the chat but not send to it.
    g.send({ type: 'chat', text: 'hi from a guest' });
    assert.match((await g.next((m) => m.type === 'error')).error, /Sign in to chat/);
    a.send({ type: 'chat', text: 'x'.repeat(500) });
    assert.strictEqual((await g.next((m) => m.type === 'chat')).message.text.length, 200);
    for (let i = 0; i < 6; i++) a.send({ type: 'chat', text: 'spam ' + i });
    assert.match((await a.next((m) => m.type === 'error')).error, /Slow down/);

    // Signed-in players can't type a name: they choose username or first name in their profile.
    a.send({ type: 'rename', name: 'CJ' });
    assert.ok(await a.next((m) => m.type === 'error' && /username or first name/.test(m.error)));
    assert.strictEqual((await post('/api/profile', { firstName: 'Bad<Name>' }, token)).status, 400, 'first names are validated');
    const fn = await post('/api/profile', { firstName: '  Cassie ', showName: 'first' }, token);
    assert.strictEqual(fn.body.profile.firstName, 'Cassie');
    assert.strictEqual(fn.body.profile.showName, 'first');
    // A guest is at the table, so everyone still sees the username...
    await g.next((m) => m.type === 'state');
    assert.strictEqual(rooms.get(ja.code).members[0].name, 'casey', 'guests only ever see usernames');
    // ...until the guest signs in too.
    g.send({ type: 'auth', session: store.createSession(store.register('guest2', 'password2').id) });
    await g.next((m) => m.type === 'state' && m.room.members[0].name === 'Cassie' && m.room.members[1].name === 'guest2');
    // Switching back to username, or removing the first name, shows the username again.
    await post('/api/profile', { showName: 'username' }, token);
    await g.next((m) => m.type === 'state' && m.room.members[0].name === 'casey');
    const ov = store.findByUsername('casey');
    assert.strictEqual(ov.firstName, 'Cassie');

    // Logout invalidates the token
    assert.strictEqual((await post('/api/logout', {}, token)).status, 200);
    assert.strictEqual((await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + token } })).status, 401);

    // Data survives a "restart" (fresh Store from the same directory)
    store.flush();
    const reloaded = new Store(DATA_DIR);
    assert.strictEqual(reloaded.login('casey', 'hunter22').stats.wins, 1);

    // Rate limiting on repeated failed logins
    let limited = false;
    for (let i = 0; i < 15; i++) {
      if ((await post('/api/login', { username: 'casey', password: 'bad-guess' })).status === 429) limited = true;
    }
    assert.ok(limited, 'login attempts are rate limited');

    [a, g].forEach((c) => c.ws.close());
  } finally {
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('client IP: ignores X-Forwarded-For unless TRUST_PROXY=1, then uses the proxy-added entry', () => {
  const { clientIp } = require('../server/accounts');
  const req = { headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }, socket: { remoteAddress: '172.18.0.2' } };
  delete process.env.TRUST_PROXY;
  assert.strictEqual(clientIp(req), '172.18.0.2');
  process.env.TRUST_PROXY = '1';
  assert.strictEqual(clientIp(req), '203.0.113.9');
  delete process.env.TRUST_PROXY;
});

test('Android/Play support: manifest, asset links, policy pages, account deletion, chat reports', async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const post = async (p, body, token) => {
    const res = await fetch(base + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    // Installable web app
    const man = await fetch(base + '/manifest.webmanifest');
    assert.strictEqual(man.headers.get('content-type'), 'application/manifest+json');
    const mj = await man.json();
    assert.strictEqual(mj.display, 'standalone');
    assert.ok(mj.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
    for (const i of mj.icons) assert.strictEqual((await fetch(base + i.src)).status, 200, i.src);
    assert.ok(mj.screenshots.some((x) => x.form_factor === 'narrow') && mj.screenshots.some((x) => x.form_factor === 'wide'));
    for (const x of mj.screenshots) {
      const r = await fetch(base + x.src);
      assert.strictEqual(r.status, 200, x.src);
      assert.strictEqual(r.headers.get('content-type'), 'image/jpeg');
    }
    for (const sc of mj.shortcuts) assert.match(sc.url, /^\/\?start=(solo|tutorial)$/);
    assert.strictEqual((await fetch(base + '/sw.js')).headers.get('cache-control'), 'no-cache');
    assert.strictEqual((await fetch(base + '/offline.html')).status, 200);
    const ver = await (await fetch(base + '/version.json')).json();
    assert.strictEqual(ver.version, require('../package.json').version);
    assert.strictEqual((await fetch(base + '/fonts/fonts.css')).status, 200);

    // Digital Asset Links: empty until configured, then reflects the env settings
    delete process.env.ANDROID_PACKAGE;
    assert.deepStrictEqual(await (await fetch(base + '/.well-known/assetlinks.json')).json(), []);
    process.env.ANDROID_PACKAGE = 'com.example.wildstack';
    process.env.ANDROID_SHA256 = 'aa:bb:cc, DD:EE:FF';
    const links = await (await fetch(base + '/.well-known/assetlinks.json')).json();
    assert.strictEqual(links[0].target.package_name, 'com.example.wildstack');
    assert.deepStrictEqual(links[0].target.sha256_cert_fingerprints, ['AA:BB:CC', 'DD:EE:FF']);
    assert.deepStrictEqual(links[0].relation, ['delegate_permission/common.handle_all_urls']);
    delete process.env.ANDROID_PACKAGE;
    delete process.env.ANDROID_SHA256;

    // Policy pages fill in the contact email, safely escaped
    process.env.CONTACT_EMAIL = 'help@example.com<script>';
    const priv = await (await fetch(base + '/privacy')).text();
    assert.ok(priv.includes('help@example.com&lt;script&gt;'));
    assert.ok(!priv.includes('{{CONTACT}}') && !priv.includes('<script>'));
    delete process.env.CONTACT_EMAIL;
    const del = await (await fetch(base + '/delete-account')).text();
    assert.match(del, /Delete account/);
    assert.ok(!del.includes('{{CONTACT}}'));

    // Account deletion needs the right password and removes everything
    // (created directly: an earlier test deliberately trips the per-IP sign-up limit)
    const token = store.createSession(store.register('leaver', 'goodbye1').id);
    assert.strictEqual((await post('/api/delete-account', { password: 'wrong' }, token)).status, 400);
    assert.strictEqual((await post('/api/delete-account', { password: 'goodbye1' }, token)).status, 200);
    assert.strictEqual(store.findByUsername('leaver'), null);
    assert.strictEqual((await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + token } })).status, 401);
    assert.throws(() => store.login('leaver', 'goodbye1'), /Wrong username or password/);

    // Reporting a chat message saves it for review
    const a = client(port);
    const b = client(port);
    await Promise.all([a.open(), b.open()]);
    a.send({ type: 'create', name: 'Reporter' });
    const ja = await a.next((m) => m.type === 'joined');
    b.send({ type: 'join', code: ja.code, name: 'Rude' });
    await b.next((m) => m.type === 'joined');
    b.send({ type: 'auth', session: store.createSession(store.register('rude1', 'password1').id) }); // only signed-in players can chat
    await b.next((m) => m.type === 'auth' && m.ok);
    await a.next((m) => m.type === 'state' && m.room.members.some((x) => x.name === 'rude1' && x.registered));
    b.send({ type: 'chat', text: 'something nasty' });
    const msg = await a.next((m) => m.type === 'chat');
    a.send({ type: 'report', messageId: msg.message.id, reason: 'insult' });
    await a.next((m) => m.type === 'reported');
    const reports = fs.readFileSync(path.join(DATA_DIR, 'reports.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const r = reports[reports.length - 1];
    assert.strictEqual(r.text, 'something nasty');
    assert.strictEqual(r.reported.name, 'rude1');
    assert.strictEqual(r.reporter.name, 'Reporter');
    assert.strictEqual(r.reason, 'insult');
    a.send({ type: 'report', messageId: 'nope' });
    assert.match((await a.next((m) => m.type === 'error')).error, /no longer available/);
    [a, b].forEach((c) => c.ws.close());
  } finally {
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('self-hosted app: download page, APK serving and checksum', async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const apk = path.join(DATA_DIR, 'downloads', 'wildstack.apk');
  try {
    // Before an APK is uploaded
    try { fs.unlinkSync(apk); } catch {}
    let page = await (await fetch(base + '/download')).text();
    assert.match(page, /Install from your browser/);
    assert.match(page, /hasn't been uploaded yet/);
    assert.ok(!page.includes('{{APK_BLOCK}}'));
    assert.strictEqual((await fetch(base + '/download/wildstack.apk')).status, 404);
    assert.deepStrictEqual(await (await fetch(base + '/app-info.json')).json(), { apk: false, size: 0 });

    // After uploading
    const bytes = Buffer.from('PK\x03\x04 pretend apk contents');
    fs.writeFileSync(apk, bytes);
    const sha = require('crypto').createHash('sha256').update(bytes).digest('hex');
    page = await (await fetch(base + '/download')).text();
    assert.ok(page.includes('href="/download/wildstack.apk"'));
    assert.ok(page.includes(sha), 'checksum shown');
    const dl = await fetch(base + '/download/wildstack.apk');
    assert.strictEqual(dl.status, 200);
    assert.strictEqual(dl.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.match(dl.headers.get('content-disposition'), /attachment; filename="wildstack.apk"/);
    assert.ok(Buffer.from(await dl.arrayBuffer()).equals(bytes));
    assert.deepStrictEqual(await (await fetch(base + '/app-info.json')).json(), { apk: true, size: bytes.length });
    fs.unlinkSync(apk);
  } finally {
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('leaderboard (public, opt-out) and admin dashboard (admins only)', async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const post = async (p, body, token) => {
    const res = await fetch(base + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const get = async (p, token) => {
    const res = await fetch(base + p, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
    return { status: res.status, body: await res.json() };
  };
  try {
    // three players with different records (created directly; per-IP sign-up limit is tripped earlier)
    const mk = (name, wins, played, streak) => {
      const u = store.register(name, 'secret123');
      u.stats = { ...u.stats, wins, gamesPlayed: played, bestStreak: streak };
      return { u, token: store.createSession(u.id) };
    };
    const ann = mk('lb_ann', 9, 10, 6);
    const bob = mk('lb_bob', 12, 30, 2);
    const cat = mk('lb_cat', 3, 3, 3);
    const newbie = mk('lb_new', 0, 0, 0);

    let lb = (await get('/api/leaderboard')).body;
    const names = lb.players.map((p) => p.name);
    assert.ok(names.indexOf('lb_bob') < names.indexOf('lb_ann'), 'most wins first');
    assert.ok(!names.includes('lb_new'), 'players with no rounds are not listed');
    assert.ok(!('username' in lb.players[0]) && !('points' in lb.players[0]), 'no private fields');
    lb = (await get('/api/leaderboard?sort=winrate')).body;
    assert.ok(!lb.players.some((p) => p.name === 'lb_cat'), 'win rate needs 5+ rounds');
    assert.strictEqual(lb.players.find((p) => p.name === 'lb_ann').rank < lb.players.find((p) => p.name === 'lb_bob').rank, true);
    lb = (await get('/api/leaderboard?sort=streak')).body;
    assert.strictEqual(lb.players[0].name, 'lb_ann');

    // opt out
    const off = await post('/api/profile', { showOnLeaderboard: false }, ann.token);
    assert.strictEqual(off.body.profile.showOnLeaderboard, false);
    assert.ok(!(await get('/api/leaderboard')).body.players.some((p) => p.name === 'lb_ann'));

    // admin: forbidden until listed in ADMIN_USERNAMES
    assert.strictEqual((await get('/api/admin/overview')).status, 401);
    assert.strictEqual((await get('/api/admin/overview', bob.token)).status, 403);
    process.env.ADMIN_USERNAMES = 'LB_BOB, someoneelse';
    assert.strictEqual((await get('/api/me', bob.token)).body.profile.isAdmin, true);
    assert.strictEqual((await get('/api/me', cat.token)).body.profile.isAdmin, false);
    const ov = (await get('/api/admin/overview', bob.token)).body;
    assert.ok(ov.users.some((u) => u.username === 'lb_new' && u.lastSeen));
    assert.ok(ov.users.every((u) => 'firstName' in u), 'admin sees first names');
    assert.ok(ov.users.every((u) => !('passHash' in u) && !('salt' in u)), 'never exposes password hashes');
    assert.ok(ov.online && Array.isArray(ov.online.tables));
    assert.ok(Array.isArray(ov.reports));
    assert.strictEqual(ov.totals.accounts, ov.users.length);
    assert.strictEqual((await post('/api/admin/delete-user', { userId: bob.u.id }, bob.token)).status, 400, 'cannot delete self');
    assert.strictEqual((await post('/api/admin/delete-user', { userId: cat.u.id }, ann.token)).status, 403, 'non-admin cannot delete');
    assert.strictEqual((await post('/api/admin/delete-user', { userId: cat.u.id }, bob.token)).status, 200);
    assert.strictEqual(store.findByUsername('lb_cat'), null);
    assert.strictEqual((await post('/api/admin/clear-reports', {}, bob.token)).status, 200);
    assert.strictEqual((await fetch(base + '/admin')).status, 200);
    delete process.env.ADMIN_USERNAMES;
    assert.strictEqual((await get('/api/admin/overview', bob.token)).status, 403);
  } finally {
    delete process.env.ADMIN_USERNAMES;
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('first names: optional at sign-up, validated, never on the leaderboard', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-first-'));
  const s = new Store(dir);
  const a = s.register('noname', 'secret123');
  assert.strictEqual(a.firstName, '');
  assert.strictEqual(a.showName, 'username');
  const b = s.register('withname', 'secret123', "  Mary-Jane  O'Neil ");
  assert.strictEqual(b.firstName, "Mary-Jane O'Neil");
  assert.strictEqual(s.register('accents', 'secret123', 'Zoë').firstName, 'Zoë');
  assert.throws(() => s.register('badname', 'secret123', '<script>'), /First names/);
  assert.throws(() => s.register('longname', 'secret123', 'x'.repeat(31)), /First names/);
  assert.strictEqual(s.findByUsername('badname'), null, 'nothing saved when the name is rejected');
  s.recordGame(b.id, { won: true });
  assert.strictEqual(s.leaderboard().find((p) => p.id === b.id).name, 'withname', 'leaderboard shows usernames');
  s.updateProfile(b.id, { showName: 'nonsense' });
  assert.strictEqual(s.getUser(b.id).showName, 'username');
  s.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});
