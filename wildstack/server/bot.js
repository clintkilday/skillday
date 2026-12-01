'use strict';
// Computer player logic. chooseMove() looks at the game from one bot's point of view and
// returns a single action; the server applies it, waits a moment, and asks again, so humans
// can follow each card the bot plays.
//
// Levels:
//   easy   - plays its stockpile when it can, otherwise plays/discards fairly randomly
//   normal - stockpile first, uses wilds to bridge a gap to its stockpile card, plays
//            discards/hand cards that fit, and discards sensibly (stacking runs)
//   hard   - normal, plus avoids setting up the next player's stockpile card and keeps
//            low cards/wilds for later

const { WILD, BOMB, canPlayOn, partnerOf } = require('./game');

const LEVELS = ['easy', 'normal', 'hard'];
const MAX_PILE = 12;
// Hard-level strategy switches (exported so the strategy can be tuned with simulations).
const FEATURES = { emptyHand: true, blockNext: true, normalMaxWilds: 1, normalWildSense: 0.25 };

function top(arr) {
  return arr.length ? arr[arr.length - 1] : undefined;
}

function nextActivePlayer(game, me) {
  const n = game.players.length;
  const idx = game.players.indexOf(me);
  for (let k = 1; k < n; k++) {
    const p = game.players[(idx + k) % n];
    if (!game.places.some((x) => x.id === p.id)) return p;
  }
  return null;
}

/** All cards the bot could play right now, as {source, card} (in teams games, the partner's piles too). */
function sources(me, partner = null) {
  const out = [];
  if (me.stock.length) out.push({ source: { type: 'stock' }, card: top(me.stock) });
  me.discards.forEach((d, i) => d.length && out.push({ source: { type: 'discard', index: i }, card: top(d) }));
  me.hand.forEach((c, i) => out.push({ source: { type: 'hand', index: i }, card: c }));
  if (partner) {
    if (partner.stock.length) out.push({ source: { type: 'stock', owner: 'partner' }, card: top(partner.stock) });
    partner.discards.forEach((d, i) => d.length && out.push({ source: { type: 'discard', index: i, owner: 'partner' }, card: top(d) }));
  }
  return out;
}

/**
 * Can we build pile `pile` up to just below `target` using discard tops (and the cards
 * beneath them, in order), hand cards and hand wilds? Simulated, nothing is changed.
 */
function canBridge(me, pileCount, target, opts = {}) {
  if (target === WILD) return true;
  if (pileCount >= target - 1) return pileCount === target - 1;
  // deep: cards beneath discard tops become available as tops are played (hard only).
  const discards = me.discards.map((d) => (opts.deep ? d.slice() : d.slice(-1)));
  const hand = me.hand.slice();
  let wildsLeft = opts.maxWilds ?? Infinity;
  for (let v = pileCount + 1; v < target; v++) {
    const d = discards.find((x) => top(x) === v);
    if (d) { d.pop(); continue; }
    const h = hand.indexOf(v);
    if (h >= 0) { hand.splice(h, 1); continue; }
    const w = hand.indexOf(WILD);
    if (w >= 0 && wildsLeft > 0) { hand.splice(w, 1); wildsLeft--; continue; }
    return false;
  }
  return true;
}

function play(source, pileIndex) {
  return { type: 'move', source, target: { type: 'build', index: pileIndex } };
}

/** Pick the build pile for a card (for wilds: the pile closest to completion, so it clears soon). */
function pileFor(game, card) {
  if (card === BOMB) return bombTarget(game, null);
  let best = -1;
  game.build.forEach((p, i) => {
    if (!canPlayOn(card, p)) return;
    if (best === -1 || (card === WILD && p.length > game.build[best].length)) best = i;
  });
  return best;
}

/**
 * Which build pile to blow up: one that would let the next player play their stockpile card,
 * otherwise the biggest pile. -1 if every pile is empty.
 */
