'use strict';
// Web push notifications (no third-party service: messages go straight to the browser's push service).
//
// Keys: the VAPID key pair is made on first start and saved in DATA_DIR/vapid.json, or set
// VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY. PUSH_SUBJECT (a mailto: or https: address) identifies the
// sender to push services; it defaults to CONTACT_EMAIL, or the site's own address.
//
// Each signed-in player can have a few subscriptions (one per device) and chooses which kinds of
// notification they want (user.pushPrefs).
const fs = require('fs');
const path = require('path');
const webpush = require('web-push');

const KINDS = {
  invites: { label: 'Game invites', default: true },
  friends: { label: 'Friend requests', default: true },
  turn: { label: "It's your turn (when you're away from the game)", default: true },
  friendGames: { label: 'A friend starts a game', default: false },
};
const MAX_SUBS = 5;

function createPush(store, opts = {}) {
  let keys = null;
  let subject = process.env.PUSH_SUBJECT || (process.env.CONTACT_EMAIL ? 'mailto:' + process.env.CONTACT_EMAIL : '');
  let send = opts.send || ((sub, payload, o) => webpush.sendNotification(sub, payload, o));

  function loadKeys() {
    if (keys) return keys;
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      keys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
      return keys;
    }
    const file = path.join(store.dir, 'vapid.json');
    try {
      keys = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      keys = webpush.generateVAPIDKeys();
      try { fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600 }); } catch (e) { console.error('Could not save push keys', e); }
    }
    return keys;
  }

  /** Remember the site's address as the sender identity if nothing better was configured. */
  function noteOrigin(origin) {
    if (!subject && /^https:\/\/[^/]+$/.test(origin) && !/localhost|127\.0\.0\.1/.test(origin)) subject = origin;
  }

  function prefs(user) {
    const p = user.pushPrefs || {};
    return Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, p[k] === undefined ? v.default : !!p[k]]));
  }

  function subscribe(user, sub, ua) {
    if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || sub.endpoint.length > 1000 ||
      !sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string' ||
      sub.keys.p256dh.length > 200 || sub.keys.auth.length > 100) {
      throw new Error("That notification subscription doesn't look right.");
    }
    const clean = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, at: new Date().toISOString(), ua: String(ua || '').slice(0, 120) };
    // A device subscribes to one account at a time.
    for (const u of Object.values(store.data.users)) {
      if (u.pushSubs && u.id !== user.id) u.pushSubs = u.pushSubs.filter((s) => s.endpoint !== clean.endpoint);
    }
    user.pushSubs = [clean, ...(user.pushSubs || []).filter((s) => s.endpoint !== clean.endpoint)].slice(0, MAX_SUBS);
    store.save();
  }

  function unsubscribe(user, endpoint) {
    user.pushSubs = (user.pushSubs || []).filter((s) => s.endpoint !== endpoint);
    store.save();
  }

  /**
   * Send a notification of `kind` to a player (if they want that kind). Returns how many devices it went to.
   * payload: { title, body, url, tag }
   */
  async function notify(userId, kind, payload) {
    const user = store.getUser(userId);
    if (!user || !(user.pushSubs || []).length || !prefs(user)[kind]) return 0;
    if (!subject) return 0; // push services need to know who's sending; set CONTACT_EMAIL or PUSH_SUBJECT
    const k = loadKeys();
    const body = JSON.stringify({ title: 'Wildstack', ...payload });
    let sent = 0;
    const dead = [];
    await Promise.all(user.pushSubs.map(async (s) => {
      try {
        await send(s, body, { TTL: payload.ttl || 3600, urgency: payload.urgency || 'normal', topic: payload.tag ? payload.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) : undefined,
          vapidDetails: { subject, publicKey: k.publicKey, privateKey: k.privateKey } });
        sent++;
      } catch (e) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) dead.push(s.endpoint); // unsubscribed or expired
        else if (opts.onError) opts.onError('push', e);
      }
    }));
    if (dead.length) {
      user.pushSubs = user.pushSubs.filter((s) => !dead.includes(s.endpoint));
      store.save();
    }
    return sent;
  }

  return {
    KINDS, prefs, subscribe, unsubscribe, notify, noteOrigin,
    publicKey: () => loadKeys().publicKey,
    ready: () => !!subject,
    setSender: (fn) => { send = fn; }, // tests
  };
}

module.exports = { createPush, KINDS };
