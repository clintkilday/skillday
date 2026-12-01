'use strict';
// Levels and unlockable cosmetics. One catalog shared by the server (unlock checks) and the
// browser (fetched from /api/shop).

// ---- free items everyone has ----
const FREE = {
  emoji: ['🙂', '😎', '🤠', '🥳', '😺', '🐶', '🦊', '🐼', '🐸', '🐵', '🦁', '🐯', '🐨', '🐙', '🦄', '🐲',
    '👽', '🤖', '👻', '🎃', '🍕', '🌮', '🍩', '⚽', '🏀', '🎸', '🚀', '⭐', '🌈', '🔥', '💎', '👑',
    '🍞', '🥐', '🧀', '🐧', '🦉', '🐢', '🐝', '🌵',
    'art:catloaf', 'art:muffin', '🐰', '🧟', '🚗', '💲'],
  bg: ['#4d96ff', '#6bcb77', '#ffd93d', '#ff6b6b', '#b06bff', '#ff8fd1', '#2ec4b6', '#ff9f43', '#5f6caf', '#2d3436'],
  deck: ['wildstack', 'classic', 'neon', 'vintage', 'pastel', 'retro', 'noir', 'tropical', 'bold', 'ws-retro', 'ws-neo', 'ws-minimal', 'ws-woodblock'],
  table: ['emerald', 'walnut', 'midnight', 'crimson', 'ocean', 'teal', 'slate', 'sunset', 'wood'],
  music: ['chill'],
  frame: [],
};