function bombTarget(game, me, avoid = null) {
  const next = me ? nextActivePlayer(game, me) : null;
  const nextNeeds = next && next.stock.length ? top(next.stock) : null;
  let best = -1;
  let bestScore = -Infinity;
  game.build.forEach((p, i) => {
    if (!p.length) return;
    let score = p.length;
    if (nextNeeds !== null && nextNeeds !== WILD && nextNeeds !== BOMB && p.length + 1 === nextNeeds) score += 100;
    if (avoid && avoid(p)) score -= 50;
    if (score > bestScore) { best = i; bestScore = score; }
  });
  return best;
}

/** Where the bot's bomb is (stock top, a discard top or the hand), preferring to keep the hand. */
function bombSource(me) {
  const d = me.discards.findIndex((x) => top(x) === BOMB);
  if (d >= 0) return { type: 'discard', index: d };
  const h = me.hand.indexOf(BOMB);
  return h >= 0 ? { type: 'hand', index: h } : null;
}

function chooseMove(game, botId, level = 'normal', rng = Math.random) {
  const player = game.players.find((p) => p.id === botId);
  if (!player) return null;
  const partner = partnerOf(game, player);
  const ownTop = top(player.stock);

  // 1. Always play the stockpile card when possible (a stockpile bomb goes off straight away).
  if (ownTop !== undefined) {
    const i = ownTop === BOMB ? bombTarget(game, player) : pileFor(game, ownTop);
    if (i >= 0) return play({ type: 'stock' }, i);
  }
  // 1p. Teams: the partner's stockpile card is just as good.
  const partnerTop = partner ? top(partner.stock) : undefined;
  if (partnerTop !== undefined && partnerTop !== BOMB) {
    const i = pileFor(game, partnerTop);
    if (i >= 0) return play({ type: 'stock', owner: 'partner' }, i);
  }
  // In teams games the bot plans with its partner's discards as well, and works towards the
  // partner's stockpile once its own is empty.
  const me = partner ? { ...player, discards: [...player.discards, ...partner.discards] } : player;
  const stockTop = ownTop !== undefined ? ownTop : partnerTop;
  const srcs = () => (partner ? sources(player, partner) : sources(player));

  if (level === 'easy') return easyMove(game, player, rng);

  const next = nextActivePlayer(game, player);
  const nextNeeds = next && next.stock.length ? top(next.stock) : null;
  // At most one bomb a turn: otherwise a bot can blow up, redraw and rebuild the same pile forever.
  const bomb = game.bombsThisTurn ? null : bombSource(player);
  // 1b. Bombs: clear the way to our own stockpile card (restart a pile from 1), or stop the next
  //     player from playing theirs. Normal bots only sometimes spot the blocking play.
  if (bomb && stockTop !== undefined && stockTop !== WILD && stockTop !== BOMB) {
    const reachable = game.build.some((p) => p.length < stockTop && canBridge(me, p.length, stockTop, { deep: level === 'hard', maxWilds: 2 }));
    const hasEmpty = game.build.some((p) => p.length === 0);
    if (!reachable && !hasEmpty && canBridge(me, 0, stockTop, { deep: level === 'hard', maxWilds: 2 })) {
      const i = bombTarget(game, player);
      if (i >= 0) return play(bomb, i);
    }
  }
  if (bomb && nextNeeds !== null && nextNeeds !== WILD && nextNeeds !== BOMB && (level === 'hard' || rng() < 0.4)) {
    // Only worth it when they're close to winning, or a lot of progress would be lost.
    const urgent = next.stock.length <= 6;
    const i = game.build.findIndex((p) => p.length > 0 && p.length + 1 === nextNeeds && (urgent || p.length >= 6));
    if (i >= 0) return play(bomb, i);
  }
  // Would leaving pile at `count` let the next player play their stockpile card?
  const helpsNext = (count) => level === 'hard' && nextNeeds !== null && nextNeeds !== WILD && count + 1 === nextNeeds;

  // 2. Bridge towards the stockpile card: play the next card a pile needs if we can reach it.
  if (stockTop !== undefined && stockTop !== WILD) {
    // Prefer the pile that needs the fewest cards.
    const order = game.build
      .map((p, i) => ({ i, c: p.length }))
      .filter(({ c }) => c < stockTop - 1)
      .sort((a, b) => b.c - a.c);
    for (const { i, c } of order) {
      // Normal players only sometimes spot that a wild can bridge the gap; hard ones always do.
      const bridgeOpts = level === 'hard'
        ? { deep: true }
        : { deep: false, maxWilds: rng() < FEATURES.normalWildSense ? FEATURES.normalMaxWilds : 0 };
      if (!canBridge(me, c, stockTop, bridgeOpts)) continue;
      const need = c + 1;
      const all = srcs().filter((s) => s.source.type !== 'stock');
      const pick =
        all.find((s) => s.source.type === 'discard' && s.card === need) ||
        all.find((s) => s.source.type === 'hand' && s.card === need) ||
        all.find((s) => s.source.type === 'hand' && s.card === WILD);
      if (pick) return play(pick.source, i);
    }
  }

  // 2a. Stuck with no empty build pile? Finishing a pile that's at 11 with a wild clears it, which
  //     opens an empty pile and puts cards back into circulation (avoids games grinding to a halt).
  if (stockTop !== undefined && stockTop !== WILD && !game.build.some((p) => p.length === 0)) {
    const reachable = game.build.some((p) => p.length < stockTop && canBridge(me, p.length, stockTop, { deep: level === 'hard' }));
    const full = game.build.findIndex((p) => p.length === MAX_PILE - 1);
    if (!reachable && full >= 0) {
      const wild = srcs().find((x) => x.card === WILD && x.source.type !== 'stock');
      if (wild) return play(wild.source, full);
    }
  }

  // 2b. Hard: if the whole hand can be played out (wilds included), do it - emptying the
  //     hand draws five fresh cards, which is the fastest way to find stockpile plays.
  if (FEATURES.emptyHand && level === 'hard' && player.hand.length) {
    const first = handClearingMove(game, player);
    if (first) return first;
  }

  // 3. Play discard-pile tops that fit (frees space), then numbered hand cards.
  //    Never spend a wild here; hard bots also avoid setting up the next player.
  const candidates = [];
  for (const s of srcs()) {
    if (s.source.type === 'stock' || s.card === WILD || s.card === BOMB) continue;
    game.build.forEach((p, i) => {
      if (!canPlayOn(s.card, p)) return;
      if (FEATURES.blockNext && helpsNext(p.length + 1)) return;
      candidates.push({ ...s, pile: i, prio: s.source.type === 'discard' ? 2 : 1 });
    });
  }
  candidates.sort((a, b) => b.prio - a.prio);
  if (candidates.length) return play(candidates[0].source, candidates[0].pile);

  return discardMove(game, player, level, rng);
}

