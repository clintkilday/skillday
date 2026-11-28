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

  function cardEl(value, extra = '') {
    if (value === null || value === undefined) return el('div', 'card empty ' + extra, '');
    const c = el('div', 'card ' + extra);
    if (value === WILD) {
      c.classList.add('wild');
      c.textContent = '★';
      c.dataset.v = 'W';
    } else {
      c.classList.add(value <= 4 ? 'v-low' : value <= 8 ? 'v-mid' : 'v-high');
      c.textContent = value;
      c.dataset.v = value;
    }
    return c;
  }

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

  // ---------- rendering ----------
  function render() {
    const { room, game } = state;
    $('roomInfo').classList.remove('hidden');
    $('roomCode').textContent = room.code;

    if (room.status === 'lobby' || !game) return renderLobby(room);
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
      list.appendChild(li);
    }
    const isHost = room.hostId === me.playerId;
    $('startBtn').classList.toggle('hidden', !isHost);
    $('startBtn').disabled = room.members.length < 2;
    $('startBtn').textContent = room.members.length < 2 ? 'Need at least 2 players' : `Start game (${room.members.length} players)`;
    $('waitHost').classList.toggle('hidden', isHost);
  }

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
    const mine = game.players.find((p) => p.id === me.playerId);
    if (!mine) {
      // We were removed (left on another tab, etc.)
      return goHome();
    }
    const myTurn = game.currentPlayerId === me.playerId && !game.winner;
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
      box.appendChild(name);
      const row = el('div', 'row gap');
      const stockWrap = el('div', 'pile-group');
      stockWrap.appendChild(el('div', 'label', `Stock ${p.stockCount}`));
      stockWrap.appendChild(cardEl(p.stockTop));
      row.appendChild(stockWrap);
      const dWrap = el('div', 'pile-group');
      dWrap.appendChild(el('div', 'label', `Hand ${p.handCount} · Discards`));
      const drow = el('div', 'row gap');
      p.discards.forEach((d) => drow.appendChild(discardPileEl(d, 10)));
      dWrap.appendChild(drow);
      row.appendChild(dWrap);
      box.appendChild(row);
      opps.appendChild(box);
    }

    // Draw pile
    $('drawPile').textContent = game.drawCount;

    // Build piles
    const bp = $('buildPiles');
    bp.innerHTML = '';
    game.build.forEach((pile, i) => {
      let c;
      if (pile.count === 0) {
        c = cardEl(null);
        c.textContent = 'start 1';
      } else {
        c = cardEl(pile.top);
        if (pile.top === WILD) {
          // show the effective value of the wild
          c.dataset.v = pile.count;
        }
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
    if (game.winner) {
      status.textContent = '';
    } else if (myTurn) {
      status.textContent = selected
        ? selected.type === 'hand'
          ? 'Place it on a glowing build pile, or on one of your discard piles to end your turn.'
          : 'Place it on a glowing build pile.'
        : 'Your turn — pick a card.';
    } else {
      status.textContent = `${cur.name}'s turn…`;
    }
    status.classList.toggle('mine', myTurn);

    // My stock
    $('myStockCount').textContent = `(${mine.stockCount} left)`;
    const ms = $('myStock');
    ms.innerHTML = '';
    const stockCard = cardEl(mine.stockTop);
    if (myTurn && mine.stockTop !== null) makeSelectable(stockCard, { type: 'stock', index: 0 });
    ms.appendChild(stockCard);

    // My discards
    const md = $('myDiscards');
    md.innerHTML = '';
    mine.discards.forEach((d, i) => {
      const pileEl = discardPileEl(d, 22);
      const topEl = pileEl.lastChild;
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
    game.hand.forEach((v, i) => {
      const c = cardEl(v);
      if (myTurn) makeSelectable(c, { type: 'hand', index: i });
      hand.appendChild(c);
    });
    $('passBtn').classList.toggle('hidden', !(myTurn && game.hand.length === 0));

    // Log
    const log = $('log');
    log.innerHTML = '';
    for (const line of game.log) log.appendChild(el('li', null, line));
    log.scrollTop = log.scrollHeight;

    // Winner overlay
    const over = $('winner');
    if (game.winner) {
      const w = game.players.find((p) => p.id === game.winner);
      $('winnerText').textContent = w && w.id === me.playerId ? '🎉 You win!' : `${w ? w.name : 'Someone'} wins!`;
      const isHost = room.hostId === me.playerId;
      $('againBtn').classList.toggle('hidden', !isHost);
      $('againWait').classList.toggle('hidden', isHost);
      over.classList.remove('hidden');
    } else {
      over.classList.add('hidden');
    }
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
  $('againBtn').onclick = () => sendMsg({ type: 'lobby' });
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
