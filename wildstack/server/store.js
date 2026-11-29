'use strict';
// Tiny persistent store for player accounts: a JSON file plus an avatars folder.
// Only stores a username, a salted scrypt password hash, a display name, an avatar
// and game stats. No email or other personal data.

const fs = require('fs');
const shop = require('./shop');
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

  register(username, password) {
    username = String(username || '').trim();
    password = String(password || '');
    if (!USERNAME_RE.test(username)) {
      throw new Error('Usernames are 3–20 characters: letters, numbers, - and _.');
    }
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
      avatar: { type: 'emoji', emoji: '🙂', bg: '#4d96ff' },
      avatarRev: 0,
      stats: emptyStats(),
      points: 0,
      owned: [], // shop item ids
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

  updateProfile(userId, { displayName, avatar, showOnLeaderboard }) {
    const user = this.getUser(userId);
    if (!user) throw new Error('No such user.');
    if (displayName !== undefined) user.displayName = displayName;
    if (avatar !== undefined) user.avatar = avatar;
    if (showOnLeaderboard !== undefined) user.showOnLeaderboard = !!showOnLeaderboard;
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
  /** Permanently delete an account: profile, stats, points, purchases, sessions and photo. */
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
  leaderboard(sort = 'wins', limit = 50) {
    const rows = Object.values(this.data.users)
      .filter((u) => u.showOnLeaderboard !== false && u.stats && u.stats.gamesPlayed > 0)
      .map((u) => ({
        id: u.id,
        name: u.displayName,
        avatar: u.avatar,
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

  // ---------- points & shop ----------
  addPoints(userId, n) {
    const user = this.getUser(userId);
    if (!user) return 0;
    user.points = (user.points || 0) + n;
    this.save();
    return user.points;
  }

  buy(userId, itemId) {
    const user = this.getUser(userId);
    if (!user) throw new Error('No such user.');
    const item = shop.BY_ID[itemId];
    if (!item) throw new Error('That item does not exist.');
    user.owned ||= [];
    if (user.owned.includes(itemId)) throw new Error('You already own that.');
    if ((user.points || 0) < item.price) throw new Error(`You need ${item.price - (user.points || 0)} more points.`);
    user.points -= item.price;
    user.owned.push(itemId);
    this.save();
    return user;
  }

  /** Mark the tutorial as finished; returns true the first time only. */
  completeTutorial(userId) {
    const user = this.getUser(userId);
    if (!user || user.tutorialDone) return false;
    user.tutorialDone = true;
    this.save();
    return true;
  }

  recordGame(userId, { won, cardsPlayed = 0, stockPlayed = 0, points = 0 }) {
    const user = this.getUser(userId);
    if (!user) return;
    user.points = (user.points || 0) + points;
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
    avatar: user.avatar,
    stats: user.stats,
    createdAt: user.createdAt,
    points: user.points || 0,
    owned: user.owned || [],
    showOnLeaderboard: user.showOnLeaderboard !== false,
  };
}

module.exports = { Store, publicProfile, USERNAME_RE };
