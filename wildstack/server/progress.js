'use strict';
// Progression bonuses beyond levels: a daily challenge, a first-win-of-the-day bonus, achievements
// (badges), weekly stats for the weekly leaderboard / Player of the Week, and seasonal events.
//
// Days and weeks follow GAME_TIMEZONE (an IANA name like "Australia/Sydney"; defaults to the
// server's own time zone), so "today" matches the players' clock. Weeks start on Monday.

const TZ = process.env.GAME_TIMEZONE || process.env.TZ || undefined;

// ---------- dates ----------
/** 'YYYY-MM-DD' for a moment in the game's time zone. */
function dayKey(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return parts; // en-CA formats as YYYY-MM-DD
}
/** The Monday that starts the week containing `day` ('YYYY-MM-DD'). */
function weekKey(day = dayKey()) {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
  return t.toISOString().slice(0, 10);
}
function previousWeekKey(week = weekKey()) {
  const [y, m, d] = week.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 7)).toISOString().slice(0, 10);
}
function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// ---------- daily challenges ----------
// Each test gets the facts of one finished round (see roundFacts in index.js) plus today's tally.
// All of them can be done in a normal game with default rules, against people or the computer.
const CHALLENGE_XP = 75;
const CHALLENGES = [
  { id: 'win', text: 'Win a round', test: (f) => f.won },
  { id: 'streak2', text: 'Get a 🔥 Hot Streak (2 stockpile cards in one turn)', test: (f) => f.bestTurn >= 2 },
  { id: 'streak3', text: 'Play 3 stockpile cards in one turn', test: (f) => f.bestTurn >= 3 },
  { id: 'stock8', text: 'Play 8 stockpile cards in one round', test: (f) => f.stockPlayed >= 8 },
  { id: 'cards25', text: 'Play 25 cards onto build piles in one round', test: (f) => f.cardsPlayed >= 25 },
  { id: 'nowild', text: 'Win a round without playing a wild card', test: (f) => f.won && f.wildsPlayed === 0 },
  { id: 'wilds3', text: 'Play 3 wild cards in one round', test: (f) => f.wildsPlayed >= 3 },
  { id: 'rounds3', text: 'Finish 3 rounds today', test: (f, today) => today.rounds >= 3 },
  { id: 'beatnormal', text: 'Win against a Normal or Hard computer player, or a person', test: (f) => f.won && (f.vsHuman || f.toughestBot === 'normal' || f.toughestBot === 'hard') },
  { id: 'podium', text: 'Finish in the top two of a round with 3 or more players', test: (f) => f.players >= 3 && f.place && f.place <= 2 },
];
function challengeFor(day = dayKey()) {
  return CHALLENGES[hash('wildstack-daily:' + day) % CHALLENGES.length];
}

