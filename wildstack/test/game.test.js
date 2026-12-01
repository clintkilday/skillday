'use strict';
const test = require('node:test');
const assert = require('node:assert');
const g = require('../server/game');

const players = [
  { id: 'a', name: 'Ann' },
  { id: 'b', name: 'Bob' },
];

function fresh(n = 2) {
  const ps = [...players, { id: 'c', name: 'Cy' }, { id: 'd', name: 'Di' }, { id: 'e', name: 'Ed' }].slice(0, n);
  const game = g.createGame(ps);
  // Force player 0 to go first with a full hand, for deterministic tests.
  game.players.forEach((pl) => { game.draw.push(...pl.hand); pl.hand = []; });
  game.turn = 0;
  const p = game.players[0];
  p.hand = game.draw.splice(-5);
  return { game, p };
}

test('deck has 162 cards with 18 wilds', () => {
  const d = g.buildDeck();
  assert.strictEqual(d.length, 162);
  assert.strictEqual(d.filter((c) => c === g.WILD).length, 18);
});

test('deal: stock sizes and starting hand', () => {
  const { game } = fresh(2);
  assert.strictEqual(game.players[0].stock.length, 30);
  assert.strictEqual(g.createGame(fresh(5).game.players).players[0].stock.length, 20);
  const cur = game.players[game.turn];
  assert.strictEqual(cur.hand.length, 5);
});

test('build piles must go 1..12; wilds fill any slot', () => {
  assert.ok(g.canPlayOn(1, []));
  assert.ok(!g.canPlayOn(2, []));
  assert.ok(g.canPlayOn(g.WILD, []));
  assert.ok(g.canPlayOn(3, [1, g.WILD]));
});

test('cannot move on another player\'s turn', () => {
  const { game } = fresh();
  const r = g.applyMove(game, 'b', { type: 'hand', index: 0 }, { type: 'discard', index: 0 });
  assert.strictEqual(r.ok, false);
});