/** If every hand card can be played onto the build piles this turn, return the first such play. */
function handClearingMove(game, me) {
  const counts = game.build.map((p) => p.length);
  const hand = me.hand.map((c, i) => ({ c, i }));
  let firstMove = null;
  while (hand.length) {
    let placed = false;
    // Numbered card that fits somewhere?
    for (let k = 0; k < hand.length && !placed; k++) {
      const pi = counts.findIndex((n) => n < 12 && hand[k].c === n + 1);
      if (pi >= 0) {
        firstMove ||= play({ type: 'hand', index: hand[k].i }, pi);
        counts[pi] = counts[pi] + 1 === 12 ? 0 : counts[pi] + 1;
        hand.splice(k, 1);
        placed = true;
      }
    }
    if (placed) continue;
    // Otherwise use a wild where it unlocks a numbered card next.
    const w = hand.findIndex((x) => x.c === WILD);
    if (w === -1) return null;
    let pi = counts.findIndex((n) => n < 11 && hand.some((x) => x.c === n + 2));
    if (pi === -1) pi = counts.findIndex((n) => n < 12);
    if (pi === -1) return null;
    firstMove ||= play({ type: 'hand', index: hand[w].i }, pi);
    counts[pi] = counts[pi] + 1 === 12 ? 0 : counts[pi] + 1;
    hand.splice(w, 1);
  }
  return firstMove;
}

