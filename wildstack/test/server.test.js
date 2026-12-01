'use strict';
// End-to-end: real HTTP + WebSocket server, three clients join via invite code.
const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
// Keep test accounts out of the real data folder.
process.env.DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'wildstack-srv-'));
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
    next(pred) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
    drain() { inbox.length = 0; },
  };
}

test('create, join by code, start, play a turn, reconnect', async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  try {
    const host = client(port);
    await host.open();
    host.send({ type: 'create', name: 'Host' });
    const joined = await host.next((m) => m.type === 'joined');
    assert.match(joined.code, /^[A-Z2-9]{5}$/);

    const p2 = client(port);
    const p3 = client(port);
    await Promise.all([p2.open(), p3.open()]);
    p2.send({ type: 'join', code: joined.code.toLowerCase(), name: 'Two' });
    const j2 = await p2.next((m) => m.type === 'joined');
    p3.send({ type: 'join', code: joined.code, name: 'Three' });
    await p3.next((m) => m.type === 'joined');

    // Bad code
    const bad = client(port);
    await bad.open();
    bad.send({ type: 'join', code: 'ZZZZZ', name: 'x' });
    assert.strictEqual((await bad.next((m) => m.type === 'error')).type, 'error');

    // Non-host can't start
    p2.send({ type: 'start' });
    assert.match((await p2.next((m) => m.type === 'error')).error, /host/i);

    // Non-host can't change setup; host can, and everyone sees it
    p2.send({ type: 'settings', settings: { handSize: 7 } });
    assert.match((await p2.next((m) => m.type === 'error')).error, /host/i);
    host.send({ type: 'settings', settings: { handSize: 7, wilds: 30, stockSize: 15 } });
    const set = await p3.next((m) => m.type === 'state' && m.room.settings.handSize === 7);
    assert.strictEqual(set.room.settings.wilds, 30);
    assert.strictEqual(set.room.settings.stockSize, 15);

    // Rename in the lobby
    p3.send({ type: 'rename', name: 'Real Name' });
    await host.next((m) => m.type === 'state' && m.room.members.some((x) => x.name === 'Real Name'));
    p2.send({ type: 'rename', name: 'real name' });
    assert.match((await p2.next((m) => m.type === 'error')).error, /already/);

    [host, p2, p3].forEach((c) => c.drain());
    host.send({ type: 'start' });
    const st = await host.next((m) => m.type === 'state' && m.game);
    assert.strictEqual(st.game.players.length, 3);
    assert.strictEqual(st.room.status, 'playing');
    assert.strictEqual(st.game.players[0].stockCount, 15);
    assert.strictEqual(st.game.settings.handSize, 7);

    // Rename mid-game shows up in the game state for everyone
    host.send({ type: 'rename', name: 'Hosty McHost' });
    const rn = await p2.next((m) => m.type === 'state' && m.game && m.game.players.some((x) => x.name === 'Hosty McHost'));
    assert.ok(rn.game.log.some((l) => l.includes('is now Hosty McHost')));
    [host, p2, p3].forEach((c) => c.drain());

    // A late joiner watches the round as a spectator (not dealt in), then leaves.
    bad.send({ type: 'join', code: joined.code, name: 'Late' });
    const late = await bad.next((m) => m.type === 'joined');
    const lateState = await bad.next((m) => m.type === 'state' && m.game);
    assert.ok(!lateState.game.players.some((x) => x.id === late.playerId), 'spectating, not playing');
    bad.send({ type: 'leave' });
    assert.strictEqual((await bad.next((m) => m.type === 'left')).seatKept, undefined, 'spectators just leave');
    [host, p2, p3].forEach((c) => c.drain());

    // Current player discards to end their turn
    const clients = { [joined.playerId]: host, [j2.playerId]: p2 };
    const curId = st.game.currentPlayerId;
    let cur = clients[curId];
    if (!cur) {
      // p3 is current; find their id from the members list
      cur = p3;
    }
    [host, p2, p3].forEach((c) => c.drain());
    cur.send({ type: 'move', source: { type: 'hand', index: 0 }, target: { type: 'discard', index: 0 } });
    const after = await host.next((m) => m.type === 'state');
    assert.notStrictEqual(after.game.currentPlayerId, curId);

    // p2 drops and reconnects with its token, keeping its seat
    p2.ws.close();
    await host.next((m) => m.type === 'state' && m.room.members.some((x) => x.id === j2.playerId && !x.connected));
    const p2b = client(port);
    await p2b.open();
    p2b.send({ type: 'join', code: joined.code, name: 'Two', token: j2.token });
    const re = await p2b.next((m) => m.type === 'joined');
    assert.strictEqual(re.playerId, j2.playerId);
    const s2 = await p2b.next((m) => m.type === 'state');
    assert.ok(s2.game.players.some((p) => p.id === j2.playerId), 'reconnected player keeps their seat');

    [host, p3, bad, p2b].forEach((c) => c.ws.close());
  } finally {
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('play another round: opt in, quit, auto-start, host start-now, join between rounds', async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  try {
    const [a, b, c] = [client(port), client(port), client(port)];
    await Promise.all([a.open(), b.open(), c.open()]);
    a.send({ type: 'create', name: 'A' });
    const ja = await a.next((m) => m.type === 'joined');
    b.send({ type: 'join', code: ja.code, name: 'B' });
    const jb = await b.next((m) => m.type === 'joined');
    c.send({ type: 'join', code: ja.code, name: 'C' });
    const jc = await c.next((m) => m.type === 'joined');
    a.send({ type: 'start' });
    await a.next((m) => m.type === 'state' && m.room.status === 'playing');
    const room = rooms.get(ja.code);
    const byId = { [ja.playerId]: a, [jb.playerId]: b, [jc.playerId]: c };

    // Finish round 1: give the current player a 1-card stockpile and play it.
    const finish = async () => {
      const cur = room.game.players[room.game.turn];
      cur.stock = ['W'];
      const idx = room.game.build.findIndex((p) => p.length < 12);
      [a, b, c].forEach((x) => x.drain());
      byId[cur.id].send({ type: 'move', source: { type: 'stock' }, target: { type: 'build', index: idx } });
      await a.next((m) => m.type === 'state' && m.room.status === 'finished');
      return cur.id;
    };
    const w1 = await finish();
    assert.strictEqual(room.wins[w1], 1);
    assert.strictEqual(room.round, 1);

    // Can't opt in while playing; can now. C quits and is removed.
    c.send({ type: 'rematch', join: false });
    assert.strictEqual((await c.next((m) => m.type === 'left')).type, 'left');
    assert.ok(!room.members.some((m) => m.id === jc.playerId));

    // A says yes: round must not start yet (B hasn't answered).
    a.send({ type: 'rematch', join: true });
    await b.next((m) => m.type === 'state' && m.room.rematch[ja.playerId]);
    assert.strictEqual(room.status, 'finished');

    // B says yes -> everyone connected answered -> round 2 auto-starts with A and B.
    b.send({ type: 'rematch', join: true });
    const st2 = await a.next((m) => m.type === 'state' && m.room.status === 'playing');
    assert.strictEqual(st2.room.round, 2);
    assert.strictEqual(st2.game.players.length, 2);
    assert.deepStrictEqual(st2.room.rematch, {});

    // A late joiner can watch mid-round...
    const d = client(port);
    await d.open();
    d.send({ type: 'join', code: ja.code, name: 'D' });
    await d.next((m) => m.type === 'joined');
    d.send({ type: 'leave' });
    await d.next((m) => m.type === 'left');

    // ...but allowed between rounds, and can sit out while the host starts early.
    const w2 = await finish();
    d.send({ type: 'join', code: ja.code, name: 'D' });
    const jd = await d.next((m) => m.type === 'joined');
    const ds = await d.next((m) => m.type === 'state' && m.room.members.some((x) => x.id === jd.playerId));
    assert.strictEqual(ds.room.status, 'finished');
    a.send({ type: 'rematch', join: true });
    b.send({ type: 'rematch', join: true });
    await a.next((m) => m.type === 'state' && m.room.rematch[jb.playerId]);
    assert.strictEqual(room.status, 'finished', 'D has not answered, so no auto-start');

    b.send({ type: 'nextRound' });
    assert.match((await b.next((m) => m.type === 'error')).error, /host/i);
    a.send({ type: 'nextRound' });
    const st3 = await d.next((m) => m.type === 'state' && m.room.status === 'playing' && m.room.round === 3);
    assert.strictEqual(st3.room.round, 3);
    assert.ok(!st3.game.players.some((p) => p.id === jd.playerId), 'D sits this round out');
    assert.strictEqual(room.wins[w2], w2 === w1 ? 2 : 1, 'round 2 win is tallied');

    // A disconnected player who hasn't answered doesn't block the auto-start.
    await finish();
    d.ws.close();
    await a.next((m) => m.type === 'state' && m.room.members.some((x) => x.id === jd.playerId && !x.connected));
    a.send({ type: 'rematch', join: true });
    b.send({ type: 'rematch', join: true });
    const st4 = await a.next((m) => m.type === 'state' && m.room.status === 'playing');
    assert.strictEqual(st4.room.round, 4);

    [a, b].forEach((x) => x.ws.close());
  } finally {
    for (const x of wss.clients) x.terminate();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("what's new: changelog entries newer than the version you last saw", async () => {
  const { whatsNew, cmpVersion } = require('../server/index');
  const version = require('../package.json').version;
  assert.ok(cmpVersion('2.10.0', '2.9.0') > 0 && cmpVersion('2.9.0', '2.10.0') < 0 && cmpVersion('1.2.3', '1.2.3') === 0);
  const latest = whatsNew();
  assert.strictEqual(latest[0].version, version, 'the changelog has an entry for this version');
  assert.ok(latest[0].items.length > 0);
  assert.deepStrictEqual(whatsNew(version), [], 'nothing new if you are up to date');
  // Entries after a given version: whatever the three latest releases are right now.
  const recent = latest.map((e) => e.version);
  const since = whatsNew(recent[2]).map((e) => e.version);
  assert.deepStrictEqual(since, recent.slice(0, 2));
  assert.ok(whatsNew('not-a-version').length <= 3);
  await new Promise((r) => server.listen(0, r));
  try {
    const body = await (await fetch(`http://localhost:${server.address().port}/api/whats-new?since=2.12.0`)).json();
    assert.strictEqual(body.version, version);
    assert.ok(body.entries.every((e) => cmpVersion(e.version, '2.12.0') > 0));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('quick reactions: shared with the table, a fixed set, and spam is dropped', async () => {
  await new Promise((r) => server.listen(0, r));
  try {
    const port = server.address().port;
    const mk = () => {
      const ws = new (require('ws'))(`ws://localhost:${port}/ws`);
      const inbox = [];
      ws.on('message', (raw) => inbox.push(JSON.parse(raw)));
      return { ws, inbox, send: (m) => ws.send(JSON.stringify(m)), open: () => new Promise((r) => ws.on('open', r)) };
    };
    const a = mk(); const b = mk();
    await Promise.all([a.open(), b.open()]);
    a.send({ type: 'create', name: 'Rex' });
    await new Promise((r) => setTimeout(r, 150));
    const code = a.inbox.find((m) => m.type === 'joined').code;
    const aid = a.inbox.find((m) => m.type === 'joined').playerId;
    b.send({ type: 'join', code, name: 'Sol' }); // a guest can react too
    await new Promise((r) => setTimeout(r, 150));
    a.send({ type: 'react', emoji: '🔥' });
    a.send({ type: 'react', emoji: '💩' });
    for (let i = 0; i < 6; i++) a.send({ type: 'react', emoji: '👏' }); // too fast: dropped
    await new Promise((r) => setTimeout(r, 200));
    const got = b.inbox.filter((m) => m.type === 'reaction');
    assert.deepStrictEqual(got.map((m) => [m.from, m.name, m.emoji]), [[aid, 'Rex', '🔥']]);
    assert.ok(a.inbox.some((m) => m.type === 'error' && /Unknown reaction/.test(m.error)));
    a.ws.close(); b.ws.close();
  } finally {
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