// ---- things you unlock by playing ----
// Every round you finish earns XP; XP raises your level; each level unlocks the items listed for it.
// kind decides where it's used; value is what gets stored/applied.
const ITEMS = [
  { id: 'deck-cat', kind: 'deck', value: 'cat', name: 'Cat deck', level: 2 },
  { id: 'emoji-wizard', kind: 'emoji', value: '🧙', name: 'Wizard', level: 2 },
  { id: 'music-party', kind: 'music', value: 'party', name: 'Party', level: 2 },
  { id: 'bg-gold', kind: 'bg', value: 'gold', name: 'Gold', level: 2 },
  { id: 'music-arcade', kind: 'music', value: 'arcade', name: 'Arcade', level: 3 },
  { id: 'emoji-ninja', kind: 'emoji', value: '🥷', name: 'Ninja', level: 3 },
  { id: 'bg-sunset', kind: 'bg', value: 'sunset', name: 'Sunset', level: 3 },
  { id: 'music-pop90s', kind: 'music', value: 'pop90s', name: '90s pop', level: 3 },
  { id: 'table-kitchen', kind: 'table', value: 'kitchen', name: 'Kitchen bench', level: 3 },
  { id: 'deck-animal', kind: 'deck', value: 'animal', name: 'Animal deck', level: 4 },
  { id: 'table-velvet', kind: 'table', value: 'velvet', name: 'Royal velvet', level: 4 },
  { id: 'music-dance', kind: 'music', value: 'dance', name: 'Dance', level: 4 },
  { id: 'emoji-dino', kind: 'emoji', value: '🦖', name: 'Dino', level: 5 },
  { id: 'frame-gold', kind: 'frame', value: 'gold', name: 'Gold ring', level: 5 },
  { id: 'music-rock80s', kind: 'music', value: 'rock80s', name: '80s rock', level: 5 },
  { id: 'table-dining', kind: 'table', value: 'dining', name: 'Dining table', level: 5 },
  { id: 'deck-car', kind: 'deck', value: 'car', name: 'Racing deck', level: 6 },
  { id: 'bg-ocean', kind: 'bg', value: 'deepsea', name: 'Deep sea', level: 6 },
  { id: 'music-rap', kind: 'music', value: 'rap', name: 'Rap beat', level: 6 },
  { id: 'table-desk', kind: 'table', value: 'desk', name: 'Computer desk', level: 6 },
  { id: 'music-jazz', kind: 'music', value: 'jazz', name: 'Jazz club', level: 7 },
  { id: 'emoji-hero', kind: 'emoji', value: '🦸', name: 'Hero', level: 7 },
  { id: 'table-dashboard', kind: 'table', value: 'dashboard', name: 'Car dashboard', level: 7 },
  { id: 'deck-scary', kind: 'deck', value: 'scary', name: 'Scary deck', level: 8 },
  { id: 'table-aurora', kind: 'table', value: 'aurora', name: 'Aurora', level: 8 },
  { id: 'emoji-vampire', kind: 'emoji', value: '🧛', name: 'Vampire', level: 9 },
  { id: 'music-techno', kind: 'music', value: 'techno', name: 'Techno', level: 9 },
  { id: 'table-spaceship', kind: 'table', value: 'spaceship', name: 'Spaceship', level: 9 },
  { id: 'frame-neon', kind: 'frame', value: 'neon', name: 'Neon ring', level: 9 },
  { id: 'deck-meme', kind: 'deck', value: 'meme', name: 'Meme deck', level: 10 },
  { id: 'bg-rainbow', kind: 'bg', value: 'rainbow', name: 'Rainbow', level: 10 },
  { id: 'music-meme', kind: 'music', value: 'meme', name: 'Meme', level: 10 },
  { id: 'table-meme', kind: 'table', value: 'meme', name: 'Meme', level: 10 },
  { id: 'deck-royal', kind: 'deck', value: 'royal', name: 'Royal deck', level: 11 },
  { id: 'music-zen', kind: 'music', value: 'zen', name: 'Zen garden', level: 11 },
  { id: 'emoji-astronaut', kind: 'emoji', value: '🧑‍🚀', name: 'Astronaut', level: 12 },
  { id: 'table-marble', kind: 'table', value: 'marble', name: 'Marble', level: 12 },
  { id: 'deck-candy', kind: 'deck', value: 'candy', name: 'Candy deck', level: 13 },
  { id: 'frame-flame', kind: 'frame', value: 'flame', name: 'Flame ring', level: 13 },
  { id: 'bg-galaxy', kind: 'bg', value: 'galaxy', name: 'Galaxy', level: 14 },
  { id: 'emoji-phoenix', kind: 'emoji', value: '🐦‍🔥', name: 'Phoenix', level: 14 },
  { id: 'deck-galaxy', kind: 'deck', value: 'galaxy', name: 'Galaxy deck', level: 15 },
  { id: 'frame-rainbow', kind: 'frame', value: 'rainbow', name: 'Rainbow ring', level: 15 },
  { id: 'emoji-gem-crown', kind: 'emoji', value: '🤴', name: 'Royalty', level: 15 },
  // Earned from achievements (see progress.js), not levels.
  { id: 'frame-crown', kind: 'frame', value: 'crown', name: 'Crown ring', achievement: 'legendary' },
  { id: 'frame-champion', kind: 'frame', value: 'champion', name: 'Champion ring', achievement: 'streak5' },
  // Seasonal: finish a round while the event is on to keep these for good.
  { id: 'frame-hearts', kind: 'frame', value: 'hearts', name: 'Hearts ring', event: 'valentines' },
  { id: 'frame-pumpkin', kind: 'frame', value: 'pumpkin', name: 'Pumpkin ring', event: 'halloween' },
  { id: 'table-haunted', kind: 'table', value: 'haunted', name: 'Haunted table', event: 'halloween' },
  { id: 'frame-snow', kind: 'frame', value: 'snow', name: 'Snowfall ring', event: 'festive' },
  { id: 'table-festive', kind: 'table', value: 'festive', name: 'Festive table', event: 'festive' },
  { id: 'deck-festive', kind: 'deck', value: 'festive', name: 'Festive deck', event: 'festive' },
  { id: 'frame-santa', kind: 'frame', value: 'santa', name: 'Santa hat', event: 'festive' },
  { id: 'frame-sun', kind: 'frame', value: 'sun', name: 'Sunshine ring', event: 'summer' },
  { id: 'table-beach', kind: 'table', value: 'beach', name: 'Beach table', event: 'summer' },
  { id: 'frame-bunny', kind: 'frame', value: 'bunny', name: 'Bunny ears', event: 'easter' },
  { id: 'table-meadow', kind: 'table', value: 'meadow', name: 'Spring meadow table', event: 'easter' },
  { id: 'frame-party', kind: 'frame', value: 'party', name: 'Party hat', event: 'birthday' },
  { id: 'table-party', kind: 'table', value: 'party', name: 'Birthday table', event: 'birthday' },
];
const BY_ID = Object.fromEntries(ITEMS.map((i) => [i.id, i]));
// What items used to cost in the old points shop (to convert old points balances into XP).
const OLD_PRICES = {
  'emoji-wizard': 60, 'emoji-ninja': 60, 'emoji-dino': 60, 'emoji-hero': 80, 'emoji-vampire': 80, 'emoji-astronaut': 100,
  'emoji-phoenix': 150, 'emoji-gem-crown': 200, 'bg-gold': 80, 'bg-sunset': 80, 'bg-ocean': 80, 'bg-rainbow': 120,
  'bg-galaxy': 150, 'frame-gold': 100, 'frame-neon': 120, 'frame-flame': 180, 'frame-rainbow': 250, 'deck-royal': 250,
  'deck-candy': 250, 'deck-galaxy': 400, 'table-velvet': 200, 'table-aurora': 300, 'table-marble': 300,
  'music-arcade': 150, 'music-jazz': 200, 'music-zen': 200,
};

