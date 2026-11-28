'use strict';
// Pure game logic for Wildstack. No I/O here so it can be unit-tested.
//
// Rules summary:
//  - Deck: 12 copies of each number 1..12 plus 18 wild cards (W).
//  - Each player gets a face-down stockpile (30 cards for 2-4 players, 20 for 5-6).
//    Only the top card is visible. First to empty their stockpile wins.
//  - Four shared build piles must be built up in order 1..12. Wilds count as
//    whatever the next number is. A pile reaching 12 is cleared and recycled.
//  - Each player has four personal discard piles. A turn starts by drawing up
//    to 5 cards; play from hand, stockpile top or discard tops onto build piles.
//    Emptying your hand mid-turn draws 5 more. The turn ends by discarding one
//    hand card onto one of your discard piles.

const WILD = 'W';
const BUILD_PILES = 4;
const MAX_VALUE = 12;
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 6;

// Host-configurable settings. stockSize 0 means "auto" (30 for 2-4 players, 20 for 5-6).
const DEFAULT_SETTINGS = Object.freeze({ wilds: 18, copies: 12, handSize: 5, stockSize: 0, discardPiles: 4 });
const SETTING_LIMITS = Object.freeze({
  wilds: [0, 60],
  copies: [4, 24],
  handSize: [3, 10],
  stockSize: [0, 50],
  discardPiles: [1, 6],
});

/** Coerce arbitrary input into valid, clamped integer settings. */
function normalizeSettings(input = {}) {
  const out = {};
  for (const [k, [lo, hi]] of Object.entries(SETTING_LIMITS)) {
    const n = Math.round(Number(input[k]));
    out[k] = Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : DEFAULT_SETTINGS[k];
  }
  // stockSize: 0 (auto) or at least 5
  if (out.stockSize > 0 && out.stockSize < 5) out.stockSize = 5;
  return out;
}

function deckSize(settings) {
  return MAX_VALUE * settings.copies + settings.wilds;
}

/** Return an error message if these settings can't deal a game for playerCount, else null. */
function checkSettings(settings, playerCount) {
  const stock = settings.stockSize || stockSizeFor(playerCount);
  const needed = playerCount * (stock + settings.handSize) + settings.handSize; // + a refill's worth
  const have = deckSize(settings);
  if (needed > have) {
    return `The deck has ${have} cards, but ${playerCount} players with ${stock}-card stockpiles and ${settings.handSize}-card hands need at least ${needed}. Add cards or lower the stockpile size.`;
  }
  return null;
}

function buildDeck(settings = DEFAULT_SETTINGS) {
  const deck = [];
  for (let v = 1; v <= MAX_VALUE; v++) for (let i = 0; i < settings.copies; i++) deck.push(v);
  for (let i = 0; i < settings.wilds; i++) deck.push(WILD);
  return deck;
}