test('playing a card that does not fit is rejected', () => {
  const { game, p } = fresh();
  p.hand = [5, 5, 5, 5, 5];
  const r = g.applyMove(game, 'a', { type: 'hand', index: 0 }, { type: 'build', index: 0 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(p.hand.length, 5);
});

test('discarding ends the turn and the next player draws to 5', () => {
  const { game, p } = fresh();
  game.players[1].hand = [];
  const r = g.applyMove(game, 'a', { type: 'hand', index: 0 }, { type: 'discard', index: 2 });
  assert.ok(r.ok);
  assert.strictEqual(p.discards[2].length, 1);
  assert.strictEqual(game.turn, 1);
  assert.strictEqual(game.players[1].hand.length, 5);
});

test('cannot discard from stockpile or discard pile', () => {
  const { game } = fresh();
  assert.strictEqual(g.applyMove(game, 'a', { type: 'stock' }, { type: 'discard', index: 0 }).ok, false);
});

test('emptying hand mid-turn draws 5 more', () => {
  const { game, p } = fresh();
  p.hand = [1];
  const r = g.applyMove(game, 'a', { type: 'hand', index: 0 }, { type: 'build', index: 0 });
  assert.ok(r.ok);
  assert.strictEqual(p.hand.length, 5);
});

test('completed pile at 12 is cleared and recycled when deck runs out', () => {
  const { game, p } = fresh();
  game.build[0] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  p.hand = [12, 3];
  g.applyMove(game, 'a', { type: 'hand', index: 0 }, { type: 'build', index: 0 });
  assert.strictEqual(game.build[0].length, 0);
  assert.strictEqual(game.completed.length, 12);
  game.draw = [];
  p.hand = [1];
  g.applyMove(game, 'a', { type: 'hand', index: 0 }, { type: 'build', index: 1 });
  assert.strictEqual(p.hand.length, 5);
  assert.strictEqual(game.completed.length, 0);
});

test('playing the last stockpile card wins', () => {
  const { game, p } = fresh();
  p.stock = [g.WILD];
  const r = g.applyMove(game, 'a', { type: 'stock' }, { type: 'build', index: 0 });
  assert.ok(r.ok);
  assert.strictEqual(game.winner, 'a');
  assert.strictEqual(g.applyMove(game, 'a', { type: 'hand', index: 0 }, { type: 'discard', index: 0 }).ok, false);
});

test('playing from top of own discard pile', () => {
  const { game, p } = fresh();
  p.discards[1] = [7, 1];
  const r = g.applyMove(game, 'a', { type: 'discard', index: 1 }, { type: 'build', index: 0 });
  assert.ok(r.ok);
  assert.deepStrictEqual(p.discards[1], [7]);
});

test('view hides other hands and stock beyond the top card', () => {
  const { game } = fresh();
  const v = g.viewFor(game, 'b');
  const json = JSON.stringify(v);
  assert.ok(!('hand' in v.players[0]));
  assert.ok(!('stock' in v.players[0]));
  assert.deepStrictEqual(v.hand, game.players[1].hand);
  assert.ok(json.length > 0);
});

test('removing the current player passes the turn; last player standing wins', () => {
  const { game } = fresh(3);
  g.removePlayer(game, 'a');
  assert.strictEqual(game.players.length, 2);
  assert.strictEqual(game.players[game.turn].id, 'b');
  g.removePlayer(game, 'c');
  assert.strictEqual(game.winner, 'b');
});

test('pass is only allowed with an empty hand', () => {
  const { game, p } = fresh();
  assert.strictEqual(g.passTurn(game, 'a').ok, false);
  p.hand = [];
  assert.ok(g.passTurn(game, 'a').ok);
  assert.strictEqual(game.turn, 1);
});

test('custom settings: wilds, copies, hand size, stockpile, discard piles', () => {
  const settings = { wilds: 0, copies: 8, handSize: 7, stockSize: 12, discardPiles: 2 };
  const game = g.createGame(players, { settings });
  const all = [...game.draw, ...game.players.flatMap((p) => [...p.stock, ...p.hand])];
  assert.strictEqual(all.length, 96);
  assert.strictEqual(all.filter((c) => c === g.WILD).length, 0);
  assert.strictEqual(game.players[0].stock.length, 12);
  assert.strictEqual(game.players[0].discards.length, 2);
  assert.strictEqual(game.players[game.turn].hand.length, 7);
  assert.strictEqual(g.viewFor(game, 'a').settings.handSize, 7);
});

test('emptying hand mid-turn refills to the configured hand size', () => {
  const game = g.createGame(players, { settings: { handSize: 3 } });
  const p = game.players[game.turn];
  p.hand = [1];
  g.applyMove(game, p.id, { type: 'hand', index: 0 }, { type: 'build', index: 0 });
  assert.strictEqual(p.hand.length, 3);
});

test('settings are clamped and validated', () => {
  const s = g.normalizeSettings({ wilds: -5, copies: 999, handSize: 'x', stockSize: 2, discardPiles: 9 });
  assert.deepStrictEqual(s, { wilds: 0, copies: 24, handSize: 5, stockSize: 5, discardPiles: 6, bombCount: 2, playOn: false, bombs: false, bombReuse: true, teams: false });
  const tooSmall = g.normalizeSettings({ copies: 4, wilds: 0, stockSize: 50 });
  assert.match(g.checkSettings(tooSmall, 2), /Not enough|need at least/);
  assert.throws(() => g.createGame(players, { settings: tooSmall }));
  assert.strictEqual(g.checkSettings(g.DEFAULT_SETTINGS, 6), null);
});

test('renaming a player updates the game and logs it', () => {
  const { game } = fresh();
  g.renamePlayer(game, 'a', 'Annie Real');
  assert.strictEqual(game.players[0].name, 'Annie Real');
  assert.match(game.log[game.log.length - 1], /Ann is now Annie Real/);
});

function threePlayer(playOn) {
  const ps = [{ id: 'a', name: 'Ann' }, { id: 'b', name: 'Bob' }, { id: 'c', name: 'Cy' }];
  const game = g.createGame(ps, { settings: { playOn } });
  game.players.forEach((pl) => { game.draw.push(...pl.hand); pl.hand = []; });
  game.turn = 0;
  game.players[0].hand = game.draw.splice(-5);
  return game;
}

test('playOn off: first player to empty their stockpile ends the game', () => {
  const game = threePlayer(false);
  game.players[0].stock = [g.WILD];
  g.applyMove(game, 'a', { type: 'stock' }, { type: 'build', index: 0 });
  assert.strictEqual(game.over, true);
  assert.strictEqual(game.winner, 'a');
  assert.deepStrictEqual(game.places.map((x) => x.id), ['a']);
});

test('playOn on: game continues, finished players are skipped, last player is placed', () => {
  const game = threePlayer(true);
  game.players[0].stock = [g.WILD];
  g.applyMove(game, 'a', { type: 'stock' }, { type: 'build', index: 0 });
  assert.strictEqual(game.over, false);
  assert.strictEqual(game.winner, 'a');
  assert.strictEqual(game.players[0].hand.length, 0, 'finished player hand returned to circulation');
  assert.strictEqual(game.players[game.turn].id, 'b');

  // Bob discards -> Cy; Cy discards -> should skip Ann and go to Bob
  g.applyMove(game, 'b', { type: 'hand', index: 0 }, { type: 'discard', index: 0 });
  assert.strictEqual(game.players[game.turn].id, 'c');
  g.applyMove(game, 'c', { type: 'hand', index: 0 }, { type: 'discard', index: 0 });
  assert.strictEqual(game.players[game.turn].id, 'b');
  assert.strictEqual(g.applyMove(game, 'a', { type: 'hand', index: 0 }, { type: 'discard', index: 0 }).ok, false);

  // Bob finishes 2nd -> Cy is placed 3rd automatically and the game ends
  game.players[1].stock = [g.WILD];
  g.applyMove(game, 'b', { type: 'stock' }, { type: 'build', index: 1 });
  assert.strictEqual(game.over, true);
  assert.deepStrictEqual(game.places.map((x) => x.id), ['a', 'b', 'c']);
  const v = g.viewFor(game, 'c');
  assert.deepStrictEqual(v.players.map((p) => p.place), [1, 2, 3]);
  assert.match(game.log[game.log.length - 1], /Final standings: 1st Ann, 2nd Bob, 3rd Cy/);
});

test('playOn on: if the only other active player leaves, the game ends with standings', () => {
  const game = threePlayer(true);
  game.players[0].stock = [g.WILD];
  g.applyMove(game, 'a', { type: 'stock' }, { type: 'build', index: 0 });
  g.removePlayer(game, 'b');
  assert.strictEqual(game.over, true);
  assert.deepStrictEqual(game.places.map((x) => x.id), ['a', 'c']);
});

test('playOn setting normalizes to a boolean and defaults off', () => {
  assert.strictEqual(g.normalizeSettings({}).playOn, false);
  assert.strictEqual(g.normalizeSettings({ playOn: true }).playOn, true);
  assert.strictEqual(g.normalizeSettings({ playOn: 'yes' }).playOn, false);
});

test('stalemate: when everyone passes with nothing to draw, discard piles become the new draw pile', () => {
  const { game, p } = fresh();
  const q = game.players[1];
  game.draw = [];
  game.completed = [];
  p.hand = [];
  q.hand = [];
  p.discards[0] = [9, 9];
  q.discards[2] = [10];
  assert.ok(g.passTurn(game, 'a').ok);
  assert.strictEqual(game.draw.length, 0);
  assert.ok(g.passTurn(game, 'b').ok);
  // reshuffled: 3 cards existed; Ann (next) drew them all into her hand
  assert.strictEqual(p.discards.flat().length + q.discards.flat().length, 0);
  assert.strictEqual(p.hand.length + game.draw.length, 3);
  assert.match(game.log.join('\n'), /shuffled into a new draw pile/);
});

test('bombs: off by default; two in the deck when on; blow up a pile back into the draw pile', () => {
  const off = g.createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
  assert.strictEqual(off.settings.bombs, false);
  const all = (game) => [...game.draw, ...game.players.flatMap((p) => [...p.stock, ...p.hand])];
  assert.strictEqual(all(off).filter((c) => c === g.BOMB).length, 0);
  const game = g.createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], { settings: { bombs: true } });
  assert.strictEqual(all(game).filter((c) => c === g.BOMB).length, 2);
  assert.strictEqual(g.deckSize(game.settings), 12 * 12 + 18 + 2);
  const p = game.players[game.turn];
  game.build[0] = [];
  game.build[2] = [1, 2, g.WILD, 4];
  p.hand = [g.BOMB, 7];
  const drawBefore = game.draw.length;
  assert.match(g.applyMove(game, p.id, { type: 'hand', index: 0 }, { type: 'build', index: 0 }).error, /empty/);
  const r = g.applyMove(game, p.id, { type: 'hand', index: 0 }, { type: 'build', index: 2 });
  assert.ok(r.ok);
  assert.strictEqual(game.build[2].length, 0, 'pile wiped out');
  assert.strictEqual(game.draw.length, drawBefore + 5, '4 pile cards + the bomb back in the draw pile');
  assert.strictEqual(game.draw.filter((c) => c === g.BOMB).length >= 1, true);
  assert.strictEqual(game.players[game.turn].id, p.id, 'bombing does not end the turn');
  assert.deepStrictEqual(g.viewFor(game, p.id).lastBomb, { seq: 1, pile: 2, cards: 4, by: p.id });
  assert.match(game.log.at(-1), /bombed build pile 3! 4 cards/);
  // A bomb on top of the stockpile counts as a stockpile play, and can win the game.
  p.stock = [g.BOMB];
  game.build[1] = [1];
  assert.ok(g.applyMove(game, p.id, { type: 'stock' }, { type: 'build', index: 1 }).ok);
  assert.strictEqual(game.winner, p.id);
  // Bombs can be discarded like any card.
  const g2 = g.createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], { settings: { bombs: true } });
  const q = g2.players[g2.turn];
  q.hand[0] = g.BOMB;
  assert.ok(g.applyMove(g2, q.id, { type: 'hand', index: 0 }, { type: 'discard', index: 0 }).ok);
  assert.strictEqual(g.normalizeSettings({ bombs: 'true' }).bombs, true);
  assert.strictEqual(g.normalizeSettings({ bombs: 'yes please' }).bombs, false);
});

