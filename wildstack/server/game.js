'use strict';
// Pure game logic for Wildstack. No I/O here so it can be unit-tested.
//
// Rules summary:
//  - Deck: 12 copies of each number 1..12 plus 18 wild cards (W).
//  - Each player gets a face-down stockpile (30 cards for 2-4 players, 20 for 5-6).
//    Only the top card is visible. First to empty their stockpile wins.
//  - Four shared build piles must be built up in order 1..12. Wilds count as
//    whatever the next number is. A pile reaching 12 is cleared and recycled.
//  - Optional bombs (a setting): playing one on a build pile sends that pile, and the bomb,
//    back into the draw pile.
//  - Each player has four personal discard piles. A turn starts by drawing up
//    to 5 cards; play from hand, stockpile top or discard tops onto build piles.
//    Emptying your hand mid-turn draws 5 more. The turn ends by discarding one
//    hand card onto one of your discard piles.
//  - Optional teams (2v2, exactly 4 players): partners sit opposite (seats alternate teams) and may
//    also play from each other's stockpile and discard piles (never hands). A team wins when both
//    partners' stockpiles are empty; whoever runs out first keeps playing to help their partner.

const WILD = 'W';
const BOMB = 'B'; // optional: blows up a build pile, sending its cards back into the draw pile
const BUILD_PILES = 4;
const MAX_VALUE = 12;
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 6;

