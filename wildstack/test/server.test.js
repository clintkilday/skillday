'use strict';
// End-to-end: real HTTP + WebSocket server, three clients join via invite code.
const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { server, wss } = require('../server/index');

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

    // Late joiner is refused
    bad.send({ type: 'join', code: joined.code, name: 'Late' });
    assert.match((await bad.next((m) => m.type === 'error')).error, /started/);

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