test('true deadlock: after repeated no-progress reshuffles, the game ends on fewest stockpile cards', () => {
  const game = g.createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }], { settings: { wilds: 0 } });
  // Every card anyone could play is buried: build piles need 5s, stockpile tops are 12s.
  game.build = [[1, 2, 3, 4], [1, 2, 3, 4], [1, 2, 3, 4], [1, 2, 3, 4]];
  game.players[0].stock = [12, 12, 12];
  game.players[1].stock = [12];
  game.players[2].stock = [12, 12];
  for (const p of game.players) { p.hand = []; p.discards = p.discards.map(() => []); }
  game.players[0].discards[0] = [9];
  game.draw = [];
  game.completed = [];
  let guard = 0;
  while (!game.over && guard++ < 500) {
    const p = game.players[game.turn];
    if (p.hand.length) g.applyMove(game, p.id, { type: 'hand', index: 0 }, { type: 'discard', index: 0 });
    else g.passTurn(game, p.id);
  }
  assert.ok(game.over, 'game ends instead of reshuffling forever');
  assert.deepStrictEqual(game.places.map((x) => x.id), ['b', 'c', 'a'], 'ranked by stockpile cards left');
  assert.strictEqual(game.winner, 'b');
  assert.ok(game.log.some((l) => /No one can play any more/.test(l)));
});