// ---------- achievements ----------
// `test(f, user)` runs after the round's stats are saved. Some unlock a special avatar frame.
const ACHIEVEMENTS = [
  { id: 'first_win', icon: '🏆', name: 'First win', desc: 'Win your first round', xp: 50, test: (f) => f.won },
  { id: 'tutorial', icon: '🎓', name: 'Graduate', desc: 'Finish the tutorial', xp: 25, test: (f) => f.tutorial },
  { id: 'people', icon: '🤝', name: 'Table talk', desc: 'Win a round against another person', xp: 50, test: (f) => f.won && f.vsHuman },
  { id: 'giant', icon: '🧠', name: 'Giant slayer', desc: 'Beat a Hard computer player', xp: 100, test: (f) => f.won && f.toughestBot === 'hard' },
  { id: 'hot', icon: '🔥', name: 'Hot Streak', desc: 'Play 2 stockpile cards in one turn', xp: 25, test: (f) => f.bestTurn >= 2 },
  { id: 'fire', icon: '⚡', name: 'On Fire', desc: 'Play 3 stockpile cards in one turn', xp: 50, test: (f) => f.bestTurn >= 3 },
  { id: 'unstoppable', icon: '🚀', name: 'Unstoppable', desc: 'Play 4 stockpile cards in one turn', xp: 100, test: (f) => f.bestTurn >= 4 },
  { id: 'legendary', icon: '👑', name: 'Legendary', desc: 'Play 5 stockpile cards in one turn', xp: 200, reward: 'Crown ring frame', test: (f) => f.bestTurn >= 5 },
  { id: 'purist', icon: '🎯', name: 'Purist', desc: 'Win without playing a wild card', xp: 100, test: (f) => f.won && f.wildsPlayed === 0 },
  { id: 'demolition', icon: '💣', name: 'Demolition', desc: 'Blow up a build pile with a bomb', xp: 25, test: (f) => f.bombsPlayed > 0 },
  { id: 'kaboom', icon: '💥', name: 'Kaboom', desc: 'Blow up a build pile of 10 or more cards', xp: 75, test: (f) => f.biggestBomb >= 10 },
  { id: 'streak3', icon: '📈', name: 'Hat trick', desc: 'Win 3 rounds in a row', xp: 100, test: (f, u) => (u.stats?.currentStreak || 0) >= 3 },
  { id: 'streak5', icon: '🌟', name: 'Champion', desc: 'Win 5 rounds in a row', xp: 250, reward: 'Champion ring frame', test: (f, u) => (u.stats?.currentStreak || 0) >= 5 },
  { id: 'rounds10', icon: '🃏', name: 'Regular', desc: 'Play 10 rounds', xp: 50, test: (f, u) => (u.stats?.gamesPlayed || 0) >= 10 },
  { id: 'rounds50', icon: '🎴', name: 'Card shark', desc: 'Play 50 rounds', xp: 150, test: (f, u) => (u.stats?.gamesPlayed || 0) >= 50 },
  { id: 'rounds100', icon: '💯', name: 'Centurion', desc: 'Play 100 rounds', xp: 300, test: (f, u) => (u.stats?.gamesPlayed || 0) >= 100 },
  { id: 'wins25', icon: '🥇', name: 'Winner', desc: 'Win 25 rounds', xp: 200, test: (f, u) => (u.stats?.wins || 0) >= 25 },
  { id: 'daily7', icon: '📅', name: 'Daily devotee', desc: 'Complete 7 daily challenges', xp: 150, test: (f, u) => (u.dailyDone || 0) >= 7 },
  { id: 'collector', icon: '🎨', name: 'Collector', desc: 'Unlock every deck', xp: 300, test: (f, u, ctx) => ctx.ownsAllDecks },
];
const ACH_BY_ID = Object.fromEntries(ACHIEVEMENTS.map((a) => [a.id, a]));

// ---------- seasonal events ----------
// Finish a round while an event is on to unlock its items for good. Dates are MM-DD in the game's
// time zone; an event can run over New Year.
const EVENTS = [
  { id: 'valentines', icon: '💘', name: "Valentine's", from: '02-07', to: '02-21', items: ['frame-hearts'] },
  { id: 'halloween', icon: '🎃', name: 'Halloween', from: '10-15', to: '11-05', items: ['frame-pumpkin', 'table-haunted'] },
  { id: 'festive', icon: '🎄', name: 'Festive season', from: '12-01', to: '01-06', items: ['frame-snow', 'table-festive', 'deck-festive', 'frame-santa'] },
  { id: 'summer', icon: '☀️', name: 'Summer holidays', from: '01-10', to: '02-02', items: ['frame-sun', 'table-beach'] },
  // Easter moves every year: from Good Friday to the Monday a week after Easter.
  { id: 'easter', icon: '🐣', name: 'Easter', easter: [-2, 8], items: ['frame-bunny', 'table-meadow'] },
  // Wildstack's birthday (first launched 28 November 2026): double XP all week.
  { id: 'birthday', icon: '🎂', name: 'Wildstack birthday week', from: '11-24', to: '11-30', items: ['frame-party', 'table-party'], xpMultiplier: 2 },
];
/** Easter Sunday for a year (Gregorian calendar), as a UTC date. */
function easterSunday(year) {
  const a = year % 19; const b = Math.floor(year / 100); const c = year % 100;
  const d = Math.floor(b / 4); const e = b % 4; const f = Math.floor((b + 8) / 25); const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30; const i = Math.floor(c / 4); const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7; const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31); const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}