function shuffle(arr, rng = Math.random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function stockSizeFor(playerCount) {
  return playerCount <= 4 ? 30 : 20;
}

/**
 * Create a new game.
 * @param {{id:string,name:string}[]} players in seat order
 * @param {{rng?:Function, settings?:object}} opts
 */
function createGame(players, opts = {}) {
  if (players.length < MIN_PLAYERS || players.length > MAX_PLAYERS) {
    throw new Error(`Need ${MIN_PLAYERS}-${MAX_PLAYERS} players`);
  }
  const rng = opts.rng || Math.random;
  const settings = normalizeSettings({ ...DEFAULT_SETTINGS, ...(opts.settings || {}) });
  const problem = checkSettings(settings, players.length);
  if (problem) throw new Error(problem);
  const draw = shuffle(buildDeck(settings), rng);
  const stockSize = settings.stockSize || stockSizeFor(players.length);
  const seats = players.map((p) => ({
    id: p.id,
    name: p.name,
    stock: draw.splice(0, stockSize), // last element is the top card
    hand: [],
    discards: Array.from({ length: settings.discardPiles }, () => []),
  }));
  const game = {
    players: seats,
    build: Array.from({ length: BUILD_PILES }, () => []),
    draw,
    completed: [],
    turn: Math.floor(rng() * seats.length),
    settings: { ...settings, stockSize },
    winner: null,
    rng,
    log: [],
  };
  addLog(
    game,
    `Game started: ${deckSize(settings)}-card deck, ${settings.wilds} wilds, ` +
      `${stockSize}-card stockpiles, hands of ${settings.handSize}, ${settings.discardPiles} discard piles.`,
  );
  startTurn(game);
  return game;
}

function currentPlayer(game) {
  return game.players[game.turn];
}

function drawCards(game, player, n) {
  for (let i = 0; i < n; i++) {
    if (game.draw.length === 0) {
      if (game.completed.length === 0) return; // nothing left anywhere
      game.draw = shuffle(game.completed, game.rng);
      game.completed = [];
      addLog(game, 'Completed piles were shuffled back into the draw pile.');
    }
    player.hand.push(game.draw.pop());
  }
}

function startTurn(game) {
  const p = currentPlayer(game);
  drawCards(game, p, game.settings.handSize - p.hand.length);
  addLog(game, `${p.name}'s turn.`);
}

function addLog(game, msg) {
  game.log.push(msg);
  if (game.log.length > 50) game.log.shift();
}

function canPlayOn(card, pile) {
  if (pile.length >= MAX_VALUE) return false;
  return card === WILD || card === pile.length + 1;
}

function fail(msg) {
  return { ok: false, error: msg };
}

function getSourceCard(player, source) {
  if (!source) return null;
  if (source.type === 'hand') return player.hand[source.index];
  if (source.type === 'stock') return player.stock[player.stock.length - 1];
  if (source.type === 'discard') {
    const pile = player.discards[source.index];
    return pile ? pile[pile.length - 1] : undefined;
  }
  return undefined;
}

function removeSourceCard(player, source) {
  if (source.type === 'hand') return player.hand.splice(source.index, 1)[0];
  if (source.type === 'stock') return player.stock.pop();
  return player.discards[source.index].pop();
}

function cardLabel(c) {
  return c === WILD ? 'Wild' : String(c);
}

/**
 * Apply a move for playerId.
 * source: {type:'hand'|'stock'|'discard', index?}
 * target: {type:'build'|'discard', index}
 */
function applyMove(game, playerId, source, target) {
  if (game.winner) return fail('The game is over.');
  const p = currentPlayer(game);
  if (p.id !== playerId) return fail("It's not your turn.");
  if (!source || !target) return fail('Invalid move.');
  if (!Number.isInteger(source.index) && source.type !== 'stock') return fail('Invalid source.');
  if (!Number.isInteger(target.index)) return fail('Invalid target.');

  const card = getSourceCard(p, source);
  if (card === undefined || card === null) return fail('There is no card there.');

  if (target.type === 'build') {
    const pile = game.build[target.index];
    if (!pile) return fail('Invalid build pile.');
    if (!canPlayOn(card, pile)) {
      return fail(`A ${cardLabel(card)} can't go on that pile (needs ${pile.length + 1}).`);
    }
    removeSourceCard(p, source);
    pile.push(card);
    const shown = card === WILD ? `Wild (as ${pile.length})` : cardLabel(card);
    addLog(game, `${p.name} played ${shown}${source.type === 'stock' ? ' from their stockpile' : ''}.`);

    if (pile.length === MAX_VALUE) {
      game.completed.push(...pile.splice(0));
      addLog(game, `Build pile ${target.index + 1} reached 12 and was cleared.`);
    }
    if (p.stock.length === 0) {
      game.winner = p.id;
      addLog(game, `🎉 ${p.name} emptied their stockpile and wins!`);
      return { ok: true };
    }
    if (p.hand.length === 0) drawCards(game, p, game.settings.handSize);
    return { ok: true };
  }

  if (target.type === 'discard') {
    if (source.type !== 'hand') return fail('You can only discard from your hand.');
    const pile = p.discards[target.index];
    if (!pile) return fail('Invalid discard pile.');
    removeSourceCard(p, source);
    pile.push(card);
    addLog(game, `${p.name} discarded ${cardLabel(card)}.`);
    game.turn = (game.turn + 1) % game.players.length;
    startTurn(game);
    return { ok: true };
  }

  return fail('Invalid target.');
}

/** End the turn without discarding. Only allowed when the hand is empty (deck exhausted). */
function passTurn(game, playerId) {
  if (game.winner) return fail('The game is over.');
  const p = currentPlayer(game);
  if (p.id !== playerId) return fail("It's not your turn.");
  if (p.hand.length > 0) return fail('End your turn by discarding a card from your hand.');
  addLog(game, `${p.name} had no cards and passed.`);
  game.turn = (game.turn + 1) % game.players.length;
  startTurn(game);
  return { ok: true };
}

/** Change a player's display name mid-game. */
function renamePlayer(game, playerId, name) {
  const p = game.players.find((x) => x.id === playerId);
  if (!p || p.name === name) return;
  addLog(game, `${p.name} is now ${name}.`);
  p.name = name;
}

/** Remove a player mid-game (e.g. they left). Their cards go to the completed pile. */
function removePlayer(game, playerId) {
  const idx = game.players.findIndex((p) => p.id === playerId);
  if (idx === -1) return;
  const [p] = game.players.splice(idx, 1);
  game.completed.push(...p.hand, ...p.stock, ...p.discards.flat());
  addLog(game, `${p.name} left the game.`);
  if (game.winner) return;
  if (game.players.length === 1) {
    game.winner = game.players[0].id;
    addLog(game, `${game.players[0].name} wins — everyone else left.`);
    return;
  }
  if (idx < game.turn) game.turn -= 1;
  else if (idx === game.turn) {
    game.turn = game.turn % game.players.length;
    startTurn(game);
  }
}

/** What a given player is allowed to see. */
function viewFor(game, playerId) {
  return {
    players: game.players.map((p) => ({
      id: p.id,
      name: p.name,
      stockCount: p.stock.length,
      stockTop: p.stock.length ? p.stock[p.stock.length - 1] : null,
      handCount: p.hand.length,
      discards: p.discards.map((d) => d.slice()),
    })),
    hand: (game.players.find((p) => p.id === playerId) || { hand: [] }).hand.slice(),
    build: game.build.map((b) => ({ count: b.length, top: b.length ? b[b.length - 1] : null })),
    drawCount: game.draw.length,
    currentPlayerId: currentPlayer(game).id,
    winner: game.winner,
    settings: game.settings,
    log: game.log.slice(-15),
  };
}

module.exports = {
  WILD,
  DEFAULT_SETTINGS,
  SETTING_LIMITS,
  normalizeSettings,
  checkSettings,
  deckSize,
  renamePlayer,
  MIN_PLAYERS,
  MAX_PLAYERS,
  buildDeck,
  createGame,
  applyMove,
  passTurn,
  removePlayer,
  viewFor,
  canPlayOn,
  stockSizeFor,
};