// ---- XP and levels ----
const XP = {
  finish: 30, // for playing a round to the end
  win: { human: 120, hard: 120, normal: 75, easy: 45 },
  secondPlace: 0.4, // fraction of the win award for 2nd (play-on mode)
  tutorial: 75, // once, for finishing the tutorial game
};
const MAX_LEVEL = 99;

/** Total XP needed to reach `level` (level 1 = 0, 2 = 60, 3 = 150, 4 = 270, 5 = 420 ... 15 = 3570). */
function xpForLevel(level) {
  return level <= 1 ? 0 : 15 * (level - 1) * (level + 2);
}
function levelFor(xp) {
  let l = 1;
  while (l < MAX_LEVEL && xp >= xpForLevel(l + 1)) l++;
  return l;
}
/** A user's XP. Accounts from before levels existed get their points plus what they spent. */
function xpOf(user) {
  if (typeof user.xp === 'number') return user.xp;
  return (user.points || 0) + (user.owned || []).reduce((n, id) => n + (OLD_PRICES[id] || 0), 0);
}
/** Item ids a user can use: everything up to their level, plus anything bought in the old shop. */
function ownedIds(user) {
  if (!user) return [];
  const lvl = levelFor(xpOf(user));
  const earned = user.achievements || {};
  return [...new Set([
    ...(user.owned || []), // bought in the old shop, or seasonal items earned during an event
    ...ITEMS.filter((i) => (i.level && i.level <= lvl) || (i.achievement && earned[i.achievement])).map((i) => i.id),
  ])];
}
/** Level details for the player's own profile. */
function progress(user) {
  const xp = xpOf(user);
  const level = levelFor(xp);
  return { xp, level, levelXp: xpForLevel(level), nextLevelXp: level < MAX_LEVEL ? xpForLevel(level + 1) : null };
}

/** Is `value` of `kind` usable by someone owning these item ids? */
function canUse(kind, value, owned = []) {
  if ((FREE[kind] || []).includes(value)) return true;
  return ITEMS.some((i) => i.kind === kind && i.value === value && owned.includes(i.id));
}

/**
 * XP for one player at the end of a round.
 * opponents: [{isBot, level}] - the other players in the round.
 * Beating only computer players earns less on easier levels, so XP reflects a real win.
 */
function xpFor({ place, opponents }) {
  const hasHuman = opponents.some((o) => !o.isBot);
  const order = ['easy', 'normal', 'hard'];
  const toughestBot = opponents.filter((o) => o.isBot).map((o) => o.level).sort((a, b) => order.indexOf(b) - order.indexOf(a))[0];
  const winAward = hasHuman ? XP.win.human : XP.win[toughestBot] ?? XP.win.normal;
  let xp = XP.finish;
  if (place === 1) xp += winAward;
  else if (place === 2 && opponents.length >= 2) xp += Math.round(winAward * XP.secondPlace);
  return xp;
}

/** The catalog as sent to browsers. */
function catalog() {
  return { free: FREE, items: ITEMS, xp: XP, levels: Array.from({ length: 31 }, (_, i) => xpForLevel(i)) };
}

module.exports = { FREE, ITEMS, BY_ID, XP, canUse, xpFor, xpForLevel, levelFor, xpOf, ownedIds, progress, catalog };