/** An event's first and last day (MM-DD) in a given year. */
function eventDates(e, year) {
  if (!e.easter) return { from: e.from, to: e.to };
  const sun = easterSunday(year);
  const md = (offset) => new Date(sun.getTime() + offset * 86400000).toISOString().slice(5, 10);
  return { from: md(e.easter[0]), to: md(e.easter[1]) };
}
function activeEvents(day = dayKey()) {
  const md = day.slice(5);
  const year = Number(day.slice(0, 4));
  return EVENTS.filter((e) => {
    const { from, to } = eventDates(e, year);
    return from <= to ? md >= from && md <= to : md >= from || md <= to;
  });
}
/** Round XP multiplier from events (e.g. double XP in the birthday week). */
function xpMultiplier(day = dayKey()) {
  return activeEvents(day).reduce((m, e) => Math.max(m, e.xpMultiplier || 1), 1);
}

// ---------- festive presents ----------
// During the festive season every finished round earns a wrapped present. The tier is rolled when the
// round ends; the XP is only added when the player unwraps it (or, if they never do, at their next round).
const PRESENT_TIERS = [
  { id: 'small', name: 'Small present', chance: 0.6, min: 20, max: 35 },
  { id: 'medium', name: 'Big present', chance: 0.3, min: 60, max: 90 },
  { id: 'golden', name: 'Golden present', chance: 0.1, min: 150, max: 220 },
];
function rollPresent(rand = Math.random) {
  let r = rand();
  let tier = PRESENT_TIERS[PRESENT_TIERS.length - 1];
  for (const t of PRESENT_TIERS) { if (r < t.chance) { tier = t; break; } r -= t.chance; }
  const xp = tier.min + Math.floor(rand() * (tier.max - tier.min + 1));
  return { id: require('crypto').randomBytes(9).toString('base64url'), tier: tier.id, xp, at: new Date().toISOString() };
}
/** Unwrap the player's present: adds its XP. Returns { tier, xp } or null if there's no such present. */
function openPresent(user, id) {
  const p = user.present;
  if (!p || !id || p.id !== id) return null;
  user.present = null;
  user.xp = (user.xp || 0) + p.xp;
  thisWeek(user).xp += p.xp;
  return { tier: p.tier, xp: p.xp };
}

// ---------- per-user bookkeeping ----------
function today(user, day = dayKey()) {
  if (!user.daily || user.daily.day !== day) user.daily = { day, rounds: 0, challenge: false, firstWin: false };
  return user.daily;
}
/** Make sure user.weekly is this week's tally, keeping last week's as user.lastWeek. */
function thisWeek(user, week = weekKey()) {
  if (!user.weekly || user.weekly.week !== week) {
    if (user.weekly && user.weekly.week === previousWeekKey(week)) user.lastWeek = user.weekly;
    else if (user.weekly && user.weekly.week !== week) user.lastWeek = null;
    user.weekly = { week, played: 0, wins: 0, xp: 0 };
  }
  return user.weekly;
}
/** A user's tally for a given week (this week's, last week's, or zero). */
function weekStats(user, week) {
  if (user.weekly && user.weekly.week === week) return user.weekly;
  if (user.lastWeek && user.lastWeek.week === week) return user.lastWeek;
  return { week, played: 0, wins: 0, xp: 0 };
}

/**
 * Apply one finished round to a signed-in user (after recordGame saved the stats).
 * facts: { won, place, players, vsHuman, toughestBot, stockPlayed, cardsPlayed, wildsPlayed,
 *          bombsPlayed, biggestBomb, bestTurn, tutorial, winXp }
 * ctx:   { ownsAllDecks: () => boolean, grantItem: (id) => boolean }
 * Returns { bonuses: [{label, xp}], achievements: [{id, icon, name, xp, reward}], eventItems: [id] }
 * and adds the bonus XP to the user (and this week's tally).
 */