test('bomb options: how many, and one-use bombs are removed from play', () => {
  const s = g.normalizeSettings({ bombs: true, bombCount: 7, bombReuse: false });
  assert.strictEqual(s.bombCount, 7);
  assert.strictEqual(s.bombReuse, false);
  assert.strictEqual(g.normalizeSettings({ bombCount: 0 }).bombCount, 1, 'at least one');
  assert.strictEqual(g.normalizeSettings({ bombCount: 50 }).bombCount, 10, 'at most ten');
  const all = (game) => [...game.draw, ...game.completed, ...game.build.flat(), ...game.players.flatMap((p) => [...p.stock, ...p.hand, ...p.discards.flat()])];
  const game = g.createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], { settings: { bombs: true, bombCount: 3, bombReuse: false } });
  assert.strictEqual(all(game).filter((c) => c === g.BOMB).length, 3);
  assert.strictEqual(g.deckSize(game.settings), 12 * 12 + 18 + 3);
  const p = game.players[game.turn];
  const i = p.hand.findIndex((c) => c !== g.BOMB);
  p.hand[i] = g.BOMB; // a 4th bomb for this test, swapped in for a number card
  game.build[1] = [1, 2, 3];
  const before = all(game).length;
  assert.ok(g.applyMove(game, p.id, { type: 'hand', index: i }, { type: 'build', index: 1 }).ok);
  assert.strictEqual(all(game).length, before - 1, 'the bomb left the game; the pile went back into the draw pile');
  assert.match(game.log.at(-1), /used up/);
  assert.strictEqual(g.viewFor(game, p.id).bombsUsed, 1);
  // Reusable bombs (the default) go back into the draw pile.
  const g2 = g.createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], { settings: { bombs: true } });
  const q = g2.players[g2.turn];
  q.hand[0] = g.BOMB;
  g2.build[0] = [1];
  const n2 = all(g2).length;
  g.applyMove(g2, q.id, { type: 'hand', index: 0 }, { type: 'build', index: 0 });
  assert.strictEqual(all(g2).length, n2, 'nothing leaves the game');
});

