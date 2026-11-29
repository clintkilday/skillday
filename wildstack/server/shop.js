'use strict';
// Points and the cosmetics shop. One catalog shared by the server (prices, ownership checks)
// and the browser (fetched from /api/shop).

// ---- free items everyone has ----
const FREE = {
  emoji: ['🙂', '😎', '🤠', '🥳', '😺', '🐶', '🦊', '🐼', '🐸', '🐵', '🦁', '🐯', '🐨', '🐙', '🦄', '🐲',
    '👽', '🤖', '👻', '🎃', '🍕', '🌮', '🍩', '⚽', '🏀', '🎸', '🚀', '⭐', '🌈', '🔥', '💎', '👑',
    '🍞', '🥐', '🧀', '🐧', '🦉', '🐢', '🐝', '🌵',
    'art:catloaf', 'art:muffin', '🐰', '🧟', '🚗', '💲'],
  bg: ['#4d96ff', '#6bcb77', '#ffd93d', '#ff6b6b', '#b06bff', '#ff8fd1', '#2ec4b6', '#ff9f43', '#5f6caf', '#2d3436'],
  deck: ['wildstack', 'classic', 'neon', 'vintage', 'pastel', 'retro', 'noir', 'tropical', 'bold', 'ws-retro', 'ws-neo', 'ws-minimal', 'ws-woodblock'],
  table: ['emerald', 'walnut', 'midnight', 'crimson', 'ocean', 'teal', 'slate', 'sunset'],
  music: ['chill'],
  frame: [],
};

// ---- things you can buy ----
// kind decides where it's used; value is what gets stored/applied.
const ITEMS = [
  // avatar emoji
  { id: 'emoji-wizard', kind: 'emoji', value: '🧙', name: 'Wizard', price: 60 },
  { id: 'emoji-ninja', kind: 'emoji', value: '🥷', name: 'Ninja', price: 60 },
  { id: 'emoji-dino', kind: 'emoji', value: '🦖', name: 'Dino', price: 60 },
  { id: 'emoji-hero', kind: 'emoji', value: '🦸', name: 'Hero', price: 80 },
  { id: 'emoji-vampire', kind: 'emoji', value: '🧛', name: 'Vampire', price: 80 },
  { id: 'emoji-astronaut', kind: 'emoji', value: '🧑‍🚀', name: 'Astronaut', price: 100 },
  { id: 'emoji-phoenix', kind: 'emoji', value: '🐦‍🔥', name: 'Phoenix', price: 150 },
  { id: 'emoji-gem-crown', kind: 'emoji', value: '🤴', name: 'Royalty', price: 200 },
  // avatar backgrounds (gradients)
  { id: 'bg-gold', kind: 'bg', value: 'gold', name: 'Gold', price: 80 },
  { id: 'bg-sunset', kind: 'bg', value: 'sunset', name: 'Sunset', price: 80 },
  { id: 'bg-ocean', kind: 'bg', value: 'deepsea', name: 'Deep sea', price: 80 },
  { id: 'bg-rainbow', kind: 'bg', value: 'rainbow', name: 'Rainbow', price: 120 },
  { id: 'bg-galaxy', kind: 'bg', value: 'galaxy', name: 'Galaxy', price: 150 },
  // avatar frames (also work around photos)
  { id: 'frame-gold', kind: 'frame', value: 'gold', name: 'Gold ring', price: 100 },
  { id: 'frame-neon', kind: 'frame', value: 'neon', name: 'Neon ring', price: 120 },
  { id: 'frame-flame', kind: 'frame', value: 'flame', name: 'Flame ring', price: 180 },
  { id: 'frame-rainbow', kind: 'frame', value: 'rainbow', name: 'Rainbow ring', price: 250 },
  // decks
  { id: 'deck-royal', kind: 'deck', value: 'royal', name: 'Royal deck', price: 250 },
  { id: 'deck-candy', kind: 'deck', value: 'candy', name: 'Candy deck', price: 250 },
  { id: 'deck-galaxy', kind: 'deck', value: 'galaxy', name: 'Galaxy deck', price: 400 },
  // tables
  { id: 'table-velvet', kind: 'table', value: 'velvet', name: 'Royal velvet', price: 200 },
  { id: 'table-aurora', kind: 'table', value: 'aurora', name: 'Aurora', price: 300 },
  { id: 'table-marble', kind: 'table', value: 'marble', name: 'Marble', price: 300 },
  // music
  { id: 'music-arcade', kind: 'music', value: 'arcade', name: 'Arcade', price: 150 },
  { id: 'music-jazz', kind: 'music', value: 'jazz', name: 'Jazz club', price: 200 },
  { id: 'music-zen', kind: 'music', value: 'zen', name: 'Zen garden', price: 200 },
];
const BY_ID = Object.fromEntries(ITEMS.map((i) => [i.id, i]));

/** Is `value` of `kind` usable by someone owning these item ids? */
function canUse(kind, value, owned = []) {
  if ((FREE[kind] || []).includes(value)) return true;
  return ITEMS.some((i) => i.kind === kind && i.value === value && owned.includes(i.id));
}

// ---- points ----
const POINTS = {
  finish: 10, // for playing a round to the end
  win: { human: 100, hard: 100, normal: 50, easy: 25 },
  secondPlace: 0.4, // fraction of the win award for 2nd (play-on mode)
  tutorial: 50, // once, for finishing the tutorial game
};

/**
 * Points for one player at the end of a round.
 * opponents: [{isBot, level}] - the other players in the round.
 * Beating only computer players earns less on easier levels, so points reflect a real win.
 */
function pointsFor({ place, opponents }) {
  const hasHuman = opponents.some((o) => !o.isBot);
  const order = ['easy', 'normal', 'hard'];
  const toughestBot = opponents.filter((o) => o.isBot).map((o) => o.level).sort((a, b) => order.indexOf(b) - order.indexOf(a))[0];
  const winAward = hasHuman ? POINTS.win.human : POINTS.win[toughestBot] ?? POINTS.win.normal;
  let pts = POINTS.finish;
  if (place === 1) pts += winAward;
  else if (place === 2 && opponents.length >= 2) pts += Math.round(winAward * POINTS.secondPlace);
  return pts;
}

/** The catalog as sent to browsers. */
function catalog() {
  return { free: FREE, items: ITEMS, points: POINTS };
}

module.exports = { FREE, ITEMS, BY_ID, POINTS, canUse, pointsFor, catalog };
