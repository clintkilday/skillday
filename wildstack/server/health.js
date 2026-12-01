'use strict';
// Server health: daily backups of the account data, a record of recent errors, and optional alerts.
//
// Backups: a gzipped copy of users.json goes into DATA_DIR/backups once a day (and at start-up),
// keeping the newest BACKUP_KEEP (default 14). Avatar photos aren't included here; the host-side
// backup (deploy/install.sh installs wildstack-backup) copies the whole data folder.
//
// Alerts: set ALERT_WEBHOOK_URL to a Discord/Slack incoming webhook or an ntfy.sh topic URL and the
// server posts a short message there when it hits an error (at most one every 10 minutes).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DAY = 24 * 3600_000;

function createHealth(store, opts = {}) {
  const dir = path.join(store.dir, 'backups');
  const keep = Number(opts.keep ?? process.env.BACKUP_KEEP ?? 14);
  const webhook = opts.webhook ?? process.env.ALERT_WEBHOOK_URL ?? '';
  const started = Date.now();
  const errors = []; // { at, where, message }
  let lastAlert = 0;
  let suppressed = 0;

  function listBackups() {
    try {
      return fs.readdirSync(dir).filter((f) => /^users-\d{4}-\d{2}-\d{2}\.json\.gz$/.test(f)).sort();
    } catch { return []; }
  }

  /** Make today's backup (if there isn't one yet) and prune old ones. Returns the file name or null. */
  function backup(now = new Date()) {
    try {
      store.flush();
      if (!fs.existsSync(store.file)) return null;
      fs.mkdirSync(dir, { recursive: true });
      const name = `users-${now.toISOString().slice(0, 10)}.json.gz`;
      const target = path.join(dir, name);
      if (!fs.existsSync(target)) {
        const tmp = target + '.tmp';
        fs.writeFileSync(tmp, zlib.gzipSync(fs.readFileSync(store.file)));
        fs.renameSync(tmp, target);
      }
      const all = listBackups();
      for (const old of all.slice(0, Math.max(0, all.length - keep))) fs.rmSync(path.join(dir, old), { force: true });
      return name;
    } catch (e) {
      recordError('backup', e);
      return null;
    }
  }

  function recordError(where, e) {
    const message = String((e && (e.stack || e.message)) || e).split('\n').slice(0, 4).join('\n');
    errors.push({ at: new Date().toISOString(), where, message });
    if (errors.length > 50) errors.shift();
    console.error(`[${where}]`, e);
    alert(`⚠️ Wildstack error (${where}): ${message.split('\n')[0]}`);
  }

  function alert(text) {
    if (!webhook || typeof fetch !== 'function') return;
    const now = Date.now();
    if (now - lastAlert < 10 * 60_000) { suppressed++; return; }
    lastAlert = now;
    const extra = suppressed ? ` (+${suppressed} more since the last alert)` : '';
    suppressed = 0;
    const body = /ntfy/.test(webhook) ? text + extra : JSON.stringify({ content: text + extra, text: text + extra });
    const headers = /ntfy/.test(webhook) ? { Title: 'Wildstack' } : { 'Content-Type': 'application/json' };
    fetch(webhook, { method: 'POST', headers, body, signal: AbortSignal.timeout(5000) }).catch(() => {});
  }

  /** What the admin dashboard shows. */
  function status() {
    const files = listBackups();
    const last = files[files.length - 1];
    let lastAt = null;
    try { if (last) lastAt = fs.statSync(path.join(dir, last)).mtime.toISOString(); } catch { /* ignore */ }
    const since = Date.now() - DAY;
    return {
      uptimeSeconds: Math.round((Date.now() - started) / 1000),
      backups: { count: files.length, last: last || null, lastAt, keep, folder: 'backups/ in the data volume' },
      errors24h: errors.filter((e) => Date.parse(e.at) > since).length,
      recentErrors: errors.slice(-10).reverse(),
      alerts: !!webhook,
    };
  }

  function start() {
    backup();
    const t = setInterval(() => backup(), 6 * 3600_000); // checks a few times a day; one file per day
    t.unref?.();
    process.on('uncaughtException', (e) => {
      // Record and alert, save what we can, then exit: Docker restarts the server in a clean state.
      recordError('crash', e);
      try { store.flush(); } catch { /* ignore */ }
      setTimeout(() => process.exit(1), 1500).unref?.();
    });
    process.on('unhandledRejection', (e) => { recordError('promise', e); });
  }

  return { backup, recordError, alert, status, start, listBackups, dir };
}

module.exports = { createHealth };
