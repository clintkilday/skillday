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
  assert.deepStrictEqual(s, { wilds: 0, copies: 24, handSize: 5, stockSize: 5, discardPiles: 6, playOn: false });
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