test('hot streaks: several stockpile cards in one turn', () => {
  const game = g.createGame([{ id: 'a', name: 'Ann' }, { id: 'b', name: 'Ben' }]);
  const p = game.players[game.turn];
  game.build = [[], [], [], []];
  p.stock = [12, 4, 3, 2, 1];
  g.applyMove(game, p.id, { type: 'stock' }, { type: 'build', index: 0 });
  assert.strictEqual(g.viewFor(game, p.id).streak, null, 'one card is not a streak');
  g.applyMove(game, p.id, { type: 'stock' }, { type: 'build', index: 0 });
  assert.deepStrictEqual(g.viewFor(game, p.id).streak, { seq: 1, by: p.id, count: 2, name: 'Hot Streak' });
  g.applyMove(game, p.id, { type: 'stock' }, { type: 'build', index: 0 });
  g.applyMove(game, p.id, { type: 'stock' }, { type: 'build', index: 0 });
  assert.strictEqual(g.viewFor(game, p.id).streak.name, 'Unstoppable');
  assert.ok(game.log.some((l) => l.includes(`${p.name}: On Fire! 3 stockpile cards`)));
  assert.deepStrictEqual([2, 3, 4, 5, 9].map(g.streakName), ['Hot Streak', 'On Fire', 'Unstoppable', 'Legendary', 'Legendary']);
  // Hand plays don't count, and the count resets each turn.
  p.hand = [5];
  g.applyMove(game, p.id, { type: 'hand', index: 0 }, { type: 'build', index: 0 });
  assert.strictEqual(game.turnStock, 4);
  p.hand.push(9);
  g.applyMove(game, p.id, { type: 'hand', index: p.hand.length - 1 }, { type: 'discard', index: 0 });
  assert.strictEqual(game.turnStock, 0);
});

test('round recap: per-player stats and timing once the round is over', () => {
  const g = require('../server/game');
  const game = g.createGame([{ id: 'a', name: 'Ann' }, { id: 'b', name: 'Ben' }], { rng: () => 0.1 });
  assert.strictEqual(g.viewFor(game, 'a').summary, null, 'no recap while playing');
  const cur = game.players[game.turn];
  cur.stock = ['W'];
  const r = g.applyMove(game, cur.id, { type: 'stock' }, { type: 'build', index: 0 });
  assert.ok(r.ok && game.over);
  const s = g.viewFor(game, 'a').summary;
  assert.strictEqual(s.turns, 1);
  assert.strictEqual(s.stockSize, 30);
  assert.ok(s.minutes >= 1);
  const me = s.players.find((p) => p.id === cur.id);
  assert.deepStrictEqual([me.place, me.stockLeft, me.stockPlayed, me.wildsPlayed, me.cardsPlayed], [1, 0, 1, 1, 1]);
  assert.strictEqual(s.players.find((p) => p.id !== cur.id).stockLeft, 30);
});

