'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createGifs } = require('../server/gifs');

const fake = (data) => async (url) => {
  fake.last = String(url);
  return { ok: true, json: async () => ({ data }) };
};
const gif = (id, rating = 'g', host = 'media.giphy.com') => ({
  id, rating, title: 'Funny ' + id,
  images: { fixed_width: { url: `https://${host}/media/${id}/200w.gif`, webp: `https://${host}/media/${id}/200w.webp`, width: '200', height: '150' },
    fixed_width_small: { url: `https://${host}/media/${id}/100w.gif`, width: '100', height: '75' } },
});

test('GIFs are off without an API key', async () => {
  const g = createGifs({ apiKey: '' });
  assert.strictEqual(g.enabled, false);
  await assert.rejects(g.search('cat'), /not set up/);
});

test('search: family-friendly rating, only giphy.com images, results remembered for chat', async () => {
  const g = createGifs({ apiKey: 'k', rating: 'nope', fetchImpl: fake([gif('abc123'), gif('rude999', 'r'), gif('evil111', 'g', 'evil.example'), { id: '../x' }]) });
  assert.strictEqual(g.rating, 'g', 'unknown rating falls back to G');
  const r = await g.search('  happy   cat ');
  assert.match(fake.last, /\/search\?/);
  assert.match(fake.last, /rating=g/);
  assert.match(fake.last, /q=happy\+cat/);
  assert.deepStrictEqual(r.map((x) => x.id), ['abc123']);
  assert.strictEqual(r[0].url, 'https://media.giphy.com/media/abc123/200w.webp');
  assert.deepStrictEqual(g.resolve('abc123').url, r[0].url);
  assert.strictEqual(g.resolve('rude999'), null, 'filtered GIFs cannot be sent');
  assert.strictEqual(g.resolve('somethingelse'), null, 'unknown ids cannot be sent');
  await g.search('');
  assert.match(fake.last, /\/trending\?/, 'empty search shows trending');
});

test('chat: GIF messages only for searched GIFs', async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-gifs-'));
  process.env.GIPHY_API_KEY = 'test-key';
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => (String(url).startsWith('https://api.giphy.com/') ? fake([gif('party42')])(url) : realFetch(url, opts));
  const WebSocket = require('ws');
  const { server, wss, store } = require('../server/index');
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  try {
    assert.deepStrictEqual(await (await realFetch(`http://localhost:${port}/api/gifs/config`)).json(), { enabled: true });
    assert.strictEqual((await realFetch(`http://localhost:${port}/api/gifs?q=party`)).status, 401, 'guests cannot search GIFs');
    const session = store.createSession(store.register('giffan', 'password1').id);
    const found = await (await realFetch(`http://localhost:${port}/api/gifs?q=party`, { headers: { Authorization: 'Bearer ' + session } })).json();
    assert.strictEqual(found.results[0].id, 'party42');
    const ws = new WebSocket(`ws://localhost:${port}/ws`);
    const inbox = [];
    ws.on('message', (raw) => inbox.push(JSON.parse(raw)));
    await new Promise((r) => ws.on('open', r));
    const wait = async (pred) => { for (let i = 0; i < 100; i++) { const m = inbox.find(pred); if (m) return m; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timeout'); };
    ws.send(JSON.stringify({ type: 'create', name: 'Gif Fan' }));
    await wait((m) => m.type === 'joined');
    ws.send(JSON.stringify({ type: 'auth', session }));
    await wait((m) => m.type === 'auth' && m.ok);
    ws.send(JSON.stringify({ type: 'chat', gif: 'nottherealid' }));
    assert.match((await wait((m) => m.type === 'error')).error, /expired/);
    ws.send(JSON.stringify({ type: 'chat', gif: 'party42' }));
    const msg = (await wait((m) => m.type === 'chat')).message;
    assert.strictEqual(msg.gif.url, 'https://media.giphy.com/media/party42/200w.webp');
    assert.strictEqual(msg.text, '');
    ws.close();
  } finally {
    globalThis.fetch = realFetch;
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    store.flush(); // write any pending save before removing the folder
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  }
});
