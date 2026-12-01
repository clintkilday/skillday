'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Store } = require('../server/store');
const { createHealth } = require('../server/health');

test('health: daily gzipped backups of the account data, keeping the newest few', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-health-'));
  const store = new Store(dir);
  store.register('bea', 'secret123');
  const h = createHealth(store, { keep: 3, webhook: '' });
  for (let d = 1; d <= 5; d++) assert.ok(h.backup(new Date(`2026-12-0${d}T10:00:00Z`)));
  assert.deepStrictEqual(h.listBackups(), ['users-2026-12-03.json.gz', 'users-2026-12-04.json.gz', 'users-2026-12-05.json.gz']);
  // Same day again: no second file.
  h.backup(new Date('2026-12-05T20:00:00Z'));
  assert.strictEqual(h.listBackups().length, 3);
  const restored = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(h.dir, 'users-2026-12-05.json.gz'))));
  assert.ok(Object.values(restored.users).some((u) => u.username === 'bea'), 'the backup holds the accounts');
  const st = h.status();
  assert.strictEqual(st.backups.count, 3);
  assert.strictEqual(st.backups.last, 'users-2026-12-05.json.gz');
  assert.strictEqual(st.errors24h, 0);
  assert.strictEqual(st.alerts, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('health: errors are recorded for the admin dashboard and alerts are throttled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-health-'));
  const store = new Store(dir);
  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => { sent.push({ url, body: opts.body }); return { ok: true }; };
  const realErr = console.error;
  console.error = () => {};
  try {
    const h = createHealth(store, { webhook: 'https://discord.example/api/webhooks/x' });
    h.recordError('game move', new TypeError('boom'));
    h.recordError('game move', new TypeError('boom again'));
    const st = h.status();
    assert.strictEqual(st.errors24h, 2);
    assert.match(st.recentErrors[0].message, /boom again/);
    assert.strictEqual(sent.length, 1, 'one alert per 10 minutes');
    assert.match(JSON.parse(sent[0].body).content, /Wildstack error \(game move\): TypeError: boom/);
  } finally {
    global.fetch = realFetch;
    console.error = realErr;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