// Host-configurable settings. stockSize 0 means "auto" (30 for 2-4 players, 20 for 5-6).
// playOn: when true, the game continues after the first player finishes, to decide 2nd, 3rd, ... places.
// bombs: when true, bombCount bomb cards are shuffled into the deck.
// bombReuse: true = a used bomb is shuffled back into the draw pile; false = it's removed from play.
const DEFAULT_SETTINGS = Object.freeze({ wilds: 18, copies: 12, handSize: 5, stockSize: 0, discardPiles: 4, playOn: false, bombs: false, bombCount: 2, bombReuse: true, teams: false });
const TEAM_NAMES = ['Blue', 'Orange'];
const SETTING_LIMITS = Object.freeze({
  wilds: [0, 60],
  copies: [4, 24],
  handSize: [3, 10],
  stockSize: [0, 50],
  discardPiles: [1, 6],
  bombCount: [1, 10],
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
  out.playOn = input.playOn === undefined ? DEFAULT_SETTINGS.playOn : input.playOn === true || input.playOn === 'true';
  out.bombs = input.bombs === undefined ? DEFAULT_SETTINGS.bombs : input.bombs === true || input.bombs === 'true';
  out.bombReuse = input.bombReuse === undefined ? DEFAULT_SETTINGS.bombReuse : !(input.bombReuse === false || input.bombReuse === 'false');
  out.teams = input.teams === true || input.teams === 'true';
  return out;
}

function deckSize(settings) {
  return MAX_VALUE * settings.copies + settings.wilds + (settings.bombs ? settings.bombCount ?? DEFAULT_SETTINGS.bombCount : 0);
}

/** Return an error message if these settings can't deal a game for playerCount, else null. */
function checkSettings(settings, playerCount) {
  if (settings.teams && playerCount !== 4) return `Teams (2v2) need exactly 4 players, and there are ${playerCount}. Add or remove players, or turn teams off.`;
  const stock = settings.stockSize || stockSizeFor(playerCount, settings);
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
  if (settings.bombs) for (let i = 0; i < (settings.bombCount ?? DEFAULT_SETTINGS.bombCount); i++) deck.push(BOMB);
  return deck;
}

function shuffle(arr, rng = Math.random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function stockSizeFor(playerCount, settings = {}) {
  if (settings.teams) return 20; // two stockpiles to clear per team, so each is shorter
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
  const stockSize = settings.stockSize || stockSizeFor(players.length, settings);
  if (settings.teams) settings.playOn = false; // a team result, not individual places
  const seats = players.map((p, i) => ({
    id: p.id,
    name: p.name,
    team: settings.teams ? i % 2 : null, // seats alternate teams, so partners sit opposite
    stock: draw.splice(0, stockSize), // last element is the top card
    hand: [],
    discards: Array.from({ length: settings.discardPiles }, () => []),
    cardsPlayed: 0, // cards played onto build piles (for profile stats)
    stockPlayed: 0,
  }));
  const game = {
    players: seats,
    build: Array.from({ length: BUILD_PILES }, () => []),
    draw,
    completed: [],
    turn: Math.floor(rng() * seats.length),
    settings: { ...settings, stockSize },
    winner: null, // id of the first player to finish
    places: [], // [{id, name}] in finishing order
    passStreak: 0, // consecutive passes with nothing to draw (stalemate detection)
    over: false,
    rng,
    log: [],
    startedAt: Date.now(),
    turns: 0, // turns taken this round (for the end-of-round recap)
  };
  addLog(
    game,
    `Game started: ${deckSize(settings)}-card deck, ${settings.wilds} wilds, ` +
      `${stockSize}-card stockpiles, hands of ${settings.handSize}, ${settings.discardPiles} discard piles` +
      (settings.bombs ? `, ${settings.bombCount} bomb${settings.bombCount === 1 ? '' : 's'} (${settings.bombReuse ? 'reshuffled after use' : 'one use each'})` : '') +
      (settings.teams ? `, teams: ${TEAM_NAMES.map((t, ti) => `${t} (${seats.filter((s) => s.team === ti).map((s) => s.name).join(' & ')})`).join(' v ')}.`
        : settings.playOn ? ', playing on for every place.' : ', first to finish wins.'),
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
  game.bombsThisTurn = 0;
  game.turns = (game.turns || 0) + 1;
  game.turnStock = 0; // stockpile cards played this turn (for hot streaks)
  drawCards(game, p, game.settings.handSize - p.hand.length);
  addLog(game, `${p.name}'s turn.`);
}

function hasFinished(game, id) {
  return game.places.some((x) => x.id === id);
}

function activePlayers(game) {
  return game.players.filter((p) => !hasFinished(game, p.id));
}

/** Index of the first still-playing seat at or after `from` (wrapping). */
function nextActiveIndex(game, from) {
  const n = game.players.length;
  for (let k = 0; k < n; k++) {
    const i = (from + k) % n;
    if (!hasFinished(game, game.players[i].id)) return i;
  }
  return -1;
}

function advanceTurn(game) {
  game.turn = nextActiveIndex(game, game.turn + 1);
  startTurn(game);
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function endGame(game) {
  game.over = true;
  game.endedAt = Date.now();
  if (game.places.length > 1) {
    addLog(game, 'Final standings: ' + game.places.map((x, i) => `${ordinal(i + 1)} ${x.name}`).join(', ') + '.');
  }
}

/** If only one player is still playing (and others have finished), they take last place. */
function placeLastIfAlone(game) {
  const active = activePlayers(game);
  if (active.length === 1 && game.places.length > 0) {
    game.places.push({ id: active[0].id, name: active[0].name });
    addLog(game, `${active[0].name} finishes ${ordinal(game.places.length)}.`);
    return true;
  }
  return active.length === 0;
}

/** p just emptied their stockpile. */
function finishPlayer(game, p) {
  game.places.push({ id: p.id, name: p.name });
  const place = game.places.length;
  if (place === 1) {
    game.winner = p.id;
    addLog(game, `🎉 ${p.name} emptied their stockpile and wins!`);
  } else {
    addLog(game, `${p.name} emptied their stockpile and finishes ${ordinal(place)}!`);
  }
  if (!game.settings.playOn || placeLastIfAlone(game)) return endGame(game);
  // They're out: their remaining hand goes back into circulation, and play moves on.
  game.completed.push(...p.hand.splice(0));
  advanceTurn(game);
}

function addLog(game, msg) {
  game.logTotal = (game.logTotal || 0) + 1; // lets clients tell which lines are new (for sounds)
  game.log.push(msg);
  if (game.log.length > 50) game.log.shift();
}

function canPlayOn(card, pile) {
  if (card === BOMB) return pile.length > 0; // a bomb needs something to blow up
  if (pile.length >= MAX_VALUE) return false;
  return card === WILD || card === pile.length + 1;
}

function fail(msg) {
  return { ok: false, error: msg };
}

/** A player's teammate (teams games only). */
function partnerOf(game, p) {
  if (!game.settings.teams || p.team === null || p.team === undefined) return null;
  return game.players.find((q) => q !== p && q.team === p.team) || null;
}
/** Whose piles a source refers to: your own, or (teams) your partner's stockpile or discards. */
function sourceOwner(game, p, source) {
  if (!source || source.owner !== 'partner') return p;
  if (source.type === 'hand') return null; // hands are private
  return partnerOf(game, p);
}
/** Both partners have emptied their stockpiles. */
function teamDone(game, p) {
  const partner = partnerOf(game, p);
  return p.stock.length === 0 && (!partner || partner.stock.length === 0);
}
/** Place for a player: in teams games, winners are 1st and the other team 2nd. */
function placeOf(game, id) {
  if (game.settings.teams && game.over && game.winningTeam !== undefined && game.winningTeam !== null) {
    const p = game.players.find((x) => x.id === id);
    return p ? (p.team === game.winningTeam ? 1 : 2) : null;
  }
  return game.places.findIndex((x) => x.id === id) + 1 || null;
}
/** The team (both partners) wins. */
function finishTeam(game, p) {
  const team = p.team;
  const mates = game.players.filter((q) => q.team === team);
  const others = game.players.filter((q) => q.team !== team);
  game.winningTeam = team;
  game.winner = p.id;
  game.places = [...mates, ...others].map((q) => ({ id: q.id, name: q.name }));
  addLog(game, `🎉 Team ${TEAM_NAMES[team]} (${mates.map((q) => q.name).join(' & ')}) cleared both stockpiles and wins!`);
  endGame(game);
}
/** After a card leaves a stockpile: has someone (or, in teams, a team) finished? */
function afterStockChange(game, p) {
  if (game.settings.teams) {
    if (teamDone(game, p)) { finishTeam(game, p); return true; }
    if (p.stock.length === 0 && !p.announcedEmpty) {
      p.announcedEmpty = true;
      addLog(game, `${p.name} cleared their stockpile! They keep playing to help ${partnerOf(game, p).name}.`);
    }
    const partner = partnerOf(game, p);
    if (partner && partner.stock.length === 0 && !partner.announcedEmpty) {
      partner.announcedEmpty = true;
      addLog(game, `${partner.name}'s stockpile is cleared, thanks to ${p.name}!`);
    }
    return false;
  }
  if (p.stock.length === 0) { finishPlayer(game, p); return true; }
  return false;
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

const STREAK_NAMES = ['', '', 'Hot Streak', 'On Fire', 'Unstoppable', 'Legendary'];
/** Several stockpile cards in one turn is a hot streak: 2 = Hot Streak, 3 = On Fire, 4 = Unstoppable, 5+ = Legendary. */
function streakName(count) {
  return STREAK_NAMES[Math.min(count, STREAK_NAMES.length - 1)];
}
function noteStockPlay(game, p) {
  game.turnStock = (game.turnStock || 0) + 1;
  if (game.turnStock < 2) return;
  game.streakSeq = (game.streakSeq || 0) + 1;
  game.streak = { seq: game.streakSeq, by: p.id, count: game.turnStock, name: streakName(game.turnStock) };
  p.bestStreakTurn = Math.max(p.bestStreakTurn || 0, game.turnStock);
}

function cardLabel(c) {
  return c === WILD ? 'Wild' : c === BOMB ? 'Bomb' : String(c);
}

/**
 * Apply a move for playerId.
 * source: {type:'hand'|'stock'|'discard', index?}
 * target: {type:'build'|'discard', index}
 */
function applyMove(game, playerId, source, target) {
  if (game.over) return fail('The game is over.');
  const p = currentPlayer(game);
  if (p.id !== playerId) return fail("It's not your turn.");
  if (!source || !target) return fail('Invalid move.');
  if (!Number.isInteger(source.index) && source.type !== 'stock') return fail('Invalid source.');
  if (!Number.isInteger(target.index)) return fail('Invalid target.');

  const owner = sourceOwner(game, p, source);
  if (!owner) return fail(source.type === 'hand' ? "You can't play from your partner's hand." : "You don't have a partner in this game.");
  const card = getSourceCard(owner, source);
  if (card === undefined || card === null) return fail('There is no card there.');
  const fromPartner = owner !== p;
  const whose = fromPartner ? `${owner.name}'s stockpile` : 'their stockpile';

  if (target.type === 'build') {
    const pile = game.build[target.index];
    if (!pile) return fail('Invalid build pile.');
    if (!canPlayOn(card, pile)) {
      if (card === BOMB) return fail('That build pile is empty: pick one with cards on it to blow up.');
      return fail(`A ${cardLabel(card)} can't go on that pile (needs ${pile.length + 1}).`);
    }
    removeSourceCard(owner, source);
    if (card === BOMB) {
      // Boom: the pile is shuffled back into the draw pile, and so is the bomb unless the table
      // plays with one-use bombs (then it's out of the game for good).
      const blown = pile.splice(0);
      game.draw.push(...blown);
      if (game.settings.bombReuse) game.draw.push(BOMB);
      else game.bombsUsed = (game.bombsUsed || 0) + 1;
      shuffle(game.draw, game.rng);
      game.passStreak = 0;
      p.cardsPlayed += 1;
      p.bombsPlayed = (p.bombsPlayed || 0) + 1;
      p.biggestBomb = Math.max(p.biggestBomb || 0, blown.length);
      if (source.type === 'stock') { p.stockPlayed += 1; noteStockPlay(game, p); }
      game.bombSeq = (game.bombSeq || 0) + 1;
      game.bombsThisTurn = (game.bombsThisTurn || 0) + 1;
      game.lastBomb = { seq: game.bombSeq, pile: target.index, cards: blown.length, by: p.id };
      addLog(game, `💥 ${p.name} bombed build pile ${target.index + 1}${source.type === 'stock' ? ` from ${whose}` : fromPartner ? ` from ${owner.name}'s discards` : ''}! ${blown.length} card${blown.length === 1 ? '' : 's'} went back into the draw pile.` +
        (game.settings.bombReuse ? '' : ` That bomb is used up${game.bombsUsed >= game.settings.bombCount ? ': no bombs left' : ''}.`));
      if (source.type === 'stock' && afterStockChange(game, owner === p ? p : owner)) return { ok: true };
      if (p.hand.length === 0) drawCards(game, p, game.settings.handSize);
      return { ok: true };
    }
    pile.push(card);
    game.passStreak = 0;
    game.reshufflesSinceBuild = 0;
    p.cardsPlayed += 1;
    if (card === WILD) p.wildsPlayed = (p.wildsPlayed || 0) + 1;
    if (source.type === 'stock') { p.stockPlayed += 1; noteStockPlay(game, p); }
    const shown = card === WILD ? `Wild (as ${pile.length})` : cardLabel(card);
    addLog(game, `${p.name} played ${shown}${source.type === 'stock' ? ` from ${whose}` : fromPartner ? ` from ${owner.name}'s discards` : ''}.`);
    if (source.type === 'stock' && game.turnStock >= 2) addLog(game, `🔥 ${p.name}: ${game.streak.name}! ${game.turnStock} stockpile cards this turn.`);

    if (pile.length === MAX_VALUE) {
      p.pilesCompleted = (p.pilesCompleted || 0) + 1;
      game.completed.push(...pile.splice(0));
      addLog(game, `Build pile ${target.index + 1} reached 12 and was cleared.`);
    }
    if (source.type === 'stock' && afterStockChange(game, owner)) return { ok: true };
    if (p.hand.length === 0) drawCards(game, p, game.settings.handSize);
    return { ok: true };
  }

  if (target.type === 'discard') {
    if (source.type !== 'hand' || fromPartner) return fail('You can only discard from your hand.');
    const pile = p.discards[target.index];
    if (!pile) return fail('Invalid discard pile.');
    removeSourceCard(p, source);
    pile.push(card);
    addLog(game, `${p.name} discarded ${cardLabel(card)}.`);
    advanceTurn(game);
    return { ok: true };
  }

  return fail('Invalid target.');
}

/**
 * Nobody can play any more (see passTurn). The players still in the game are ranked by how few
 * stockpile cards they have left (ties: whoever sits earlier), after anyone who already finished.
 */
function endDeadlocked(game) {
  if (game.settings.teams) {
    // Teams: the team with fewer stockpile cards left between them wins (ties: the team that sits first).
    const left = [0, 1].map((t) => game.players.filter((q) => q.team === t).reduce((n, q) => n + q.stock.length, 0));
    const team = left[1] < left[0] ? 1 : 0;
    addLog(game, `No one can play any more cards, so the game ends: Team ${TEAM_NAMES[team]} has fewer stockpile cards left (${left[team]} v ${left[1 - team]}).`);
    finishTeam(game, game.players.find((q) => q.team === team));
    return;
  }
  const ranked = activePlayers(game)
    .map((p, seat) => ({ p, seat }))
    .sort((a, b) => a.p.stock.length - b.p.stock.length || a.seat - b.seat)
    .map((x) => x.p);
  addLog(game, 'No one can play any more cards, so the game ends: fewest stockpile cards left wins.');
  for (const p of ranked) {
    game.places.push({ id: p.id, name: p.name });
    if (!game.winner) {
      game.winner = p.id;
      addLog(game, `🎉 ${p.name} wins with ${p.stock.length} stockpile card${p.stock.length === 1 ? '' : 's'} left!`);
    }
  }
  endGame(game);
}

/** End the turn without discarding. Only allowed when the hand is empty (deck exhausted). */
function passTurn(game, playerId) {
  if (game.over) return fail('The game is over.');
  const p = currentPlayer(game);
  if (p.id !== playerId) return fail("It's not your turn.");
  if (p.hand.length > 0) return fail('End your turn by discarding a card from your hand.');
  addLog(game, `${p.name} had no cards and passed.`);
  game.passStreak += 1;
  // Stalemate: everyone still playing has passed in a row and there's nothing left to draw.
  // Shuffle every discard pile into a fresh draw pile so the game can go on.
  if (game.passStreak >= activePlayers(game).length && game.draw.length === 0 && game.completed.length === 0) {
    // Reshuffled four times in a row with no card going onto a build pile: the cards everyone needs are
    // buried in stockpiles, so nobody can ever play again. End the game on stockpile counts.
    if ((game.reshufflesSinceBuild || 0) >= 4) {
      endDeadlocked(game);
      return { ok: true };
    }
    for (const pl of game.players) for (const d of pl.discards) game.draw.push(...d.splice(0));
    shuffle(game.draw, game.rng);
    game.passStreak = 0;
    game.reshufflesSinceBuild = (game.reshufflesSinceBuild || 0) + 1;
    addLog(game, 'No one could play, so all discard piles were shuffled into a new draw pile.');
  }
  advanceTurn(game);
  return { ok: true };
}

/** Change a player's display name mid-game. */
function renamePlayer(game, playerId, name, { silent = false } = {}) {
  const p = game.players.find((x) => x.id === playerId);
  if (!p || p.name === name) return;
  if (!silent) addLog(game, `${p.name} is now ${name}.`);
  p.name = name;
  const placed = game.places.find((x) => x.id === playerId);
  if (placed) placed.name = name;
}

/** Remove a player mid-game (e.g. they left). Their cards go to the completed pile. */
function removePlayer(game, playerId) {
  const idx = game.players.findIndex((p) => p.id === playerId);
  if (idx === -1) return;
  const [p] = game.players.splice(idx, 1);
  game.completed.push(...p.hand, ...p.stock, ...p.discards.flat());
  addLog(game, `${p.name} left the game.`);
  if (game.over) return;
  if (game.settings.teams) {
    // A team game can't go on a player short: the other team wins.
    const other = game.players.find((q) => q.team !== p.team);
    if (idx < game.turn) game.turn -= 1;
    game.turn = Math.max(0, Math.min(game.turn, game.players.length - 1));
    if (other) { addLog(game, `Team ${TEAM_NAMES[p.team]} is a player short.`); finishTeam(game, other); }
    else endGame(game);
    return;
  }
  const wasTheirTurn = idx === game.turn;
  if (idx < game.turn) game.turn -= 1;
  const active = activePlayers(game);
  if (active.length === 1 && game.places.length === 0) {
    // Everyone else left before anyone finished.
    game.winner = active[0].id;
    game.places.push({ id: active[0].id, name: active[0].name });
    addLog(game, `${active[0].name} wins — everyone else left.`);
    return endGame(game);
  }
  if (placeLastIfAlone(game)) return endGame(game);
  if (wasTheirTurn) {
    game.turn = nextActiveIndex(game, game.turn % game.players.length);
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
      place: placeOf(game, p.id),
      team: p.team ?? null,
    })),
    teams: !!game.settings.teams,
    winningTeam: game.winningTeam ?? null,
    hand: (game.players.find((p) => p.id === playerId) || { hand: [] }).hand.slice(),
    build: game.build.map((b) => ({ count: b.length, top: b.length ? b[b.length - 1] : null })),
    drawCount: game.draw.length,
    currentPlayerId: currentPlayer(game).id,
    winner: game.winner,
    over: game.over,
    places: game.places.map((x, i) => ({ ...x, place: game.settings.teams ? placeOf(game, x.id) : i + 1 })),
    settings: game.settings,
    lastBomb: game.lastBomb || null,
    streak: game.streak || null,
    bombsUsed: game.bombsUsed || 0,
    log: game.log.slice(-15),
    logTotal: game.logTotal || 0,
    summary: game.over ? summaryOf(game) : null,
  };
}

/** The end-of-round recap everyone sees: how each player did, and the round's highlights. */
function summaryOf(game) {
  const size = game.settings.stockSize;
  return {
    minutes: game.endedAt && game.startedAt ? Math.max(1, Math.round((game.endedAt - game.startedAt) / 60_000)) : null,
    turns: game.turns || 0,
    stockSize: size,
    teams: !!game.settings.teams,
    winningTeam: game.winningTeam ?? null,
    players: game.players.map((p) => ({
      id: p.id,
      name: p.name,
      team: p.team ?? null,
      place: placeOf(game, p.id),
      stockLeft: p.stock.length,
      stockPlayed: p.stockPlayed || 0,
      cardsPlayed: p.cardsPlayed || 0,
      wildsPlayed: p.wildsPlayed || 0,
      bombsPlayed: p.bombsPlayed || 0,
      biggestBomb: p.biggestBomb || 0,
      bestTurn: p.bestStreakTurn || 0,
      pilesCompleted: p.pilesCompleted || 0,
    })),
  };
}

module.exports = {
  addLog,
  WILD,
  BOMB,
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
  streakName,
  stockSizeFor,
  placeOf,
  partnerOf,
  TEAM_NAMES,
};
