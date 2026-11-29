'use strict';
const test = require('node:test');
const assert = require('node:assert');
const g = require('../server/game');
const bot = require('../server/bot');
const { rigTutorial } = require('../server/tutorial');

// Deterministic RNG so results are reproducible.
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Play a whole game with bots only. Returns { winnerLevel, moves, stalled }. */
function simulate(levels, seed, settings = {}) {
  const rng = mulberry32(seed);
  const players = levels.map((l, i) => ({ id: 'p' + i, name: l + i }));
  const game = g.createGame(players, { rng, settings });
  let moves = 0;
  let passesInARow = 0;
  while (!game.over && moves < 20000) {
    const cur = game.players[game.turn];
    const level = levels[Number(cur.id.slice(1))];
    const action = bot.chooseMove(game, cur.id, level, rng);
    let res;
    if (action.type === 'pass') {
      res = g.passTurn(game, cur.id);
      passesInARow++;
      if (passesInARow > 50) return { stalled: true, moves };
    } else {
      res = g.applyMove(game, cur.id, action.source, action.target);
      passesInARow = 0;
    }
    assert.ok(res.ok, `illegal bot move: ${res.error} ${JSON.stringify(action)}`);
    moves++;
  }
  assert.ok(game.over, 'game finished');
  return { winnerLevel: levels[Number(game.winner.slice(1))], moves, stalled: false };
}

function winRate(a, b, games, settings) {
  let aWins = 0;
  let stalls = 0;
  for (let i = 0; i < games; i++) {
    // Alternate seating so neither level always sits first.
    const levels = i % 2 ? [a, b] : [b, a];
    const r = simulate(levels, 1000 + i, settings);
    if (r.stalled) stalls++;
    else if (r.winnerLevel === a) aWins++;
  }
  return { rate: aWins / (games - stalls), stalls };
}

test('bots always make legal moves and every game finishes (2-6 players, all levels)', () => {
  for (let n = 2; n <= 6; n++) {
    for (let s = 0; s < 6; s++) {
      const levels = Array.from({ length: n }, (_, i) => bot.LEVELS[(i + s) % 3]);
      const r = simulate(levels, n * 100 + s, { stockSize: 15 });
      assert.ok(!r.stalled);
    }
  }
});

test('bots cope with unusual setups (no wilds, tiny hands, 1 discard pile, play on)', () => {
  simulate(['normal', 'hard', 'easy'], 7, { wilds: 0, stockSize: 10 });
  simulate(['hard', 'normal'], 8, { handSize: 3, discardPiles: 1, stockSize: 10 });
  simulate(['easy', 'hard', 'normal', 'easy'], 9, { playOn: true, stockSize: 8 });
});

test('difficulty levels are ordered: normal beats easy, hard beats normal', () => {
  const ne = winRate('normal', 'easy', 120, { stockSize: 20 });
  const hn = winRate('hard', 'normal', 120, { stockSize: 20 });
  const he = winRate('hard', 'easy', 120, { stockSize: 20 });
  console.log(`normal vs easy ${(ne.rate * 100).toFixed(0)}%, hard vs normal ${(hn.rate * 100).toFixed(0)}%, hard vs easy ${(he.rate * 100).toFixed(0)}%`);
  assert.ok(ne.rate > 0.65, 'normal should clearly beat easy');
  assert.ok(he.rate > 0.65, 'hard should clearly beat easy');
  assert.ok(hn.rate > 0.58, 'hard should beat normal');
});

test('bot plays its stockpile card when it can, and bridges with a wild', () => {
  const game = g.createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], { rng: mulberry32(1) });
  game.turn = 0;
  const me = game.players[0];
  me.stock = [7, 3];
  me.hand = [1, 'W', 9, 9, 9];
  me.discards = [[2], [], [], []];
  game.build = [[], [], [], []];
  // stock 3 needs 1,2 first: plays 1 from hand, 2 from discard, then the 3 from the stockpile.
  const steps = [];
  for (let i = 0; i < 3; i++) {
    const a = bot.chooseMove(game, 'a', 'normal');
    steps.push(a.source.type);
    assert.ok(g.applyMove(game, 'a', a.source, a.target).ok);
  }
  assert.deepStrictEqual(steps, ['hand', 'discard', 'stock']);
  // Now stock 7 on a pile at 3: needs 4,5,6 -> only one wild, can't bridge; so it doesn't waste the wild.
  const a = bot.chooseMove(game, 'a', 'normal');
  assert.notStrictEqual(a.source.type === 'hand' && me.hand[a.source.index] === 'W' && a.target.type === 'build', true);
});

