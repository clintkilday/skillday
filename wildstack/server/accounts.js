'use strict';
// HTTP JSON API for accounts: register, login, logout, profile, avatar photo, password.
const { publicProfile } = require('./store');
const shop = require('./shop');
const progress = require('./progress');

const BODY_LIMIT = 200 * 1024;
const MAX_AVATAR_BYTES = 80 * 1024;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/** Admins are the accounts named in ADMIN_USERNAMES (comma-separated, case-insensitive). */
function isAdmin(user) {
  if (!user) return false;
  const admins = (process.env.ADMIN_USERNAMES || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  return admins.includes(user.usernameLower);
}

/** What a signed-in player's own browser gets about their account. */
function profileOut(user) {
  return { ...publicProfile(user), isAdmin: isAdmin(user) };
}

function cleanName(name) {
  const n = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 20);
  return n || 'Player';
}

/**
 * Validate a built avatar ({type:'emoji', emoji, bg, frame?}) against what the player owns.
 * Free emoji/colours are open to everyone (guests included); others unlock as you level up.
 * Photo avatars can only be set by uploading through /api/avatar, never passed in directly.
 * Returns a clean avatar object or null.
 */
function cleanAvatar(a, owned = []) {
  if (!a || typeof a !== 'object' || a.type !== 'emoji') return null;
  const emoji = String(a.emoji || '').trim();
  if (!shop.canUse('emoji', emoji, owned)) return null;
  const bgIn = String(a.bg || '').toLowerCase();
  const bg = shop.canUse('bg', bgIn, owned) ? bgIn : shop.FREE.bg[0];
  const out = { type: 'emoji', emoji, bg };
  const frame = cleanFrame(a.frame, owned);
  if (frame) out.frame = frame;
  return out;
}

function cleanFrame(f, owned = []) {
  return f && shop.canUse('frame', String(f), owned) ? String(f) : null;
}

// Simple fixed-window rate limiter for auth attempts, per IP.
const attempts = new Map();
function rateLimited(ip, limit = 10, windowMs = 60_000) {
  const now = Date.now();
  let a = attempts.get(ip);
  if (!a || now - a.start > windowMs) a = { start: now, count: 0 };
  a.count += 1;
  attempts.set(ip, a);
  if (attempts.size > 10_000) attempts.clear();
  return a.count > limit;
}

/**
 * The visitor's IP address. Behind a reverse proxy (TRUST_PROXY=1) every request comes from the
 * proxy, so use the address the proxy appended to X-Forwarded-For (the right-most entry, which a
 * client can't forge). Only enable TRUST_PROXY when the app is reachable solely through the proxy.
 */
