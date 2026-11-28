'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const WILD = 'W';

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
    sendMsg({ type: 'join', code, name: playerName(), token: store.get('ws-token-' + code) });
  }

  function onMessage(msg) {
    switch (msg.type) {
      case 'joined':
        me = { playerId: msg.playerId, code: msg.code };
        store.set('ws-token-' + msg.code, msg.token);
        store.set('ws-last-room', msg.code);
        $('toast').classList.add('hidden');
        history.replaceState(null, '', '/join/' + msg.code);
        break;
      case 'state':
        state = msg;
        render();
        break;
      case 'error':
        toast(msg.error);
        // Couldn't rejoin a room we thought we were in (server restarted, room expired): go home.
        if (!me.playerId && me.code) goHome();
        break;
      case 'left':
        goHome();
        break;
    }
  }

  function goHome() {
    if (me.code) store.del('ws-token-' + me.code);
    store.del('ws-last-room');
    me = { playerId: null, code: null };
    state = null;
    prev = null;
    selected = null;
    history.replaceState(null, '', '/');
    $('roomInfo').classList.add('hidden');
    showScreen('home');
  }

  // ---------- UI helpers ----------
  function playerName() {
    return $('nameInput').value.trim() || store.get('ws-name') || 'Player';
  }

  function showScreen(name) {
    for (const s of ['home', 'lobby', 'table']) $(s).classList.toggle('hidden', s !== name);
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

  /**
   * Build a card element.
   * value: 1-12, 'W', or null (empty slot). opts.as: number a wild stands for (on build piles).
   */
  function cardEl(value, extra = '', opts = {}) {
    if (value === null || value === undefined) return el('div', 'card empty ' + extra, '');
    const c = el('div', 'card ' + extra);
    c.appendChild(el('span', 'frame'));
    if (value === WILD) {
      c.classList.add('wild');
      const idx = opts.as ? String(opts.as) : '★';
      c.appendChild(cornerEl(idx, opts.as ? '★' : ''));
      c.appendChild(el('span', 'pip', '★'));
      c.appendChild(el('span', 'wild-label', opts.as ? `AS ${opts.as}` : 'WILD'));
      c.appendChild(cornerEl(idx, opts.as ? '★' : '', true));
      c.setAttribute('aria-label', opts.as ? `Wild card, counting as ${opts.as}` : 'Wild card');
    } else {
      const g = group(value);
      c.classList.add('v-' + g);
      c.appendChild(el('span', 'emblem', EMBLEM[g]));
      c.appendChild(cornerEl(value, EMBLEM[g]));
      c.appendChild(el('span', 'pip', String(value)));
      c.appendChild(cornerEl(value, EMBLEM[g], true));
      c.setAttribute('aria-label', `Card ${value}`);
    }
    return c;
  }

  function cornerEl(text, sym, bottom) {
    const k = el('span', 'corner ' + (bottom ? 'br' : 'tl'));
    k.appendChild(el('b', null, String(text)));
    if (sym) k.appendChild(el('i', null, sym));
    return k;
  }

  function backEl(extra = '') {
    const c = el('div', 'card back ' + extra);
    c.appendChild(el('span', 'frame'));
    c.appendChild(el('span', 'back-mark', 'W'));
    c.setAttribute('aria-label', 'Face-down card');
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

  function discardPileEl(cards, offset) {
    const wrap = el('div', 'discard');
    if (cards.length === 0) {
      wrap.appendChild(cardEl(null));
      return wrap;
    }
    // show up to the last 5 cards fanned downward; only the top is playable
    const shown = cards.slice(-5);
    shown.forEach((v, i) => {
      const c = cardEl(v);
      c.style.top = i * offset + 'px';
      wrap.appendChild(c);
    });
    return wrap;
  }

  // ---------- animation bookkeeping ----------
  // Remember what was on the table last render so new cards can animate in.
  let prev = null;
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
    { id: 'classic', name: 'Classic' },
    { id: 'neon', name: 'Neon' },
    { id: 'vintage', name: 'Vintage' },
    { id: 'pastel', name: 'Pastel' },
  ];
  const TABLES = [
    { id: 'emerald', name: 'Emerald felt' },
    { id: 'walnut', name: 'Walnut' },
    { id: 'midnight', name: 'Midnight' },
    { id: 'crimson', name: 'Crimson felt' },
    { id: 'ocean', name: 'Ocean' },
  ];

  function applyStyle(deck, table) {
    if (deck) document.body.dataset.deck = deck;
    if (table) document.body.dataset.table = table;
    store.set('ws-deck', document.body.dataset.deck);
    store.set('ws-table', document.body.dataset.table);
    renderSettings();
  }

  function renderSettings() {
    const dc = $('deckChoices');
    dc.innerHTML = '';
    for (const d of DECKS) {
      const b = el('button', 'choice' + (document.body.dataset.deck === d.id ? ' active' : ''));
      const pv = el('div', 'preview');
      pv.dataset.deck = d.id;
      pv.append(backEl(), cardEl(7), cardEl(WILD));
      b.append(pv, el('div', null, d.name));
      b.onclick = () => applyStyle(d.id, null);
      dc.appendChild(b);
    }
    const tc = $('tableChoices');
    tc.innerHTML = '';
    for (const t of TABLES) {
      const b = el('button', 'choice' + (document.body.dataset.table === t.id ? ' active' : ''));
      const sw = el('div', 'swatch');
      sw.dataset.table = t.id;
      b.append(sw, el('div', null, t.name));
      b.onclick = () => applyStyle(null, t.id);
      tc.appendChild(b);
    }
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
    $('roomCode').textContent = room.code;
    const mem = room.members.find((m) => m.id === me.playerId);
    if (mem) $('myName').textContent = mem.name;

    if (room.status === 'lobby' || !game) {
      prev = null;
      return renderLobby(room);
    }
    showScreen('table');
    renderGame(room, game);
  }

  function renderLobby(room) {
    showScreen('lobby');
    $('lobbyCode').textContent = room.code;
    const list = $('memberList');
    list.innerHTML = '';
    for (const m of room.members) {
      const li = el('li');
      const name = el('span', null, m.name + (m.id === me.playerId ? ' (you)' : ''));
      if (m.id === room.hostId) name.appendChild(el('span', 'tag', 'host'));
      if (!m.connected) name.appendChild(el('span', 'tag off', 'offline'));
      li.appendChild(name);
      if (m.id === me.playerId) {
        const edit = el('button', 'edit', 'Change name');
        edit.onclick = openRename;
        li.appendChild(edit);
      }
      list.appendChild(li);
    }
    const isHost = room.hostId === me.playerId;
    const problem = settingsProblem(room.settings, Math.max(2, room.members.length));
    renderSetup(room, isHost, problem);
    $('startBtn').classList.toggle('hidden', !isHost);
    $('startBtn').disabled = room.members.length < 2 || !!problem;
    $('startBtn').textContent = room.members.length < 2
      ? 'Need at least 2 players'
      : problem ? 'Fix the game setup to start' : `Start game (${room.members.length} players)`;
    $('waitHost').classList.toggle('hidden', isHost);
  }

  // ---------- game setup (host-editable rules) ----------
  const SETUP_INPUTS = { wilds: 'setWilds', copies: 'setCopies', handSize: 'setHand', stockSize: 'setStock', discardPiles: 'setDiscards' };
  const PRESETS = {
    standard: { wilds: 18, copies: 12, handSize: 5, stockSize: 0, discardPiles: 4 },
    quick: { wilds: 18, copies: 12, handSize: 5, stockSize: 10, discardPiles: 4 },
    long: { wilds: 24, copies: 16, handSize: 5, stockSize: 40, discardPiles: 4 },
    chaos: { wilds: 48, copies: 12, handSize: 7, stockSize: 0, discardPiles: 4 },
  };

  // Mirrors the server's check so the host sees problems before pressing Start.
  function settingsProblem(st, players) {
    const stock = st.stockSize || (players <= 4 ? 30 : 20);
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
    $('setPlayOn').disabled = !isHost;
    const players = room.members.length;
    const stock = st.stockSize || (Math.max(2, players) <= 4 ? 30 : 20);
    const total = 12 * st.copies + st.wilds;
    const sum = $('deckSummary');
    sum.classList.toggle('bad', !!problem);
    sum.textContent = problem ||
      `Deck: ${total} cards (${12 * st.copies} numbered + ${st.wilds} wild). ` +
      `Each player gets a ${stock}-card stockpile${st.stockSize ? '' : ' (auto)'}, ` +
      `draws up to ${st.handSize} cards per turn, and has ${st.discardPiles} discard pile${st.discardPiles === 1 ? '' : 's'}. ` +
      (st.playOn
        ? 'After someone wins, the rest keep playing for 2nd, 3rd and so on.'
        : 'The game ends as soon as the first player wins.');
  }

  function sendSettings(patch) {
    sendMsg({ type: 'settings', settings: patch });
  }

  function openRename() {
    const mem = state && state.room.members.find((m) => m.id === me.playerId);
    $('renameInput').value = mem ? mem.name : playerName();
    $('renameDlg').classList.remove('hidden');
    $('renameInput').focus();
    $('renameInput').select();
  }
  function closeRename() { $('renameDlg').classList.add('hidden'); }

  function canPlay(card, pile) {
    if (card === undefined || card === null) return false;
    if (pile.count >= 12) return false;
    return card === WILD || card === pile.count + 1;
  }

  function selectedCard(game, mine) {
    if (!selected) return null;
    if (selected.type === 'hand') return game.hand[selected.index];
    if (selected.type === 'stock') return mine.stockTop;
    const d = mine.discards[selected.index];
    return d[d.length - 1];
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
    if (spectating) mine = { id: me.playerId, place: null, stockTop: null, stockCount: 0, discards: [] };
    const myPlace = mine.place;
    const myTurn = game.currentPlayerId === me.playerId && !game.over && !myPlace;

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

    // Opponents
    const opps = $('opponents');
    opps.innerHTML = '';
    for (const p of game.players) {
      if (p.id === me.playerId) continue;
      const member = room.members.find((m) => m.id === p.id);
      const box = el('div', 'opp' + (p.id === game.currentPlayerId ? ' active' : ''));
      const name = el('div', 'name', p.name);
      if (member && !member.connected) name.appendChild(el('span', 'tag off', 'offline'));
      if (p.place) {
        name.appendChild(el('span', 'tag place', `${MEDAL[p.place] || ''} ${ordinal(p.place)}`.trim()));
        box.classList.add('finished');
      }
      box.appendChild(name);
      const row = el('div', 'row gap');
      const stockWrap = el('div', 'pile-group');
      stockWrap.appendChild(el('div', 'label', 'Stock'));
      const oStock = cardEl(p.stockTop);
      setThickness(oStock, p.stockCount);
      if (p.stockCount) oStock.appendChild(badge(p.stockCount));
      stockWrap.appendChild(oStock);
      row.appendChild(stockWrap);
      const dWrap = el('div', 'pile-group');
      dWrap.appendChild(el('div', 'label', `Hand ${p.handCount} · Discards`));
      const drow = el('div', 'row gap');
      p.discards.forEach((d, di) => {
        const pe = discardPileEl(d, 10);
        if (prev && prev.discards[p.id] && d.length > prev.discards[p.id][di]) pe.lastChild.classList.add('pop');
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
    const dcard = game.drawCount ? backEl() : cardEl(null);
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
        c.textContent = 'start 1';
      } else {
        c = cardEl(pile.top, '', { as: pile.top === WILD ? pile.count : null });
        setThickness(c, pile.count);
        if (prev && pile.count > prev.build[i]) c.classList.add('pop');
      }
      const sub = el('div', 'sub', pile.count ? `next: ${pile.count + 1}` : '');
      c.appendChild(sub);
      if (selected && canPlay(selCard, pile)) {
        c.classList.add('target');
        c.onclick = () => move({ type: 'build', index: i });
      } else if (selected) {
        c.onclick = () => toast(`That needs a ${pile.count + 1}.`);
      }
      bp.appendChild(c);
    });

    // Status line
    const status = $('status');
    const cur = game.players.find((p) => p.id === game.currentPlayerId);
    if (game.over) {
      status.textContent = '';
    } else if (spectating) {
      status.textContent = `👀 Watching this round (${cur.name}'s turn). You'll be asked to join the next one.`;
    } else if (myPlace) {
      status.textContent = `${MEDAL[myPlace] || ''} You finished ${ordinal(myPlace)}! Watching ${cur.name}'s turn…`.trim();
    } else if (myTurn) {
      status.textContent = selected
        ? selected.type === 'hand'
          ? 'Place it on a glowing build pile, or on one of your discard piles to end your turn.'
          : 'Place it on a glowing build pile.'
        : 'Your turn — pick a card.';
    } else {
      status.textContent = `${cur.name}'s turn…`;
    }
    status.classList.toggle('mine', myTurn || !!myPlace);

    // My stock
    $('myStockCount').textContent = `(${mine.stockCount} left)`;
    const ms = $('myStock');
    ms.innerHTML = '';
    const stockCard = cardEl(mine.stockTop);
    setThickness(stockCard, mine.stockCount);
    if (myTurn && mine.stockTop !== null) makeSelectable(stockCard, { type: 'stock', index: 0 });
    ms.appendChild(stockCard);

    // My discards
    const md = $('myDiscards');
    md.innerHTML = '';
    mine.discards.forEach((d, i) => {
      const pileEl = discardPileEl(d, 22);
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
    game.hand.forEach((v, i) => {
      const c = cardEl(v);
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

    // Winner overlay
    const over = $('winner');
    if (game.over) {
      const w = game.places[0];
      $('winnerText').textContent = w && w.id === me.playerId ? '🎉 You win!' : `${w ? w.name : 'Someone'} wins!`;
      const list = $('standings');
      list.innerHTML = '';
      if (game.places.length > 1) {
        for (const x of game.places) {
          const li = el('li', x.id === me.playerId ? 'me' : '');
          li.append(el('span', 'medal', MEDAL[x.place] || ordinal(x.place)), el('span', null, x.name + (x.id === me.playerId ? ' (you)' : '')));
          list.appendChild(li);
        }
      }
      list.classList.toggle('hidden', game.places.length < 2);
      if (over.classList.contains('hidden')) $('toast').classList.add('hidden');
      renderRoundEnd(room);
      over.classList.remove('hidden');
    } else {
      over.classList.add('hidden');
    }
  }

  function renderRoundEnd(room) {
    const isHost = room.hostId === me.playerId;
    $('roundLabel').textContent = `Round ${room.round} complete`;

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
      list.appendChild(el('li', yes ? 'yes' : '', label));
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
  function ordinal(n) {
    const sfx = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return n + (sfx[(v - 20) % 10] || sfx[v] || sfx[0]);
  }

  function makeSelectable(cardNode, source) {
    cardNode.classList.add('clickable');
    if (selected && selected.type === source.type && selected.index === source.index) {
      cardNode.classList.add('selected');
    }
    cardNode.onclick = () => {
      const same = selected && selected.type === source.type && selected.index === source.index;
      selected = same ? null : source;
      render();
    };
  }

  function move(target) {
    if (!selected) return;
    sendMsg({ type: 'move', source: selected, target });
    selected = null;
  }

  // ---------- wire up controls ----------
  for (const [k, id] of Object.entries(SETUP_INPUTS)) {
    $(id).addEventListener('change', (e) => sendSettings({ [k]: e.target.value }));
    $(id).addEventListener('keydown', (e) => e.key === 'Enter' && e.target.blur());
  }
  $('setPlayOn').addEventListener('change', (e) => sendSettings({ playOn: e.target.checked }));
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
  applyStyle(store.get('ws-deck') || 'classic', store.get('ws-table') || 'emerald');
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
    sendMsg({ type: 'create', name: playerName() });
  };
  $('joinBtn').onclick = () => {
    if (!requireName()) return;
    const code = $('codeInput').value.trim().toUpperCase();
    if (!code) return toast('Enter an invite code.');
    sendMsg({ type: 'join', code, name: playerName(), token: store.get('ws-token-' + code) });
  };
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
    if (confirm('Leave this game?')) sendMsg({ type: 'leave' });
  };
  $('copyLink').onclick = async () => {
    const link = `${location.origin}/join/${me.code}`;
    try {
      await navigator.clipboard.writeText(link);
      toast('Invite link copied!', 'info');
    } catch {
      prompt('Copy this invite link:', link);
    }
  };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('renameDlg').classList.contains('hidden')) return closeRename();
    if (e.key === 'Escape' && !$('settings').classList.contains('hidden')) {
      $('settings').classList.add('hidden');
      return;
    }
    if (e.key === 'Escape' && selected) {
      selected = null;
      render();
    }
  });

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
  }
})();