function easyMove(game, me, rng) {
  // Play a random fitting card from hand about half the time, otherwise just discard.
  const fits = [];
  me.hand.forEach((c, hi) => game.build.forEach((p, i) => c !== WILD && c !== BOMB && canPlayOn(c, p) && fits.push({ hi, i })));
  const b = me.hand.indexOf(BOMB);
  if (b >= 0 && !game.bombsThisTurn && rng() < 0.15) {
    const i = bombTarget(game, me);
    if (i >= 0) return play({ type: 'hand', index: b }, i);
  }
  if (fits.length && rng() < 0.6) {
    const f = fits[Math.floor(rng() * fits.length)];
    return play({ type: 'hand', index: f.hi }, f.i);
  }
  return discardMove(game, me, 'easy', rng);
}

function discardMove(game, me, level, rng) {
  if (!me.hand.length) {
    // Nothing to discard: play anything legal (wilds on discard piles included) before passing.
    // Bombs are left alone here: blowing piles up just to keep busy can stop anyone ever finishing.
    for (const s of sources(me, partnerOf(game, me))) {
      if (s.card === BOMB) continue;
      const i = pileFor(game, s.card);
      if (i >= 0) return play(s.source, i);
    }
    return { type: 'pass' };
  }
  const piles = me.discards;
  if (level === 'easy') {
    const nonWild = me.hand.map((c, i) => ({ c, i })).filter((x) => x.c !== WILD && x.c !== BOMB);
    const pickFrom = nonWild.length ? nonWild : me.hand.map((c, i) => ({ c, i }));
    const h = pickFrom[Math.floor(rng() * pickFrom.length)].i;
    return { type: 'move', source: { type: 'hand', index: h }, target: { type: 'discard', index: Math.floor(rng() * piles.length) } };
  }
  // Score every (card, pile) pair: stack equal cards or descending runs; keep wilds and low cards.
  let best = null;
  me.hand.forEach((c, hi) => {
    piles.forEach((d, pi) => {
      const t = top(d);
      let score = 0;
      if (c === WILD || c === BOMB) score -= 100; // keep wilds and bombs unless that's all we have
      if (t === undefined) score += 2;
      else if (t === c) score += 4;
      else if (typeof t === 'number' && typeof c === 'number' && t === c + 1) score += 5; // descending run: plays out in order later
      else if (typeof t === 'number' && typeof c === 'number' && t < c) score -= 2; // would bury a lower card
      // Keep empty piles available early on if other piles work.
      if (t === undefined && piles.some((x) => x.length === 0) && piles.filter((x) => x.length === 0).length === 1) score -= 1;
      if (typeof c === 'number') score += level === 'hard' ? c / 4 : c / 8; // prefer discarding high cards
      if (!best || score > best.score) best = { score, hi, pi };
    });
  });
  return { type: 'move', source: { type: 'hand', index: best.hi }, target: { type: 'discard', index: best.pi } };
}

const BOT_NAMES = [
  'Shadow', 'Raven', 'Oreo', 'Kit-Kat', 'Cruskit',
  'Ada', 'Turing', 'Hopper', 'Babbage', 'Lovelace', 'Neumann', 'Knuth', 'Ritchie', 'Hamilton', 'Shannon',
];
const BOT_COLORS = ['#5f6caf', '#2ec4b6', '#ff9f43', '#b06bff', '#6bcb77', '#ff6b6b'];

module.exports = { chooseMove, canBridge, LEVELS, FEATURES, BOT_NAMES, BOT_COLORS };