function clientIp(req) {
  if (process.env.TRUST_PROXY === '1') {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1];
  }
  return req.socket.remoteAddress || 'unknown';
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error('Request too large.'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {}); // e.g. a body of `null` is treated as empty
      } catch {
        reject(Object.assign(new Error('Bad JSON.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

/**
 * Handle /api/* requests. Returns true if the request was handled.
 * hooks.onProfileChange(user) lets the game server refresh live tables.
 */
async function handleApi(req, res, store, hooks = {}) {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/api/')) return false;
  const route = `${req.method} ${url.pathname}`;
  const ip = clientIp(req);

  try {
    switch (route) {
      case 'POST /api/register': {
        if (rateLimited(ip)) return json(res, 429, { error: 'Too many attempts. Wait a minute and try again.' });
        const { username, password, firstName } = await readJson(req);
        const user = store.register(username, password, firstName);
        return json(res, 200, { token: store.createSession(user.id), profile: profileOut(user) });
      }
      case 'GET /api/push/key':
        // The public key browsers need to subscribe to notifications, and the kinds players can choose.
        if (!hooks.push) return json(res, 200, { key: null });
        return json(res, 200, { key: hooks.push.publicKey(), kinds: Object.entries(hooks.push.KINDS).map(([id, k]) => ({ id, label: k.label, default: k.default })) });
      case 'GET /api/shop':
        return json(res, 200, { ...shop.catalog(), progress: progress.catalog() });
      case 'GET /api/leaderboard': {
        const sort = ['wins', 'winrate', 'streak', 'week'].includes(url.searchParams.get('sort')) ? url.searchParams.get('sort') : 'wins';
        return json(res, 200, { sort, minForWinRate: 5, players: store.leaderboard(sort), playerOfWeek: store.playerOfWeek() });
      }
      case 'POST /api/login': {
        if (rateLimited(ip)) return json(res, 429, { error: 'Too many attempts. Wait a minute and try again.' });
        const { username, password } = await readJson(req);
        const user = store.login(username, password);
        return json(res, 200, { token: store.createSession(user.id), profile: profileOut(user) });
      }
    }

    // Everything below needs a signed-in user.
    const token = bearer(req);
    const user = store.userForSession(token);
    if (!user) return json(res, 401, { error: 'Please sign in again.' });

    switch (route) {
      case 'POST /api/logout':
        store.deleteSession(token);
        return json(res, 200, { ok: true });
      case 'GET /api/me':
        return json(res, 200, { profile: profileOut(user) });
      case 'POST /api/profile': {
        const body = await readJson(req);
        const patch = {};
        if (body.displayName !== undefined) patch.displayName = cleanName(body.displayName);
        if (body.showOnLeaderboard !== undefined) patch.showOnLeaderboard = !!body.showOnLeaderboard;
        if (body.firstName !== undefined) patch.firstName = String(body.firstName);
        if (body.showName !== undefined) patch.showName = String(body.showName);
        if (body.showcase !== undefined) patch.showcase = body.showcase ? String(body.showcase) : null;
        if (body.allowInvites !== undefined) patch.allowInvites = !!body.allowInvites;
        if (body.allowFriendRequests !== undefined) patch.allowFriendRequests = !!body.allowFriendRequests;
        if (body.allowSpectate !== undefined) patch.allowSpectate = !!body.allowSpectate;
        if (body.pushPrefs && typeof body.pushPrefs === 'object') patch.pushPrefs = body.pushPrefs;
        if (body.avatar !== undefined) {
          const a = cleanAvatar(body.avatar, shop.ownedIds(user));
          if (!a) return json(res, 400, { error: 'That avatar is not valid (or not unlocked yet).' });
          patch.avatar = a;
          store.deleteAvatarImage(user.id); // switching back to a built avatar removes the photo
        }
        if (body.frame !== undefined) {
          // Set or clear just the frame, keeping the current emoji/photo.
          const f = body.frame ? cleanFrame(body.frame, shop.ownedIds(user)) : null;
          if (body.frame && !f) return json(res, 400, { error: 'Reach a higher level to unlock that frame.' });
          const base = { ...(patch.avatar || user.avatar) };
          if (f) base.frame = f;
          else delete base.frame;
          patch.avatar = base;
        }
        const updated = store.updateProfile(user.id, patch);
        hooks.onProfileChange?.(updated);
        return json(res, 200, { profile: profileOut(updated) });
      }
      case 'POST /api/avatar': {
        if (rateLimited('avatar:' + user.id, 20)) return json(res, 429, { error: 'Too many uploads. Try again in a minute.' });
        const { image } = await readJson(req);
        const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(image || ''));
        if (!m) return json(res, 400, { error: 'Upload a JPEG image.' });
        const buf = Buffer.from(m[1], 'base64');
        if (buf.length > MAX_AVATAR_BYTES) return json(res, 400, { error: 'That picture is too large.' });
        if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) return json(res, 400, { error: 'That is not a JPEG image.' });
        const updated = store.saveAvatarImage(user.id, buf);
        hooks.onProfileChange?.(updated);
        return json(res, 200, { profile: profileOut(updated) });
      }
      case 'POST /api/delete-account': {
        if (rateLimited('delete:' + user.id, 5)) return json(res, 429, { error: 'Too many attempts. Wait a minute and try again.' });
        const { password } = await readJson(req);
        store.deleteUser(user.id, password);
        hooks.onAccountDeleted?.(user.id);
        return json(res, 200, { ok: true });
      }
      case 'GET /api/friends': {
        // Your friends (online first in the UI), plus requests waiting for you and ones you've sent.
        const presence = hooks.presence ? hooks.presence() : new Map();
        const card = (u) => {
          const p = presence.get(u.id);
          return { id: u.id, name: u.username, avatar: u.avatar, badge: progress.badgeFor(u), level: shop.progress(u).level,
            online: !!p, inGame: !!(p && p.playing), invitable: u.allowInvites !== false,
            // Friends can watch a round you're playing (unless you've turned that off or the table is full).
            watch: p && p.playing && u.allowSpectate !== false && !p.roomFull ? p.code : null };
        };
        const friends = (user.friends || []).map((id) => store.getUser(id)).filter(Boolean).map(card);
        const incoming = (user.friendRequestsIn || []).map((r) => store.getUser(r.from)).filter(Boolean)
          .map((u) => ({ id: u.id, name: u.username, avatar: u.avatar, level: shop.progress(u).level }));
        const outgoing = store.outgoingRequests(user.id).map((u) => ({ id: u.id, name: u.username, avatar: u.avatar }));
        return json(res, 200, { friends, incoming, outgoing });
      }
      case 'POST /api/friends/request': {
        if (rateLimited('friend:' + user.id, 20)) return json(res, 429, { error: 'Too many friend requests. Wait a minute and try again.' });
        const { username } = await readJson(req);
        const r = store.sendFriendRequest(user.id, username);
        hooks.notifyUser?.(r.user.id, r.accepted
          ? { type: 'friendUpdate', text: `🤝 You and ${user.username} are now friends!` }
          : { type: 'friendUpdate', text: `👋 ${user.username} sent you a friend request.`, request: true });
        hooks.pushIfAway?.(r.user.id, 'friends', r.accepted
          ? { title: `🤝 You and ${user.username} are now friends!`, body: "See when they're online and invite them to play.", url: '/', tag: 'friends' }
          : { title: `👋 ${user.username} sent you a friend request`, body: 'Tap to accept or decline.', url: '/?friends=requests', tag: 'friends' });
        return json(res, 200, { accepted: r.accepted, name: r.user.username, profile: profileOut(store.getUser(user.id)) });
      }
      case 'POST /api/friends/respond': {
        const { userId, accept } = await readJson(req);
        const r = store.respondFriend(user.id, String(userId || ''), !!accept);
        if (r.accepted) {
          hooks.notifyUser?.(String(userId), { type: 'friendUpdate', text: `🤝 ${user.username} accepted your friend request!` });
          hooks.pushIfAway?.(String(userId), 'friends', { title: `🤝 ${user.username} accepted your friend request`, body: "You can now see when they're online and invite them to play.", url: '/', tag: 'friends' });
        }
        return json(res, 200, { accepted: r.accepted, profile: profileOut(store.getUser(user.id)) });
      }
      case 'POST /api/friends/remove': {
        const { userId } = await readJson(req);
        store.removeFriend(user.id, String(userId || ''));
        return json(res, 200, { ok: true, profile: profileOut(store.getUser(user.id)) });
      }
      case 'POST /api/present/open': {
        // Unwrap your festive present: the XP was rolled when the round ended and is added now.
        const { id } = await readJson(req);
        const levelBefore = shop.progress(user).level;
        const got = progress.openPresent(user, String(id || ''));
        if (!got) return json(res, 404, { error: 'That present has already been opened.' });
        store.save();
        const levelAfter = shop.progress(user).level;
        const unlocked = levelAfter > levelBefore
          ? shop.ITEMS.filter((i) => i.level > levelBefore && i.level <= levelAfter).map((i) => ({ id: i.id, kind: i.kind, name: i.name }))
          : [];
        return json(res, 200, { ...got, levelUp: levelAfter > levelBefore ? levelAfter : null, unlocked, profile: profileOut(user) });
      }
      // ---------- push notifications ----------
      case 'POST /api/push/subscribe': {
        if (!hooks.push) return json(res, 503, { error: 'Notifications are not available.' });
        const { subscription } = await readJson(req);
        const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'https';
        if (req.headers.host) hooks.push.noteOrigin(`${proto}://${req.headers.host}`);
        hooks.push.subscribe(user, subscription, req.headers['user-agent']);
        return json(res, 200, { ok: true, profile: profileOut(user) });
      }
      case 'POST /api/push/unsubscribe': {
        const { endpoint } = await readJson(req);
        hooks.push?.unsubscribe(user, String(endpoint || ''));
        return json(res, 200, { ok: true, profile: profileOut(user) });
      }
      case 'POST /api/push/test': {
        if (!hooks.push) return json(res, 503, { error: 'Notifications are not available.' });
        if (rateLimited('pushtest:' + user.id, 3)) return json(res, 429, { error: 'Wait a minute before sending another test.' });
        const n = await hooks.push.notify(user.id, 'invites', { title: '🔔 Notifications are on', body: "This is how Wildstack will let you know when it's your turn or someone invites you.", url: '/', tag: 'test', skipIfVisible: false })
          .catch(() => 0);
        return json(res, 200, { sent: n });
      }
      // ---------- blocking ----------
      case 'GET /api/blocked': {
        const players = (user.blocked || []).map((id) => store.getUser(id)).filter(Boolean).map((u) => ({ id: u.id, name: u.username, avatar: u.avatar }));
        return json(res, 200, { players });
      }
      case 'POST /api/block': {
        const { userId } = await readJson(req);
        const other = store.block(user.id, String(userId || ''));
        return json(res, 200, { ok: true, name: other.username, profile: profileOut(store.getUser(user.id)) });
      }
      case 'POST /api/unblock': {
        const { userId } = await readJson(req);
        store.unblock(user.id, String(userId || ''));
        return json(res, 200, { ok: true, profile: profileOut(store.getUser(user.id)) });
      }
      case 'GET /api/games': {
        // Your turn-based games, your turn first.
        return json(res, 200, { games: hooks.asyncGamesFor ? hooks.asyncGamesFor(user.id) : [] });
      }
      case 'GET /api/recent': {
        // People you've finished a round with (signed-in players only), with who's online now.
        const presence = hooks.presence ? hooks.presence() : new Map();
        const players = (user.recent || []).map((r) => {
          const u = store.getUser(r.id);
          if (!u || store.blockedEither(user.id, u.id)) return null;
          const p = presence.get(u.id);
          return {
            id: u.id, name: u.username, avatar: u.avatar, badge: progress.badgeFor(u), level: shop.progress(u).level,
            lastPlayed: r.at, rounds: r.rounds, online: !!p, inGame: !!(p && p.playing),
            invitable: u.allowInvites !== false, friend: store.areFriends(user.id, u.id),
          };
        }).filter(Boolean);
        return json(res, 200, { players });
      }
      case 'POST /api/buy':
        return json(res, 410, { error: 'Items now unlock as you level up by playing.' });
      // ---------- admin (accounts listed in ADMIN_USERNAMES) ----------
      case 'GET /api/admin/overview': {
        if (!isAdmin(user)) return json(res, 403, { error: 'Admins only.' });
        const users = Object.values(store.data.users)
          .map((u) => ({
            id: u.id,
            username: u.username,
            displayName: u.displayName,
            firstName: u.firstName || '',
            avatar: u.avatar,
            createdAt: u.createdAt,
            lastSeen: u.lastSeen || u.stats?.lastPlayed || u.createdAt,
            stats: u.stats,
            level: shop.progress(u).level,
            xp: shop.progress(u).xp,
            items: shop.ownedIds(u).length,
            onLeaderboard: u.showOnLeaderboard !== false,
            isAdmin: isAdmin(u),
          }))
          .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)));
        return json(res, 200, {
          users,
          online: hooks.onlineInfo ? hooks.onlineInfo() : null,
          reports: store.readReports(),
          health: hooks.health ? hooks.health() : null,
          totals: {
            accounts: users.length,
            roundsPlayed: users.reduce((n, u) => n + (u.stats?.gamesPlayed || 0), 0),
          },
        });
      }
      case 'POST /api/admin/delete-user': {
        if (!isAdmin(user)) return json(res, 403, { error: 'Admins only.' });
        const { userId } = await readJson(req);
        if (userId === user.id) return json(res, 400, { error: "You can't delete your own admin account here." });
        store.adminDeleteUser(String(userId || ''));
        hooks.onAccountDeleted?.(String(userId));
        return json(res, 200, { ok: true });
      }
      case 'POST /api/admin/clear-reports': {
        if (!isAdmin(user)) return json(res, 403, { error: 'Admins only.' });
        store.clearReports();
        return json(res, 200, { ok: true });
      }
      case 'POST /api/password': {
        if (rateLimited(ip)) return json(res, 429, { error: 'Too many attempts. Wait a minute and try again.' });
        const { oldPassword, newPassword } = await readJson(req);
        store.changePassword(user.id, oldPassword, newPassword);
        return json(res, 200, { token: store.createSession(user.id) });
      }
      default:
        return json(res, 404, { error: 'Not found.' });
    }
  } catch (e) {
    // Bugs (not the friendly errors we throw on purpose) are logged and reported as server errors.
    if (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError || (e instanceof SyntaxError && !e.status)) {
      hooks.onError?.('api ' + route, e);
      return json(res, 500, { error: 'Something went wrong on our side. Please try again.' });
    }
    const status = e.status || 400;
    return json(res, status, { error: e.message || 'Something went wrong.' });
  }
}

module.exports = { handleApi, cleanAvatar, cleanName, bearer, clientIp, isAdmin, profileOut };