test("teams (2v2): partners play from each other's piles, and a team wins when both stockpiles are empty", () => {
  const g = require('../server/game');
  const ps = ['a', 'b', 'c', 'd'].map((id) => ({ id, name: id.toUpperCase() }));
  assert.match(g.checkSettings(g.normalizeSettings({ teams: true }), 3), /exactly 4 players/);
  const game = g.createGame(ps, { settings: { teams: true }, rng: () => 0 });
  assert.deepStrictEqual(game.players.map((p) => p.team), [0, 1, 0, 1], 'seats alternate teams');
  assert.strictEqual(game.players[0].stock.length, 20, 'shorter stockpiles in teams games');
  assert.strictEqual(game.settings.playOn, false);
  const [A, B, C, D] = game.players; // A & C v B & D
  game.turn = 0;
  game.build = [[], [], [], []];
  A.hand = [5, 6, 7, 8, 9];
  // Play from the partner's stockpile and discards (but never their hand), and only discard your own cards.
  C.stock.push(1);
  C.discards[0].push(2);
  assert.ok(g.applyMove(game, 'a', { type: 'stock', owner: 'partner' }, { type: 'build', index: 0 }).ok);
  assert.ok(g.applyMove(game, 'a', { type: 'discard', index: 0, owner: 'partner' }, { type: 'build', index: 0 }).ok);
  assert.strictEqual(game.build[0].length, 2);
  assert.match(game.log.join('\n'), /A played 1 from C's stockpile/);
  assert.match(g.applyMove(game, 'a', { type: 'hand', index: 0, owner: 'partner' }, { type: 'build', index: 1 }).error, /partner's hand/);
  C.discards[1].push(9);
  assert.match(g.applyMove(game, 'a', { type: 'discard', index: 1, owner: 'partner' }, { type: 'discard', index: 0 }).error, /from your hand/);
  // Opponents' piles are off limits: B has no "partner" option pointing at A.
  const view = g.viewFor(game, 'a');
  assert.ok(view.teams && view.players.every((p) => p.team === 0 || p.team === 1));
  // A empties their own stockpile: they keep playing (no win yet).
  A.stock = [3];
  assert.ok(g.applyMove(game, 'a', { type: 'stock' }, { type: 'build', index: 0 }).ok);
  assert.ok(!game.over, 'one empty stockpile is not enough');
  assert.match(game.log.join('\n'), /keep playing to help C/);
  // Then clears C's last card: Team Blue wins, both partners 1st.
  C.stock = [4];
  assert.ok(g.applyMove(game, 'a', { type: 'stock', owner: 'partner' }, { type: 'build', index: 0 }).ok);
  assert.ok(game.over);
  assert.strictEqual(game.winningTeam, 0);
  assert.deepStrictEqual(['a', 'b', 'c', 'd'].map((id) => g.placeOf(game, id)), [1, 2, 1, 2]);
  const s = g.viewFor(game, 'b').summary;
  assert.ok(s.teams && s.winningTeam === 0);
  assert.deepStrictEqual(s.players.map((p) => [p.id, p.team, p.place]), [['a', 0, 1], ['b', 1, 2], ['c', 0, 1], ['d', 1, 2]]);
});

test('teams (2v2): computer players finish whole team games', () => {
  const g = require('../server/game');
  const bot = require('../server/bot');
  let seed = 7;
  const rng = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  let partnerPlays = 0;
  for (let n = 0; n < 12; n++) {
    const game = g.createGame(['a', 'b', 'c', 'd'].map((id) => ({ id, name: id })), { settings: { teams: true }, rng });
    let moves = 0;
    while (!game.over && moves < 20000) {
      const cur = game.players[game.turn];
      const mv = bot.chooseMove(game, cur.id, ['easy', 'normal', 'hard'][n % 3], rng);
      const r = mv.type === 'pass' ? g.passTurn(game, cur.id) : g.applyMove(game, cur.id, mv.source, mv.target);
      assert.ok(r.ok, `${JSON.stringify(mv)}: ${r.error}`);
      if (mv.source && mv.source.owner === 'partner') partnerPlays++;
      moves++;
    }
    assert.ok(game.over, 'game finished');
    assert.ok(game.winningTeam === 0 || game.winningTeam === 1);
  }
  assert.ok(partnerPlays > 20, `bots use their partner's piles (${partnerPlays} plays)`);
});