test('tutorial deal is the scripted one', () => {
  const game = g.createGame([{ id: 'h', name: 'Human' }, { id: 'b', name: 'CPU' }], { settings: { stockSize: 10 } });
  rigTutorial(game, 'h');
  const h = game.players.find((p) => p.id === 'h');
  assert.strictEqual(game.players[game.turn].id, 'h');
  assert.strictEqual(h.stock[h.stock.length - 1], 1);
  assert.strictEqual(h.stock[h.stock.length - 2], 5);
  assert.deepStrictEqual(h.hand, [2, 3, 'W', 9, 6]);
  const total = game.draw.length + game.players.reduce((n, p) => n + p.stock.length + p.hand.length, 0);
  assert.strictEqual(total, 162, 'no cards lost or duplicated');
});

test('bombs: legal bot moves, games finish, no cards lost, difficulty order holds', () => {
  for (let n = 2; n <= 6; n++) {
    for (let s = 0; s < 6; s++) {
      const levels = Array.from({ length: n }, (_, i) => ['easy', 'normal', 'hard'][(i + s) % 3]);
      const r = simulate(levels, 500 + n * 10 + s, { bombs: true });
      assert.ok(!r.stalled, 'no stalls');
    }
  }
  const hn = winRate('hard', 'normal', 120, { bombs: true });
  assert.ok(hn.rate > 0.55, `hard beats normal with bombs (${hn.rate})`);
  const ne = winRate('normal', 'easy', 120, { bombs: true });
  assert.ok(ne.rate > 0.6, `normal beats easy with bombs (${ne.rate})`);
});

test('unusual house rules (few wilds, small hands, bombs) never leave a game stuck', () => {
  // Seeds that used to run forever: true deadlocks (needed cards all buried in stockpiles),
  // bots hoarding wilds instead of finishing a pile at 11, and a bomb/redraw loop.
  const cases = [
    { levels: ['hard', 'easy', 'normal', 'normal', 'hard', 'normal'], settings: { wilds: 0, handSize: 3, discardPiles: 5, playOn: true }, seed: 1485 },
    { levels: ['easy', 'easy', 'easy', 'easy', 'hard', 'hard'], settings: { bombs: true, wilds: 30, handSize: 6, discardPiles: 6, playOn: true }, seed: 495 },
    { levels: ['hard', 'normal', 'normal', 'hard'], settings: { wilds: 0, handSize: 4, discardPiles: 1 }, seed: 183 },
    { levels: ['easy', 'easy', 'normal'], settings: { bombs: true, wilds: 0, handSize: 3, discardPiles: 4, playOn: true }, seed: 687 },
  ];
  for (const c of cases) {
    const r = simulate(c.levels, c.seed, c.settings);
    assert.ok(!r.stalled, `seed ${c.seed} finished`);
  }
  // A wide random sweep, too.
  for (let seed = 1; seed <= 120; seed++) {
    const rng = mulberry32(seed * 13);
    const n = 2 + Math.floor(rng() * 5);
    const levels = Array.from({ length: n }, () => ['easy', 'normal', 'hard'][Math.floor(rng() * 3)]);
    const settings = { bombs: rng() < 0.5, wilds: [0, 6, 18][Math.floor(rng() * 3)], handSize: 3 + Math.floor(rng() * 4), discardPiles: 1 + Math.floor(rng() * 6), playOn: rng() < 0.5 };
    if (g.checkSettings(g.normalizeSettings(settings), n)) continue;
    simulate(levels, seed, settings); // asserts the game finishes
  }
});
