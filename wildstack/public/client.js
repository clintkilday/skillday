'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const WILD = 'W';
  const BOMB = 'B';

  let ws = null;
  let me = { playerId: null, code: null };
  let state = null; // last {room, game} from server
  let selected = null; // {type:'hand'|'stock'|'discard', index}
  let reconnectTimer = null;
  let queue = []; // messages waiting for the socket to open

  // ---------- persistence (per-room seat token so a refresh keeps your seat) ----------
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} },
  };

  // ---------- connection ----------
  function connect(onOpen) {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.onopen = () => {
      // Identify as a signed-in player before anything else, so the server uses our saved profile.
      const session = store.get('ws-session');
      if (session) ws.send(JSON.stringify({ type: 'auth', session }));
      if (document.hidden) ws.send(JSON.stringify({ type: 'visibility', hidden: true }));
      if (onOpen) onOpen();
      const pending = queue;
      queue = [];
      pending.forEach((m) => ws.send(JSON.stringify(m)));
    };
    ws.onmessage = (e) => onMessage(JSON.parse(e.data));
    ws.onclose = () => {
      // If we were in a room, try to get back in.
      if (me.code) {
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => connect(() => rejoin(me.code)), 1500);
      }
    };
  }

  function sendMsg(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) return ws.send(JSON.stringify(msg));
    queue.push(msg);
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) connect();
  }

  function rejoin(code) {
    me.playerId = null; // set again by the 'joined' reply; an error before then means the room is gone
    sendMsg({ type: 'join', code, name: playerName(), token: store.get('ws-token-' + code), avatar: guestAvatar() });
  }

  function onMessage(msg) {
    switch (msg.type) {
      case 'joined':
        me = { playerId: msg.playerId, code: msg.code };
        store.set('ws-token-' + msg.code, msg.token);
        store.del('ws-rejoin');
        resumeOffer = null;
        $('rejoinBox').classList.add('hidden');
        // Invites queued from the home screen go out once the new table exists.
        for (const id of pendingInvites.splice(0)) sendMsg({ type: 'inviteUser', userId: id });
        store.set('ws-last-room', msg.code);
        $('toast').classList.add('hidden');
        history.replaceState(null, '', '/join/' + msg.code);
        break;
      case 'pong':
        clearTimeout(pongTimer);
        break;
      case 'state':
        clearTimeout(pongTimer);
        state = msg;
        if (msg.room && msg.room.serverNow) clockOffset = msg.room.serverNow - Date.now();
        render();
        if (pendingGameInvite) setTimeout(flushPendingInvite, 1500);
        break;
      case 'error':
        toast(msg.error);
        sfx('error');
        // Couldn't rejoin a room we thought we were in (server restarted, room expired): go home.
        if (!me.playerId && me.code) goHome();
        break;
      case 'left':
        if (msg.async) {
          // Turn-based game: back home, seat kept. It's in "Your games".
          goHome({ keepSeat: true });
          setTimeout(() => fetchRecent(true), 0);
          break;
        }
        if (msg.seatKept) {
          // Your seat is kept (a computer plays for you) so you can come back to this round.
          store.set('ws-rejoin', JSON.stringify({ code: msg.code, at: Date.now() }));
          goHome({ keepSeat: true });
          toast('You left the table. A computer player is playing for you: tap Rejoin to come back.', 'info');
        } else goHome();
        break;
      case 'chatHistory':
        chatMessages = msg.messages || [];
        unread = 0;
        renderChat();
        break;
      case 'chat':
        onChat(msg.message);
        break;
      case 'reaction':
        showReaction(msg);
        break;
      case 'blocked':
        muteMember(msg.memberId, msg.name);
        toast(`⛔ You blocked ${msg.name}.`, 'info');
        fetchRecent(true);
        break;
      case 'nudged':
        onNudged(msg);
        break;
      case 'autoplay':
        toast(msg.on
          ? '🤖 You were away, so a computer player is taking your turns. Tap "Take back control" when you\'re ready.'
          : "You're back in control. Welcome back!", 'info');
        break;
      case 'gameInvite':
        showGameInvite(msg);
        break;
      case 'friendUpdate':
        toast(msg.text, 'info');
        if (msg.request) sfx('chat');
        api('/api/me').then((r) => setProfile(r.profile)).catch(() => {});
        fetchRecent(true);
        break;
      case 'inviteSent':
        toast(`📨 Invite sent to ${msg.name}.`, 'info');
        break;
      case 'reported':
        toast('Thanks: that message has been reported for review.', 'info');
        break;
      case 'reward':
        if (msg.present) showPresent($('presentBox'), msg.present);
        lastReward = { roundKey: state ? state.room.code + ':' + state.room.round : null, xp: msg.xp, tutorialBonus: msg.tutorialBonus, levelUp: msg.levelUp, unlocked: msg.unlocked || [], bonuses: msg.bonuses || [], achievements: msg.achievements || [] };
        if ((msg.achievements || []).length) setTimeout(() => sfx('streak3'), 1700);
        if (msg.profile) setProfile(msg.profile);
        if (msg.levelUp) setTimeout(() => sfx('coin'), 1200);
        if (state && state.game && state.game.over) renderReward(lastReward.roundKey);
        break;
      case 'auth':
        if (!msg.ok && store.get('ws-session')) {
          // Session expired or server data was reset.
          store.del('ws-session');
          setProfile(null);
        } else if (msg.profile) setProfile(msg.profile);
        break;
    }
  }

  function goHome(opts = {}) {
    stopCoach();
    clearInterval(nudgeTicker);
    stopTitleBlink();
    if (me.code && !opts.keepSeat) store.del('ws-token-' + me.code);
    spectateNoted = null;
    store.del('ws-last-room');
    me = { playerId: null, code: null };
    state = null;
    prev = null;
    bombPrimed = false;
    seenBomb = 0;
    seenStreak = 0;
    selected = null;
    history.replaceState(null, '', '/');
    $('roomInfo').classList.add('hidden');
    $('chatFab').classList.add('hidden');
    $('reactFab').classList.add('hidden');
    $('reactBar').classList.add('hidden');
    $('chatPanel').classList.add('hidden');
    $('logBtn').classList.add('hidden');
    $('logPanel').classList.add('hidden');
    chatMessages = [];
    lastRoundKey = null;
    showScreen('home');
    hidePresentBox();
    resumeOffer = null;
    renderRejoin();
    if (opts.keepSeat) setTimeout(checkResume, 0);
    setTimeout(renderPushPrompt, 0);
    setTimeout(() => { fetchRecent(); flushPendingInvite(); }, 0);
    if (typeof maybeShowWhatsNew === 'function') setTimeout(maybeShowWhatsNew, 400);
  }

  // ---------- rejoining a game you left ----------
  let spectateNoted = null;
  function rejoinInfo() {
    try {
      const r = JSON.parse(store.get('ws-rejoin') || 'null');
      return r && r.code && Date.now() - r.at < 6 * 3600_000 ? r : null;
    } catch { return null; }
  }
  // A game you're still seated at (you left it, or closed the app mid-game), checked with the server.
  let resumeOffer = null; // { code, info }
  function renderRejoin() {
    const o = resumeOffer;
    $('rejoinBox').classList.toggle('hidden', !o || !!me.code);
    if (!o) return;
    const i = o.info;
    const who = i.others.length ? ` with ${i.others.slice(0, 3).join(', ')}${i.others.length > 3 ? ' and more' : ''}` : '';
    let line;
    if (i.status === 'playing' && i.inRound) {
      line = i.yourTurn && !i.autoplay ? "It's your turn!" : i.autoplay ? 'A computer player is playing for you.' : `Round ${i.round} is in progress.`;
    } else if (i.status === 'playing') line = `Round ${i.round} is still being played.`;
    else if (i.status === 'finished') line = `Round ${i.round} has finished.`;
    else line = 'Waiting in the lobby.';
    $('rejoinText').replaceChildren(el('b', null, `🎮 Your game ${o.code} is still going${who}.`), el('small', null, line));
  }
  /** Ask the server whether the game we were last in is still going, and offer to resume it. */
  async function checkResume() {
    if (me.code) return;
    const left = rejoinInfo();
    const code = (left && left.code) || store.get('ws-last-room');
    const token = code && store.get('ws-token-' + code);
    if (!token) { resumeOffer = null; return renderRejoin(); }
    try {
      const info = await (await fetch(`/api/resume?code=${encodeURIComponent(code)}&token=${encodeURIComponent(token)}`)).json();
      if (me.code) return;
      if (info.active) resumeOffer = { code, info };
      else {
        // The game is over (or the server restarted): forget it.
        resumeOffer = null;
        store.del('ws-rejoin');
        store.del('ws-last-room');
        store.del('ws-token-' + code);
      }
    } catch { /* offline: try again when we're back */ }
    renderRejoin();
  }

  // ---------- UI helpers ----------
  function playerName() {
    return $('nameInput').value.trim() || store.get('ws-name') || 'Player';
  }

  function showScreen(name) {
    for (const s of ['home', 'lobby', 'table']) $(s).classList.toggle('hidden', s !== name);
    document.body.dataset.screen = name;
  }

  let toastTimer;
  function toast(text, kind) {
    const t = $('toast');
    t.textContent = text;
    t.className = 'toast' + (kind ? ' ' + kind : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 2800);
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // Suit-style emblem per colour group, so each range is recognisable beyond colour alone.
  const EMBLEM = { low: '◆', mid: '●', high: '▲' };
  function group(v) { return v <= 4 ? 'low' : v <= 8 ? 'mid' : 'high'; }

  // The bomb card's picture. Colours come from each deck theme (--d-bomb-* in style.css).
  const BOMB_SVG = `<svg viewBox="0 0 100 100" aria-hidden="true" focusable="false">
    <g class="bomb-spark"><path d="M80 12 l3 8 8 -3 -5 7 8 4 -9 1 1 9 -6 -6 -5 7 1 -9 -9 -1 8 -4 -5 -7 8 3z"/><circle cx="81" cy="22" r="3.5" class="bomb-spark-core"/></g>
    <path class="bomb-fuse" d="M64 34 q4 -14 14 -12" fill="none" stroke-width="4" stroke-linecap="round"/>
    <rect class="bomb-cap" x="52" y="28" width="18" height="13" rx="3" transform="rotate(35 61 34)"/>
    <circle class="bomb-body" cx="44" cy="60" r="29"/>
    <ellipse class="bomb-shine" cx="33" cy="48" rx="9" ry="6" transform="rotate(-35 33 48)"/>
  </svg>`;
  // Hot streaks: several stockpile cards in one turn.
  const STREAK_STYLE = {
    2: { icon: '🔥', tier: 'hot' },
    3: { icon: '⚡', tier: 'fire' },
    4: { icon: '🚀', tier: 'unstoppable' },
    5: { icon: '👑', tier: 'legendary' },
  };
  let streakTimer = null;
  function showStreak(room, st) {
    const level = Math.min(st.count, 5);
    const style = STREAK_STYLE[level];
    const mine = st.by === me.playerId;
    const who = room.members.find((m) => m.id === st.by);
    document.querySelector('.streak-fx')?.remove();
    const fx = el('div', `streak-fx tier-${style.tier}${mine ? ' mine' : ''}`);
    fx.setAttribute('role', 'status');
    const title = el('div', 'streak-head');
    title.append(el('span', 'streak-icon', style.icon), el('span', 'streak-title', `${st.name}!`));
    const sub = el('div', 'streak-sub', `${mine ? 'You' : (who ? who.name : 'Someone')} · ${st.count} stockpile cards this turn`);
    fx.append(title, sub);
    for (let i = 0; i < 10 + level * 4; i++) {
      const e = el('i', 'ember');
      e.style.setProperty('--x', (Math.random() * 100).toFixed(1) + '%');
      e.style.setProperty('--d', (0.6 + Math.random() * 0.9).toFixed(2) + 's');
      e.style.setProperty('--delay', (Math.random() * 0.4).toFixed(2) + 's');
      fx.appendChild(e);
    }
    document.body.appendChild(fx);
    sfx('streak' + level);
    if (mine && navigator.vibrate) navigator.vibrate(level >= 4 ? [30, 40, 30, 40, 60] : [30, 40, 30]);
    // Flash the player's seat too.
    const seat = mine ? document.querySelector('.me') : document.querySelector(`.opp[data-id="${CSS.escape(st.by)}"]`);
    if (seat) { seat.classList.remove('streak-glow'); void seat.offsetWidth; seat.classList.add('streak-glow'); }
    clearTimeout(streakTimer);
    streakTimer = setTimeout(() => fx.remove(), 2200);
  }

  /** Show the explosion over the build pile that was just bombed. */
  function explode(b) {
    sfx('boom');
    const pileEl = $('buildPiles').children[b.pile];
    if (!pileEl) return;
    const r = pileEl.getBoundingClientRect();
    const fx = el('div', 'boom-fx');
    fx.style.left = r.left + r.width / 2 + 'px';
    fx.style.top = r.top + r.height / 2 + 'px';
    fx.append(el('span', 'boom-flash'), el('span', 'boom-word', 'BOOM!'));
    for (let i = 0; i < 14; i++) {
      const bit = el('i', 'boom-bit');
      const a = (i / 14) * Math.PI * 2;
      bit.style.setProperty('--dx', Math.cos(a) * (50 + (i % 3) * 22) + 'px');
      bit.style.setProperty('--dy', Math.sin(a) * (50 + (i % 3) * 22) + 'px');
      fx.appendChild(bit);
    }
    document.body.appendChild(fx);
    setTimeout(() => fx.remove(), 1100);
    const who = state && state.game.players.find((p) => p.id === b.by);
    if (who && b.by !== me.playerId) toast(`💥 ${who.name} blew up build pile ${b.pile + 1}!`, 'info');
  }

  /**
   * Build a card element.
   * value: 1-12, 'W', or null (empty slot). opts.as: number a wild stands for (on build piles).
   */
  function cardEl(value, extra = '', opts = {}) {
    if (value === null || value === undefined) return el('div', 'card empty ' + extra, '');
    const c = el('div', 'card ' + extra);
    c.appendChild(el('span', 'frame'));
    c.appendChild(el('span', 'art')); // per-card artwork for decks that have it (see --d-art-*)
    if (value === BOMB) {
      c.classList.add('bomb');
      c.appendChild(cornerEl('💣', ''));
      const art = el('span', 'bomb-art');
      art.innerHTML = BOMB_SVG;
      c.append(art, el('span', 'bomb-word', 'BOMB'), cornerEl('💣', '', true));
      c.setAttribute('aria-label', 'Bomb card');
    } else if (value === WILD) {
      c.classList.add('wild');
      const idx = opts.as ? String(opts.as) : '★';
      const tl = cornerEl(idx, opts.as ? '★' : '');
      const br = cornerEl(idx, opts.as ? '★' : '', true);
      if (!opts.as) { tl.classList.add('wc'); br.classList.add('wc'); } // decks may print "WILD" in the corners
      c.appendChild(tl);
      c.appendChild(el('span', 'pip', '★'));
      c.appendChild(el('span', 'wild-word', 'WILD')); // shown by decks with a lettered wild (e.g. Wildstack)
      const label = el('span', 'wild-label', opts.as ? `AS ${opts.as}` : 'WILD');
      if (opts.as) label.dataset.as = opts.as;
      c.appendChild(label);
      c.appendChild(br);
      c.setAttribute('aria-label', opts.as ? `Wild card, counting as ${opts.as}` : 'Wild card');
    } else {
      const g = group(value);
      c.classList.add('v-' + g);
      c.dataset.v = value;
      c.appendChild(el('span', 'emblem', EMBLEM[g]));
      c.appendChild(cornerEl(value, EMBLEM[g]));
      c.appendChild(el('span', 'pip', String(value)));
      c.appendChild(cornerEl(value, EMBLEM[g], true));
      c.setAttribute('aria-label', `Card ${value}`);
    }
    c.appendChild(el('span', 'face-img')); // picture decks: the card's artwork sits on top (see --d-img-*)
    if (typeof value === 'number') c.appendChild(el('span', 'cb-mark', EMBLEM[group(value)])); // colour-blind mode: group shape
    if (opts.seed) applyWear(c, opts.seed);
    return c;
  }

  // ---------- card wear ----------
  // Each card gets a stable look from a "seed" describing where it sits (table, pile, position),
  // so it doesn't change every time the screen updates. Most cards are crisp; some are scuffed,
  // a few are properly worn (creases, yellowed edges, coffee rings, dog-eared corners).
  function hashStr(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function applyWear(c, seed) {
    if (store.get('ws-wear') !== 'on') return; // "Like new" is the default
    const h = hashStr((state ? state.room.code : '') + '|' + seed);
    const r = (h % 1000) / 1000;
    // Lightly used deck: half the cards look fresh, most of the rest show gentle handling.
    const level = r < 0.5 ? 0 : r < 0.85 ? 1 : 2;
    if (!level) return;
    c.classList.add('worn', 'wear-' + level);
    const rnd = (k) => ((h >>> k) % 100) / 100;
    c.style.setProperty('--crease-angle', Math.round(25 + rnd(3) * 130) + 'deg');
    c.style.setProperty('--crease-pos', Math.round(30 + rnd(7) * 40) + '%');
    c.style.setProperty('--scuff-x', Math.round(20 + rnd(11) * 60) + '%');
    c.style.setProperty('--scuff-y', Math.round(25 + rnd(15) * 50) + '%');
    c.style.setProperty('--scuff-shift', Math.round(rnd(19) * 60) + 'px');
    // a couple of corners get a little more rubbing than the others
    c.style.setProperty('--rub-a', (0.18 + rnd(21) * 0.22).toFixed(2));
    c.style.setProperty('--rub-b', (0.12 + rnd(23) * 0.2).toFixed(2));
    if (level === 2 && rnd(5) < 0.45) c.classList.add('wear-crease');
    const w = el('span', 'wear');
    w.setAttribute('aria-hidden', 'true');
    c.appendChild(w);
  }

  /** Force a particular wear look (used for the Style menu previews). */
  function showWear(c, level, { crease = false } = {}) {
    c.classList.add('worn', 'wear-' + level);
    if (crease) c.classList.add('wear-crease');
    c.style.setProperty('--crease-angle', '62deg');
    c.style.setProperty('--crease-pos', '46%');
    c.style.setProperty('--scuff-x', '58%');
    c.style.setProperty('--scuff-y', '40%');
    c.style.setProperty('--rub-a', '0.36');
    c.style.setProperty('--rub-b', '0.24');
    const w = el('span', 'wear');
    w.setAttribute('aria-hidden', 'true');
    c.appendChild(w);
  }

  function cornerEl(text, sym, bottom) {
    const k = el('span', 'corner ' + (bottom ? 'br' : 'tl'));
    k.appendChild(el('b', null, String(text)));
    if (sym) k.appendChild(el('i', null, sym));
    return k;
  }

  function backEl(extra = '', seed) {
    const c = el('div', 'card back ' + extra);
    c.appendChild(el('span', 'frame'));
    c.appendChild(el('span', 'art'));
    c.appendChild(el('span', 'back-mark', 'W'));
    c.appendChild(el('span', 'face-img'));
    c.setAttribute('aria-label', 'Face-down card');
    if (seed) applyWear(c, seed);
    return c;
  }

  /** Give a pile visible thickness: one thin "card edge" line per few cards. */
  function setThickness(cardNode, count) {
    const layers = Math.min(7, Math.ceil(count / 6));
    if (layers <= 0) return;
    const parts = [];
    for (let i = 1; i <= layers; i++) {
      parts.push(`0 ${2 * i}px 0 var(--card-edge)`, `0 ${2 * i + 1}px 0 rgba(0,0,0,.28)`);
    }
    cardNode.style.setProperty('--stack', parts.join(', '));
  }

  function badge(n) { return el('span', 'badge', String(n)); }

  function discardPileEl(cards, offset, seedBase) {
    const wrap = el('div', 'discard');
    if (cards.length === 0) {
      wrap.appendChild(cardEl(null));
      return wrap;
    }
    // show up to the last 5 cards fanned downward; only the top is playable
    const shown = cards.slice(-5);
    const start = cards.length - shown.length;
    shown.forEach((v, i) => {
      const c = cardEl(v, '', { seed: seedBase ? `${seedBase}:${start + i}:${v}` : null });
      c.style.top = i * offset + 'px';
      wrap.appendChild(c);
    });
    return wrap;
  }

  // ---------- animation bookkeeping ----------
  // Remember what was on the table last render so new cards can animate in.
  let prev = null;
  let seenBomb = 0; // last bomb explosion shown (game.lastBomb.seq)
  let seenStreak = 0; // last hot-streak banner shown (game.streak.seq)
  let bombPrimed = false;
  function snapshot(game) {
    return {
      build: game.build.map((b) => b.count),
      discards: Object.fromEntries(game.players.map((p) => [p.id, p.discards.map((d) => d.length)])),
      hand: game.hand.length,
      places: game.places.length,
      turn: game.currentPlayerId,
    };
  }

  // ---------- style picker ----------
  const DECKS = [
    { id: 'wildstack', name: 'Wildstack' },
    { id: 'classic', name: 'Classic' },
    { id: 'neon', name: 'Neon' },
    { id: 'vintage', name: 'Vintage' },
    { id: 'pastel', name: 'Pastel' },
    { id: 'royal', name: 'Royal' },
    { id: 'candy', name: 'Candy' },
    { id: 'galaxy', name: 'Galaxy' },
    { id: 'retro', name: 'Retro' },
    { id: 'noir', name: 'Noir' },
    { id: 'tropical', name: 'Tropical' },
    { id: 'bold', name: 'Bold' },
    { id: 'ws-retro', name: 'Wildstack Retro' },
    { id: 'ws-neo', name: 'Wildstack Neo' },
    { id: 'ws-minimal', name: 'Wildstack Minimal' },
    { id: 'ws-woodblock', name: 'Wildstack Woodblock' },
    { id: 'cat', name: 'Cat' },
    { id: 'animal', name: 'Animal' },
    { id: 'car', name: 'Racing' },
    { id: 'scary', name: 'Scary' },
    { id: 'meme', name: 'Meme' },
    { id: 'festive', name: 'Festive' },
  ];
  const TABLES = [
    { id: 'emerald', name: 'Emerald felt' },
    { id: 'walnut', name: 'Walnut' },
    { id: 'midnight', name: 'Midnight' },
    { id: 'crimson', name: 'Crimson felt' },
    { id: 'ocean', name: 'Ocean' },
    { id: 'velvet', name: 'Royal velvet' },
    { id: 'aurora', name: 'Aurora' },
    { id: 'marble', name: 'Marble' },
    { id: 'teal', name: 'Teal felt' },
    { id: 'slate', name: 'Slate' },
    { id: 'sunset', name: 'Sunset' },
    { id: 'wood', name: 'Wooden table' },
    { id: 'kitchen', name: 'Kitchen bench' },
    { id: 'dining', name: 'Dining table' },
    { id: 'desk', name: 'Computer desk' },
    { id: 'dashboard', name: 'Car dashboard' },
    { id: 'spaceship', name: 'Spaceship' },
    { id: 'meme', name: 'Meme' },
    { id: 'festive', name: 'Festive table' },
    { id: 'haunted', name: 'Haunted table' },
    { id: 'beach', name: 'Beach table' },
    { id: 'meadow', name: 'Spring meadow table' },
    { id: 'party', name: 'Birthday table' },
  ];

  function applyStyle(deck, table) {
    if (deck) document.body.dataset.deck = deck;
    if (table) document.body.dataset.table = table;
    store.set('ws-deck', document.body.dataset.deck);
    store.set('ws-table', document.body.dataset.table);
    renderSettings();
  }

  function renderSettings() {
    $('quickToggle').checked = quickOn();
    $('dragToggle').checked = dragOn();
    $('zoomToggle').checked = zoomOn();
    document.body.classList.toggle('drag-on', dragOn());
    const dc = $('deckChoices');
    dc.innerHTML = '';
    for (const d of DECKS) {
      const b = el('button', 'choice' + (document.body.dataset.deck === d.id ? ' active' : ''));
      const pv = el('div', 'preview');
      pv.dataset.deck = d.id;
      pv.append(backEl(), cardEl(7), cardEl(WILD));
      const unlocked = owns('deck', d.id);
      if (!unlocked) b.classList.add('locked');
      const it = itemFor('deck', d.id);
      b.append(pv, el('div', null, d.name + (unlocked || !it ? '' : ` · 🔒 ${lockLabel(it)}`)));
      b.onclick = () => {
        if (!unlocked) return openShop('deck');
        store.set('ws-deck-chosen', '1');
        applyStyle(d.id, null);
      };
      dc.appendChild(b);
    }
    // Card condition: like new vs well-loved (worn)
    const wc = $('wearChoices');
    wc.innerHTML = '';
    const wornOn = store.get('ws-wear') === 'on';
    for (const opt of [
      { id: 'off', name: '✨ Like new', worn: false },
      { id: 'on', name: '🃏 Well-loved', worn: true },
    ]) {
      const active = opt.worn === wornOn;
      const b = el('button', 'choice' + (active ? ' active' : ''));
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', active);
      const pv = el('div', 'preview');
      const cards = [cardEl(4), cardEl(9), cardEl(12)];
      if (opt.worn) {
        showWear(cards[0], 1);
        showWear(cards[1], 2, { crease: true });
        showWear(cards[2], 2);
      }
      pv.append(...cards);
      b.append(pv, el('div', null, opt.name));
      b.onclick = () => {
        store.set('ws-wear', opt.id);
        renderSettings();
        if (state) render();
      };
      wc.appendChild(b);
    }

    const tc = $('tableChoices');
    tc.innerHTML = '';
    for (const t of TABLES) {
      const b = el('button', 'choice' + (document.body.dataset.table === t.id ? ' active' : ''));
      const sw = el('div', 'swatch');
      sw.dataset.table = t.id;
      const unlocked = owns('table', t.id);
      if (!unlocked) b.classList.add('locked');
      const it = itemFor('table', t.id);
      b.append(sw, el('div', null, t.name + (unlocked || !it ? '' : ` · 🔒 ${lockLabel(it)}`)));
      b.onclick = () => (unlocked ? applyStyle(null, t.id) : openShop('table'));
      tc.appendChild(b);
    }
    renderMusicChoices();
  }

  function renderHero() {
    const h = $('heroCards');
    h.innerHTML = '';
    h.append(cardEl(3), cardEl(WILD), cardEl(7), cardEl(11));
  }

  // ---------- rendering ----------
  function render() {
    const { room, game } = state;
    $('roomInfo').classList.remove('hidden');
    $('chatFab').classList.remove('hidden');
    $('reactFab').classList.toggle('hidden', !game);
    $('awayBtn').classList.toggle('hidden', !room.async);
    $('logBtn').classList.toggle('hidden', !game);
    $('roomCode').textContent = room.code;
    const mem = room.members.find((m) => m.id === me.playerId);
    if (mem) $('myName').textContent = mem.name;

    if (room.status === 'lobby' || !game) {
      prev = null;
    bombPrimed = false;
    seenBomb = 0;
      return renderLobby(room);
    }
    showScreen('table');
    renderGame(room, game);
  }

  function renderLobby(room) {
    showScreen('lobby');
    renderPublicBar();
    renderAsyncLobby(room);
    setTimeout(() => fetchRecent(), 0);
    $('lobbyCode').textContent = room.code;
    const list = $('memberList');
    list.innerHTML = '';
    for (const m of room.members) {
      const li = el('li');
      const name = el('span');
      name.append(avatarEl(m.avatar, 'md'), el('span', null, m.name + (m.id === me.playerId ? ' (you)' : '')), ...nameExtras(m));
      if (m.registered) name.appendChild(el('span', 'tag reg', '✓'));
      if (m.isBot) name.appendChild(el('span', 'tag cpu', `CPU · ${LEVEL_NAMES[m.level] || m.level}`));
      if (m.id === room.hostId) name.appendChild(el('span', 'tag', 'host'));
      if (room.settings.teams && (m.team === 0 || m.team === 1)) {
        const tb = el('button', `tag team-tag team-${m.team}`, TEAM_LABEL[m.team]);
        tb.type = 'button';
        if (room.hostId === me.playerId) {
          tb.title = `Move ${m.name} to Team ${TEAM_LABEL[1 - m.team]}`;
          tb.onclick = () => sendMsg({ type: 'setTeam', id: m.id, team: 1 - m.team });
        } else tb.disabled = true;
        name.appendChild(tb);
      }
      if (!m.connected) name.appendChild(el('span', 'tag off', 'offline'));
      li.appendChild(name);
      if (m.isBot && room.hostId === me.playerId) {
        const actions = el('span', 'bot-actions');
        const sel = el('select');
        sel.setAttribute('aria-label', `Difficulty for ${m.name}`);
        for (const [v, label] of Object.entries(LEVEL_NAMES)) {
          const o = el('option', null, label);
          o.value = v;
          o.selected = v === m.level;
          sel.appendChild(o);
        }
        sel.onchange = () => sendMsg({ type: 'botLevel', id: m.id, level: sel.value });
        const rm = el('button', 'remove', '×');
        rm.title = `Remove ${m.name}`;
        rm.onclick = () => sendMsg({ type: 'removeBot', id: m.id });
        actions.append(sel, rm);
        li.appendChild(actions);
      }
      if (m.id === me.playerId) {
        const edit = el('button', 'edit', profile ? 'Name shown' : 'Change name');
        edit.onclick = openRename;
        li.appendChild(edit);
      }
      list.appendChild(li);
    }
    const isHost = room.hostId === me.playerId;
    const problem = settingsProblem(room.settings, Math.max(2, room.members.length));
    renderSetup(room, isHost, problem);
    $('startBtn').classList.toggle('hidden', !isHost);
    $('botControls').classList.toggle('hidden', !isHost || room.members.length >= 6);
    $('startBtn').disabled = room.members.length < 2 || !!problem;
    $('startBtn').textContent = room.members.length < 2
      ? 'Need at least 2 players'
      : problem ? 'Fix the game setup to start' : `Start game (${room.members.length} players)`;
    $('waitHost').classList.toggle('hidden', isHost);
  }

  // ---------- game setup (host-editable rules) ----------
  const SETUP_INPUTS = { wilds: 'setWilds', copies: 'setCopies', handSize: 'setHand', stockSize: 'setStock', discardPiles: 'setDiscards', bombCount: 'setBombCount' };
  const PRESETS = {
    standard: { wilds: 18, copies: 12, handSize: 5, stockSize: 0, discardPiles: 4 },
    quick: { wilds: 18, copies: 12, handSize: 5, stockSize: 10, discardPiles: 4 },
    long: { wilds: 24, copies: 16, handSize: 5, stockSize: 40, discardPiles: 4 },
    chaos: { wilds: 48, copies: 12, handSize: 7, stockSize: 0, discardPiles: 4 },
  };

  // Mirrors the server's check so the host sees problems before pressing Start.
  function settingsProblem(st, players) {
    if (st.teams && players !== 4) return `Teams (2v2) need exactly 4 players: there ${players === 1 ? 'is' : 'are'} ${players}. Add computer players or turn teams off.`;
    const stock = st.stockSize || (st.teams ? 20 : players <= 4 ? 30 : 20);
    const have = 12 * st.copies + st.wilds;
    const needed = players * (stock + st.handSize) + st.handSize;
    return needed > have
      ? `Not enough cards: ${players} players need at least ${needed}, but the deck has ${have}. Add cards or shrink the stockpiles.`
      : null;
  }

  function renderSetup(room, isHost, problem) {
    const st = room.settings;
    const panel = document.querySelector('.setup');
    panel.classList.toggle('readonly', !isHost);
    $('setupNote').textContent = isHost
      ? 'You are the host. Choose the rules, then start the game.'
      : 'The host chooses these rules.';
    for (const [k, id] of Object.entries(SETUP_INPUTS)) {
      const input = $(id);
      input.readOnly = !isHost;
      // Don't overwrite a value the host is in the middle of typing.
      if (document.activeElement !== input) input.value = st[k];
    }
    $('setPlayOn').checked = !!st.playOn;
    $('setPlayOn').disabled = !isHost || !!st.teams;
    $('setTeams').checked = !!st.teams;
    $('setTeams').disabled = !isHost;
    $('setBombs').checked = !!st.bombs;
    $('setBombs').disabled = !isHost;
    $('setBombReuse').checked = st.bombReuse !== false;
    $('setBombReuse').disabled = !isHost;
    document.querySelectorAll('.bomb-opt').forEach((x) => x.classList.toggle('hidden', !st.bombs));
    const players = room.members.length;
    const stock = st.stockSize || (st.teams ? 20 : Math.max(2, players) <= 4 ? 30 : 20);
    const bombs = st.bombs ? st.bombCount || 2 : 0;
    const total = 12 * st.copies + st.wilds + bombs;
    // One-line summaries in each section header, so the whole ruleset reads at a glance.
    $('sum-deck').textContent = `${total} cards · ${st.wilds} wild${st.wilds === 1 ? '' : 's'}`;
    $('sum-cards').textContent = `Stockpile ${stock}${st.stockSize ? '' : ' (auto)'} · hand ${st.handSize} · ${st.discardPiles} discard pile${st.discardPiles === 1 ? '' : 's'}`;
    $('sum-winning').textContent = st.teams ? 'Teams (2v2)' : st.playOn ? 'Play on for every place' : 'First to finish wins';
    $('sum-bombs').textContent = bombs ? `${bombs} bomb${bombs === 1 ? '' : 's'} · ${st.bombReuse !== false ? 'reused' : 'one use each'}` : 'Off';
    const sum = $('deckSummary');
    sum.classList.toggle('bad', !!problem);
    sum.textContent = problem ||
      `Deck: ${total} cards (${12 * st.copies} numbered + ${st.wilds} wild${bombs ? ` + ${bombs} bomb${bombs === 1 ? '' : 's'}` : ''}). ` +
      `Each player gets a ${stock}-card stockpile${st.stockSize ? '' : ' (auto)'}, ` +
      `draws up to ${st.handSize} cards per turn, and has ${st.discardPiles} discard pile${st.discardPiles === 1 ? '' : 's'}. ` +
      (st.teams
        ? 'Two teams of two: play from your partner\'s stockpile and discards too, and a team wins when both partners\' stockpiles are empty.'
        : st.playOn
        ? 'After someone wins, the rest keep playing for 2nd, 3rd and so on.'
        : 'The game ends as soon as the first player wins.') +
      (bombs ? (st.bombReuse !== false ? ' Used bombs are shuffled back into the draw pile.' : ' Each bomb can only be used once.') : '');
  }

  function sendSettings(patch) {
    sendMsg({ type: 'settings', settings: patch });
  }

  function openRename() {
    if (profile) {
      // Signed-in players choose between username and first name in their profile.
      openAccount();
      return toast('Choose whether players see your username or first name here.', 'info');
    }
    const mem = state && state.room.members.find((m) => m.id === me.playerId);
    $('renameInput').value = mem ? mem.name : playerName();
    $('renameDlg').classList.remove('hidden');
    $('renameInput').focus();
    $('renameInput').select();
  }
  function closeRename() { $('renameDlg').classList.add('hidden'); }

  function canPlay(card, pile) {
    if (card === undefined || card === null) return false;
    if (card === BOMB) return pile.count > 0;
    if (pile.count >= 12) return false;
    return card === WILD || card === pile.count + 1;
  }

  /** Two card sources are the same pile (teams: whose pile matters too). */
  function sameSource(a, b) {
    return !!a && !!b && a.type === b.type && (a.index || 0) === (b.index || 0) && (a.owner || 'me') === (b.owner || 'me');
  }
  /** Teams: my partner in this game (or null). */
  function partnerIn(game, mine) {
    if (!game.teams || !mine || mine.team === null || mine.team === undefined) return null;
    return game.players.find((p) => p.id !== mine.id && p.team === mine.team) || null;
  }
  /** The card on top of a source pile (my own, or my partner's in teams games). */
  function sourceTop(game, mine, src) {
    if (!src) return null;
    if (src.type === 'hand') return src.owner ? null : game.hand[src.index];
    const owner = src.owner === 'partner' ? partnerIn(game, mine) : mine;
    if (!owner) return null;
    if (src.type === 'stock') return owner.stockTop;
    const d = owner.discards[src.index];
    return d && d.length ? d[d.length - 1] : null;
  }
  function selectedCard(game, mine) {
    if (!selected) return null;
    return sourceTop(game, mine, selected);
  }

  function renderGame(room, game) {
    let mine = game.players.find((p) => p.id === me.playerId);
    if (!room.members.some((m) => m.id === me.playerId)) {
      // We were removed (left on another tab, etc.)
      return goHome();
    }
    // Not dealt into this round (joined between rounds or sat it out): watch it instead.
    const spectating = !mine;
    $('table').classList.toggle('spectating', spectating);
    if (spectating && !game.over && spectateNoted !== room.code + ':' + room.round) {
      spectateNoted = room.code + ':' + room.round;
      toast('👀 This round is already being played, so you\'re watching. You\'ll be asked to join the next round.', 'info');
    }
    if (spectating) mine = { id: me.playerId, place: null, stockTop: null, stockCount: 0, discards: [] };
    const myPlace = mine.place;
    const meMember = room.members.find((m) => m.id === me.playerId);
    const myTurn = game.currentPlayerId === me.playerId && !game.over && !myPlace && !(meMember && meMember.autoplay);

    // Announce finishes that happen while the game carries on.
    if (prev && game.places.length > prev.places && !game.over) {
      const f = game.places[game.places.length - 1];
      toast(f.id === me.playerId
        ? `🎉 You finished ${ordinal(f.place)}! The others play on for the remaining places.`
        : `${f.name} finished ${ordinal(f.place)}!`, 'info');
    }
    if (!myTurn) selected = null;
    const selCard = myTurn ? selectedCard(game, mine) : null;
    if (selected && (selCard === undefined || selCard === null)) selected = null;

    // Opponents (and, in teams games, your partner, whose stockpile and discards you can play from)
    const opps = $('opponents');
    opps.innerHTML = '';
    const partner = partnerIn(game, mine);
    const others = game.players.filter((p) => p.id !== me.playerId);
    if (partner) others.sort((a, b) => (b.id === partner.id) - (a.id === partner.id)); // partner first
    for (const p of others) {
      const member = room.members.find((m) => m.id === p.id);
      const isPartner = !!partner && p.id === partner.id;
      const box = el('div', 'opp' + (p.id === game.currentPlayerId ? ' active' : '') +
        (game.teams && p.team !== null ? ` team-${p.team}` : '') + (isPartner ? ' partner' : ''));
      box.dataset.id = p.id;
      const name = el('div', 'name');
      name.append(
        avatarEl(member && member.avatar, p.id === game.currentPlayerId && !game.over ? 'turn' : ''),
        el('span', null, p.name),
        ...nameExtras(member),
      );
      if (member && !member.connected) name.appendChild(el('span', 'tag off', 'offline'));
      if (member && member.autoplay) name.appendChild(el('span', 'tag auto', '🤖 auto'));
      if (isPartner) name.appendChild(el('span', 'tag partner-tag', '🤝 Partner'));
      else if (game.teams && p.team !== null) name.appendChild(el('span', `tag team-tag team-${p.team}`, TEAM_LABEL[p.team]));
      if (p.place && !game.teams) {
        name.appendChild(el('span', 'tag place', `${MEDAL[p.place] || ''} ${ordinal(p.place)}`.trim()));
        box.classList.add('finished');
      }
      box.appendChild(name);
      const row = el('div', 'row gap');
      const stockWrap = el('div', 'pile-group');
      stockWrap.appendChild(el('div', 'label', 'Stock'));
      const oStock = cardEl(p.stockTop, '', { seed: `s:${p.id}:${p.stockCount}` });
      setThickness(oStock, p.stockCount);
      if (p.stockCount) oStock.appendChild(badge(p.stockCount));
      if (isPartner && myTurn && p.stockTop !== null) makeSelectable(oStock, { type: 'stock', index: 0, owner: 'partner' });
      stockWrap.appendChild(oStock);
      row.appendChild(stockWrap);
      const dWrap = el('div', 'pile-group');
      dWrap.appendChild(el('div', 'label', `Hand ${p.handCount} · Discards`));
      const drow = el('div', 'row gap');
      p.discards.forEach((d, di) => {
        const pe = discardPileEl(d, 10, `d:${p.id}:${di}`);
        if (prev && prev.discards[p.id] && d.length > prev.discards[p.id][di]) pe.lastChild.classList.add('pop');
        if (isPartner && myTurn && d.length) makeSelectable(pe.lastChild, { type: 'discard', index: di, owner: 'partner' });
        drow.appendChild(pe);
      });
      dWrap.appendChild(drow);
      row.appendChild(dWrap);
      box.appendChild(row);
      opps.appendChild(box);
    }

    // Draw pile
    const dp = $('drawPile');
    dp.innerHTML = '';
    const dcard = game.drawCount ? backEl('', `draw:${room.round}`) : cardEl(null);
    if (game.drawCount) {
      setThickness(dcard, game.drawCount);
      dcard.appendChild(badge(game.drawCount));
    } else dcard.textContent = 'empty';
    dp.appendChild(dcard);

    // Build piles
    const bp = $('buildPiles');
    bp.innerHTML = '';
    game.build.forEach((pile, i) => {
      let c;
      if (pile.count === 0) {
        c = cardEl(null);
        c.append(el('span', 'slot-num', '1'), el('span', 'slot-hint', 'start here'));
      } else {
        c = cardEl(pile.top, '', { as: pile.top === WILD ? pile.count : null, seed: `b:${room.round}:${i}:${pile.count}` });
        setThickness(c, pile.count);
        if (prev && pile.count > prev.build[i]) c.classList.add('pop');
      }
      const sub = el('div', 'sub', pile.count ? `next: ${pile.count + 1}` : '');
      c.appendChild(sub);
      if (selected && canPlay(selCard, pile)) {
        c.classList.add('target');
        c.onclick = () => move({ type: 'build', index: i });
      } else if (selected) {
        c.onclick = () => toast(selCard === BOMB ? 'That pile is empty: pick one with cards on it to blow up.' : `That needs a ${pile.count + 1}.`);
      }
      if (bombPrimed && game.lastBomb && game.lastBomb.pile === i && game.lastBomb.seq > seenBomb) c.classList.add('boom');
      bp.appendChild(c);
    });

    // Status line
    const status = $('status');
    const cur = game.players.find((p) => p.id === game.currentPlayerId);
    const curMember = room.members.find((m) => m.id === game.currentPlayerId);
    let statusText;
    if (game.over) {
      statusText = '';
    } else if (spectating) {
      statusText = `👀 Watching this round (${cur.name}'s turn). You'll be asked to join the next one.`;
    } else if (myPlace) {
      statusText = `${MEDAL[myPlace] || ''} You finished ${ordinal(myPlace)}! Watching ${cur.name}'s turn…`.trim();
    } else if (myTurn) {
      statusText = selected
        ? selCard === BOMB
          ? selected.type === 'hand'
            ? '💣 Tap a build pile to blow it up, or a discard pile to keep the bomb for later.'
            : '💣 Tap a build pile to blow it up.'
          : selected.type === 'hand'
          ? 'Place it on a glowing build pile, or on one of your discard piles to end your turn.'
          : 'Place it on a glowing build pile.'
        : game.teams && mine.stockCount === 0 && partnerIn(game, mine)
        ? `Your stockpile is clear! Help ${partnerIn(game, mine).name} empty theirs: their piles glow too.`
        : 'Your turn — pick a card.';
    } else {
      statusText = `${cur.name}'s turn…`;
    }
    if (room.async && !game.over && room.async.deadline) {
      statusText += myTurn ? ` ⏳ ${timeLeft(room.async.deadline)}` : ` (${timeLeft(room.async.deadline)}). You can close the app: we'll tell you when it's your turn.`;
    }
    status.innerHTML = '';
    if (statusText) {
      // Whoever is taking their turn is shown by their avatar.
      if (curMember && !myPlace) status.appendChild(avatarEl(curMember.avatar, 'turn'));
      status.appendChild(el('span', null, statusText));
    }
    status.classList.toggle('mine', myTurn || !!myPlace);
    renderNudgeBar(room, game, myTurn);
    if (!myTurn) stopTitleBlink();

    // My stock
    $('myStockCount').textContent = `(${mine.stockCount} left)`;
    const ms = $('myStock');
    ms.innerHTML = '';
    const stockCard = cardEl(mine.stockTop, '', { seed: `s:${mine.id}:${mine.stockCount}` });
    setThickness(stockCard, mine.stockCount);
    if (myTurn && mine.stockTop !== null) makeSelectable(stockCard, { type: 'stock', index: 0 });
    ms.appendChild(stockCard);

    // My discards
    const md = $('myDiscards');
    md.innerHTML = '';
    mine.discards.forEach((d, i) => {
      const pileEl = discardPileEl(d, 22, `d:${mine.id}:${i}`);
      const topEl = pileEl.lastChild;
      if (prev && prev.discards[mine.id] && d.length > prev.discards[mine.id][i]) topEl.classList.add('pop');
      if (selected && selected.type === 'hand') {
        topEl.classList.add('target');
        topEl.onclick = () => move({ type: 'discard', index: i });
      } else if (myTurn && d.length) {
        makeSelectable(topEl, { type: 'discard', index: i });
      }
      md.appendChild(pileEl);
    });

    // Hand
    const hand = $('hand');
    hand.innerHTML = '';
    const n = game.hand.length;
    // New cards are always appended to the hand, so anything past the old length was just drawn.
    const dealtFrom = prev && game.hand.length > prev.hand ? prev.hand : n;
    const seen = {};
    game.hand.forEach((v, i) => {
      // Seed by value + which copy of it, so a card keeps its look when others are played.
      seen[v] = (seen[v] || 0) + 1;
      const c = cardEl(v, '', { seed: `h:${room.round}:${v}:${seen[v]}` });
      const off = i - (n - 1) / 2;
      c.style.setProperty('--fan', off * 4 + 'deg');
      c.style.setProperty('--arc', Math.abs(off) * Math.abs(off) * 3 + 'px');
      if (i >= dealtFrom) {
        c.classList.add('deal');
        c.style.animationDelay = (i - dealtFrom) * 70 + 'ms';
      }
      if (myTurn) makeSelectable(c, { type: 'hand', index: i });
      hand.appendChild(c);
    });
    $('passBtn').classList.toggle('hidden', !(myTurn && game.hand.length === 0));

    // Log
    const log = $('log');
    log.innerHTML = '';
    for (const line of game.log) log.appendChild(el('li', null, line));
    log.scrollTop = log.scrollHeight;

    prev = snapshot(game);
    if (game.streak && game.streak.seq > seenStreak) {
      // Don't replay old streaks when joining or reconnecting mid-game.
      if (bombPrimed && !game.over) showStreak(room, game.streak);
      seenStreak = game.streak.seq;
    }
    if (game.lastBomb && game.lastBomb.seq > seenBomb) {
      // Only play the explosion if we saw it happen (not when joining or reconnecting mid-game).
      if (bombPrimed) {
        explode(game.lastBomb);
      }
      seenBomb = game.lastBomb.seq;
    }
    bombPrimed = true;
    runCoach(room, game, mine, myTurn);
    gameSounds(room, game, myTurn);

    // Winner overlay
    const over = $('winner');
    if (game.over) {
      const w = game.places[0];
      if (game.teams && game.winningTeam !== null) {
        const mates = game.players.filter((p) => p.team === game.winningTeam);
        const mineWon = mates.some((p) => p.id === me.playerId);
        $('winnerText').textContent = mineWon
          ? `🎉 Your team wins! (${mates.map((p) => (p.id === me.playerId ? 'you' : p.name)).join(' & ')})`
          : `Team ${TEAM_LABEL[game.winningTeam]} wins! (${mates.map((p) => p.name).join(' & ')})`;
      } else $('winnerText').textContent = w && w.id === me.playerId ? '🎉 You win!' : `${w ? w.name : 'Someone'} wins!`;
      const list = $('standings');
      list.innerHTML = '';
      if (game.places.length > 1) {
        for (const x of game.places) {
          const li = el('li', x.id === me.playerId ? 'st-me' : '');
          const mem = room.members.find((m) => m.id === x.id);
          li.append(
            el('span', 'medal', MEDAL[x.place] || ordinal(x.place)),
            avatarEl(mem && mem.avatar),
            el('span', null, x.name + (x.id === me.playerId ? ' (you)' : '')),
          );
          list.appendChild(li);
        }
      }
      list.classList.toggle('hidden', game.places.length < 2);
      if (over.classList.contains('hidden')) $('toast').classList.add('hidden');
      renderRoundEnd(room);
      over.classList.remove('hidden');
      celebrate(room, game);
    } else {
      over.classList.add('hidden');
      hidePresentBox();
    }
  }

  function renderRoundEnd(room) {
    const isHost = room.hostId === me.playerId;
    $('roundLabel').textContent = `Round ${room.round} complete`;
    renderRecap(room, state.game);

    // Running tally of rounds won in this room
    const tallied = room.members
      .map((m) => ({ name: m.id === me.playerId ? 'You' : m.name, w: room.wins[m.id] || 0 }))
      .sort((a, b) => b.w - a.w);
    $('tally').textContent = room.round > 1 || tallied.some((t) => t.w > 1)
      ? 'Rounds won: ' + tallied.map((t) => `${t.name} ${t.w}`).join(' · ')
      : '';

    const iAmIn = !!room.rematch[me.playerId];
    $('rematchAsk').classList.toggle('hidden', iAmIn);
    $('rematchWaiting').classList.toggle('hidden', !iAmIn);

    const list = $('rematchList');
    list.innerHTML = '';
    for (const m of room.members) {
      const yes = !!room.rematch[m.id];
      const who = m.id === me.playerId ? 'You' : m.name;
      const label = yes ? `✓ ${who}` : m.connected ? `… ${who}` : `${who} (offline)`;
      const li = el('li', yes ? 'yes' : '');
      li.append(avatarEl(m.avatar), el('span', null, label));
      list.appendChild(li);
    }

    const ready = room.members.filter((m) => room.rematch[m.id]).length;
    const everyone = room.members.length;
    $('hostRoundControls').classList.toggle('hidden', !isHost);
    $('startNowBtn').disabled = ready < 2;
    $('startNowBtn').textContent = ready < 2
      ? 'Need 2 ready players to start'
      : ready === everyone ? `Start round ${room.round + 1}` : `Start now with ${ready} ready players`;
    if (iAmIn) {
      $('rematchWaiting').textContent = ready < 2
        ? "You're in! Waiting for at least one more player…"
        : "You're in! The next round starts when everyone has answered.";
    }
  }

  const MEDAL = { 1: '🥇', 2: '🥈', 3: '🥉' };
  const TEAM_LABEL = ['🔵 Blue', '🟠 Orange'];
  function ordinal(n) {
    const sfx = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return n + (sfx[(v - 20) % 10] || sfx[v] || sfx[0]);
  }

  function makeSelectable(cardNode, source) {
    cardNode.classList.add('clickable');
    if (sameSource(selected, source)) cardNode.classList.add('selected');
    if (drag && drag.started && sameSource(drag.source, source)) cardNode.classList.add('drag-src');
    cardNode.onclick = () => {
      if (suppressClick) return;
      const same = sameSource(selected, source);
      if (!same && quickPlay(source)) return;
      selected = same ? null : source;
      render();
    };
    if (dragOn()) enableDrag(cardNode, source);
  }

  // ---------- quick play (opt-in) ----------
  const quickOn = () => store.get('ws-quick') === 'on';
  const dragOn = () => store.get('ws-drag') === 'on';
  /** The card a source points at, from the latest game state. */
  function cardAt(source) {
    if (!state || !state.game) return null;
    const game = state.game;
    const mine = game.players.find((p) => p.id === me.playerId);
    if (!mine) return null;
    return sourceTop(game, mine, source);
  }
  /**
   * Quick play: if the tapped card fits a build pile, play it straight away. Numbered cards fit at
   * most one kind of pile (any pile at the same count is equivalent); a wild is only auto-played
   * when there's a single pile it can go on, otherwise the player chooses as usual.
   */
  function quickPlay(source) {
    if (!quickOn() || !state || !state.game) return false;
    const card = cardAt(source);
    if (card === null || card === undefined) return false;
    const piles = state.game.build.map((p, i) => ({ p, i })).filter(({ p }) => canPlay(card, p));
    if (!piles.length) return false;
    if (card === BOMB) {
      selected = source;
      render();
      toast('💣 Bomb: tap the build pile you want to blow up.', 'info');
      return true;
    }
    if (card === WILD && piles.length > 1) {
      selected = source;
      render();
      toast('Wild card: tap the build pile you want it on.', 'info');
      return true;
    }
    selected = source;
    move({ type: 'build', index: piles[0].i });
    render();
    return true;
  }

  // ---------- drag and drop (opt-in) ----------
  let suppressClick = false;
  let drag = null; // { source, startX, startY, ghost, started }
  function enableDrag(cardNode, source) {
    cardNode.classList.add('draggable');
    cardNode.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      drag = { source, startX: e.clientX, startY: e.clientY, node: cardNode, ghost: null, started: false };
    });
  }
  function startDrag(e) {
    const r = drag.node.getBoundingClientRect();
    const ghost = drag.node.cloneNode(true);
    ghost.classList.add('drag-ghost');
    ghost.classList.remove('selected', 'clickable', 'draggable');
    ghost.style.width = r.width + 'px';
    ghost.style.height = r.height + 'px';
    // keep the deck look: copy the deck theme onto the floating card
    const holder = el('div', 'drag-layer');
    holder.dataset.deck = document.body.dataset.deck;
    holder.style.setProperty('--cw', r.width + 'px');
    holder.style.setProperty('--ch', r.height + 'px');
    holder.appendChild(ghost);
    document.body.appendChild(holder);
    drag.offX = e.clientX - r.left;
    drag.offY = e.clientY - r.top;
    drag.ghost = holder;
    drag.started = true;
    selected = drag.source; // highlights where it can go
    render();
    moveGhost(e);
  }
  function moveGhost(e) {
    drag.ghost.style.transform = `translate(${e.clientX - drag.offX}px, ${e.clientY - drag.offY}px) rotate(4deg)`;
    const over = dropTargetAt(e.clientX, e.clientY);
    document.querySelectorAll('.card.drop-over').forEach((c) => c !== over && c.classList.remove('drop-over'));
    if (over) over.classList.add('drop-over');
  }
  function dropTargetAt(x, y) {
    const hit = document.elementFromPoint(x, y);
    const card = hit && hit.closest('.card');
    if (card && card.classList.contains('target')) return card;
    // forgiving drops: the nearest highlighted pile within half a card's width
    let best = null, bestD = Infinity;
    document.querySelectorAll('.card.target').forEach((c) => {
      const r = c.getBoundingClientRect();
      const d = Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2));
      if (d < bestD && d < r.width * 1.1) { best = c; bestD = d; }
    });
    return best;
  }
  document.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 8) return;
      startDrag(e);
    }
    e.preventDefault();
    moveGhost(e);
  }, { passive: false });
  function endDrag(e, cancelled) {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (!d.started) return; // a plain tap: the click handler deals with it
    d.ghost.remove();
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0);
    const target = cancelled ? null : dropTargetAt(e.clientX, e.clientY);
    document.querySelectorAll('.card.drop-over').forEach((c) => c.classList.remove('drop-over'));
    if (target && target.onclick) target.onclick();
    else { selected = null; render(); }
  }
  document.addEventListener('pointerup', (e) => endDrag(e, false));
  document.addEventListener('pointercancel', (e) => endDrag(e, true));

  function move(target) {
    if (!selected) return;
    sendMsg({ type: 'move', source: selected, target });
    selected = null;
  }

  // ---------- avatars & accounts ----------
  const EMOJIS = ['🙂', '😎', '🤠', '🥳', '😺', '🐶', '🦊', '🐼', '🐸', '🐵', '🦁', '🐯', '🐨', '🐙', '🦄', '🐲',
    '👽', '🤖', '👻', '🎃', '🍕', '🌮', '🍩', '⚽', '🏀', '🎸', '🚀', '⭐', '🌈', '🔥', '💎', '👑',
    '🍞', '🥐', '🧀', '🐧', '🦉', '🐢', '🐝', '🌵',
    'art:catloaf', 'art:muffin', '🐰', '🧟', '🚗', '💲'];
  const COLORS = ['#4d96ff', '#6bcb77', '#ffd93d', '#ff6b6b', '#b06bff', '#ff8fd1', '#2ec4b6', '#ff9f43', '#5f6caf', '#2d3436'];
  let profile = null; // signed-in profile, or null for guests

  function avatarEl(a, cls = '') {
    a = a || { type: 'emoji', emoji: '🙂', bg: '#4d96ff' };
    const d = el('span', 'avatar ' + cls);
    if (a.type === 'image' && a.url) {
      const img = document.createElement('img');
      img.src = a.url;
      img.alt = '';
      d.appendChild(img);
    } else {
      if (/^#[0-9a-f]{6}$/i.test(a.bg || '')) d.style.setProperty('--av-bg', a.bg);
      else if (a.bg) d.classList.add('bg-' + a.bg); // premium gradient backgrounds
      appendAvatarFace(d, a.emoji || '🙂');
    }
    if (a.frame) d.classList.add('frame-' + a.frame);
    return d;
  }

  /** Emoji avatars are text; custom drawn ones ("art:name") are images in /art/. */
  function appendAvatarFace(node, emoji) {
    const m = /^art:([a-z]+)$/.exec(emoji);
    if (m) {
      const img = document.createElement('img');
      img.src = `/art/${m[1]}.svg`;
      img.alt = m[1];
      img.className = 'av-art';
      node.appendChild(img);
    } else node.appendChild(document.createTextNode(emoji));
  }

  function guestAvatar() {
    try {
      const a = JSON.parse(store.get('ws-avatar') || 'null');
      if (a && a.type === 'emoji') return a;
    } catch {}
    const a = { type: 'emoji', emoji: EMOJIS[Math.floor(Math.random() * 12)], bg: COLORS[Math.floor(Math.random() * COLORS.length)] };
    store.set('ws-avatar', JSON.stringify(a));
    return a;
  }

  function currentAvatar() {
    return profile ? profile.avatar : guestAvatar();
  }

  async function api(path, body) {
    const headers = { 'Content-Type': 'application/json' };
    const session = store.get('ws-session');
    if (session) headers.Authorization = 'Bearer ' + session;
    const res = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      if (res.status === 401 && session && !/\/(login|register)$/.test(path)) {
        store.del('ws-session');
        setProfile(null);
      }
      throw new Error(data.error || 'Something went wrong.');
    }
    return data;
  }

  let lastUsername = null;
  function setProfile(p) {
    profile = p;
    if (typeof renderChatAccess === 'function') renderChatAccess();
    // Signed-in players are shown by their username (or first name): the name box is for guests.
    $('nameInput').readOnly = !!p;
    $('nameInput').title = p ? 'Signed-in players are shown by their username, or first name (see your profile).' : '';
    if (p) $('nameInput').value = p.username;
    else if ($('nameInput').value === lastUsername) $('nameInput').value = store.get('ws-name') || '';
    lastUsername = p ? p.username : null;
    renderAccountChrome();
    if (!$('accountDlg').classList.contains('hidden')) renderAccount();
    if (!$('shopDlg').classList.contains('hidden')) renderShop();
    enforceOwnership();
  }

  function renderAccountChrome() {
    const a = currentAvatar();
    $('accountAvatar').replaceChildren(avatarEl(a));
    $('accountLabel').textContent = profile ? profile.username : 'Sign in';
    $('homeAvatar').replaceChildren(avatarEl(a));
    $('signedInNote').classList.toggle('hidden', !profile);
    $('menuAdminLink').classList.toggle('hidden', !(profile && profile.isAdmin));
    $('friendsBtn').classList.toggle('hidden', !profile);
    const reqs = profile ? profile.friendRequests || 0 : 0;
    $('friendsBadge').textContent = reqs;
    $('friendsBadge').classList.toggle('hidden', !reqs);
    $('menuBtn').classList.toggle('has-alert', !!reqs);
    // Runs after start-up finishes (the catalog these use is set up further down this file).
    setTimeout(() => { renderProgressBox(); renderAchievements(); fetchRecent(true); renderPushPrompt(); renderPush(); renderBlocked(); }, 0);
    if (profile) $('signedInNote').textContent = `Signed in as ${profile.username}. Your stats and XP are saved after each round.`;
    if (typeof renderPoints === 'function') renderPoints();
  }

  let authMode = 'login';
  function renderAccount() {
    $('authBox').classList.toggle('hidden', !!profile);
    $('profileBox').classList.toggle('hidden', !profile);
    $('passwordBox').classList.toggle('hidden', !profile);
    $('logoutBtn').classList.toggle('hidden', !profile);
    $('deleteBox').classList.toggle('hidden', !profile);
    $('guestAvatarNote').classList.toggle('hidden', !!profile);
    $('accountTitle').textContent = profile ? 'Your profile' : 'Sign in or play as a guest';
    $('photoLabel').classList.toggle('hidden', !profile);
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === authMode));
    $('authSubmit').textContent = authMode === 'login' ? 'Sign in' : 'Create account';
    $('authHint').classList.toggle('hidden', authMode === 'login');
    $('authFirstLabel').classList.toggle('hidden', authMode === 'login');
    $('authPass').autocomplete = authMode === 'login' ? 'current-password' : 'new-password';

    if (profile) {
      $('profileUsername').textContent = profile.username;
      renderAchievements();
      $('lbToggle').checked = profile.showOnLeaderboard !== false;
      $('invitesToggle').checked = profile.allowInvites !== false;
      $('friendReqToggle').checked = profile.allowFriendRequests !== false;
      $('spectateToggle').checked = profile.allowSpectate !== false;
      $('adminLink').classList.toggle('hidden', !profile.isAdmin);
      if (document.activeElement !== $('profileFirst')) $('profileFirst').value = profile.firstName || '';
      $('showNameSelect').value = profile.showName === 'first' ? 'first' : 'username';
      $('showNameSelect').options[1].disabled = !profile.firstName;
      const st = profile.stats || {};
      const rate = st.gamesPlayed ? Math.round((100 * st.wins) / st.gamesPlayed) + '%' : '–';
      const items = [
        [st.gamesPlayed || 0, 'Rounds played'], [st.wins || 0, 'Wins'], [rate, 'Win rate'],
        [st.bestStreak || 0, 'Best win streak'], [st.currentStreak || 0, 'Current streak'],
        [st.cardsPlayed || 0, 'Cards played'], [st.stockPlayed || 0, 'Stockpile cards played'],
      ];
      $('statsGrid').replaceChildren(...items.map(([v, l]) => {
        const d = el('div', 'stat');
        d.append(el('b', null, String(v)), el('span', null, l));
        return d;
      }));
    }

    // avatar editor
    const a = currentAvatar();
    $('avatarPreview').replaceChildren(avatarEl(a, 'xl'));
    const ownedOf = (kind) => (catalog ? catalog.items.filter((i) => i.kind === kind && owns(kind, i.value)).map((i) => i.value) : []);
    const emojis = [...EMOJIS, ...ownedOf('emoji')];
    const colors = [...COLORS, ...ownedOf('bg')];
    $('emojiGrid').replaceChildren(...emojis.map((e) => {
      const b = el('button', a.type === 'emoji' && a.emoji === e ? 'active' : '');
      appendAvatarFace(b, e);
      b.setAttribute('aria-label', e.startsWith('art:') ? e.slice(4) : e);
      b.type = 'button';
      b.onclick = () => saveAvatar({ type: 'emoji', emoji: e, bg: a.type === 'emoji' ? a.bg : COLORS[0], frame: a.frame });
      return b;
    }));
    $('colorGrid').replaceChildren(...colors.map((c) => {
      const b = el('button', a.type === 'emoji' && a.bg === c ? 'active' : '');
      b.type = 'button';
      if (c.startsWith('#')) b.style.background = c;
      else b.className += ' avatar bg-' + c; // gradient swatch
      b.setAttribute('aria-label', 'Background ' + c);
      b.onclick = () => saveAvatar({ type: 'emoji', emoji: a.type === 'emoji' ? a.emoji : '🙂', bg: c, frame: a.frame });
      return b;
    }));
    const frames = ownedOf('frame');
    $('frameRow').classList.toggle('hidden', !profile || !frames.length);
    $('frameGrid').replaceChildren(...[null, ...frames].map((f) => {
      const b = el('button', (a.frame || null) === f ? 'active' : '');
      b.type = 'button';
      b.append(avatarEl({ ...a, frame: f || undefined }), el('span', null, f ? f[0].toUpperCase() + f.slice(1) : 'None'));
      b.onclick = () => setFrame(f);
      return b;
    }));
    $('photoNote').textContent = a.type === 'image' ? 'Using your photo. Pick an emoji to switch back.' : '';
  }

  async function saveAvatar(a) {
    if (profile) {
      try {
        const { profile: p } = await api('/api/profile', { avatar: a });
        setProfile(p);
      } catch (e) { toast(e.message); }
    } else {
      store.set('ws-avatar', JSON.stringify(a));
      renderAccountChrome();
      renderAccount();
      if (me.code) sendMsg({ type: 'avatar', avatar: a });
    }
  }

  /** Center-crop and shrink a chosen picture to a 128px JPEG in the browser before uploading. */
  function resizeImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const size = 128;
        const c = document.createElement('canvas');
        c.width = c.height = size;
        const s = Math.min(img.width, img.height);
        c.getContext('2d').drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.85));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Couldn't read that picture.")); };
      img.src = url;
    });
  }

  function openAccount() {
    renderAccount();
    $('accountDlg').classList.remove('hidden');
  }
  function closeAccount() { $('accountDlg').classList.add('hidden'); }

  $('accountBtn').onclick = openAccount;
  $('homeAvatar').onclick = openAccount;
  $('accountClose').onclick = closeAccount;
  $('accountDlg').addEventListener('click', (e) => e.target.id === 'accountDlg' && closeAccount());
  document.querySelectorAll('.tab').forEach((t) => {
    t.onclick = () => {
      authMode = t.dataset.tab;
      $('authError').classList.add('hidden');
      renderAccount();
    };
  });
  $('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('authError').classList.add('hidden');
    $('authSubmit').disabled = true;
    const registering = authMode === 'register';
    try {
      const body = { username: $('authUser').value.trim(), password: $('authPass').value };
      if (registering) body.firstName = $('authFirst').value.trim();
      const { token, profile: p } = await api(registering ? '/api/register' : '/api/login', body);
      store.set('ws-session', token);
      $('authPass').value = '';
      if (registering) {
        // Keep the avatar the player was already using as a guest.
        const r = await api('/api/profile', { avatar: guestAvatar() });
        setProfile(r.profile);
        $('authFirst').value = '';
      } else setProfile(p);
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'auth', session: token }));
      toast(registering ? 'Account created. Your stats will now be saved.' : `Welcome back, ${profile.firstName || profile.username}!`, 'info');
    } catch (err) {
      $('authError').textContent = err.message;
      $('authError').classList.remove('hidden');
    } finally {
      $('authSubmit').disabled = false;
    }
  });
  async function saveProfile(patch, msg) {
    try {
      const { profile: p } = await api('/api/profile', patch);
      setProfile(p);
      if (!$('accountDlg').classList.contains('hidden')) renderAccount();
      toast(msg, 'info');
    } catch (e) { toast(e.message); }
  }
  $('profileFirstSave').onclick = () => {
    const first = $('profileFirst').value.trim();
    // Clearing your first name also stops it being shown.
    saveProfile(first ? { firstName: first } : { firstName: '', showName: 'username' }, first ? 'First name saved.' : 'First name removed.');
  };
  $('showNameSelect').addEventListener('change', (e) => {
    saveProfile({ showName: e.target.value }, e.target.value === 'first'
      ? 'Players will see your first name at tables where everyone is signed in.'
      : 'Players will see your username.');
  });
  $('photoInput').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const image = await resizeImage(f);
      const { profile: p } = await api('/api/avatar', { image });
      setProfile(p);
      toast('Photo saved.', 'info');
    } catch (err) { toast(err.message); }
  });
  $('passwordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('pwError').classList.add('hidden');
    try {
      const { token } = await api('/api/password', { oldPassword: $('pwOld').value, newPassword: $('pwNew').value });
      store.set('ws-session', token);
      $('pwOld').value = $('pwNew').value = '';
      $('passwordBox').open = false;
      toast('Password updated. Other devices have been signed out.', 'info');
    } catch (err) {
      $('pwError').textContent = err.message;
      $('pwError').classList.remove('hidden');
    }
  });
  $('deleteForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('deleteError').classList.add('hidden');
    if (!confirm('Permanently delete your account? This cannot be undone.')) return;
    try {
      await api('/api/delete-account', { password: $('deletePass').value });
      $('deletePass').value = '';
      store.del('ws-session');
      setProfile(null);
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'auth', session: null }));
      closeAccount();
      toast('Your account has been deleted.', 'info');
    } catch (err) {
      $('deleteError').textContent = err.message;
      $('deleteError').classList.remove('hidden');
    }
  });
  $('logoutBtn').onclick = async () => {
    try { await api('/api/logout', {}); } catch {}
    store.del('ws-session');
    setProfile(null);
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'auth', session: null }));
    if (me.code) sendMsg({ type: 'avatar', avatar: guestAvatar() });
    toast('Signed out.', 'info');
  };
  renderAccountChrome();
  if (store.get('ws-session')) api('/api/me').then((r) => setProfile(r.profile)).catch(() => {});

  // ---------- computer players & solo games ----------
  const LEVEL_NAMES = { easy: 'Easy', normal: 'Normal', hard: 'Hard' };
  let soloLevel = store.get('ws-solo-level') || 'normal';

  function renderSolo() {
    document.querySelectorAll('#soloLevel button').forEach((b) => {
      const on = b.dataset.level === soloLevel;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on);
    });
  }
  function soloBots() {
    return Math.min(5, Math.max(1, Math.round(Number($('soloBots').value) || 1)));
  }

  // ---------- tutorial coach ----------
  // Each step: title/text, optional `glow(ctx)` returning elements to highlight, and either
  // `next: true` (info step with a Next button) or `done(ctx)` (advances when it returns true).
  // `skip(ctx)` jumps past an action step whose card is no longer available.
  const maxPile = (g) => Math.max(...g.build.map((b) => b.count));
  const handCard = (g, v) => {
    const i = g.hand.indexOf(v);
    return i >= 0 ? document.querySelector(`#hand .card:nth-child(${i + 1})`) : null;
  };
  const emptyOrTallestPile = (g, needEmpty) => {
    const counts = g.build.map((b) => b.count);
    const i = needEmpty ? counts.indexOf(0) : counts.indexOf(Math.max(...counts));
    return document.querySelector(`#buildPiles .card:nth-child(${i + 1})`);
  };
  // While a card is picked up, point at where it should go instead.
  const sourceOrTarget = (getSource, getTarget) => (c) => (selected ? [getTarget(c)] : [getSource(c)]);

  const COACH_STEPS = [
    {
      title: 'Welcome to Wildstack!',
      text: 'The goal is simple: be the first to get rid of every card in your stockpile (highlighted). Only its top card is face up.',
      glowZone: () => document.querySelector('.me .pile-group'),
      next: true,
    },
    {
      title: 'The build piles',
      text: 'These four piles in the middle are shared by everyone. Each one must be built up in order: 1, 2, 3 … all the way to 12. A finished pile is cleared away.',
      glowZone: () => document.querySelector('.center'),
      next: true,
    },
    {
      title: 'Play your stockpile card',
      text: 'Your stockpile shows a 1, and empty build piles need a 1. Click your stockpile card to pick it up, then click an empty build pile.',
      glow: sourceOrTarget(() => document.querySelector('#myStock .card'), (c) => emptyOrTallestPile(c.game, true)),
      done: (c) => maxPile(c.game) >= 1,
    },
    {
      title: 'Build it up',
      text: 'That pile now needs a 2, and you have one in your hand. Click the 2, then click the pile.',
      glow: sourceOrTarget((c) => handCard(c.game, 2), (c) => emptyOrTallestPile(c.game)),
      done: (c) => maxPile(c.game) >= 2,
      skip: (c) => !c.game.hand.includes(2),
    },
    {
      title: 'Keep going',
      text: 'Now the 3.',
      glow: sourceOrTarget((c) => handCard(c.game, 3), (c) => emptyOrTallestPile(c.game)),
      done: (c) => maxPile(c.game) >= 3,
      skip: (c) => !c.game.hand.includes(3),
    },
    {
      title: 'Wild cards',
      text: 'Your new stockpile card is a 5, but the pile needs a 4 first and you don’t have one. A ★ Wild can be any number. Play the Wild on the pile and it counts as the 4.',
      glow: sourceOrTarget((c) => handCard(c.game, 'W'), (c) => emptyOrTallestPile(c.game)),
      done: (c) => maxPile(c.game) >= 4,
      skip: (c) => !c.game.hand.includes('W'),
    },
    {
      title: 'Back to your stockpile',
      text: 'Now the pile needs a 5, which is exactly your stockpile card. Play it! Every stockpile card you play gets you closer to winning.',
      glow: sourceOrTarget(() => document.querySelector('#myStock .card'), (c) => emptyOrTallestPile(c.game)),
      done: (c) => maxPile(c.game) >= 5,
    },
    {
      title: 'Play whatever fits',
      text: 'The 6 in your hand fits too. Playing cards keeps your hand moving, and if you ever empty your hand mid-turn you draw 5 new cards.',
      glow: sourceOrTarget((c) => handCard(c.game, 6), (c) => emptyOrTallestPile(c.game)),
      done: (c) => maxPile(c.game) >= 6,
      skip: (c) => !c.game.hand.includes(6),
    },
    {
      title: 'End your turn',
      text: 'Nothing else fits, so end your turn by discarding: pick a card from your hand (the 9) and put it on one of your four discard piles.',
      glow: sourceOrTarget(
        (c) => handCard(c.game, 9) || document.querySelector('#hand .card'),
        () => document.querySelector('#myDiscards .discard:first-child .card'),
      ),
      done: (c) => !c.myTurn,
    },
    {
      title: 'Your discard piles',
      text: 'Discard piles are yours alone. On later turns you can play the top card of any of them. Tip: stack them in descending order (like 9, then 8) so they play out in sequence. Now watch the computer take its turn.',
      glowZone: () => document.querySelector('.me .pile-group:last-child'),
      next: true,
    },
    {
      title: 'Computer’s turn',
      text: 'The computer plays from its stockpile, hand and discard piles in the same way. When it discards, it’s your turn again.',
      glowZone: () => document.querySelector('.opp'),
      done: (c) => c.myTurn,
    },
    {
      title: 'Your turn again',
      text: 'You drew back up to 5 cards. Look for anything that fits a build pile, especially your stockpile card, and use wilds to bridge gaps.',
      next: true,
    },
    {
      title: 'You’re ready!',
      text: 'Empty your stockpile before the computer does to win. Have fun! You can always replay the tutorial from the home screen.',
      next: true,
      nextLabel: 'Let’s play',
    },
  ];
  const FALLBACK_STEP = 9; // if the turn ends early, jump to "Your discard piles"

  let coach = { step: 0, active: false, dismissed: false, minimized: false, roomCode: null };

  function stopCoach() {
    coach.active = false;
    $('coach').classList.add('hidden');
    document.body.classList.remove('has-coach');
    clearCoachGlow();
  }

  function clearCoachGlow() {
    document.querySelectorAll('.coach-glow').forEach((e) => e.classList.remove('coach-glow'));
    document.querySelectorAll('.coach-zone').forEach((e) => e.classList.remove('coach-zone'));
  }

  let lastCtx = null;
  function runCoach(room, game, mine, myTurn) {
    if (!room.tutorial || coach.dismissed && coach.roomCode === room.code) {
      if (coach.active) stopCoach();
      return;
    }
    if (coach.roomCode !== room.code) coach = { step: 0, active: true, dismissed: false, minimized: false, roomCode: room.code };
    coach.active = true;
    const ctx = { game, mine, myTurn };
    lastCtx = ctx;

    // Advance through any steps that are already done (or impossible).
    for (let guard = 0; guard < COACH_STEPS.length; guard++) {
      const st = COACH_STEPS[coach.step];
      if (!st) break;
      if (st.done && st.done(ctx)) { coach.step++; continue; }
      if (st.skip && st.skip(ctx)) { coach.step++; continue; }
      // The turn ended before the guided moves were finished: move on to the discard explanation.
      if (coach.step < FALLBACK_STEP - 1 && coach.step >= 2 && !myTurn) { coach.step = FALLBACK_STEP; continue; }
      break;
    }
    if (coach.step >= COACH_STEPS.length) {
      coach.dismissed = true;
      return stopCoach();
    }
    showCoachStep(ctx);
  }

  function showCoachStep(ctx) {
    const st = COACH_STEPS[coach.step];
    const box = $('coach');
    box.classList.remove('hidden');
    document.body.classList.toggle('has-coach', !coach.minimized);
    box.classList.toggle('min', coach.minimized);
    $('coachProgress').textContent = `Step ${coach.step + 1} of ${COACH_STEPS.length}`;
    $('coachTitle').textContent = st.title;
    $('coachText').textContent = st.text;
    $('coachNext').classList.toggle('hidden', !st.next);
    $('coachNext').textContent = st.nextLabel || 'Next';
    clearCoachGlow();
    if (coach.minimized) return;
    if (st.glowZone) {
      const z = st.glowZone(ctx);
      if (z) z.classList.add('coach-zone');
    }
    if (st.glow) for (const e of st.glow(ctx)) if (e) e.classList.add('coach-glow');
  }

  $('coachNext').onclick = () => {
    coach.step++;
    if (lastCtx && state) runCoach(state.room, state.game, lastCtx.mine, lastCtx.myTurn);
  };
  $('coachSkip').onclick = () => {
    coach.dismissed = true;
    stopCoach();
    toast('Tutorial hidden. Finish the game against the computer, or leave any time.', 'info');
  };
  $('coachMin').onclick = (e) => {
    e.stopPropagation();
    coach.minimized = !coach.minimized;
    if (lastCtx) showCoachStep(lastCtx);
  };
  $('coach').addEventListener('click', () => {
    if (coach.minimized) {
      coach.minimized = false;
      if (lastCtx) showCoachStep(lastCtx);
    }
  });

  // solo panel wiring
  renderSolo();
  document.querySelectorAll('#soloLevel button').forEach((b) => {
    b.onclick = () => {
      soloLevel = b.dataset.level;
      store.set('ws-solo-level', soloLevel);
      renderSolo();
    };
  });
  document.querySelectorAll('[data-solo-step]').forEach((b) => {
    b.onclick = () => { $('soloBots').value = Math.min(5, Math.max(1, soloBots() + Number(b.dataset.soloStep))); };
  });
  $('soloBtn').onclick = () => {
    if (!requireName()) return;
    sendMsg({ type: 'createSolo', name: playerName(), avatar: guestAvatar(), bots: soloBots(), level: soloLevel });
  };
  $('tutorialBtn').onclick = () => {
    const n = $('nameInput').value.trim() || (profile && profile.username) || 'You';
    sendMsg({ type: 'createTutorial', name: n, avatar: guestAvatar() });
  };
  $('addBotBtn').onclick = () => sendMsg({ type: 'addBot', level: $('botLevel').value });

  // ---------- shop catalog & ownership ----------
  let catalog = null; // from /api/shop
  fetch('/api/shop').then((r) => r.json()).then((c) => {
    catalog = c;
    applySeason();
    enforceOwnership();
    renderAccountChrome();
  }).catch(() => {});

  // ---------- seasonal decorations (snow on the main menu, Santa hat, fairy lights) ----------
  // Each event's decorations: what falls (or rises) on the main menu, and how it's described.
  const SEASONS = {
    festive: { icon: '🎄', glyphs: ['❄'], dots: true, help: 'Snow on the main menu, a Santa hat on the logo and fairy lights.' },
    valentines: { icon: '💘', glyphs: ['💗', '💕', '❤'], help: 'Floating hearts on the main menu and a heart on the logo.' },
    halloween: { icon: '🎃', glyphs: ['🍂', '🦇', '🍁'], help: 'Falling leaves and bats on the main menu and a pumpkin on the logo.' },
    summer: { icon: '☀️', glyphs: [], bubbles: true, rise: true, help: 'Bubbles on the main menu and sunglasses on the logo.' },
    easter: { icon: '🐣', glyphs: ['🌸', '🌼', '🌷'], help: 'Spring blossom on the main menu and bunny ears on the logo.' },
    birthday: { icon: '🎂', glyphs: ['🎉', '✨'], confetti: true, help: "Confetti on the main menu and a party hat on the logo for Wildstack's birthday." },
  };
  function activeSeason() {
    const live = catalog && catalog.progress ? catalog.progress.activeEvents : [];
    return live.find((id) => SEASONS[id]) || null;
  }
  function applySeason() {
    const id = activeSeason();
    const season = id && SEASONS[id];
    $('festiveRow').classList.toggle('hidden', !season);
    $('festiveToggle').checked = store.get('ws-festive') !== 'off';
    if (season) { $('seasonIcon').textContent = season.icon; $('seasonHelp').textContent = season.help; }
    const deco = !!season && store.get('ws-festive') !== 'off';
    document.body.classList.toggle('festive', deco && id === 'festive');
    document.body.classList.toggle('seasonal', deco);
    if (deco) document.body.dataset.season = id; else delete document.body.dataset.season;
    let snow = document.querySelector('.snow');
    if (snow && (!deco || snow.dataset.season !== id)) { snow.remove(); snow = null; }
    if (deco && !snow) {
      snow = el('div', 'snow' + (season.rise ? ' rise' : ''));
      snow.dataset.season = id;
      snow.setAttribute('aria-hidden', 'true');
      const n = window.innerWidth < 600 ? 28 : 48;
      const colours = ['#ff5c5c', '#ffd43b', '#51cf66', '#4dabf7', '#cc5de8', '#ff922b'];
      for (let i = 0; i < n; i++) {
        let glyph = '';
        let cls = null;
        if (season.bubbles) cls = 'bubble';
        else if (season.confetti && Math.random() < 0.75) cls = 'confetti';
        else if (season.dots) glyph = Math.random() < 0.3 ? season.glyphs[0] : '';
        else glyph = season.glyphs[Math.floor(Math.random() * season.glyphs.length)];
        const f = el('i', cls, glyph);
        const size = season.bubbles ? 6 + Math.random() * 14 : glyph && !season.dots ? 5 + Math.random() * 4 : 3 + Math.random() * 6;
        f.style.cssText = `left:${(Math.random() * 100).toFixed(1)}%;--s:${size.toFixed(1)}px;--d:${(7 + Math.random() * 9).toFixed(1)}s;` +
          `--delay:${(-Math.random() * 16).toFixed(1)}s;--x:${(Math.random() * 60 - 30).toFixed(0)}px;--o:${(0.45 + Math.random() * 0.5).toFixed(2)}` +
          (cls === 'confetti' ? `;--c:${colours[i % colours.length]}` : '');
        snow.appendChild(f);
      }
      document.body.appendChild(snow);
    }
  }
  $('festiveToggle').addEventListener('change', (e) => {
    store.set('ws-festive', e.target.checked ? 'on' : 'off');
    applySeason();
  });

  /** Can the current player use this cosmetic? (free, or bought by a signed-in player) */
  function owns(kind, value) {
    const free = catalog ? catalog.free[kind] || [] : kind === 'deck' ? ['wildstack', 'classic', 'neon', 'vintage', 'pastel', 'retro', 'noir', 'tropical', 'bold', 'ws-retro', 'ws-neo', 'ws-minimal', 'ws-woodblock'] : kind === 'table' ? ['emerald', 'walnut', 'midnight', 'crimson', 'ocean', 'teal', 'slate', 'sunset', 'wood'] : kind === 'music' ? ['chill'] : [];
    if (free.includes(value)) return true;
    if (!profile || !catalog) return false;
    return catalog.items.some((i) => i.kind === kind && i.value === value && profile.owned.includes(i.id));
  }
  function itemFor(kind, value) {
    return catalog && catalog.items.find((i) => i.kind === kind && i.value === value);
  }

  /** After signing out (or before the catalog loads), fall back from items you don't own. */
  function enforceOwnership() {
    if (!catalog) return;
    const d = document.body.dataset;
    if (!owns('deck', d.deck)) applyStyle('wildstack', null);
    if (!owns('table', d.table)) applyStyle(null, 'emerald');
    if (musicTrack() && !owns('music', musicTrack())) setMusic('chill', musicOn());
  }

  // ---------- sound & music ----------
  const sfx = (name) => window.WSAudio && WSAudio.play(name);
  function renderSoundBtn() {
    const on = store.get('ws-sound') !== 'off';
    if (window.WSAudio) WSAudio.setSfx(on);
    $('soundIcon').textContent = on ? '🔊' : '🔇';
    $('soundBtn').classList.toggle('off', !on);
    $('soundBtn').setAttribute('aria-pressed', on);
  }
  $('soundBtn').onclick = () => {
    store.set('ws-sound', store.get('ws-sound') === 'off' ? 'on' : 'off');
    renderSoundBtn();
    sfx('place');
  };
  renderSoundBtn();

  const musicOn = () => store.get('ws-music') === 'on';
  const musicTrack = () => store.get('ws-music-track') || 'chill';
  function setMusic(track, on) {
    if (track) store.set('ws-music-track', track);
    store.set('ws-music', on ? 'on' : 'off');
    if (!window.WSAudio) return;
    if (on) WSAudio.startMusic(musicTrack());
    else WSAudio.stopMusic();
    renderMusicChoices();
  }
  function renderMusicChoices() {
    $('musicToggle').checked = musicOn();
    const tracks = window.WSAudio ? WSAudio.tracks : { chill: 'Chill' };
    $('musicChoices').replaceChildren(...Object.entries(tracks).map(([id, name]) => {
      const unlocked = owns('music', id);
      const it = itemFor('music', id);
      const b = el('button', (musicTrack() === id ? 'active' : '') + (unlocked ? '' : ' locked'), name + (unlocked || !it ? '' : ` · ${lockLabel(it)}`));
      b.type = 'button';
      b.onclick = () => (unlocked ? setMusic(id, true) : openShop('music'));
      return b;
    }));
  }
  $('musicToggle').addEventListener('change', (e) => setMusic(null, e.target.checked));
  // Show/hide buttons on every password box, so people can check what they typed.
  document.querySelectorAll('input[type="password"]').forEach((input) => {
    const wrap = el('span', 'pw-wrap');
    input.replaceWith(wrap);
    const btn = el('button', 'pw-eye', '👁 Show');
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Show password');
    btn.setAttribute('aria-pressed', 'false');
    const set = (show) => {
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? '🙈 Hide' : '👁 Show';
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      btn.setAttribute('aria-pressed', String(show));
    };
    btn.onclick = () => { set(input.type === 'password'); input.focus(); };
    wrap.append(input, btn);
    // Hide it again once the form is sent, so it isn't left on screen.
    input.form?.addEventListener('submit', () => set(false));
  });
  $('quickToggle').addEventListener('change', (e) => { store.set('ws-quick', e.target.checked ? 'on' : 'off'); });
  // Zoom is on unless the player has switched it off.
  function zoomOn() { return store.get('ws-zoom') !== 'off'; }
  $('zoomToggle').addEventListener('change', (e) => {
    store.set('ws-zoom', e.target.checked ? 'on' : 'off');
    document.body.classList.toggle('zoom-on', e.target.checked);
  });
  document.body.classList.toggle('zoom-on', zoomOn());
  // Colour-blind friendly shapes and large cards (both off unless chosen).
  for (const [id, key, cls] of [['cbToggle', 'ws-cb', 'cb-on'], ['largeToggle', 'ws-large', 'large-cards']]) {
    $(id).checked = store.get(key) === 'on';
    document.body.classList.toggle(cls, $(id).checked);
    $(id).addEventListener('change', (e) => {
      store.set(key, e.target.checked ? 'on' : 'off');
      document.body.classList.toggle(cls, e.target.checked);
    });
  }
  $('dragToggle').addEventListener('change', (e) => {
    store.set('ws-drag', e.target.checked ? 'on' : 'off');
    document.body.classList.toggle('drag-on', e.target.checked);
    if (state) render();
  });

  // Music can only start after a click/tap (browser rule), so resume it on the first interaction.
  if (musicOn()) {
    const kick = () => {
      if (musicOn() && window.WSAudio && !WSAudio.musicTrack) WSAudio.startMusic(owns('music', musicTrack()) ? musicTrack() : 'chill');
      window.removeEventListener('pointerdown', kick);
    };
    window.addEventListener('pointerdown', kick);
  }

  /** Play sounds for whatever happened since the last update (based on new log lines). */
  let lastLogTotal = null;
  let lastRoundKey = null;
  let wasMyTurn = false;
  function gameSounds(room, game, myTurn) {
    const roundKey = room.code + ':' + room.round;
    if (roundKey !== lastRoundKey) {
      // New round: the deck is shuffled and dealt.
      lastRoundKey = roundKey;
      lastLogTotal = game.logTotal;
      if (room.status === 'playing') sfx('shuffle');
      wasMyTurn = myTurn;
      if (myTurn) setTimeout(() => sfx('turn'), 900);
      return;
    }
    const fresh = Math.max(0, Math.min(game.log.length, game.logTotal - (lastLogTotal ?? game.logTotal)));
    lastLogTotal = game.logTotal;
    const lines = fresh ? game.log.slice(-fresh) : [];
    let delay = 0;
    for (const line of lines) {
      let s = null;
      if (/ played /.test(line)) s = 'place';
      else if (/ discarded /.test(line)) s = 'discard';
      else if (/shuffled/.test(line)) s = 'shuffle';
      else if (/reached 12/.test(line)) s = 'complete';
      if (s) {
        setTimeout(() => sfx(s), delay);
        delay += 90;
      }
    }
    if (myTurn && !wasMyTurn && !game.over) setTimeout(() => sfx('turn'), delay + 150);
    wasMyTurn = myTurn;
  }

  // ---------- celebration ----------
  let celebrated = null;
  let lastReward = null; // { roundKey, xp, tutorialBonus, levelUp, unlocked }
  function celebrate(room, game) {
    const key = room.code + ':' + room.round;
    const w = game.places[0];
    const iWon = game.teams && game.winningTeam !== null
      ? game.players.some((p) => p.id === me.playerId && p.team === game.winningTeam)
      : !!w && w.id === me.playerId;
    const wm = w && room.members.find((m) => m.id === w.id);
    $('winnerAvatar').replaceChildren(avatarEl(wm ? wm.avatar : null));
    document.querySelector('.round-end').classList.toggle('lost', !iWon);
    renderReward(key);
    if (celebrated === key) return;
    celebrated = key;
    if (iWon) {
      if (window.WSAudio) WSAudio.duck(4);
      sfx('win');
      confetti();
    } else {
      sfx('lose');
      confetti(24);
    }
  }
  function renderReward(key) {
    const line = $('rewardLine');
    if (lastReward && lastReward.roundKey === key) {
      line.innerHTML = '';
      line.append(`⭐ +${lastReward.xp + (lastReward.presentXp || 0)} XP`);
      if (lastReward.presentXp) line.appendChild(el('small', 'reward-bonus', `🎁 Present +${lastReward.presentXp} XP`));
      for (const b of lastReward.bonuses || []) line.appendChild(el('small', 'reward-bonus', `${b.label} +${b.xp} XP`));
      for (const a of lastReward.achievements || []) line.appendChild(el('small', 'reward-ach', `🏅 Achievement: ${a.icon} ${a.name} +${a.xp} XP${a.reward ? ` · unlocks the ${a.reward}` : ''}`));
      if (lastReward.tutorialBonus) line.appendChild(el('small', null, `Includes a ${lastReward.tutorialBonus} XP bonus for finishing the tutorial!`));
      if (lastReward.levelUp) {
        const up = el('span', 'level-up', `🎉 Level ${lastReward.levelUp}!`);
        line.appendChild(up);
        if (lastReward.unlocked.length) {
          const b = el('button', 'btn small unlock-btn', `🎁 New: ${lastReward.unlocked.map((u) => u.name).join(', ')}`);
          const k = lastReward.unlocked[0].kind;
          b.onclick = () => openShop(['emoji', 'bg', 'frame'].includes(k) ? 'avatar' : k);
          line.appendChild(b);
        }
      }
      if (profile) line.appendChild(levelBarEl());
      line.classList.remove('hidden');
    } else if (!profile) {
      line.textContent = '';
      line.appendChild(el('small', null, 'Sign in to earn XP for every round: level up to unlock new decks, tables, music and avatars.'));
      line.classList.remove('hidden');
    } else line.classList.add('hidden');
  }
  function confetti(n = 90) {
    const box = $('confetti');
    box.innerHTML = '';
    const colors = ['#ffd84d', '#ff6b6b', '#6bcb77', '#4d96ff', '#b06bff', '#ff8fd1', '#ffffff'];
    for (let i = 0; i < n; i++) {
      const c = document.createElement('i');
      c.style.left = Math.random() * 100 + 'vw';
      c.style.background = colors[i % colors.length];
      c.style.setProperty('--dx', (Math.random() * 30 - 15) + 'vw');
      c.style.setProperty('--rot', (Math.random() * 1080 - 540) + 'deg');
      c.style.animationDuration = 2.2 + Math.random() * 2 + 's';
      c.style.animationDelay = Math.random() * 0.8 + 's';
      if (i % 3 === 0) c.style.borderRadius = '50%';
      box.appendChild(c);
    }
    setTimeout(() => (box.innerHTML = ''), 5500);
  }

  // ---------- game log (header) ----------
  function toggleLog(open) {
    const p = $('logPanel');
    const show = open ?? p.classList.contains('hidden');
    // Sit just under the header, however tall it is (it wraps onto two rows on phones).
    p.style.top = Math.max(8, document.querySelector('.topbar').getBoundingClientRect().bottom + 8) + 'px';
    p.classList.toggle('hidden', !show);
    $('logBtn').setAttribute('aria-expanded', show);
    if (show) $('log').scrollTop = $('log').scrollHeight;
  }
  $('logBtn').onclick = (e) => { e.stopPropagation(); toggleLog(); };
  // Phone header: everything except the logo and game log lives in the ☰ menu.
  function toggleMenu(show) {
    const bar = document.querySelector('.topbar');
    const open = show ?? !bar.classList.contains('menu-open');
    bar.classList.toggle('menu-open', open);
    $('menuBtn').setAttribute('aria-expanded', open);
    $('menuBtn').textContent = open ? '✕' : '☰';
  }
  $('menuBtn').onclick = (e) => { e.stopPropagation(); toggleMenu(); };
  $('topActions').addEventListener('click', (e) => { if (e.target.closest('button')) toggleMenu(false); });
  document.addEventListener('click', (e) => {
    if (document.querySelector('.topbar.menu-open') && !$('topActions').contains(e.target)) toggleMenu(false);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleMenu(false); });
  $('logClose').onclick = () => toggleLog(false);
  document.addEventListener('click', (e) => {
    if (!$('logPanel').classList.contains('hidden') && !$('logPanel').contains(e.target) && e.target !== $('logBtn')) toggleLog(false);
  });

  // ---------- chat ----------
  let chatMessages = [];
  let unread = 0;
  const chatOpen = () => !$('chatPanel').classList.contains('hidden');
  function renderChatAccess() {
    const guest = !profile;
    $('chatForm').classList.toggle('hidden', guest);
    $('chatSignIn').classList.toggle('hidden', !guest);
    if (guest) closePickers();
  }
  function renderChat() {
    renderChatAccess();
    const list = $('chatList');
    list.innerHTML = '';
    if (!chatMessages.length) list.appendChild(el('li', 'chat-empty', profile ? 'No messages yet. Say hi! 👋' : 'No messages yet.'));
    for (const m of chatMessages) {
      if (muted.has(m.from)) continue;
      const mine = m.from === me.playerId;
      const li = el('li', mine ? 'mine' : '');
      const bubble = el('div', 'chat-bubble');
      bubble.append(el('b', null, mine ? 'You' : m.name));
      if (m.text) bubble.append(el('span', null, m.text));
      if (m.gif) bubble.append(gifImg(m.gif));
      if (!mine && !m.bot) {
        // Mute / report: required for games with player chat.
        const more = el('button', 'msg-menu-btn', '⋯');
        more.title = 'Mute or report';
        more.setAttribute('aria-label', `Options for ${m.name}'s message`);
        more.onclick = () => {
          if (bubble.querySelector('.msg-menu')) return bubble.querySelector('.msg-menu').remove();
          const menu = el('div', 'msg-menu');
          const mute = el('button', null, `🔇 Mute ${m.name}`);
          mute.onclick = () => muteMember(m.from, m.name);
          const report = el('button', null, '🚩 Report message');
          report.onclick = () => {
            const reason = prompt('What is wrong with this message? (optional)', '') ;
            if (reason === null) return;
            sendMsg({ type: 'report', messageId: m.id, reason });
            menu.remove();
          };
          menu.append(mute, report);
          const sender = state && state.room.members.find((x) => x.id === m.from);
          if (profile && sender && sender.registered) {
            const block = el('button', null, `⛔ Block ${m.name}`);
            block.onclick = () => {
              if (!confirm(`Block ${m.name}? You won't see their messages or reactions, they can't invite you, friend you or be matched with you, and any friendship ends. You can unblock them in your profile.`)) return;
              sendMsg({ type: 'block', memberId: m.from });
              menu.remove();
            };
            menu.append(block);
          }
          bubble.appendChild(menu);
        };
        bubble.appendChild(more);
      }
      li.append(avatarEl(m.avatar), bubble);
      list.appendChild(li);
    }
    const bar = $('mutedBar');
    bar.classList.toggle('hidden', muted.size === 0);
    if (muted.size) {
      bar.replaceChildren(el('span', null, `You muted ${muted.size} player${muted.size === 1 ? '' : 's'}.`));
      const un = el('button', null, 'Unmute all');
      un.onclick = () => { muted.clear(); saveMuted(); renderChat(); };
      bar.appendChild(un);
    }
    list.scrollTop = list.scrollHeight;
    $('chatBadge').textContent = unread > 9 ? '9+' : String(unread);
    $('chatBadge').classList.toggle('hidden', unread === 0);
  }
  function setChatOpen(open) {
    $('chatPanel').classList.toggle('hidden', !open);
    if (!open) closePickers();
    if (open) {
      unread = 0;
      renderChat();
      setTimeout(() => $('chatInput').focus(), 50);
    }
  }
  // Muted players (by seat id, remembered on this device).
  const muted = new Set((() => { try { return JSON.parse(store.get('ws-muted') || '[]'); } catch { return []; } })());
  // ---------- end-of-round recap and share image ----------
  let recapKey = null;
  /** The round's highlights, best first (at most three). */
  function recapHighlights(s) {
    const out = [];
    const ps = s.players;
    const best = [...ps].sort((a, b) => b.bestTurn - a.bestTurn)[0];
    if (best && best.bestTurn >= 2) out.push(`🔥 ${best.name} played ${best.bestTurn} stockpile cards in one turn`);
    const winner = ps.find((p) => p.place === 1);
    const close = ps.filter((p) => p.place !== 1 && (s.teams || !p.place) && p.stockLeft > 0).sort((a, b) => a.stockLeft - b.stockLeft)[0];
    if (winner && close && close.stockLeft <= 3) out.push(`😮 ${close.name} was only ${close.stockLeft} card${close.stockLeft === 1 ? '' : 's'} away from winning`);
    const boom = [...ps].sort((a, b) => b.biggestBomb - a.biggestBomb)[0];
    if (boom && boom.biggestBomb >= 5) out.push(`💣 ${boom.name} blew up a pile of ${boom.biggestBomb} cards`);
    const piles = [...ps].sort((a, b) => b.pilesCompleted - a.pilesCompleted)[0];
    if (piles && piles.pilesCompleted >= 2) out.push(`🏗️ ${piles.name} finished ${piles.pilesCompleted} build piles`);
    if (winner && winner.wildsPlayed === 0) out.push(`🎯 ${winner.name} won without a single wild`);
    return out.slice(0, 3);
  }
  function recapPlayers(s) {
    return [...s.players].sort((a, b) => (a.place || 99) - (b.place || 99) || a.stockLeft - b.stockLeft);
  }
  function renderRecap(room, game) {
    const box = $('recap');
    const s = game && game.summary;
    if (!s) { box.classList.add('hidden'); recapKey = null; return; }
    const key = room.code + ':' + room.round;
    box.classList.remove('hidden');
    if (recapKey === key) return;
    recapKey = key;
    box.innerHTML = '';
    const head = el('div', 'recap-head');
    head.append(el('h3', null, '📊 Round recap'), el('small', 'muted', [s.minutes ? `${s.minutes} min` : '', `${s.turns} turn${s.turns === 1 ? '' : 's'}`].filter(Boolean).join(' · ')));
    const share = el('button', 'btn small recap-share', '📤 Share');
    share.onclick = () => shareRecap(room, s);
    head.appendChild(share);
    box.appendChild(head);
    const list = el('ul', 'recap-list');
    for (const p of recapPlayers(s)) {
      const m = room.members.find((x) => x.id === p.id);
      const li = el('li', p.id === me.playerId ? 'mine' : '');
      const cleared = s.stockSize - p.stockLeft;
      const top = el('div', 'recap-top');
      top.append(avatarEl(m && m.avatar), el('b', null, `${MEDAL[p.place] || ''} ${p.id === me.playerId ? 'You' : p.name}`.trim()),
        ...(s.teams && p.team !== null ? [el('span', `tag team-tag team-${p.team}`, TEAM_LABEL[p.team])] : []),
        el('small', null, p.stockLeft ? `${cleared}/${s.stockSize} cleared` : 'Stockpile cleared!'));
      const bar = el('div', 'recap-bar');
      const fill = el('span');
      fill.style.width = Math.round((cleared / Math.max(1, s.stockSize)) * 100) + '%';
      bar.appendChild(fill);
      const chips = el('div', 'recap-chips');
      chips.append(el('span', null, `🃏 ${p.cardsPlayed} played`));
      if (p.bestTurn >= 2) chips.append(el('span', null, `🔥 best turn ${p.bestTurn}`));
      if (p.pilesCompleted) chips.append(el('span', null, `🏗️ ${p.pilesCompleted} pile${p.pilesCompleted === 1 ? '' : 's'} to 12`));
      if (p.wildsPlayed) chips.append(el('span', null, `🌈 ${p.wildsPlayed} wild${p.wildsPlayed === 1 ? '' : 's'}`));
      if (p.bombsPlayed) chips.append(el('span', null, `💣 ${p.bombsPlayed}`));
      li.append(top, bar, chips);
      list.appendChild(li);
    }
    box.appendChild(list);
    const hl = recapHighlights(s);
    if (hl.length) {
      const ul = el('ul', 'recap-highlights');
      hl.forEach((h) => ul.appendChild(el('li', null, h)));
      box.appendChild(ul);
    }
  }

  /** Draw a shareable picture of the round (no photos: emoji avatars and names only). */
  async function recapImage(room, s) {
    try { await document.fonts.ready; } catch { /* ignore */ }
    const W = 1080; const players = recapPlayers(s); const hl = recapHighlights(s);
    const H = 400 + players.length * 150 + hl.length * 64 + (hl.length ? 40 : 0) + 110;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const g = c.getContext('2d');
    const font = (w, px) => `${w} ${px}px Outfit, system-ui, sans-serif`;
    const bg = g.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#0f3d2a'); bg.addColorStop(1, '#071c14');
    g.fillStyle = bg; g.fillRect(0, 0, W, H);
    // Logo: two fanned cards and the name.
    const card = (x, y, rot, fill) => { g.save(); g.translate(x, y); g.rotate(rot); g.fillStyle = '#fff'; roundRect(g, -34, -46, 68, 92, 10); g.fill(); g.fillStyle = fill; roundRect(g, -28, -40, 56, 80, 7); g.fill(); g.restore(); };
    card(110, 110, -0.25, '#2f6fd6'); card(140, 105, 0.12, '#f2542d');
    g.fillStyle = '#fff'; g.font = font(800, 76); g.textBaseline = 'middle';
    g.fillText('Wild', 200, 108); const wW = g.measureText('Wild').width;
    g.fillStyle = '#ffbf47'; g.fillText('stack', 200 + wW, 108);
    // Headline.
    const winner = players.find((p) => p.place === 1);
    g.fillStyle = '#fff'; g.font = font(800, 64);
    const teamWin = s.teams && s.winningTeam !== null ? players.filter((p) => p.team === s.winningTeam).map((p) => p.name).join(' & ') : null;
    g.fillText(teamWin ? `🏆 ${teamWin} won!` : winner ? `🏆 ${winner.name} won!` : 'Round complete', 80, 250);
    g.fillStyle = 'rgba(255,255,255,0.7)'; g.font = font(500, 34);
    g.fillText([`Round ${room.round}`, s.minutes ? `${s.minutes} min` : '', `${s.turns} turn${s.turns === 1 ? '' : 's'}`, `${players.length} players`].filter(Boolean).join('  ·  '), 80, 315);
    // Players.
    let y = 400;
    for (const p of players) {
      const m = room.members.find((x) => x.id === p.id);
      const a = (m && m.avatar) || {};
      g.fillStyle = 'rgba(0,0,0,0.28)'; roundRect(g, 60, y - 50, W - 120, 130, 26); g.fill();
      g.fillStyle = /^#[0-9a-f]{6}$/i.test(a.bg || '') ? a.bg : '#4d96ff';
      g.beginPath(); g.arc(130, y + 15, 44, 0, Math.PI * 2); g.fill();
      g.font = font(400, 50); g.textAlign = 'center'; g.fillStyle = '#fff';
      g.fillText(a.type === 'emoji' && a.emoji ? a.emoji : (m && m.isBot ? '🤖' : '🙂'), 130, y + 18);
      g.textAlign = 'left';
      g.font = font(700, 44); g.fillStyle = '#fff';
      g.fillText(`${MEDAL[p.place] || ''} ${p.name}`.trim(), 200, y - 2);
      g.font = font(500, 30); g.fillStyle = 'rgba(255,255,255,0.75)';
      const bits = [`${p.cardsPlayed} cards`, p.bestTurn >= 2 ? `best turn ${p.bestTurn}` : '', p.bombsPlayed ? `${p.bombsPlayed} bomb${p.bombsPlayed === 1 ? '' : 's'}` : ''].filter(Boolean);
      g.fillText(bits.join('  ·  '), 200, y + 46);
      // Stockpile progress.
      const cleared = (s.stockSize - p.stockLeft) / Math.max(1, s.stockSize);
      g.fillStyle = 'rgba(255,255,255,0.15)'; roundRect(g, 700, y - 4, 300, 26, 13); g.fill();
      g.fillStyle = p.place === 1 ? '#ffbf47' : '#6fe3a1'; roundRect(g, 700, y - 4, Math.max(26, 300 * cleared), 26, 13); g.fill();
      g.font = font(600, 26); g.fillStyle = 'rgba(255,255,255,0.8)'; g.textAlign = 'right';
      g.fillText(p.stockLeft ? `${p.stockLeft} left` : 'cleared!', 1000, y + 50);
      g.textAlign = 'left';
      y += 150;
    }
    // Highlights.
    g.font = font(600, 36); g.fillStyle = '#ffe08a';
    for (const h of hl) { g.fillText(h, 80, y + 10); y += 64; }
    // Footer.
    g.fillStyle = 'rgba(255,255,255,0.65)'; g.font = font(500, 32); g.textAlign = 'center';
    g.fillText(`Play free at ${location.host}`, W / 2, H - 55);
    return new Promise((res) => c.toBlob(res, 'image/png'));
  }
  function roundRect(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }
  async function shareRecap(room, s) {
    const blob = await recapImage(room, s);
    if (!blob) return toast("Couldn't make the picture.");
    const file = new File([blob], `wildstack-round-${room.round}.png`, { type: 'image/png' });
    const text = `Our Wildstack round! Play at ${location.origin}`;
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], text });
        return;
      }
    } catch (e) { if (e && e.name === 'AbortError') return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = file.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('Picture saved. Share it with your friends!', 'info');
  }

  // ---------- quick reactions ----------
  const REACTIONS = ['👏', '😂', '😮', '😱', '🔥', '😤', '🎉', '👋'];
  $('reactBar').replaceChildren(...REACTIONS.map((e) => {
    const b = el('button', 'react-btn', e);
    b.type = 'button';
    b.setAttribute('aria-label', 'React ' + e);
    b.onclick = () => { sendMsg({ type: 'react', emoji: e }); setReactOpen(false); };
    return b;
  }));
  function setReactOpen(open) {
    $('reactBar').classList.toggle('hidden', !open);
    $('reactFab').setAttribute('aria-expanded', String(open));
  }
  $('reactFab').onclick = () => setReactOpen($('reactBar').classList.contains('hidden'));
  document.addEventListener('pointerdown', (e) => {
    if (!$('reactBar').classList.contains('hidden') && !e.target.closest('#reactBar, #reactFab')) setReactOpen(false);
  });
  /** Float an emoji up from the player's avatar (or the bottom of the screen for you and spectators). */
  function showReaction(r) {
    if (muted.has(r.from) || document.hidden) return;
    const mine = r.from === me.playerId;
    const anchor = mine ? $('status').querySelector('.avatar') : document.querySelector(`.opp[data-id="${CSS.escape(r.from)}"] .avatar`);
    const fx = el('div', 'reaction-float');
    fx.append(el('span', 'reaction-emoji', r.emoji));
    let x; let y;
    if (anchor && anchor.offsetParent) {
      const b = anchor.getBoundingClientRect();
      x = b.left + b.width / 2;
      y = b.top + b.height / 2;
    } else {
      // Someone without a seat on screen (a spectator, say): show their name with it.
      fx.append(el('small', null, r.name));
      x = window.innerWidth / 2 + (Math.random() * 120 - 60);
      y = window.innerHeight - 120;
    }
    fx.style.left = x + 'px';
    fx.style.top = y + 'px';
    fx.style.setProperty('--drift', `${Math.round(Math.random() * 40 - 20)}px`);
    document.body.appendChild(fx);
    setTimeout(() => fx.remove(), 2200);
  }
  function saveMuted() { store.set('ws-muted', JSON.stringify([...muted].slice(-100))); }
  function muteMember(id, name) {
    muted.add(id);
    saveMuted();
    document.querySelector(`.opp[data-id="${CSS.escape(id)}"] .speech`)?.remove();
    toast(`${name} is muted. You won't see their messages.`, 'info');
    renderChat();
  }

  function onChat(m) {
    chatMessages.push(m);
    if (chatMessages.length > 50) chatMessages.shift();
    if (muted.has(m.from)) return;
    if (m.from !== me.playerId) {
      if (!chatOpen()) unread++;
      sfx('chat');
      showSpeech(m);
    }
    renderChat();
  }
  // Show a speech bubble over the sender's seat for a few seconds.
  const speechTimers = {};
  function showSpeech(m) {
    const box = document.querySelector(`.opp[data-id="${CSS.escape(m.from)}"]`);
    if (!box) return;
    box.querySelector('.speech')?.remove();
    const b = el('div', 'speech', m.text ? (m.text.length > 80 ? m.text.slice(0, 77) + '…' : m.text) : '');
    if (m.gif) b.appendChild(gifImg(m.gif, 'speech-gif'));
    box.appendChild(b);
    clearTimeout(speechTimers[m.from]);
    speechTimers[m.from] = setTimeout(() => b.remove(), 4500);
  }
  $('chatSignInBtn').onclick = () => { setChatOpen(false); openAccount(); };
  $('chatFab').onclick = () => setChatOpen(!chatOpen());
  $('chatClose').onclick = () => setChatOpen(false);
  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('chatInput').value.trim();
    if (!text) return;
    sendMsg({ type: 'chat', text });
    $('chatInput').value = '';
  });

  // ---------- emoji & GIFs in chat ----------
  function gifImg(g, cls = 'chat-gif') {
    const img = el('img', cls);
    img.src = g.url;
    img.alt = g.title || 'GIF';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    if (g.w && g.h) img.style.aspectRatio = `${g.w} / ${g.h}`;
    return img;
  }
  const CHAT_EMOJI = ['😀', '😂', '🤣', '😊', '😍', '😎', '🤩', '🥳', '😜', '🤪', '😇', '🙃', '😉', '😏', '🤔', '🤨',
    '😬', '😅', '😭', '😱', '😤', '😡', '🤯', '🥺', '😴', '🤗', '🤫', '🫣', '😈', '👻', '💀', '🤖',
    '👍', '👎', '👏', '🙌', '🙏', '💪', '🤞', '✌️', '👋', '🫶', '❤️', '💔', '🔥', '⭐', '✨', '💯',
    '🎉', '🏆', '👑', '🃏', '🍀', '🎯', '💥', '⚡', '🐢', '🐌', '🚀', '🍿', '☕', '🍕', '🙈', '🤝'];
  function closePickers(except) {
    for (const [p, b] of [['emojiPicker', 'emojiBtn'], ['gifPicker', 'gifBtn']]) {
      if (p === except) continue;
      $(p).classList.add('hidden');
      $(b).setAttribute('aria-expanded', 'false');
    }
  }
  function togglePicker(id, btn) {
    const open = $(id).classList.contains('hidden');
    closePickers(id);
    $(id).classList.toggle('hidden', !open);
    $(btn).setAttribute('aria-expanded', String(open));
    return open;
  }
  $('emojiPicker').replaceChildren(...CHAT_EMOJI.map((e) => {
    const b = el('button', 'emoji-opt', e);
    b.type = 'button';
    b.setAttribute('aria-label', e);
    b.onclick = () => {
      const input = $('chatInput');
      const at = input.selectionStart ?? input.value.length;
      const v = input.value;
      if (v.length + e.length > 200) return;
      input.value = v.slice(0, at) + e + v.slice(input.selectionEnd ?? at);
      input.focus();
      input.setSelectionRange(at + e.length, at + e.length);
    };
    return b;
  }));
  $('emojiBtn').onclick = () => togglePicker('emojiPicker', 'emojiBtn');

  let gifTimer = null;
  let gifSeq = 0;
  async function loadGifs(q) {
    const seq = ++gifSeq;
    const box = $('gifResults');
    box.replaceChildren(el('p', 'muted gif-note', 'Loading…'));
    try {
      const session = store.get('ws-session');
      const r = await fetch('/api/gifs?q=' + encodeURIComponent(q || ''), { headers: session ? { Authorization: 'Bearer ' + session } : {} });
      const body = await r.json();
      if (seq !== gifSeq) return;
      if (!r.ok) throw new Error(body.error || 'GIF search failed.');
      if (!body.results.length) return box.replaceChildren(el('p', 'muted gif-note', 'No GIFs found. Try another word.'));
      box.replaceChildren(...body.results.map((g) => {
        const b = el('button', 'gif-opt');
        b.type = 'button';
        b.title = g.title;
        b.appendChild(gifImg({ ...g, url: g.preview }));
        b.onclick = () => {
          sendMsg({ type: 'chat', gif: g.id });
          closePickers();
        };
        return b;
      }));
    } catch (e) {
      if (seq === gifSeq) box.replaceChildren(el('p', 'muted gif-note', e.message));
    }
  }
  $('gifBtn').onclick = () => {
    if (togglePicker('gifPicker', 'gifBtn')) {
      if (!$('gifResults').children.length) loadGifs($('gifSearch').value);
      setTimeout(() => $('gifSearch').focus(), 30);
    }
  };
  $('gifSearch').addEventListener('input', () => {
    clearTimeout(gifTimer);
    gifTimer = setTimeout(() => loadGifs($('gifSearch').value), 400);
  });
  $('gifSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  $('chatForm').addEventListener('submit', () => closePickers());
  fetch('/api/gifs/config').then((r) => r.json()).then((c) => $('gifBtn').classList.toggle('hidden', !c.enabled)).catch(() => {});

  // ---------- daily challenge, achievements, events ----------
  /** Small extras after a signed-in player's name: pinned badge, level, Player of the Week crown. */
  function nameExtras(m) {
    if (!m || m.isBot) return [];
    const out = [];
    if (m.potw) out.push(Object.assign(el('span', 'tag potw', '👑'), { title: 'Player of the Week' }));
    if (m.badge) out.push(Object.assign(el('span', 'tag badge', m.badge), { title: 'Pinned achievement' }));
    if (m.level) out.push(el('span', 'tag lvl', 'Lv ' + m.level));
    return out;
  }
  function eventFor(id) { return catalog && catalog.progress && catalog.progress.events.find((e) => e.id === id); }
  function lockLabel(item, long) {
    if (item.level) return long ? `Level ${item.level}` : `Lv ${item.level}`;
    if (item.achievement) {
      const a = catalog && catalog.progress && catalog.progress.achievements.find((x) => x.id === item.achievement);
      return a ? `${a.icon} ${long ? a.name : 'Badge'}` : 'Badge';
    }
    if (item.event) { const e = eventFor(item.event); return e ? `${e.icon} ${long ? e.name : 'Event'}` : 'Event'; }
    return '';
  }
  function lockHelp(item) {
    if (item.achievement) {
      const a = catalog.progress.achievements.find((x) => x.id === item.achievement);
      return a ? `Earn the "${a.name}" achievement: ${a.desc}` : '';
    }
    if (item.event) {
      const e = eventFor(item.event);
      return e ? `Finish a round during ${e.name} (${fmtMD(e.from)}–${fmtMD(e.to)}) to keep it for good` : '';
    }
    return '';
  }
  function fmtMD(md) {
    const [m, d] = md.split('-').map(Number);
    return new Date(2000, m - 1, d).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }
  function renderProgressBox() {
    const box = $('progressBox');
    if (!box) return;
    box.innerHTML = '';
    const live = catalog && catalog.progress ? catalog.progress.activeEvents.map(eventFor).filter(Boolean) : [];
    for (const e of live) {
      const names = e.items.map((id) => (catalog.items.find((i) => i.id === id) || {}).name).filter(Boolean);
      const have = profile && e.items.every((id) => profile.owned.includes(id));
      const ev = el('div', 'progress-card event-card');
      ev.append(el('b', null, `${e.icon} ${e.name} is on!`),
        el('span', null, have ? `You've unlocked the ${names.join(' and ')}. Enjoy!` : `Finish a round before ${fmtMD(e.to)} to unlock the ${names.join(' and ')} for good.`));
      if (e.xpMultiplier > 1) ev.appendChild(el('b', 'event-xp', `⚡ ${e.xpMultiplier}× XP on every round until ${fmtMD(e.to)}!`));
      box.appendChild(ev);
    }
    if (!profile || !profile.progress) {
      if (catalog) box.appendChild(Object.assign(el('div', 'progress-card muted'), { textContent: '📅 Sign in for daily challenges, achievements and bonus XP.' }));
      return;
    }
    // An unopened present, or one you've just opened (kept for a moment so you see what was inside).
    const pres = profile.progress.present || (justOpened && Date.now() - justOpened.at < 6000 ? justOpened.p : null);
    const onRoundEnd = pres && presentNodes.get(pres.id) && presentNodes.get(pres.id).parentNode === $('presentBox');
    if (pres && !onRoundEnd) {
      const holder = el('div', 'progress-card present-card');
      holder.append(el('b', null, profile.progress.present ? '🎁 You have a present to unwrap!' : '🎁 Present unwrapped!'));
      const spot = el('div', 'present-box');
      holder.appendChild(spot);
      box.appendChild(holder);
      showPresent(spot, pres);
    }
    const d = profile.progress.daily;
    const card = el('div', 'progress-card daily-card' + (d.done ? ' done' : ''));
    card.append(el('b', null, d.done ? "📅 Today's challenge: done! ✓" : "📅 Today's challenge"),
      el('span', null, `${d.challenge}${d.done ? '' : ` · +${d.challengeXp} XP`}`),
      el('small', null, d.firstWinDone ? '🌅 First win of the day: claimed ✓' : '🌅 Your first win today earns double win XP'));
    box.appendChild(card);
  }
  // ---------- festive presents ----------
  // A wrapped present after each round in the festive season; unwrapping it adds bonus XP (rolled on the server).
  const PRESENT_LOOK = {
    small: { name: 'Small present', sound: 'unwrap' },
    medium: { name: 'Big present', sound: 'unwrapBig' },
    golden: { name: 'Golden present', sound: 'unwrapGold' },
  };
  let justOpened = null; // { p, at }
  const presentNodes = new Map(); // present id -> its element, so re-renders don't restart the animation
  function presentSvg(id) {
    return `<svg viewBox="0 0 120 120" aria-hidden="true" focusable="false">
      <defs><pattern id="pp-${id}" width="14" height="14" patternUnits="userSpaceOnUse"><circle cx="4" cy="4" r="1.8" class="pp-dot"/><path d="M11 9 l1.2 2.4 2.6 .4 -1.9 1.8 .5 2.6 -2.4-1.2 -2.4 1.2 .5-2.6 -1.9-1.8 2.6-.4z" class="pp-star" transform="translate(-3 -4) scale(.7)"/></pattern></defs>
      <ellipse cx="60" cy="112" rx="44" ry="6" class="p-shadow"/>
      <g class="p-burst">${Array.from({ length: 12 }, (_, i) => `<rect x="58.5" y="6" width="3" height="22" rx="1.5" transform="rotate(${i * 30} 60 64)"/>`).join('')}</g>
      <g class="p-body"><rect x="18" y="54" width="84" height="56" rx="4" class="p-paper"/><rect x="18" y="54" width="84" height="56" rx="4" fill="url(#pp-${id})"/>
        <rect x="18" y="54" width="84" height="8" class="p-fold"/><rect x="53" y="54" width="14" height="56" class="p-ribbon"/></g>
      <g class="p-lid"><rect x="12" y="40" width="96" height="18" rx="4" class="p-paper"/><rect x="12" y="40" width="96" height="18" rx="4" fill="url(#pp-${id})"/>
        <rect x="53" y="40" width="14" height="18" class="p-ribbon"/>
        <path d="M60 40 C46 18 24 20 30 34 C34 42 50 42 60 40Z M60 40 C74 18 96 20 90 34 C86 42 70 42 60 40Z" class="p-bow"/>
        <path d="M60 40 C50 28 38 26 36 32 M60 40 C70 28 82 26 84 32" class="p-bow-line"/>
        <circle cx="60" cy="40" r="6" class="p-knot"/></g>
      <g class="p-sparkles"><path d="M14 22 l2 5 5 2 -5 2 -2 5 -2-5 -5-2 5-2z"/><path d="M104 14 l1.6 4 4 1.6 -4 1.6 -1.6 4 -1.6-4 -4-1.6 4-1.6z"/><path d="M108 70 l1.4 3.4 3.4 1.4 -3.4 1.4 -1.4 3.4 -1.4-3.4 -3.4-1.4 3.4-1.4z"/></g>
    </svg>`;
  }
  /** Show the player's wrapped present in `box` (the round-end panel or the home screen). */
  function showPresent(box, p) {
    if (!box || !p) return;
    let node = presentNodes.get(p.id);
    if (!node) {
      const look = PRESENT_LOOK[p.tier] || PRESENT_LOOK.small;
      node = el('div', `present tier-${p.tier}`);
      const btn = el('button', 'present-btn');
      btn.type = 'button';
      btn.innerHTML = presentSvg(p.id);
      btn.setAttribute('aria-label', `Unwrap your ${look.name.toLowerCase()}`);
      const label = el('div', 'present-label');
      label.append(el('b', null, `🎁 ${look.name}!`), el('small', null, 'Tap to unwrap'));
      const xpPop = el('div', 'present-xp');
      node.append(btn, xpPop, label);
      btn.onclick = async () => {
        if (node.classList.contains('opening') || node.classList.contains('open')) return;
        node.classList.add('opening');
        sfx(look.sound);
        const wait = new Promise((r) => setTimeout(r, 650));
        try {
          const [r] = await Promise.all([api('/api/present/open', { id: p.id }), wait]);
          node.classList.remove('opening');
          node.classList.add('open');
          btn.disabled = true;
          xpPop.textContent = `+${r.xp} XP`;
          label.replaceChildren(el('b', null, `${look.name}: +${r.xp} bonus XP!`), el('small', null, r.tier === 'golden' ? '✨ Lucky you!' : 'Merry Christmas! 🎄'));
          if (r.tier === 'golden') confetti(40);
          if (lastReward) lastReward.presentXp = r.xp;
          justOpened = { p, at: Date.now() };
          setProfile(r.profile);
          setTimeout(renderProgressBox, 6100);
          if (r.levelUp) toast(`🎉 Level ${r.levelUp}!${r.unlocked.length ? ` New: ${r.unlocked.map((u) => u.name).join(', ')}` : ''}`, 'info');
          if (state && state.game && state.game.over && lastReward) renderReward(lastReward.roundKey);
          setTimeout(() => { presentNodes.delete(p.id); }, 60_000);
        } catch (e) {
          node.classList.remove('opening');
          toast(e.message);
          if (/already been opened/.test(e.message)) node.remove();
        }
      };
      presentNodes.set(p.id, node);
    }
    if (node.parentNode !== box) box.replaceChildren(node);
    box.classList.remove('hidden');
  }
  function hidePresentBox() {
    const b = $('presentBox');
    if (!b || !b.firstChild) return;
    b.classList.add('hidden');
    b.replaceChildren();
    renderProgressBox(); // an unopened present now shows on the home screen instead
  }

  function renderAchievements() {
    const grid = $('achGrid');
    if (!grid || !catalog || !catalog.progress || !profile) return;
    const mine = new Set(profile.progress ? profile.progress.achievements : []);
    const pinned = profile.progress && profile.progress.showcase;
    $('achCount').textContent = `${mine.size} of ${catalog.progress.achievements.length}`;
    grid.replaceChildren(...catalog.progress.achievements.map((a) => {
      const got = mine.has(a.id);
      const b = el('button', 'ach' + (got ? ' got' : '') + (pinned === a.id ? ' pinned' : ''));
      b.type = 'button';
      b.append(el('span', 'ach-icon', got ? a.icon : '🔒'), el('b', null, a.name), el('small', null, a.desc + (a.reward ? ` · unlocks the ${a.reward}` : '')), el('small', 'ach-xp', got ? (pinned === a.id ? '📌 Pinned' : 'Tap to pin') : `+${a.xp} XP`));
      b.title = got ? 'Show this badge next to your name' : a.desc;
      b.onclick = async () => {
        if (!got) return toast(`${a.name}: ${a.desc}`, 'info');
        try {
          const { profile: p } = await api('/api/profile', { showcase: pinned === a.id ? null : a.id });
          setProfile(p);
          toast(pinned === a.id ? 'Badge unpinned.' : `${a.icon} ${a.name} now shows next to your name.`, 'info');
        } catch (e) { toast(e.message); }
      };
      return b;
    }));
  }

  // ---------- recent players & game invites ----------
  let recentPlayers = [];
  let friendsData = { friends: [], incoming: [], outgoing: [] };
  const pendingInvites = [];
  let recentLoaded = 0;
  async function fetchRecent(force) {
    if (!profile) { recentPlayers = []; return renderRecent(); }
    if (!force && Date.now() - recentLoaded < 15_000) return renderRecent();
    try {
      const [r, f, g] = await Promise.all([api('/api/recent'), api('/api/friends'), api('/api/games').catch(() => ({ games: [] }))]);
      recentPlayers = r.players || [];
      friendsData = f;
      asyncGames = g.games || [];
      renderGames();
      recentLoaded = Date.now();
    } catch { /* keep the last lists */ }
    renderRecent();
    if (!$('friendsDlg').classList.contains('hidden')) renderFriends();
  }
  function ago(iso) {
    const mins = Math.round((Date.now() - new Date(iso)) / 60000);
    if (mins < 60) return 'just now';
    const h = Math.round(mins / 60);
    if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
    const d = Math.round(h / 24);
    return d === 1 ? 'yesterday' : `${d} days ago`;
  }
  function recentRow(p, where) {
    const li = el('li', 'recent-row');
    const who = el('div', 'recent-who');
    who.append(el('b', null, p.name + (p.badge ? ' ' + p.badge : '')),
      el('small', null, (p.online ? (p.inGame ? '🎮 In a game' : '🟢 Online') : `Last played ${ago(p.lastPlayed)}`) + ` · Lv ${p.level}`));
    let btn = null;
    if (p.watch && where !== 'lobby' && !me.code) {
      // A friend is playing a round right now: watch it.
      btn = el('button', 'btn small primary watch-btn', '👀 Watch');
      btn.title = `Watch ${p.name}'s game`;
      btn.onclick = () => watchGame(p.watch);
    } else if (p.online && p.invitable) {
      btn = el('button', 'btn small primary', 'Invite');
      btn.onclick = () => {
        if (where === 'lobby') return sendMsg({ type: 'inviteUser', userId: p.id });
        // From the home screen: start a new table, then invite them to it.
        if (!requireName()) return;
        pendingInvites.push(p.id);
        sendMsg({ type: 'create', name: playerName(), avatar: guestAvatar() });
      };
    } else if (where === 'lobby') {
      btn = el('button', 'btn small', 'Send link');
      btn.title = p.invitable ? `${p.name} is offline: send them the invite link` : `${p.name} isn't taking invites: send them the invite link`;
      btn.onclick = openInvite;
    }
    li.append(avatarEl(p.avatar), who);
    if (p.friend) who.firstChild.append(' ⭐');
    else if (where !== 'friends' && !friendsData.outgoing.some((o) => o.id === p.id)) {
      const add = el('button', 'btn small ghost add-friend', '➕');
      add.title = `Add ${p.name} as a friend`;
      add.setAttribute('aria-label', add.title);
      add.onclick = () => sendFriendRequest(p.name);
      li.appendChild(add);
    }
    if (btn) li.appendChild(btn);
    return li;
  }
  /** Join a friend's game as a spectator (mid-round you watch; you're asked to play when the round ends). */
  function watchGame(code) {
    if (me.code) return toast('Leave your current table first.');
    $('friendsDlg').classList.add('hidden');
    sendMsg({ type: 'join', code, name: playerName(), avatar: guestAvatar() });
  }
  function renderRecent() {
    const friendIds = new Set(friendsData.friends.map((f) => f.id));
    const friends = [...friendsData.friends].map((f) => ({ ...f, friend: true }))
      .sort((a, b) => (b.online - a.online) || (b.inGame - a.inGame) || a.name.localeCompare(b.name));
    const sorted = [...recentPlayers].filter((p) => !friendIds.has(p.id))
      .sort((a, b) => (b.online - a.online) || (new Date(b.lastPlayed) - new Date(a.lastPlayed)));
    // Home: when you're not at a table.
    const home = $('recentHome');
    const showHome = profile && !me.code && (sorted.length || friends.length);
    home.classList.toggle('hidden', !showHome);
    if (showHome) {
      home.innerHTML = '';
      const live = friends.filter((f) => f.watch);
      if (live.length) {
        home.append(el('h3', null, '🎮 Friends playing now'), el('ul', 'recent-list live-list'));
        live.forEach((p) => home.lastChild.appendChild(recentRow(p, 'home')));
      }
      const rest = friends.filter((f) => !f.watch);
      if (rest.length) {
        const online = friends.filter((f) => f.online).length;
        home.append(el('h3', null, `⭐ Friends · ${online} online`), el('ul', 'recent-list'));
        rest.slice(0, 8).forEach((p) => home.lastChild.appendChild(recentRow(p, 'home')));
      }
      if (sorted.length) {
        home.append(el('h3', null, '👥 Recent players'), el('ul', 'recent-list'));
        sorted.slice(0, 6).forEach((p) => home.lastChild.appendChild(recentRow(p, 'home')));
      }
    }
    // Waiting room / between rounds: invite people who aren't already here.
    const lobby = $('recentLobby');
    const here = new Set(state ? state.room.members.map((m) => m.name) : []);
    const list = [...friends, ...sorted].filter((p) => !here.has(p.name));
    const showLobby = profile && me.code && state && state.room.status !== 'playing' && list.length;
    lobby.classList.toggle('hidden', !showLobby);
    if (showLobby) {
      lobby.replaceChildren(el('h3', null, '👥 Invite friends & recent players'), el('ul', 'recent-list'));
      list.slice(0, 8).forEach((p) => lobby.lastChild.appendChild(recentRow(p, 'lobby')));
    }
  }
  setInterval(() => {
    const visible = !$('home').classList.contains('hidden') || !$('lobby').classList.contains('hidden');
    if (profile && visible && !document.hidden) fetchRecent();
  }, 20_000);

  let inviteFor = null;
  let pendingGameInvite = null; // an invite that arrived mid-round, shown once the round ends
  /** True while you're playing a round (not watching, not finished). */
  function inRound() {
    return !!(state && state.room && state.room.status === 'playing' && state.game && !state.game.over &&
      state.game.players.some((p) => p.id === me.playerId && !p.place));
  }
  function showGameInvite(msg) {
    if (me.code === msg.code) return; // already at that table
    msg.at = msg.at || Date.now();
    if (inRound() && !msg.force) {
      // Don't interrupt the game: a small banner, and the full invite once the round ends.
      pendingGameInvite = msg;
      $('inviteBannerText').textContent = `📨 ${msg.from.name} invited you to play`;
      $('inviteBanner').classList.remove('hidden');
      sfx('chat');
      return;
    }
    $('inviteBanner').classList.add('hidden');
    pendingGameInvite = null;
    inviteFor = msg.code;
    $('gameInviteAvatar').replaceChildren(avatarEl(msg.from.avatar));
    $('gameInviteTitle').textContent = msg.async ? `${msg.from.name} challenged you to a turn-based game!` : `${msg.from.name} invited you to play!`;
    const busy = state && state.room && state.room.status === 'playing' && state.game && state.game.players.some((p) => p.id === me.playerId && !p.place);
    $('gameInviteNote').textContent = msg.async
      ? `${msg.async.hours} hours per turn: play whenever suits you, and we'll tell you when it's your turn.${busy ? ' Joining leaves your current round to a computer player.' : ''}`
      : busy
      ? "You're in a round right now. If you join, a computer player will take over your current seat."
      : msg.playing ? 'Their round has already started: you can watch and join the next one.' : 'Tap Join to sit down at their table.';
    $('gameInviteDlg').classList.remove('hidden');
    sfx('nudge');
    if (navigator.vibrate) navigator.vibrate([60, 60, 60]);
  }
  $('gameInviteNo').onclick = () => { $('gameInviteDlg').classList.add('hidden'); inviteFor = null; };
  $('inviteBannerView').onclick = () => { if (pendingGameInvite) showGameInvite({ ...pendingGameInvite, force: true }); };
  $('inviteBannerClose').onclick = () => { $('inviteBanner').classList.add('hidden'); pendingGameInvite = null; };
  /** After a round ends (or you leave it), show an invite that arrived mid-round (if it's under 10 minutes old). */
  function flushPendingInvite() {
    if (!pendingGameInvite || inRound()) return;
    const msg = pendingGameInvite;
    if (Date.now() - msg.at > 10 * 60_000) { pendingGameInvite = null; $('inviteBanner').classList.add('hidden'); return; }
    showGameInvite({ ...msg, force: true });
  }
  $('gameInviteYes').onclick = () => {
    $('gameInviteDlg').classList.add('hidden');
    const code = inviteFor;
    inviteFor = null;
    if (!code) return;
    if (me.code) sendMsg({ type: 'leave' });
    sendMsg({ type: 'join', code, name: playerName(), token: store.get('ws-token-' + code), avatar: guestAvatar() });
  };
  // ---------- blocking ----------
  async function blockUser(userId, name) {
    try {
      const r = await api('/api/block', { userId });
      setProfile(r.profile);
      toast(`⛔ You blocked ${name}.`, 'info');
      fetchRecent(true);
      renderBlocked();
    } catch (e) { toast(e.message); }
  }
  async function renderBlocked() {
    const box = $('blockedList');
    if (!box || !profile) return;
    let players = [];
    try { players = (await api('/api/blocked')).players; } catch { return; }
    $('blockedBox').classList.toggle('hidden', !players.length);
    box.replaceChildren(...players.map((p) => {
      const li = el('li', 'recent-row');
      const un = el('button', 'btn small', 'Unblock');
      un.onclick = async () => {
        try { setProfile((await api('/api/unblock', { userId: p.id })).profile); toast(`${p.name} is unblocked.`, 'info'); renderBlocked(); fetchRecent(true); } catch (e) { toast(e.message); }
      };
      li.append(avatarEl(p.avatar), el('b', 'grow', p.name), un);
      return li;
    }));
  }

  // ---------- friends ----------
  let friendsTab = 'friends';
  async function sendFriendRequest(username) {
    try {
      const r = await api('/api/friends/request', { username });
      setProfile(r.profile);
      toast(r.accepted ? `🤝 You and ${r.name} are now friends!` : `👋 Friend request sent to ${r.name}.`, 'info');
      fetchRecent(true);
    } catch (e) { toast(e.message); }
  }
  async function friendAction(path, body, msg) {
    try {
      const r = await api(path, body);
      if (r.profile) setProfile(r.profile);
      if (msg) toast(msg, 'info');
      fetchRecent(true);
    } catch (e) { toast(e.message); }
  }
  function openFriends(tab) {
    if (!profile) { openAccount(); return toast('Sign in to add friends.', 'info'); }
    friendsTab = tab || (profile.friendRequests ? 'requests' : 'friends');
    renderFriends();
    $('friendsDlg').classList.remove('hidden');
    fetchRecent(true);
  }
  const closeFriends = () => $('friendsDlg').classList.add('hidden');
  function renderFriends() {
    document.querySelectorAll('[data-ftab]').forEach((t) => t.classList.toggle('active', t.dataset.ftab === friendsTab));
    const n = friendsData.incoming.length;
    $('friendsReqCount').textContent = n;
    $('friendsReqCount').classList.toggle('hidden', !n);
    const body = $('friendsBody');
    body.innerHTML = '';
    if (friendsTab === 'friends') {
      if (!friendsData.friends.length) {
        body.appendChild(el('p', 'muted', 'No friends yet. Add people by username, or tap ➕ next to someone in your Recent players.'));
        return;
      }
      const ul = el('ul', 'recent-list');
      const list = [...friendsData.friends].map((f) => ({ ...f, friend: true })).sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
      for (const f of list) {
        const li = el('li', 'recent-row');
        const who = el('div', 'recent-who');
        who.append(el('b', null, f.name + (f.badge ? ' ' + f.badge : '')), el('small', null, (f.online ? (f.inGame ? '🎮 In a game' : '🟢 Online') : '⚪ Offline') + ` · Lv ${f.level}`));
        li.append(avatarEl(f.avatar), who);
        if (f.watch && !me.code) {
          const w = el('button', 'btn small primary watch-btn', '👀 Watch');
          w.title = `Watch ${f.name}'s game`;
          w.onclick = () => watchGame(f.watch);
          li.appendChild(w);
        } else if (f.online && f.invitable) {
          const inv = el('button', 'btn small primary', 'Invite');
          inv.onclick = () => {
            closeFriends();
            if (me.code) return sendMsg({ type: 'inviteUser', userId: f.id });
            if (!requireName()) return;
            pendingInvites.push(f.id);
            sendMsg({ type: 'create', name: playerName(), avatar: guestAvatar() });
          };
          li.appendChild(inv);
        }
        const ch = el('button', 'btn small ghost', '⏳');
        ch.title = `Challenge ${f.name} to a turn-based game (24 hours a turn)`;
        ch.setAttribute('aria-label', ch.title);
        ch.onclick = () => { closeFriends(); challengeFriend(f.id); };
        if (!me.code) li.appendChild(ch);
        const bl = el('button', 'btn small ghost', '⛔');
        bl.title = `Block ${f.name}`;
        bl.setAttribute('aria-label', bl.title);
        bl.onclick = () => { if (confirm(`Block ${f.name}? This also removes them from your friends. You can unblock them in your profile.`)) blockUser(f.id, f.name); };
        li.appendChild(bl);
        const rm = el('button', 'btn small ghost', '✕');
        rm.title = `Remove ${f.name} from your friends`;
        rm.setAttribute('aria-label', rm.title);
        rm.onclick = () => { if (confirm(`Remove ${f.name} from your friends?`)) friendAction('/api/friends/remove', { userId: f.id }, `${f.name} removed from your friends.`); };
        li.appendChild(rm);
        ul.appendChild(li);
      }
      body.appendChild(ul);
    } else if (friendsTab === 'requests') {
      if (!friendsData.incoming.length && !friendsData.outgoing.length) body.appendChild(el('p', 'muted', 'No friend requests right now.'));
      if (friendsData.incoming.length) {
        body.appendChild(el('h3', null, 'Waiting for you'));
        const ul = el('ul', 'recent-list');
        for (const r of friendsData.incoming) {
          const li = el('li', 'recent-row');
          const who = el('div', 'recent-who');
          who.append(el('b', null, r.name), el('small', null, `Lv ${r.level} · wants to be friends`));
          const yes = el('button', 'btn small primary', 'Accept');
          yes.onclick = () => friendAction('/api/friends/respond', { userId: r.id, accept: true }, `🤝 You and ${r.name} are now friends!`);
          const no = el('button', 'btn small', 'Decline');
          no.onclick = () => friendAction('/api/friends/respond', { userId: r.id, accept: false });
          li.append(avatarEl(r.avatar), who, no, yes);
          ul.appendChild(li);
        }
        body.appendChild(ul);
      }
      if (friendsData.outgoing.length) {
        body.appendChild(el('h3', null, 'Sent'));
        const ul = el('ul', 'recent-list');
        for (const r of friendsData.outgoing) {
          const li = el('li', 'recent-row');
          const who = el('div', 'recent-who');
          who.append(el('b', null, r.name), el('small', null, 'Waiting for them to accept'));
          const cancel = el('button', 'btn small ghost', 'Cancel');
          cancel.onclick = () => friendAction('/api/friends/remove', { userId: r.id }, 'Request cancelled.');
          li.append(avatarEl(r.avatar), who, cancel);
          ul.appendChild(li);
        }
        body.appendChild(ul);
      }
    } else {
      const form = el('form', 'friend-add');
      const input = el('input');
      input.placeholder = 'Their username';
      input.maxLength = 20;
      input.autocomplete = 'off';
      input.setAttribute('aria-label', 'Username');
      const go = el('button', 'btn primary', 'Send request');
      go.type = 'submit';
      form.append(input, go);
      form.onsubmit = (e) => { e.preventDefault(); if (input.value.trim()) { sendFriendRequest(input.value.trim()); input.value = ''; } };
      body.append(el('p', 'muted', "Add a friend by their Wildstack username (the name they sign in with). They'll get a request to accept."), form);
      setTimeout(() => input.focus(), 50);
    }
  }
  $('friendsBtn').onclick = () => openFriends();
  $('friendsClose').onclick = closeFriends;
  $('friendsDlg').addEventListener('click', (e) => e.target.id === 'friendsDlg' && closeFriends());
  document.querySelectorAll('[data-ftab]').forEach((t) => { t.onclick = () => { friendsTab = t.dataset.ftab; renderFriends(); }; });
  $('spectateToggle').addEventListener('change', async (e) => {
    try {
      const { profile: p } = await api('/api/profile', { allowSpectate: e.target.checked });
      setProfile(p);
      toast(e.target.checked ? 'Friends can watch your games.' : "Friends won't see a Watch button for your games.", 'info');
    } catch (err) { e.target.checked = !e.target.checked; toast(err.message); }
  });
  $('friendReqToggle').addEventListener('change', async (e) => {
    try {
      const { profile: p } = await api('/api/profile', { allowFriendRequests: e.target.checked });
      setProfile(p);
      toast(e.target.checked ? 'Other players can send you friend requests.' : "You won't get new friend requests. You can still send them.", 'info');
    } catch (err) { e.target.checked = !e.target.checked; toast(err.message); }
  });

  $('invitesToggle').addEventListener('change', async (e) => {
    try {
      const { profile: p } = await api('/api/profile', { allowInvites: e.target.checked });
      setProfile(p);
      toast(e.target.checked ? 'People you\'ve played with can invite you to games.' : "You won't get game invites. You can still join with a code or link.", 'info');
    } catch (err) { e.target.checked = !e.target.checked; toast(err.message); }
  });

  // ---------- level chip & unlocks ----------
  function levelInfo() {
    if (!profile) return null;
    const { xp = 0, level = 1, levelXp = 0, nextLevelXp = null } = profile;
    const span = nextLevelXp ? nextLevelXp - levelXp : 1;
    return { xp, level, nextLevelXp, have: xp - levelXp, span, pct: nextLevelXp ? Math.min(100, Math.round(((xp - levelXp) / span) * 100)) : 100 };
  }
  function levelBarEl(target) {
    const box = target || el('div', 'level-bar');
    const L = levelInfo();
    box.classList.toggle('hidden', !L);
    if (!L) return box;
    box.replaceChildren(el('div', 'level-fill'), el('span', 'level-text',
      L.nextLevelXp ? `Level ${L.level} · ${L.have} / ${L.span} XP to level ${L.level + 1}` : `Level ${L.level} · max level!`));
    box.firstChild.style.width = L.pct + '%';
    return box;
  }
  function renderPoints() {
    const L = levelInfo();
    $('pointsValue').textContent = L ? `Lv ${L.level}` : 'Lv –';
    $('pointsChip').title = L ? `Level ${L.level} (${L.xp} XP): see what you unlock next` : 'Sign in to earn XP and unlock things';
    if ($('profilePoints')) $('profilePoints').textContent = L ? L.level : 1;
  }
  $('pointsChip').onclick = () => openShop();
  $('openShopBtn').onclick = () => { closeAccount(); openShop(); };

  let shopTab = 'avatar';
  function openShop(tab) {
    if (tab) shopTab = tab;
    renderShop();
    $('shopDlg').classList.remove('hidden');
    $('settings').classList.add('hidden');
  }
  const closeShop = () => $('shopDlg').classList.add('hidden');
  $('shopClose').onclick = closeShop;
  $('shopDlg').addEventListener('click', (e) => e.target.id === 'shopDlg' && closeShop());
  document.querySelectorAll('[data-shoptab]').forEach((t) => {
    t.onclick = () => { shopTab = t.dataset.shoptab; renderShop(); };
  });

  function itemInUse(item) {
    const a = currentAvatar();
    switch (item.kind) {
      case 'emoji': return a.type === 'emoji' && a.emoji === item.value;
      case 'bg': return a.type === 'emoji' && a.bg === item.value;
      case 'frame': return a.frame === item.value;
      case 'deck': return document.body.dataset.deck === item.value;
      case 'table': return document.body.dataset.table === item.value;
      case 'music': return musicOn() && musicTrack() === item.value;
    }
    return false;
  }

  function useItem(item) {
    const a = currentAvatar();
    const base = a.type === 'emoji' ? a : { type: 'emoji', emoji: '🙂', bg: COLORS[0] };
    switch (item.kind) {
      case 'emoji': return saveAvatar({ ...base, emoji: item.value, frame: a.frame });
      case 'bg': return saveAvatar({ ...base, bg: item.value, frame: a.frame });
      case 'frame': return setFrame(item.value);
      case 'deck': store.set('ws-deck-chosen', '1'); applyStyle(item.value, null); break;
      case 'table': applyStyle(null, item.value); break;
      case 'music': setMusic(item.value, true); break;
    }
    renderShop();
  }

  function shopPreview(item) {
    const pv = el('div', 'preview');
    const a = currentAvatar();
    const base = a.type === 'emoji' ? a : { type: 'emoji', emoji: '🙂', bg: COLORS[0] };
    if (item.kind === 'emoji') pv.appendChild(avatarEl({ ...base, emoji: item.value }));
    else if (item.kind === 'bg') pv.appendChild(avatarEl({ ...base, bg: item.value }));
    else if (item.kind === 'frame') pv.appendChild(avatarEl({ ...a, frame: item.value }));
    else if (item.kind === 'deck') { pv.dataset.deck = item.value; pv.append(backEl(), cardEl(7), cardEl(WILD)); }
    else if (item.kind === 'table') { const sw = el('div', 'swatch'); sw.dataset.table = item.value; pv.appendChild(sw); }
    else if (item.kind === 'music') pv.appendChild(el('span', 'music-preview', '🎵'));
    return pv;
  }

  function renderShop() {
    document.querySelectorAll('[data-shoptab]').forEach((t) => t.classList.toggle('active', t.dataset.shoptab === shopTab));
    const L = levelInfo();
    $('shopPoints').textContent = L ? L.level : '–';
    levelBarEl($('levelBar'));
    const X = catalog ? catalog.xp : null;
    $('shopNote').textContent = profile
      ? X ? `Every round you finish earns ${X.finish} XP, plus up to ${X.win.human} for a win (wins against Easy/Normal computer players earn ${X.win.easy}/${X.win.normal}). New things unlock as you level up.` : ''
      : 'Sign in to earn XP for every round you play. New things unlock as you level up. You can browse everything now.';
    const grid = $('shopGrid');
    grid.innerHTML = '';
    if (!catalog) return grid.appendChild(el('p', 'muted', 'Loading…'));
    const kinds = shopTab === 'avatar' ? ['emoji', 'bg', 'frame'] : [shopTab];
    const items = catalog.items.filter((i) => kinds.includes(i.kind)).sort((a, b) => (a.level || 99) - (b.level || 99));
    for (const item of items) {
      const owned = profile && profile.owned.includes(item.id);
      const inUse = owned && itemInUse(item);
      const card = el('div', 'shop-item' + (owned ? ' owned' : ' locked') + (inUse ? ' inuse' : ''));
      card.append(shopPreview(item), el('div', 'name', item.name));
      let btn;
      if (owned) {
        btn = el('button', 'btn small', inUse ? '✓ In use' : 'Use');
        btn.disabled = inUse;
        btn.onclick = () => useItem(item);
      } else {
        btn = el('button', 'btn small price', `🔒 ${lockLabel(item, true)}`);
        if (!profile) {
          btn.textContent = `🔒 ${lockLabel(item, true)}: sign in`;
          btn.onclick = () => { closeShop(); openAccount(); };
        } else {
          btn.disabled = true;
          const need = item.level ? (catalog.levels[item.level] ?? 0) - L.xp : 0;
          btn.title = item.level ? (need > 0 ? `${need} more XP to unlock` : 'Unlocks soon') : lockHelp(item);
        }
      }
      if (item.kind === 'music') {
        const pre = el('button', 'btn small ghost', '▶ Preview');
        pre.onclick = () => previewMusic(item.value, pre);
        card.appendChild(pre);
      }
      card.appendChild(btn);
      grid.appendChild(card);
    }
  }

  let previewTimer = null;
  function previewMusic(track, btn) {
    if (!window.WSAudio) return;
    clearTimeout(previewTimer);
    WSAudio.startMusic(track);
    btn.textContent = '♪ Playing…';
    previewTimer = setTimeout(() => {
      btn.textContent = '▶ Preview';
      if (musicOn()) WSAudio.startMusic(owns('music', musicTrack()) ? musicTrack() : 'chill');
      else WSAudio.stopMusic();
    }, 8000);
  }

  async function setFrame(frame) {
    if (!profile) return;
    try {
      const { profile: p } = await api('/api/profile', { frame: frame || null });
      setProfile(p);
    } catch (e) { toast(e.message); }
  }

  // Expose the header height to CSS (it wraps to two rows on phones).
  const setHeaderVar = () => document.documentElement.style.setProperty('--hdr', document.querySelector('.topbar').offsetHeight + 'px');
  window.addEventListener('resize', setHeaderVar);
  new ResizeObserver(setHeaderVar).observe(document.querySelector('.topbar'));
  setHeaderVar();

  // ---------- nudges ----------
  let clockOffset = 0; // server time minus local time
  const serverNow = () => Date.now() + clockOffset;
  let nudgeTicker = null;

  function renderNudgeBar(room, game, myTurn) {
    const bar = $('nudgeBar');
    const meMember = room.members.find((m) => m.id === me.playerId);
    bar.innerHTML = '';
    clearInterval(nudgeTicker);
    if (game.over) return bar.classList.add('hidden');
    // I'm being played by the computer: offer to take back control.
    if (meMember && meMember.autoplay) {
      const banner = el('div', 'autoplay-banner');
      banner.append(el('span', null, '🤖 A computer player is playing for you.'));
      const btn = el('button', 'btn small primary-small', 'Take back control');
      btn.onclick = () => sendMsg({ type: 'resume' });
      banner.appendChild(btn);
      bar.appendChild(banner);
      return bar.classList.remove('hidden');
    }
    const cur = room.members.find((m) => m.id === game.currentPlayerId);
    const t = room.turnInfo;
    if (myTurn || !t || !cur || cur.isBot || cur.autoplay || cur.id === me.playerId) return bar.classList.add('hidden');
    const btn = el('button', 'btn small nudge');
    const note = el('span', 'muted');
    bar.append(btn, note);
    btn.onclick = () => { sendMsg({ type: 'nudge' }); btn.disabled = true; };
    const update = () => {
      const now = serverNow();
      const readyAt = Math.max(t.idleSince + t.nudgeAfterMs, (t.lastNudgeAt || 0) + t.nudgeCooldownMs);
      const wait = Math.ceil((readyAt - now) / 1000);
      btn.disabled = wait > 0;
      btn.textContent = wait > 0 ? `👋 Nudge ${cur.name} in ${wait}s` : `👋 Nudge ${cur.name}`;
      note.textContent = t.nudges
        ? `Nudged ${t.nudges}/${t.nudgeLimit}.` + (t.nudges >= t.nudgeLimit ? ' A computer player will step in if they don\'t respond.' : '')
        : cur.connected ? '' : `${cur.name} is offline. A computer player will take over shortly.`;
    };
    update();
    nudgeTicker = setInterval(update, 1000);
    bar.classList.remove('hidden');
  }

  function onNudged(msg) {
    if (msg.target === me.playerId) {
      sfx('nudge');
      if (navigator.vibrate) navigator.vibrate([220, 120, 220]);
      toast(`👋 ${msg.by} nudged you: it's your turn!`, 'info');
      const st = $('status');
      st.classList.remove('nudge-flash'); void st.offsetWidth; st.classList.add('nudge-flash');
      st.scrollIntoView({ behavior: 'smooth', block: 'center' });
      startTitleBlink();
    } else {
      toast(`${msg.by} nudged ${msg.targetName} (${msg.count}/${msg.limit})`, 'info');
    }
  }

  // Flash the browser tab title so a player in another tab notices.
  let blinkTimer = null;
  const baseTitle = document.title;
  function startTitleBlink() {
    stopTitleBlink();
    let on = false;
    blinkTimer = setInterval(() => { on = !on; document.title = on ? '👋 Your turn!' : baseTitle; }, 900);
  }
  function stopTitleBlink() {
    clearInterval(blinkTimer);
    blinkTimer = null;
    document.title = baseTitle;
  }
  window.addEventListener('focus', () => setTimeout(stopTitleBlink, 4000));

  // ---------- leaderboard ----------
  let lbSort = 'wins';
  async function renderLeaderboard() {
    document.querySelectorAll('[data-lbsort]').forEach((t) => t.classList.toggle('active', t.dataset.lbsort === lbSort));
    const list = $('lbList');
    list.replaceChildren(el('li', 'lb-empty', 'Loading…'));
    let data;
    try {
      data = await (await fetch('/api/leaderboard?sort=' + lbSort, { cache: 'no-store' })).json();
    } catch {
      return list.replaceChildren(el('li', 'lb-empty', "Couldn't load the leaderboard. Check your connection."));
    }
    list.innerHTML = '';
    if (data.playerOfWeek) {
      const pw = data.playerOfWeek;
      const banner = el('li', 'lb-potw');
      banner.append(avatarEl(pw.avatar), el('span', null, `👑 Player of the Week: ${pw.name}`), el('small', null, `${pw.wins} win${pw.wins === 1 ? '' : 's'} last week`));
      list.appendChild(banner);
    }
    if (!data.players.length) {
      list.appendChild(el('li', 'lb-empty', lbSort === 'week' ? 'No rounds played this week yet. Be the first!' : lbSort === 'winrate'
        ? `No one has played ${data.minForWinRate} rounds with an account yet.`
        : 'No one is on the board yet. Sign in and finish a round to be the first!'));
    }
    for (const p of data.players) {
      const li = el('li', (profile && p.id === profile.id ? 'lb-me ' : '') + (p.rank === 1 ? 'top1' : ''));
      const potw = data.playerOfWeek && data.playerOfWeek.id === p.id;
      const name = el('div', 'lb-name', (potw ? '👑 ' : '') + p.name + (p.badge ? ' ' + p.badge : '') + (profile && p.id === profile.id ? ' (you)' : ''));
      name.appendChild(el('small', null, lbSort === 'week'
        ? `${p.played} round${p.played === 1 ? '' : 's'} this week · ${p.xp} XP`
        : `${p.played} round${p.played === 1 ? '' : 's'} · ${Math.round(p.winRate * 100)}% wins`));
      const score = el('div', 'lb-score');
      if (lbSort === 'week') score.append(String(p.wins), el('small', null, p.wins === 1 ? 'win' : 'wins'));
      else if (lbSort === 'winrate') score.append(`${Math.round(p.winRate * 100)}%`, el('small', null, `${p.wins} wins`));
      else if (lbSort === 'streak') score.append(String(p.bestStreak), el('small', null, 'in a row'));
      else score.append(String(p.wins), el('small', null, p.wins === 1 ? 'win' : 'wins'));
      li.append(el('span', 'lb-rank', MEDAL[p.rank] || String(p.rank)), avatarEl(p.avatar), name, score);
      list.appendChild(li);
    }
    $('lbNote').textContent =
      (lbSort === 'winrate' ? `Win rate needs at least ${data.minForWinRate} rounds. ` : '') +
      (profile
        ? profile.showOnLeaderboard === false
          ? "You're hidden from the leaderboard: change this in your profile."
          : 'Wins and rounds are counted for signed-in players. You can hide yourself in your profile.'
        : 'Sign in to get on the board: your wins are counted after every round.');
  }
  function openLeaderboard() {
    renderLeaderboard();
    $('lbDlg').classList.remove('hidden');
  }
  const closeLeaderboard = () => $('lbDlg').classList.add('hidden');
  $('leaderboardBtn').onclick = openLeaderboard;
  $('lbClose').onclick = closeLeaderboard;
  $('lbDlg').addEventListener('click', (e) => e.target.id === 'lbDlg' && closeLeaderboard());
  document.querySelectorAll('[data-lbsort]').forEach((t) => {
    t.onclick = () => { lbSort = t.dataset.lbsort; renderLeaderboard(); };
  });
  $('lbToggle').addEventListener('change', async (e) => {
    try {
      const { profile: p } = await api('/api/profile', { showOnLeaderboard: e.target.checked });
      setProfile(p);
      toast(e.target.checked ? "You'll appear on the leaderboard." : "You're now hidden from the leaderboard.", 'info');
    } catch (err) {
      e.target.checked = !e.target.checked;
      toast(err.message);
    }
  });
  if (location.pathname.startsWith('/leaderboard')) {
    history.replaceState(null, '', '/');
    setTimeout(openLeaderboard, 300);
  }

  // ---------- version badge & "What's new" ----------
  function cmpVersion(a, b) {
    const pa = String(a).split('.').map(Number);
    const pb = String(b).split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    return 0;
  }
  /** Changelog text -> safe HTML: escape everything, then allow **bold**, *italics* and `code`. */
  function miniMarkdown(text) {
    const esc = text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    return esc
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<i>$2</i>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  }
  let appVersion = null;
  let pendingWhatsNew = null;
  function showWhatsNew(entries) {
    if (!entries || !entries.length) return;
    const list = $('whatsNewList');
    list.replaceChildren(...entries.map((e) => {
      const sec = el('section', 'wn-entry');
      sec.appendChild(el('h3', null, 'Version ' + e.version));
      const ul = el('ul');
      for (const item of e.items) {
        const li = el('li');
        li.innerHTML = miniMarkdown(item);
        ul.appendChild(li);
      }
      sec.appendChild(ul);
      return sec;
    }));
    $('whatsNewBuild').textContent = appVersion ? `You're on Wildstack v${appVersion.version}${appVersion.commit ? ` · build ${appVersion.commit}` : ''}.` : '';
    $('whatsNewDlg').classList.remove('hidden');
  }
  function closeWhatsNew() {
    $('whatsNewDlg').classList.add('hidden');
    if (appVersion) store.set('ws-seen-version', appVersion.version);
  }
  $('whatsNewClose').onclick = closeWhatsNew;
  $('whatsNewDlg').addEventListener('click', (e) => e.target.id === 'whatsNewDlg' && closeWhatsNew());
  /** After an update, show what changed, but never in the middle of a game. */
  function maybeShowWhatsNew() {
    if (!pendingWhatsNew || me.code || store.get('ws-last-room')) return;
    const entries = pendingWhatsNew;
    pendingWhatsNew = null;
    showWhatsNew(entries);
  }
  fetch('/version.json', { cache: 'no-store' }).then((r) => r.json()).then((v) => {
    appVersion = v;
    const badge = $('appVersion');
    badge.textContent = 'v' + v.version;
    const detail = `Wildstack v${v.version}` + (v.commit ? ` · build ${v.commit}` : '') + ". Tap to see what's new.";
    badge.title = detail;
    badge.setAttribute('aria-label', detail);
    badge.setAttribute('role', 'button');
    badge.onclick = () => fetch('/api/whats-new').then((r) => r.json()).then((w) => showWhatsNew(w.entries)).catch(() => toast(detail, 'info'));
    const seen = store.get('ws-seen-version');
    if (!seen) store.set('ws-seen-version', v.version); // first visit: nothing is "new" yet
    else if (cmpVersion(v.version, seen) > 0) {
      fetch('/api/whats-new?since=' + encodeURIComponent(seen)).then((r) => r.json()).then((w) => {
        if (!w.entries.length) return store.set('ws-seen-version', v.version);
        pendingWhatsNew = w.entries;
        setTimeout(maybeShowWhatsNew, 600);
      }).catch(() => {});
    }
  }).catch(() => {});

  // ---------- installable app (service worker) ----------
  // "Get the app": one-tap install where the browser offers it, otherwise the /download page.
  // Hidden when already running as an installed app (home-screen app or the Android APK).
  const runningAsApp = matchMedia('(display-mode: standalone)').matches || document.referrer.startsWith('android-app://');
  if (runningAsApp) $('getAppBtn').classList.add('hidden');
  let installPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
    $('getAppBtn').textContent = '📲 Install the app';
  });
  $('getAppBtn').addEventListener('click', async (e) => {
    if (!installPrompt) return; // follow the link to /download
    e.preventDefault();
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    $('getAppBtn').textContent = '📲 Get the app';
  });
  window.addEventListener('appinstalled', () => {
    $('getAppBtn').classList.add('hidden');
    toast('Wildstack installed! Find it on your home screen.', 'info');
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }

  // ---------- wire up controls ----------
  for (const [k, id] of Object.entries(SETUP_INPUTS)) {
    $(id).addEventListener('change', (e) => sendSettings({ [k]: e.target.value }));
    $(id).addEventListener('keydown', (e) => e.key === 'Enter' && e.target.blur());
  }
  $('setPlayOn').addEventListener('change', (e) => sendSettings({ playOn: e.target.checked }));
  $('setTeams').addEventListener('change', (e) => sendSettings({ teams: e.target.checked }));
  $('setBombs').addEventListener('change', (e) => sendSettings({ bombs: e.target.checked }));
  // Setup sections: remember which ones are open on this device.
  (() => {
    let open = {};
    try { open = JSON.parse(store.get('ws-setup-open') || '{}'); } catch {}
    document.querySelectorAll('.setup-section').forEach((d) => {
      if (open[d.dataset.section]) d.open = true;
      d.addEventListener('toggle', () => {
        open[d.dataset.section] = d.open;
        store.set('ws-setup-open', JSON.stringify(open));
      });
    });
  })();
  $('setBombReuse').addEventListener('change', (e) => sendSettings({ bombReuse: e.target.checked }));
  document.querySelectorAll('[data-step]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.preventDefault();
      const [k, d] = b.dataset.step.split(':');
      const cur = state ? Number(state.room.settings[k]) : 0;
      sendSettings({ [k]: cur + Number(d) });
    });
  });
  document.querySelectorAll('[data-preset]').forEach((b) => {
    b.onclick = () => sendSettings(PRESETS[b.dataset.preset]);
  });
  $('renameBtn').onclick = openRename;
  $('renameCancel').onclick = closeRename;
  $('renameDlg').addEventListener('click', (e) => e.target.id === 'renameDlg' && closeRename());
  $('renameForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = $('renameInput').value.trim();
    if (!n) return toast('Enter a name.');
    store.set('ws-name', n);
    $('nameInput').value = n;
    sendMsg({ type: 'rename', name: n });
    closeRename();
  });
  // Wildstack is the default deck. Older versions saved 'classic' automatically, so only keep a
  // stored deck if the player actually chose it.
  applyStyle(store.get('ws-deck-chosen') ? store.get('ws-deck') || 'wildstack' : 'wildstack', store.get('ws-table') || 'emerald');
  renderHero();
  $('styleBtn').onclick = () => {
    renderSettings();
    $('settings').classList.remove('hidden');
  };
  $('settingsClose').onclick = () => $('settings').classList.add('hidden');
  $('settings').addEventListener('click', (e) => {
    if (e.target.id === 'settings') $('settings').classList.add('hidden');
  });

  $('nameInput').value = store.get('ws-name') || '';
  $('nameInput').addEventListener('change', () => store.set('ws-name', $('nameInput').value.trim()));

  function requireName() {
    const n = $('nameInput').value.trim();
    if (!n) {
      toast('Enter your name first.');
      $('nameInput').focus();
      return false;
    }
    store.set('ws-name', n);
    return true;
  }

  $('createBtn').onclick = () => {
    if (!requireName()) return;
    sendMsg({ type: 'create', name: playerName(), avatar: guestAvatar() });
  };
  // ---------- turn-based games ----------
  let asyncGames = [];
  $('awayBtn').onclick = () => sendMsg({ type: 'away' });
  $('asyncToggle').addEventListener('change', (e) => sendMsg({ type: 'setAsync', on: e.target.checked, hours: Number($('asyncHours').value) }));
  $('asyncHours').addEventListener('change', () => { if ($('asyncToggle').checked) sendMsg({ type: 'setAsync', on: true, hours: Number($('asyncHours').value) }); });
  function timeLeft(deadline) {
    const ms = deadline - serverNow();
    if (ms <= 0) return 'time is up';
    const h = Math.floor(ms / 3600_000);
    const m = Math.floor((ms % 3600_000) / 60_000);
    return h >= 1 ? `${h}h ${m}m left` : `${Math.max(1, m)}m left`;
  }
  function renderAsyncLobby(room) {
    const isHost = room.hostId === me.playerId;
    $('asyncRow').classList.toggle('hidden', !isHost || !profile || room.tutorial);
    $('asyncToggle').checked = !!room.async;
    if (room.async) $('asyncHours').value = String(room.async.hours);
    $('asyncBar').classList.toggle('hidden', !room.async);
    if (room.async) {
      $('asyncBar').replaceChildren(el('b', null, '⏳ Turn-based game'),
        el('span', null, `${room.async.hours} hours per turn. Invite friends, then ${isHost ? 'start when everyone is here' : 'wait for the host to start'}. You can leave this screen: we'll keep your seat.`));
    }
    $('awayBtn').classList.toggle('hidden', !room.async);
  }
  function challengeFriend(id) {
    if (!profile) return openAccount();
    if (me.code) return toast('Leave your current table first.');
    pendingInvites.push(id);
    sendMsg({ type: 'createAsync', name: playerName(), avatar: guestAvatar(), hours: 24 });
  }
  function openAsyncGame(code) {
    me.code = code;
    rejoin(code);
  }
  function renderGames() {
    const box = $('gamesHome');
    const show = profile && !me.code && asyncGames.length;
    box.classList.toggle('hidden', !show);
    if (!show) return;
    const mine = asyncGames.filter((g) => g.yourTurn).length;
    box.replaceChildren(el('h3', null, `⏳ Your turn-based games${mine ? ` · ${mine} waiting for you` : ''}`));
    const ul = el('ul', 'recent-list');
    for (const g of asyncGames) {
      const li = el('li', 'recent-row' + (g.yourTurn ? ' your-turn' : ''));
      const who = el('div', 'recent-who');
      const names = g.players.map((p) => p.name).join(', ') || 'Waiting for players';
      let line;
      if (g.status === 'lobby') line = g.isHost ? 'Waiting room: start when everyone is here' : 'Waiting for the host to start';
      else if (g.status === 'finished') line = `${g.result === 'won' ? '🏆 You won!' : 'Finished'}${g.answered ? ' · waiting for the others' : ' · play again?'}`;
      else if (g.yourTurn) line = `🃏 Your turn${g.deadline ? ' · ' + timeLeft(g.deadline) : ''}`;
      else line = `Waiting for ${g.waitingFor}${g.deadline && !g.waitingIsBot ? ' · ' + timeLeft(g.deadline) : ''}`;
      who.append(el('b', null, names), el('small', null, line));
      const first = g.players.find((p) => !p.isBot) || g.players[0];
      li.append(avatarEl(first && first.avatar), who);
      const btn = el('button', 'btn small' + (g.yourTurn || (g.status === 'finished' && !g.answered) ? ' primary' : ''), g.yourTurn ? 'Play' : 'Open');
      btn.onclick = () => openAsyncGame(g.code);
      li.appendChild(btn);
      ul.appendChild(li);
    }
    box.appendChild(ul);
  }

  // Keep turn clocks fresh while the screen is open.
  setInterval(() => {
    if (document.hidden) return;
    if (state && state.room && state.room.async && state.room.status === 'playing') render();
    else if (!me.code && asyncGames.length) renderGames();
  }, 30_000);

  // ---------- quick match ----------
  $('quickBtn').onclick = () => {
    if (!requireName()) return;
    sendMsg({ type: 'quickMatch', name: playerName(), avatar: guestAvatar() });
  };
  async function refreshQuickInfo() {
    if (me.code) return;
    try {
      const s = await (await fetch('/api/public-tables')).json();
      $('quickInfo').textContent = s.waiting
        ? `· ${s.waiting} ${s.waiting === 1 ? 'player is' : 'players are'} waiting`
        : s.playing ? `· ${s.playing} playing now` : '· play with anyone';
    } catch { /* ignore */ }
  }
  refreshQuickInfo();
  setInterval(() => { if (!document.hidden) refreshQuickInfo(); }, 15_000);
  $('publicToggle').addEventListener('change', (e) => sendMsg({ type: 'setPublic', public: e.target.checked }));
  function renderPublicBar() {
    const room = state && state.room;
    const bar = $('publicBar');
    if (!room || room.status !== 'lobby') return;
    const isHost = room.hostId === me.playerId;
    $('publicRow').classList.toggle('hidden', !isHost || room.tutorial || !!room.async);
    $('publicToggle').checked = !!room.public;
    bar.classList.toggle('hidden', !room.public);
    if (!room.public) return;
    const humans = room.members.filter((m) => !m.isBot && m.connected).length;
    const left = room.autoStartAt ? Math.max(0, Math.ceil((room.autoStartAt - serverNow()) / 1000)) : null;
    const line = left !== null
      ? `Starting in ${left}s…${isHost ? ' Tap Start game to begin now.' : ' (the host can start sooner)'}`
      : humans < 2 ? `Waiting for another player to find this table.${isHost ? ' Add a computer player to start now.' : ''}` : '';
    // The host already sees the Public table switch, so they just get the status line.
    bar.replaceChildren(...(isHost ? [] : [el('b', null, '🌍 Public table')]), el('span', null, line));
    bar.classList.toggle('hidden', isHost && !line);
  }
  setInterval(() => { if (state && state.room && state.room.status === 'lobby' && state.room.autoStartAt) renderPublicBar(); }, 1000);
  $('joinBtn').onclick = () => {
    if (!requireName()) return;
    const code = $('codeInput').value.trim().toUpperCase();
    if (!code) return toast('Enter an invite code.');
    sendMsg({ type: 'join', code, name: playerName(), token: store.get('ws-token-' + code), avatar: guestAvatar() });
  };
  renderRejoin();
  $('codeInput').addEventListener('keydown', (e) => e.key === 'Enter' && $('joinBtn').click());
  $('startBtn').onclick = () => sendMsg({ type: 'start' });
  $('passBtn').onclick = () => sendMsg({ type: 'pass' });
  $('playAgainBtn').onclick = () => sendMsg({ type: 'rematch', join: true });
  $('quitBtn').onclick = () => {
    if (confirm('Quit and leave this table?')) sendMsg({ type: 'rematch', join: false });
  };
  $('startNowBtn').onclick = () => sendMsg({ type: 'nextRound' });
  $('toLobbyBtn').onclick = () => sendMsg({ type: 'lobby' });
  $('leaveBtn').onclick = () => {
    const g = state && state.game;
    const playing = state && state.room.status === 'playing' && g && !g.over && g.players.some((p) => p.id === me.playerId && !p.place);
    const msg = state && state.room.async
      ? 'Leave this turn-based game for good? A computer player will take your seat. (To come back later instead, tap 🏠 Your games.)'
      : playing
      ? 'Leave this game? A computer player will play your cards until you come back. You can rejoin from the home screen.'
      : 'Leave this game?';
    if (confirm(msg)) sendMsg({ type: 'leave' });
  };
  $('rejoinBtn').onclick = () => {
    const o = resumeOffer;
    resumeOffer = null;
    store.del('ws-rejoin');
    $('rejoinBox').classList.add('hidden');
    if (o) { me.code = o.code; rejoin(o.code); }
  };
  $('rejoinDismiss').onclick = () => {
    const o = resumeOffer;
    resumeOffer = null;
    store.del('ws-rejoin');
    store.del('ws-last-room');
    if (o) store.del('ws-token-' + o.code);
    $('rejoinBox').classList.add('hidden');
  };
  // ---------- inviting friends ----------
  const inviteLink = () => `${location.origin}/join/${me.code}`;
  const inviteText = () => `Join my Wildstack game! Game code: ${me.code}`;
  const isPhone = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
  async function copyInvite(silent) {
    try {
      await navigator.clipboard.writeText(inviteLink());
      if (!silent) toast('Invite link copied!', 'info');
      return true;
    } catch {
      $('inviteLinkInput').select();
      if (!silent) toast('Select the link and copy it.', 'info');
      return false;
    }
  }
  function openInvite() {
    if (!me.code) return;
    const link = inviteLink();
    const text = inviteText();
    const both = `${text}\n${link}`;
    $('inviteCode').textContent = me.code;
    $('inviteLinkInput').value = link;
    const opts = $('inviteOptions');
    opts.innerHTML = '';
    const add = (cls, label, onclick, href) => {
      const b = el(href ? 'a' : 'button', 'btn share-opt ' + cls, label);
      if (href) { b.href = href; b.target = '_blank'; b.rel = 'noopener'; }
      if (onclick) b.addEventListener('click', onclick);
      opts.appendChild(b);
      return b;
    };
    // The phone's own share menu lists every messaging app the person has installed.
    if (navigator.share) {
      add('primary', '📱 More apps…', async () => {
        try { await navigator.share({ title: 'Wildstack', text, url: link }); } catch (e) { if (e && e.name !== 'AbortError') copyInvite(); }
      });
    }
    if (isPhone()) {
      add('messenger', '💬 Messenger', null, `fb-messenger://share/?link=${encodeURIComponent(link)}`);
    } else {
      // Messenger on the web can't be pre-filled, so copy the link and open it ready to paste.
      add('messenger', '💬 Messenger', async (e) => {
        e.preventDefault();
        await copyInvite(true);
        toast('Link copied: paste it into your Messenger chat.', 'info');
        window.open('https://www.messenger.com/', '_blank', 'noopener');
      });
    }
    add('whatsapp', '🟢 WhatsApp', null, `https://wa.me/?text=${encodeURIComponent(both)}`);
    if (isPhone()) add('sms', '✉️ Text message', null, `sms:?&body=${encodeURIComponent(both)}`);
    add('email', '📧 Email', null, `mailto:?subject=${encodeURIComponent('Come play Wildstack with me')}&body=${encodeURIComponent(both)}`);
    $('inviteDlg').classList.remove('hidden');
  }
  const closeInvite = () => $('inviteDlg').classList.add('hidden');
  $('copyLink').onclick = openInvite;
  $('lobbyInviteBtn').onclick = openInvite;
  $('inviteCopy').onclick = () => copyInvite();
  $('inviteClose').onclick = closeInvite;
  $('inviteDlg').addEventListener('click', (e) => e.target.id === 'inviteDlg' && closeInvite());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('friendsDlg').classList.contains('hidden')) return closeFriends();
    if (e.key === 'Escape' && !$('whatsNewDlg').classList.contains('hidden')) return closeWhatsNew();
    if (e.key === 'Escape' && !$('inviteDlg').classList.contains('hidden')) return closeInvite();
    if (e.key === 'Escape' && !$('renameDlg').classList.contains('hidden')) return closeRename();
    if (e.key === 'Escape' && !$('accountDlg').classList.contains('hidden')) return closeAccount();
    if (e.key === 'Escape' && !$('shopDlg').classList.contains('hidden')) return closeShop();
    if (e.key === 'Escape' && !$('lbDlg').classList.contains('hidden')) return closeLeaderboard();
    if (e.key === 'Escape' && !$('logPanel').classList.contains('hidden')) return toggleLog(false);
    if (e.key === 'Escape' && chatOpen()) return setChatOpen(false);
    if (e.key === 'Escape' && !$('settings').classList.contains('hidden')) {
      $('settings').classList.add('hidden');
      return;
    }
    if (e.key === 'Escape' && selected) {
      selected = null;
      render();
    }
  });

  // ---------- push notifications ----------
  let pushInfo = null; // { key, kinds }
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
  const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  function b64ToBytes(s) {
    const pad = '='.repeat((4 - (s.length % 4)) % 4);
    const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }
  async function currentSub() {
    if (!pushSupported()) return null;
    try { return await (await navigator.serviceWorker.ready).pushManager.getSubscription(); } catch { return null; }
  }
  async function loadPushInfo() {
    if (!pushInfo) { try { pushInfo = await (await fetch('/api/push/key')).json(); } catch { pushInfo = { key: null }; } }
    return pushInfo;
  }
  async function enablePush() {
    if (!profile) { openAccount(); return toast('Sign in to get notifications.', 'info'); }
    if (!pushSupported()) {
      return toast(isIos() && !isStandalone()
        ? 'On iPhone, add Wildstack to your Home Screen first (Share → Add to Home Screen), then turn notifications on from there.'
        : "This browser can't show notifications.", 'info');
    }
    const info = await loadPushInfo();
    if (!info.key) return toast('Notifications are not available on this server yet.');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      renderPush();
      return toast(perm === 'denied' ? "Notifications are blocked. Allow them for Wildstack in your phone or browser settings." : 'Notifications not turned on.', 'info');
    }
    try {
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(info.key) });
      const r = await api('/api/push/subscribe', { subscription: sub.toJSON() });
      store.set('ws-push-asked', '1');
      setProfile(r.profile);
      toast("🔔 Notifications are on. We'll only buzz you when you're away from the game.", 'info');
    } catch (e) { toast(e.message || "Couldn't turn on notifications."); }
    renderPush();
  }
  async function disablePush() {
    const sub = await currentSub();
    try {
      if (sub) {
        const r = await api('/api/push/unsubscribe', { endpoint: sub.endpoint });
        await sub.unsubscribe();
        setProfile(r.profile);
      }
      toast('Notifications are off on this device.', 'info');
    } catch (e) { toast(e.message); }
    renderPush();
  }
  async function renderPush() {
    const status = $('pushStatus');
    if (!status) return;
    const info = await loadPushInfo();
    const sub = profile ? await currentSub() : null;
    const on = !!(sub && Notification.permission === 'granted');
    $('pushOnBtn').classList.toggle('hidden', on);
    $('pushOffBtn').classList.toggle('hidden', !on);
    $('pushTestBtn').classList.toggle('hidden', !on);
    if (!pushSupported()) {
      status.textContent = isIos() && !isStandalone()
        ? 'On iPhone and iPad, notifications work once Wildstack is on your Home Screen: tap Share → Add to Home Screen, open it from there, then turn them on here.'
        : "This browser can't show notifications.";
      $('pushOnBtn').classList.add('hidden');
    } else if (Notification.permission === 'denied') {
      status.textContent = 'Notifications are blocked for Wildstack. Allow them in your phone or browser settings, then come back here.';
    } else if (!info.key) {
      status.textContent = 'Notifications are not available on this server yet.';
      $('pushOnBtn').classList.add('hidden');
    } else {
      status.textContent = on
        ? "On for this device. You'll only get them while Wildstack isn't on your screen."
        : "Get a notification on this device when it's your turn, or a friend invites you.";
    }
    // Which kinds (saved on your account, for all your devices).
    const box = $('pushKinds');
    box.innerHTML = '';
    if (!on || !info.kinds || !profile) return;
    const prefs = profile.pushPrefs || {};
    for (const k of info.kinds) {
      const lab = el('label', 'check-row');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = prefs[k.id] === undefined ? k.default : !!prefs[k.id];
      cb.onchange = async () => {
        try { setProfile((await api('/api/profile', { pushPrefs: { [k.id]: cb.checked } })).profile); } catch (e) { cb.checked = !cb.checked; toast(e.message); }
      };
      lab.append(cb, el('span', null, k.label));
      box.appendChild(lab);
    }
  }
  async function renderPushPrompt() {
    const show = profile && pushSupported() && Notification.permission === 'default' && !store.get('ws-push-asked') &&
      !me.code && (profile.stats?.gamesPlayed || 0) >= 1 && (await loadPushInfo()).key;
    $('pushPrompt').classList.toggle('hidden', !show);
  }
  $('pushOnBtn').onclick = enablePush;
  $('pushOffBtn').onclick = disablePush;
  $('pushTestBtn').onclick = async () => {
    try {
      const r = await api('/api/push/test', {});
      toast(r.sent ? 'Test sent. It should arrive in a moment.' : "Couldn't send a test to this device. Try turning notifications off and on again.", 'info');
    } catch (e) { toast(e.message); }
  };
  $('pushPromptOn').onclick = () => { $('pushPrompt').classList.add('hidden'); enablePush(); };
  $('pushPromptNo').onclick = () => { store.set('ws-push-asked', '1'); $('pushPrompt').classList.add('hidden'); };
  // Tapping a notification while the app is open: go where it points.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (!e.data || e.data.type !== 'openUrl') return;
      const u = new URL(e.data.url, location.origin);
      if (u.origin !== location.origin) return;
      const code = (u.pathname.match(/^\/join\/([A-Za-z0-9]{4,8})/) || [])[1];
      if (code && me.code === code.toUpperCase()) return; // already there
      location.href = u.href;
    });
  }

  // ---------- coming back to the app ----------
  // Phones pause the page in the background and the connection often dies quietly. When the app is
  // visible again: at a table, reconnect straight away (if we were away a while); at home, check for a game to resume.
  let hiddenAt = 0;
  let pongTimer = null;
  document.addEventListener('visibilitychange', () => {
    // Tell the server, so notifications only go out while the game isn't on screen.
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'visibility', hidden: document.hidden }));
    if (document.hidden) { hiddenAt = Date.now(); return; }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    if (me.code) {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        clearTimeout(reconnectTimer);
        connect(() => rejoin(me.code));
      } else if (away > 20_000) {
        // The connection may have died quietly: if the server doesn't answer quickly, reconnect and rejoin.
        const sock = ws;
        clearTimeout(pongTimer);
        pongTimer = setTimeout(() => { if (ws === sock) { sock.onclose = null; sock.close(); connect(() => rejoin(me.code)); } }, 4000);
        sendMsg({ type: 'ping' });
      }
    } else checkResume();
  });
  window.addEventListener('pageshow', (e) => { if (e.persisted && !me.code) checkResume(); });

  // ---------- boot: handle /join/CODE links and refreshes ----------
  const m = location.pathname.match(/^\/join\/([A-Za-z0-9]{4,8})/);
  const linkCode = m ? m[1].toUpperCase() : null;
  if (linkCode) {
    if (store.get('ws-token-' + linkCode)) {
      // We already have a seat here (page refresh) — reclaim it.
      me.code = linkCode;
      connect(() => rejoin(linkCode));
    } else {
      $('codeInput').value = linkCode;
      connect();
      if ($('nameInput').value.trim()) $('joinBtn').click();
      else toast(`Enter your name and press Join to enter game ${linkCode}.`, 'info');
    }
  } else {
    connect();
    checkResume();
    // From a notification: watch a friend's game, or open friend requests.
    const params = new URLSearchParams(location.search);
    const watchCode = (params.get('watch') || '').toUpperCase();
    if (/^[A-Z0-9]{4,8}$/.test(watchCode)) watchGame(watchCode);
    if (params.get('friends')) {
      let tries = 0;
      const t = setInterval(() => { if (profile || ++tries > 25) { clearInterval(t); if (profile) openFriends(params.get('friends') === 'requests' ? 'requests' : 'friends'); } }, 200);
    }
    if (params.has('watch') || params.has('friends')) history.replaceState(null, '', '/');
    // App shortcuts (long-press the app icon): /?start=solo or /?start=tutorial
    const startAction = new URLSearchParams(location.search).get('start');
    if (startAction === 'tutorial') $('tutorialBtn').click();
    else if (startAction === 'solo') {
      if ($('nameInput').value.trim()) $('soloBtn').click();
      else document.querySelector('.solo').scrollIntoView({ behavior: 'smooth' });
    }
  }
})();