function applyRound(user, facts, ctx) {
  const day = ctx.day || dayKey();
  const t = today(user, day);
  const w = thisWeek(user);
  t.rounds += 1;
  const bonuses = [];
  if (facts.won && !t.firstWin && facts.winXp > 0) {
    t.firstWin = true;
    bonuses.push({ label: '🌅 First win of the day (double win XP)', xp: facts.winXp });
  }
  const ch = challengeFor(day);
  if (!t.challenge && ch.test(facts, t)) {
    t.challenge = true;
    user.dailyDone = (user.dailyDone || 0) + 1;
    bonuses.push({ label: `📅 Daily challenge: ${ch.text}`, xp: CHALLENGE_XP });
  }
  // Seasonal items: finishing a round during an event unlocks them for good.
  const eventItems = [];
  for (const e of activeEvents(day)) for (const id of e.items) if (ctx.grantItem(id)) eventItems.push(id);
  // Achievements (checked after the daily challenge so "Daily devotee" can unlock straight away).
  user.achievements ||= {};
  const achievements = [];
  const actx = { ownsAllDecks: ctx.ownsAllDecks() };
  for (const a of ACHIEVEMENTS) {
    if (user.achievements[a.id] || !a.test(facts, user, actx)) continue;
    user.achievements[a.id] = new Date().toISOString();
    achievements.push({ id: a.id, icon: a.icon, name: a.name, xp: a.xp, reward: a.reward || null });
  }
  // A present left wrapped from an earlier round is opened for you now, so it's never lost.
  if (user.present) {
    const old = user.present;
    user.present = null;
    bonuses.push({ label: '🎁 Present you hadn\'t unwrapped', xp: old.xp });
  }
  let present = null;
  if (activeEvents(day).some((e) => e.id === 'festive') && !facts.tutorial) {
    user.present = (ctx.rollPresent || rollPresent)();
    present = { id: user.present.id, tier: user.present.tier };
  }
  const extra = bonuses.reduce((n, b) => n + b.xp, 0) + achievements.reduce((n, a) => n + a.xp, 0);
  user.xp = (user.xp || 0) + extra;
  w.xp += extra;
  return { bonuses, achievements, eventItems, extraXp: extra, present };
}

/** Record a finished round in this week's tally (called alongside recordGame). */
function recordWeek(user, { won, xp }) {
  const w = thisWeek(user);
  w.played += 1;
  if (won) w.wins += 1;
  w.xp += xp || 0;
}

/** What the player's own browser gets: today's challenge and progress, badges, events. */
function progressFor(user) {
  const day = dayKey();
  const t = user.daily && user.daily.day === day ? user.daily : { rounds: 0, challenge: false, firstWin: false };
  const ch = challengeFor(day);
  return {
    daily: { day, challenge: ch.text, challengeXp: CHALLENGE_XP, done: !!t.challenge, firstWinDone: !!t.firstWin, rounds: t.rounds },
    achievements: Object.keys(user.achievements || {}),
    showcase: user.showcase && (user.achievements || {})[user.showcase] ? user.showcase : null,
    week: weekStats(user, weekKey()),
    present: user.present ? { id: user.present.id, tier: user.present.tier } : null,
  };
}

/** The badge a player shows next to their name, if they picked one. */
function badgeFor(user) {
  const id = user && user.showcase;
  return id && user.achievements && user.achievements[id] && ACH_BY_ID[id] ? ACH_BY_ID[id].icon : null;
}

/** Catalog sent to browsers (no test functions). */
function catalog() {
  const day = dayKey();
  return {
    achievements: ACHIEVEMENTS.map(({ id, icon, name, desc, xp, reward }) => ({ id, icon, name, desc, xp, reward: reward || null })),
    events: EVENTS.map((e) => ({ id: e.id, icon: e.icon, name: e.name, items: e.items, xpMultiplier: e.xpMultiplier || 1, ...eventDates(e, Number(day.slice(0, 4))) })),
    activeEvents: activeEvents(day).map((e) => e.id),
    challengeXp: CHALLENGE_XP,
    presentTiers: PRESENT_TIERS.map(({ id, name, chance, min, max }) => ({ id, name, chance, min, max })),
  };
}

module.exports = {
  dayKey, weekKey, previousWeekKey, challengeFor, CHALLENGES, ACHIEVEMENTS, ACH_BY_ID, EVENTS, activeEvents, xpMultiplier, easterSunday, eventDates, PRESENT_TIERS, rollPresent, openPresent,
  applyRound, recordWeek, progressFor, badgeFor, weekStats, catalog, today,
};
