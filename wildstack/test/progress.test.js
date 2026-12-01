'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const progress = require('../server/progress');
const shop = require('../server/shop');
const { Store } = require('../server/store');

const ctx = (user) => ({
  grantItem: (id) => { user.owned ||= []; if (user.owned.includes(id)) return false; user.owned.push(id); return true; },
  ownsAllDecks: () => false,
});
const facts = (over = {}) => ({
  won: true, place: 1, players: 2, vsHuman: true, toughestBot: null, stockPlayed: 9, cardsPlayed: 30,
  wildsPlayed: 0, bombsPlayed: 0, biggestBomb: 0, bestTurn: 3, tutorial: false, winXp: 80, ...over,
});

test('dates: days, Monday-based weeks, events across New Year', () => {
  assert.match(progress.dayKey(), /^\d{4}-\d{2}-\d{2}$/);
  assert.strictEqual(progress.weekKey('2026-12-02'), '2026-11-30', 'a Wednesday belongs to the week starting Monday');
  assert.strictEqual(progress.weekKey('2026-11-30'), '2026-11-30');
  assert.strictEqual(progress.weekKey('2026-12-06'), '2026-11-30', 'Sunday is the end of the week');
  assert.strictEqual(progress.previousWeekKey('2026-11-30'), '2026-11-23');
  assert.deepStrictEqual(progress.activeEvents('2026-12-25').map((e) => e.id), ['festive']);
  assert.deepStrictEqual(progress.activeEvents('2027-01-03').map((e) => e.id), ['festive'], 'runs over New Year');
  assert.deepStrictEqual(progress.activeEvents('2026-10-31').map((e) => e.id), ['halloween']);
  assert.deepStrictEqual(progress.activeEvents('2026-06-01'), []);
  // The daily challenge is the same for everyone on a given day, and changes between days.
  assert.strictEqual(progress.challengeFor('2026-12-01').id, progress.challengeFor('2026-12-01').id);
  const ids = new Set(Array.from({ length: 30 }, (_, i) => progress.challengeFor(`2026-12-${String(i + 1).padStart(2, '0')}`).id));
  assert.ok(ids.size >= 5, 'a good mix of challenges over a month');
});

test('every daily challenge can be completed', () => {
  for (const c of progress.CHALLENGES) {
    const f = facts({ wildsPlayed: c.id === 'wilds3' ? 3 : 0, players: 3 });
    assert.ok(c.test(f, { rounds: 3 }), c.id);
  }
});

test('first win of the day, daily challenge and achievements: once each, with XP', () => {
  const user = { xp: 0, stats: { gamesPlayed: 1, wins: 1, currentStreak: 1 } };
  const ch = progress.challengeFor();
  const f = facts({ wildsPlayed: ch.id === 'wilds3' ? 3 : 0 });
  let r = progress.applyRound(user, f, ctx(user));
  for (let i = 0; i < 2 && !user.daily.challenge; i++) r = { ...r, ...progress.applyRound(user, f, ctx(user)) }; // "finish 3 rounds" needs more rounds
  assert.ok(user.daily.firstWin, 'first win bonus taken');
  assert.ok(user.daily.challenge, "today's challenge done");
  assert.strictEqual(user.dailyDone, 1);
  assert.ok(user.achievements.first_win && user.achievements.people && user.achievements.fire && user.achievements.purist !== undefined);
  // Nothing is awarded twice. (In the festive season each round also brings a present; that's tested separately.)
  user.present = null;
  const again = progress.applyRound(user, f, ctx(user));
  assert.deepStrictEqual(again.bonuses, []);
  assert.deepStrictEqual(again.achievements, []);
  assert.strictEqual(again.extraXp, 0);
  assert.ok(user.xp > 0 && user.weekly.xp === user.xp, 'bonus XP counts toward the week too');
  // A new day brings a fresh first-win bonus.
  user.daily.day = '2000-01-01';
  const nextDay = progress.applyRound(user, f, ctx(user));
  assert.ok(nextDay.bonuses.some((b) => /First win/.test(b.label) && b.xp === 80));
});

test('Legendary unlocks the Crown ring; seasonal items are kept for good', () => {
  const user = { xp: 0, stats: { gamesPlayed: 1 } };
  const r = progress.applyRound(user, facts({ won: false, place: null, bestTurn: 5, winXp: 0 }), ctx(user));
  assert.ok(r.achievements.some((a) => a.id === 'legendary' && a.reward));
  assert.ok(shop.ownedIds(user).includes('frame-crown'));
  assert.ok(!shop.ownedIds(user).includes('frame-champion'));
  const live = progress.activeEvents().flatMap((e) => e.items);
  assert.deepStrictEqual(r.eventItems, live, 'any event on today hands out its items');
  for (const id of live) assert.ok(shop.ownedIds(user).includes(id));
});

