'use strict';
const { isOffensiveName, NAME_MESSAGE } = require('./names');
// Tiny persistent store for player accounts: a JSON file plus an avatars folder.
// Only stores a username, a salted scrypt password hash, a display name, an avatar
// and game stats. No email or other personal data.

const fs = require('fs');
const shop = require('./shop');
const progress = require('./progress');
const path = require('path');
const crypto = require('crypto');

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days
const USERNAME_RE = /^[A-Za-z0-9_-]{3,20}$/;
const MIN_PASSWORD = 6;
const MAX_PASSWORD = 200;

function emptyStats() {
  return { gamesPlayed: 0, wins: 0, cardsPlayed: 0, stockPlayed: 0, currentStreak: 0, bestStreak: 0, lastPlayed: null };
}

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'users.json');
    this.avatarDir = path.join(dir, 'avatars');
    fs.mkdirSync(this.avatarDir, { recursive: true });
    this.data = { users: {}, sessions: {} };
    if (fs.existsSync(this.file)) {
      try {
        this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      } catch (e) {
        // Keep the unreadable file for inspection rather than overwriting it.
        const bad = this.file + '.corrupt-' + Date.now();
        fs.renameSync(this.file, bad);
        console.error(`users.json was unreadable; moved to ${bad}`);
      }
    }
    this.data.users ||= {};
    this.data.sessions ||= {};
    this.saveTimer = null;
    this.pruneSessions();
  }

  // ---------- persistence ----------
  save() {
    // Coalesce bursts of writes; write atomically via temp file + rename.
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 200);
    this.saveTimer.unref?.();
  }

  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }

  // ---------- passwords ----------
  static hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    return { salt, hash };
  }

  static verifyPassword(password, salt, expectedHex) {
    const got = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  }

  // ---------- users ----------
  findByUsername(username) {
    const lower = String(username || '').toLowerCase();
    return Object.values(this.data.users).find((u) => u.usernameLower === lower) || null;
  }

  getUser(id) {
    return this.data.users[id] || null;
  }

  register(username, password, firstName = '') {
    username = String(username || '').trim();
    password = String(password || '');
    firstName = Store.cleanFirstName(firstName);
    if (!USERNAME_RE.test(username)) {
      throw new Error('Usernames are 3–20 characters: letters, numbers, - and _.');
    }
    if (isOffensiveName(username)) throw new Error("That username isn't allowed. Please choose a different one.");
    if (firstName && isOffensiveName(firstName)) throw new Error(NAME_MESSAGE);
    if (password.length < MIN_PASSWORD) throw new Error(`Passwords need at least ${MIN_PASSWORD} characters.`);
    if (password.length > MAX_PASSWORD) throw new Error('That password is too long.');
    if (this.findByUsername(username)) throw new Error('That username is taken.');
    const { salt, hash } = Store.hashPassword(password);
    const user = {
      id: crypto.randomUUID(),
      username,
      usernameLower: username.toLowerCase(),
      salt,
      passHash: hash,
      createdAt: new Date().toISOString(),
      displayName: username,
      firstName, // optional; the admin sees it, other players only if the user chooses
      showName: 'username', // what other players see: 'username', or 'first' (when everyone at the table is signed in)
      avatar: { type: 'emoji', emoji: '🙂', bg: '#4d96ff' },
      avatarRev: 0,
      stats: emptyStats(),
      xp: 0,
      owned: [], // items bought in the old points shop (kept); level unlocks are worked out from xp
      tutorialDone: false,
      showOnLeaderboard: true,
      lastSeen: new Date().toISOString(),
    };
    this.data.users[user.id] = user;
    this.save();
    return user;
  }

  login(username, password) {
    const user = this.findByUsername(username);
    // Always run scrypt so response time doesn't reveal whether the username exists.
    const ok = user
      ? Store.verifyPassword(String(password || ''), user.salt, user.passHash)
      : (Store.hashPassword(String(password || '')), false);
    if (!ok) throw new Error('Wrong username or password.');
    this.touch(user);
    return user;
  }

  /** Remember when an account was last active (saved at most every 10 minutes). */
  touch(user) {
    const now = Date.now();
    if (!user.lastSeen || now - Date.parse(user.lastSeen) > 10 * 60_000) {
      user.lastSeen = new Date(now).toISOString();
      this.save();
    }
  }

  changePassword(userId, oldPassword, newPassword) {
    const user = this.getUser(userId);
    if (!user || !Store.verifyPassword(String(oldPassword || ''), user.salt, user.passHash)) {
      throw new Error('Your current password is wrong.');
    }
    newPassword = String(newPassword || '');
    if (newPassword.length < MIN_PASSWORD) throw new Error(`Passwords need at least ${MIN_PASSWORD} characters.`);
    if (newPassword.length > MAX_PASSWORD) throw new Error('That password is too long.');
    const { salt, hash } = Store.hashPassword(newPassword);
    user.salt = salt;
    user.passHash = hash;
    // Sign out other sessions.
    for (const [k, s] of Object.entries(this.data.sessions)) if (s.userId === userId) delete this.data.sessions[k];
    this.save();
  }

  /** Optional first name: letters (any language), spaces, hyphens, apostrophes and full stops. */
  static cleanFirstName(name) {
    const n = String(name || '').trim().replace(/\s+/g, ' ');
    if (!n) return '';
    if (n.length > 30 || !/^[\p{L}\p{M}][\p{L}\p{M} '’.-]*$/u.test(n)) {
      throw new Error('First names can use letters, spaces, hyphens and apostrophes (up to 30 characters).');
    }
    return n;
  }

  updateProfile(userId, { displayName, avatar, showOnLeaderboard, firstName, showName, showcase, allowInvites, allowFriendRequests, allowSpectate, pushPrefs }) {
    const user = this.getUser(userId);
    if (!user) throw new Error('No such user.');
    if (displayName !== undefined && displayName && isOffensiveName(displayName)) throw new Error(NAME_MESSAGE);
    if (firstName !== undefined && firstName && isOffensiveName(firstName)) throw new Error(NAME_MESSAGE);
    if (displayName !== undefined) user.displayName = displayName;
    if (firstName !== undefined) user.firstName = Store.cleanFirstName(firstName);
    if (showName !== undefined) user.showName = showName === 'first' ? 'first' : 'username';
    if (showcase !== undefined) {
      if (showcase && !(user.achievements || {})[showcase]) throw new Error("You haven't earned that badge yet.");
      user.showcase = showcase || null;
    }
    if (avatar !== undefined) user.avatar = avatar;
    if (showOnLeaderboard !== undefined) user.showOnLeaderboard = !!showOnLeaderboard;
    if (allowInvites !== undefined) user.allowInvites = !!allowInvites;
    if (allowSpectate !== undefined) user.allowSpectate = !!allowSpectate;
    if (pushPrefs !== undefined) {
      const ok = ['invites', 'friends', 'turn', 'friendGames'];
      user.pushPrefs = { ...(user.pushPrefs || {}), ...Object.fromEntries(Object.entries(pushPrefs).filter(([k]) => ok.includes(k)).map(([k, v]) => [k, !!v])) };
    }
    if (allowFriendRequests !== undefined) user.allowFriendRequests = !!allowFriendRequests;
    this.save();
    return user;
  }

  // ---------- avatar photos ----------
  avatarPath(userId) {
    return path.join(this.avatarDir, `${userId}.jpg`);
  }

  saveAvatarImage(userId, buffer) {
    const user = this.getUser(userId);
    if (!user) throw new Error('No such user.');
    fs.writeFileSync(this.avatarPath(userId), buffer);
    user.avatarRev = (user.avatarRev || 0) + 1;
    const frame = user.avatar && user.avatar.frame;
    user.avatar = { type: 'image', url: `/avatars/${userId}.jpg?v=${user.avatarRev}` };
    if (frame) user.avatar.frame = frame;
    this.save();
    return user;
  }

  deleteAvatarImage(userId) {
    try { fs.unlinkSync(this.avatarPath(userId)); } catch {}
  }

  // ---------- sessions ----------
  static tokenKey(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
  }

  createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    this.data.sessions[Store.tokenKey(token)] = { userId, expires: Date.now() + SESSION_TTL_MS };
    this.save();
    return token;
  }

  userForSession(token) {
    if (!token) return null;
    const s = this.data.sessions[Store.tokenKey(token)];
    if (!s) return null;
    if (s.expires < Date.now()) {
      delete this.data.sessions[Store.tokenKey(token)];
      this.save();
      return null;
    }
    const user = this.getUser(s.userId);
    if (user) this.touch(user);
    return user;
  }

  deleteSession(token) {
    delete this.data.sessions[Store.tokenKey(token)];
    this.save();
  }

  pruneSessions() {
    const now = Date.now();
    for (const [k, s] of Object.entries(this.data.sessions)) if (s.expires < now) delete this.data.sessions[k];
  }

  // ---------- stats ----------
  /** Permanently delete an account: profile, stats, XP, unlocks, sessions and photo. */
  deleteUser(userId, password) {
    const user = this.getUser(userId);
    if (!user || !Store.verifyPassword(String(password || ''), user.salt, user.passHash)) {
      throw new Error('That password is wrong.');
    }
    this.deleteAvatarImage(userId);
    for (const [k, sess] of Object.entries(this.data.sessions)) if (sess.userId === userId) delete this.data.sessions[k];
    delete this.data.users[userId];
    this.save();
  }

  /** Admin: delete an account without its password (e.g. to remove an abusive player). */
  adminDeleteUser(userId) {
    if (!this.getUser(userId)) throw new Error('No such user.');
    this.deleteAvatarImage(userId);
    for (const [k, sess] of Object.entries(this.data.sessions)) if (sess.userId === userId) delete this.data.sessions[k];
    delete this.data.users[userId];
    this.save();
  }

  // ---------- leaderboard ----------
  /** Public ranking of players who finished at least one round and haven't opted out. */
  /**
   * Player of the Week: whoever won the most rounds last week (ties: more XP that week). Only
   * players who show on the leaderboard can be crowned. Cached for a minute.
   */
  playerOfWeek() {
    const now = Date.now();
    if (this._potw && now - this._potw.at < 60_000) return this._potw.value;
    const last = progress.previousWeekKey(progress.weekKey());
    let best = null;
    for (const u of Object.values(this.data.users)) {
      if (u.showOnLeaderboard === false) continue;
      const w = progress.weekStats(u, last);
      if (!w.wins) continue;
      if (!best || w.wins > best.wins || (w.wins === best.wins && w.xp > best.xp)) best = { id: u.id, name: u.username, avatar: u.avatar, wins: w.wins, xp: w.xp, week: last };
    }
    this._potw = { at: now, value: best };
    return best;
  }

  /** This week's leaderboard: wins this week, then XP earned this week. */
  weeklyLeaderboard(limit = 50) {
    const week = progress.weekKey();
    const rows = Object.values(this.data.users)
      .filter((u) => u.showOnLeaderboard !== false)
      .map((u) => ({ u, w: progress.weekStats(u, week) }))
      .filter(({ w }) => w.played > 0)
      .map(({ u, w }) => ({ id: u.id, name: u.username, avatar: u.avatar, badge: progress.badgeFor(u), wins: w.wins, played: w.played, xp: w.xp }));
    rows.sort((a, b) => b.wins - a.wins || b.xp - a.xp || a.played - b.played);
    return rows.slice(0, limit).map((r, i) => ({ rank: i + 1, ...r }));
  }

  leaderboard(sort = 'wins', limit = 50) {
    if (sort === 'week') return this.weeklyLeaderboard(limit);
    const rows = Object.values(this.data.users)
      .filter((u) => u.showOnLeaderboard !== false && u.stats && u.stats.gamesPlayed > 0)
      .map((u) => ({
        id: u.id,
        name: u.username, // public: usernames only, never first names
        avatar: u.avatar,
        badge: progress.badgeFor(u),
        wins: u.stats.wins,
        played: u.stats.gamesPlayed,
        winRate: u.stats.wins / u.stats.gamesPlayed,
        bestStreak: u.stats.bestStreak || 0,
      }));
    const MIN_FOR_RATE = 5;
    const sorters = {
      wins: (a, b) => b.wins - a.wins || b.winRate - a.winRate || a.played - b.played,
      winrate: (a, b) => b.winRate - a.winRate || b.wins - a.wins,
      streak: (a, b) => b.bestStreak - a.bestStreak || b.wins - a.wins,
    };
    const list = sort === 'winrate' ? rows.filter((r) => r.played >= MIN_FOR_RATE) : rows;
    list.sort(sorters[sorters[sort] ? sort : 'wins']);
    return list.slice(0, limit).map((r, i) => ({ rank: i + 1, ...r }));
  }

  readReports(limit = 200) {
    try {
      return fs.readFileSync(path.join(this.dir, 'reports.jsonl'), 'utf8')
        .trim().split('\n').filter(Boolean).slice(-limit).map((l) => JSON.parse(l)).reverse();
    } catch { return []; }
  }

  clearReports() {
    try { fs.writeFileSync(path.join(this.dir, 'reports.jsonl'), ''); } catch {}
  }

  // ---------- chat reports ----------
  appendReport(report) {
    fs.appendFileSync(path.join(this.dir, 'reports.jsonl'), JSON.stringify(report) + '\n');
  }

  // ---------- recent players ----------
  /** Remember that these signed-in players finished a round together (newest first, up to 20 each). */
  notePlayedWith(userIds) {
    const ids = [...new Set(userIds)].filter((id) => this.getUser(id));
    if (ids.length < 2) return;
    const at = new Date().toISOString();
    for (const id of ids) {
      const u = this.getUser(id);
      const list = (u.recent || []).filter((r) => !ids.includes(r.id) || r.id === id);
      for (const other of ids) {
        if (other === id) continue;
        const prev = (u.recent || []).find((r) => r.id === other);
        list.unshift({ id: other, at, rounds: (prev ? prev.rounds : 0) + 1 });
      }
      u.recent = list.filter((r) => r.id !== id && this.getUser(r.id)).slice(0, 20);
    }
    this.save();
  }

  /** Have these two finished a round together? */
  playedWith(a, b) {
    const u = this.getUser(a);
    return !!(u && (u.recent || []).some((r) => r.id === b));
  }

  // ---------- friends ----------
  /** Block a player: they can't invite you, friend you, chat to you or be matched with you. Ends any friendship. */
  block(userId, otherId) {
    const u = this.getUser(userId);
    const other = this.getUser(otherId);
    if (!u || !other) throw new Error('That player no longer exists.');
    if (u.id === other.id) throw new Error("You can't block yourself.");
    u.blocked = [...new Set([...(u.blocked || []), other.id])].slice(-200);
    u.friends = (u.friends || []).filter((id) => id !== other.id);
    other.friends = (other.friends || []).filter((id) => id !== u.id);
    u.friendRequestsIn = (u.friendRequestsIn || []).filter((r) => r.from !== other.id);
    other.friendRequestsIn = (other.friendRequestsIn || []).filter((r) => r.from !== u.id);
    this.save();
    return other;
  }

  unblock(userId, otherId) {
    const u = this.getUser(userId);
    if (!u) throw new Error('Please sign in again.');
    u.blocked = (u.blocked || []).filter((id) => id !== otherId);
    this.save();
  }

  /** True if either player has blocked the other. */
  blockedEither(a, b) {
    if (!a || !b) return false;
    const ua = this.getUser(a);
    const ub = this.getUser(b);
    return !!((ua && (ua.blocked || []).includes(b)) || (ub && (ub.blocked || []).includes(a)));
  }

  areFriends(a, b) {
    const u = this.getUser(a);
    return !!(u && (u.friends || []).includes(b) && this.getUser(b));
  }

  /** Send a friend request by username. If they'd already asked you, you become friends. */
  sendFriendRequest(fromId, username) {
    const from = this.getUser(fromId);
    const to = this.findByUsername(String(username || '').trim());
    if (!from) throw new Error('Please sign in again.');
    if (!to) throw new Error('No player has that username. Check the spelling.');
    if (to.id === from.id) throw new Error("You can't add yourself.");
    if (this.areFriends(from.id, to.id)) throw new Error(`You and ${to.username} are already friends.`);
    if ((from.friends || []).length >= 100) throw new Error('You have 100 friends, which is the most you can have.');
    // They already asked you: accept straight away.
    if ((from.friendRequestsIn || []).some((r) => r.from === to.id) && !this.blockedEither(from.id, to.id)) return { user: to, ...this.respondFriend(from.id, to.id, true) };
    if (to.allowFriendRequests === false || this.blockedEither(from.id, to.id)) throw new Error(`${to.username} isn't taking friend requests.`);
    to.friendRequestsIn ||= [];
    if (to.friendRequestsIn.some((r) => r.from === from.id)) throw new Error(`You've already sent ${to.username} a request.`);
    if (to.friendRequestsIn.length >= 50) throw new Error(`${to.username} has too many requests waiting. Try again later.`);
    to.friendRequestsIn.push({ from: from.id, at: new Date().toISOString() });
    this.save();
    return { user: to, accepted: false };
  }

  /** Accept or decline a friend request from `fromId`. */
  respondFriend(userId, fromId, accept) {
    const u = this.getUser(userId);
    const other = this.getUser(fromId);
    if (!u) throw new Error('Please sign in again.');
    const had = (u.friendRequestsIn || []).some((r) => r.from === fromId);
    u.friendRequestsIn = (u.friendRequestsIn || []).filter((r) => r.from !== fromId);
    if (other) other.friendRequestsIn = (other.friendRequestsIn || []).filter((r) => r.from !== userId);
    if (accept) {
      if (!had || !other) throw new Error('That friend request is no longer there.');
      u.friends = [...new Set([...(u.friends || []), fromId])];
      other.friends = [...new Set([...(other.friends || []), userId])];
    }
    this.save();
    return { accepted: !!accept };
  }

  /** Remove a friend, or cancel a request you sent them. */
  removeFriend(userId, otherId) {
    const u = this.getUser(userId);
    const other = this.getUser(otherId);
    if (!u) throw new Error('Please sign in again.');
    u.friends = (u.friends || []).filter((id) => id !== otherId);
    if (other) {
      other.friends = (other.friends || []).filter((id) => id !== userId);
      other.friendRequestsIn = (other.friendRequestsIn || []).filter((r) => r.from !== userId);
    }
    this.save();
  }

  /** Outgoing requests: people who have a pending request from this user. */
  outgoingRequests(userId) {
    return Object.values(this.data.users).filter((o) => (o.friendRequestsIn || []).some((r) => r.from === userId));
  }

  /** Mark the tutorial as finished; returns true the first time only. */
  completeTutorial(userId) {
    const user = this.getUser(userId);
    if (!user || user.tutorialDone) return false;
    user.tutorialDone = true;
    this.save();
    return true;
  }

  recordGame(userId, { won, cardsPlayed = 0, stockPlayed = 0, xp = 0 }) {
    const user = this.getUser(userId);
    if (!user) return;
    user.xp = shop.xpOf(user) + xp;
    progress.recordWeek(user, { won, xp });
    const s = (user.stats ||= emptyStats());
    s.gamesPlayed += 1;
    s.cardsPlayed += cardsPlayed;
    s.stockPlayed += stockPlayed;
    if (won) {
      s.wins += 1;
      s.currentStreak += 1;
      s.bestStreak = Math.max(s.bestStreak, s.currentStreak);
    } else {
      s.currentStreak = 0;
    }
    s.lastPlayed = new Date().toISOString();
    this.save();
  }
}

/** The parts of a user that are safe to send to that user's own browser. */
function publicProfile(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    firstName: user.firstName || '',
    showName: user.showName === 'first' ? 'first' : 'username',
    avatar: user.avatar,
    stats: user.stats,
    createdAt: user.createdAt,
    ...shop.progress(user),
    owned: shop.ownedIds(user),
    progress: progress.progressFor(user),
    showOnLeaderboard: user.showOnLeaderboard !== false,
    allowInvites: user.allowInvites !== false,
    allowSpectate: user.allowSpectate !== false,
    pushPrefs: user.pushPrefs || {},
    pushDevices: (user.pushSubs || []).length,
    allowFriendRequests: user.allowFriendRequests !== false,
    friendRequests: (user.friendRequestsIn || []).length,
  };
}

module.exports = { Store, publicProfile, USERNAME_RE };