test('weekly leaderboard, Player of the Week and the pinned badge', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wildstack-progress-'));
  const s = new Store(dir);
  const a = s.register('ann', 'secret123');
  const b = s.register('ben', 'secret123');
  s.recordGame(a.id, { won: true, xp: 100 });
  s.recordGame(b.id, { won: false, xp: 20 });
  const week = s.leaderboard('week');
  assert.deepStrictEqual(week.map((r) => [r.name, r.wins]), [['ann', 1], ['ben', 0]]);
  assert.strictEqual(s.playerOfWeek(), null, 'nobody played last week');
  // Pretend Ben dominated last week.
  s.getUser(b.id).lastWeek = { week: progress.previousWeekKey(), played: 6, wins: 5, xp: 400 };
  s._potw = null;
  assert.strictEqual(s.playerOfWeek().name, 'ben');
  // Badges: only earned ones can be pinned.
  assert.throws(() => s.updateProfile(a.id, { showcase: 'legendary' }), /haven't earned/);
  s.getUser(a.id).achievements = { first_win: 'x' };
  s.updateProfile(a.id, { showcase: 'first_win' });
  assert.strictEqual(progress.badgeFor(s.getUser(a.id)), '🏆');
  assert.strictEqual(s.leaderboard('week')[0].badge, '🏆');
  s.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('festive presents: random tiers, rolled at round end, XP added only when unwrapped', () => {
  // Tier odds and XP ranges.
  const seen = { small: 0, medium: 0, golden: 0 };
  for (let i = 0; i < 3000; i++) {
    const p = progress.rollPresent();
    const t = progress.PRESENT_TIERS.find((x) => x.id === p.tier);
    assert.ok(p.xp >= t.min && p.xp <= t.max, `${p.tier} ${p.xp}`);
    seen[p.tier]++;
  }
  assert.ok(seen.small > 1500 && seen.medium > 700 && seen.golden > 180 && seen.golden < 450, JSON.stringify(seen));
  assert.strictEqual(progress.rollPresent(() => 0.95).tier, 'golden');
  assert.strictEqual(progress.rollPresent(() => 0.1).tier, 'small');

  // Only during the festive season, and not for the tutorial.
  const user = { username: 'pia', xp: 0 };
  const c = (day) => ({ ...ctx(user), day, rollPresent: () => ({ id: 'abc', tier: 'medium', xp: 50, at: 'x' }) });
  assert.strictEqual(progress.applyRound(user, facts(), c('2026-07-10')).present, null);
  assert.strictEqual(progress.applyRound(user, facts({ tutorial: true }), c('2026-12-20')).present, null);
  const r = progress.applyRound(user, facts(), c('2026-12-20'));
  assert.deepStrictEqual(r.present, { id: 'abc', tier: 'medium' }, 'the browser is told the tier, not the XP');
  assert.deepStrictEqual(progress.progressFor(user).present, { id: 'abc', tier: 'medium' });

  // Unwrapping adds the XP once; wrong ids do nothing.
  const xp = user.xp;
  assert.strictEqual(progress.openPresent(user, 'nope'), null);
  assert.strictEqual(progress.openPresent(user, ''), null);
  assert.deepStrictEqual(progress.openPresent(user, 'abc'), { tier: 'medium', xp: 50 });
  assert.strictEqual(user.xp, xp + 50);
  assert.strictEqual(progress.openPresent(user, 'abc'), null, 'can only be opened once');

  // A present left wrapped is added at the next round instead of being lost.
  progress.applyRound(user, facts(), c('2026-12-21'));
  const next = progress.applyRound(user, facts(), c('2026-07-11'));
  assert.ok(next.bonuses.some((b) => /Present you hadn't unwrapped/.test(b.label) && b.xp === 50));
  assert.strictEqual(user.present, null);
});

test('seasonal events: Easter moves with the calendar; birthday week doubles round XP', () => {
  assert.deepStrictEqual([2026, 2027, 2028, 2029].map((y) => progress.easterSunday(y).toISOString().slice(0, 10)),
    ['2026-04-05', '2027-03-28', '2028-04-16', '2029-04-01']);
  const easter = progress.EVENTS.find((e) => e.id === 'easter');
  assert.deepStrictEqual(progress.eventDates(easter, 2027), { from: '03-26', to: '04-05' }, 'Good Friday to the Monday after next');
  assert.deepStrictEqual(progress.activeEvents('2027-03-26').map((e) => e.id), ['easter']);
  assert.deepStrictEqual(progress.activeEvents('2027-04-06').map((e) => e.id), []);
  assert.deepStrictEqual(progress.activeEvents('2027-01-20').map((e) => e.id), ['summer']);
  assert.deepStrictEqual(progress.activeEvents('2027-11-28').map((e) => e.id), ['birthday']);
  assert.strictEqual(progress.xpMultiplier('2027-11-28'), 2);
  assert.strictEqual(progress.xpMultiplier('2027-06-01'), 1);
  // Events never overlap, and every event item exists in the shop.
  for (let d = new Date('2027-01-01T00:00:00Z'); d < new Date('2028-01-01T00:00:00Z'); d = new Date(d.getTime() + 86400000)) {
    assert.ok(progress.activeEvents(d.toISOString().slice(0, 10)).length <= 1, d.toISOString());
  }
  for (const e of progress.EVENTS) for (const id of e.items) assert.ok(shop.BY_ID[id], id);
});
