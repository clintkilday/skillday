'use strict';
// Sound effects and background music, all synthesised with the Web Audio API
// (no audio files to download or license). Exposes window.WSAudio.
(() => {
  let ctx = null;
  let master, sfxBus, musicBus, noiseBuf;
  let sfxOn = true;
  let musicTrack = null;
  let musicTimer = null;

  function ensure() {
    if (ctx) return ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = 0.8;
    master.connect(ctx.destination);
    sfxBus = ctx.createGain();
    sfxBus.gain.value = 0.9;
    sfxBus.connect(master);
    musicBus = ctx.createGain();
    musicBus.gain.value = 0.22;
    musicBus.connect(master);
    // one second of white noise, reused for card sounds and drums
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    return ctx;
  }

  // Browsers only allow audio after a user gesture; unlock on the first tap/click/key.
  function unlock() {
    if (!ensure()) return;
    if (ctx.state === 'suspended') ctx.resume();
  }
  ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => window.addEventListener(ev, unlock, { passive: true }));

  // ---------- building blocks ----------
  function env(gainNode, t, attack, decay, peak = 1) {
    gainNode.gain.setValueAtTime(0.0001, t);
    gainNode.gain.exponentialRampToValueAtTime(peak, t + attack);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  }

  function noise(t, { dur = 0.08, freq = 2000, q = 1, type = 'bandpass', vol = 0.5, bus = sfxBus } = {}) {
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    env(g, t, 0.003, dur, vol);
    src.connect(f).connect(g).connect(bus);
    src.start(t, Math.random() * 0.5, dur + 0.05);
  }

  function tone(t, freq, { dur = 0.2, type = 'sine', vol = 0.3, attack = 0.005, slideTo = null, bus = sfxBus } = {}) {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
    const g = ctx.createGain();
    env(g, t, attack, dur, vol);
    o.connect(g).connect(bus);
    o.start(t);
    o.stop(t + attack + dur + 0.05);
  }

  const midi = (n) => 440 * Math.pow(2, (n - 69) / 12);

  // ---------- sound effects ----------
  const SFX = {
    place(t) { // card slapped onto a pile
      noise(t, { dur: 0.06, freq: 2600, q: 0.8, vol: 0.55 });
      tone(t, 150, { dur: 0.09, vol: 0.35, slideTo: 70 });
    },
    discard(t) {
      noise(t, { dur: 0.07, freq: 1500, q: 0.7, vol: 0.4 });
      tone(t, 120, { dur: 0.08, vol: 0.2, slideTo: 60 });
    },
    deal(t) { // a card sliding into your hand
      noise(t, { dur: 0.05, freq: 4500, q: 1.5, type: 'highpass', vol: 0.25 });
    },
    shuffle(t) { // riffle: a burst of quick card flicks
      for (let i = 0; i < 22; i++) {
        const at = t + i * 0.035 + Math.random() * 0.012;
        noise(at, { dur: 0.03, freq: 2500 + Math.random() * 2500, q: 1.2, vol: 0.4 + Math.random() * 0.2 });
      }
      noise(t + 0.82, { dur: 0.08, freq: 1800, q: 0.8, vol: 0.4 }); // squared up
    },
    complete(t) { // a build pile reached 12
      [72, 76, 79, 84].forEach((n, i) => tone(t + i * 0.06, midi(n), { dur: 0.25, type: 'triangle', vol: 0.18 }));
    },
    turn(t) { // your turn
      tone(t, midi(76), { dur: 0.35, vol: 0.22 });
      tone(t + 0.12, midi(81), { dur: 0.45, vol: 0.22 });
    },
    chat(t) {
      tone(t, 520, { dur: 0.09, vol: 0.18, slideTo: 980 });
    },
    error(t) {
      tone(t, 190, { dur: 0.14, type: 'square', vol: 0.08 });
    },
    coin(t) { // bought something
      tone(t, midi(83), { dur: 0.08, type: 'square', vol: 0.1 });
      tone(t + 0.08, midi(88), { dur: 0.35, type: 'square', vol: 0.1 });
    },
    win(t) { // victory fanfare
      const lead = [[72, 0], [72, 0.15], [72, 0.3], [76, 0.45], [79, 0.75], [76, 1.05], [79, 1.2], [84, 1.5]];
      lead.forEach(([n, at], i) => tone(t + at, midi(n), { dur: i === lead.length - 1 ? 1.4 : 0.22, type: 'square', vol: 0.11 }));
      lead.forEach(([n, at], i) => tone(t + at, midi(n - 12), { dur: i === lead.length - 1 ? 1.4 : 0.22, type: 'triangle', vol: 0.16 }));
      // final chord with sparkle
      [60, 64, 67, 72].forEach((n) => tone(t + 1.5, midi(n), { dur: 1.6, type: 'triangle', vol: 0.1, attack: 0.02 }));
      for (let i = 0; i < 8; i++) tone(t + 1.6 + i * 0.07, midi(96 + (i % 4) * 2), { dur: 0.12, vol: 0.05 });
      [0, 0.45, 0.75, 1.5].forEach((at) => noise(t + at, { dur: 0.25, freq: 6000, q: 0.5, type: 'highpass', vol: 0.12 }));
    },
    nudge(t) { // "ding-dong" doorbell, louder than other effects so it gets noticed
      tone(t, midi(88), { dur: 0.45, type: 'triangle', vol: 0.4 });
      tone(t, midi(76), { dur: 0.45, type: 'sine', vol: 0.25 });
      tone(t + 0.42, midi(84), { dur: 0.7, type: 'triangle', vol: 0.38 });
      tone(t + 0.42, midi(72), { dur: 0.7, type: 'sine', vol: 0.25 });
    },
    lose(t) {
      [67, 64, 60].forEach((n, i) => tone(t + i * 0.22, midi(n), { dur: 0.35, type: 'triangle', vol: 0.15 }));
    },
  };

  function play(name) {
    if (!sfxOn || !SFX[name] || !ensure() || ctx.state !== 'running') return;
    SFX[name](ctx.currentTime + 0.01);
  }

  // ---------- music ----------
  // Each track: tempo, chord progression (one chord per bar, MIDI notes) and how each 16th step sounds.
  const TRACKS = {
    chill: {
      name: 'Chill', bpm: 78, swing: 0.1,
      chords: [[60, 64, 67, 71], [57, 60, 64, 67], [62, 65, 69, 72], [55, 59, 62, 65]],
      step(t, s, chord, len) {
        if (s === 0) chord.forEach((n) => tone(t, midi(n), { dur: len * 14, type: 'sine', vol: 0.12, attack: 0.08, bus: musicBus }));
        if (s === 0 || s === 10) tone(t, midi(chord[0] - 24), { dur: len * 5, type: 'triangle', vol: 0.3, bus: musicBus });
        if (s % 4 === 2) noise(t, { dur: 0.03, freq: 8000, type: 'highpass', vol: 0.05, bus: musicBus });
        if (s === 4 || s === 12) noise(t, { dur: 0.12, freq: 1200, q: 0.6, vol: 0.08, bus: musicBus });
        if ((s === 6 || s === 14) && Math.random() < 0.5) tone(t, midi(chord[1 + Math.floor(Math.random() * 3)] + 12), { dur: len * 3, vol: 0.06, bus: musicBus });
      },
    },
    arcade: {
      name: 'Arcade', bpm: 140, swing: 0,
      chords: [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]],
      step(t, s, chord, len) {
        const arp = chord[s % 3] + 12 + (s >= 8 ? 12 : 0);
        tone(t, midi(arp), { dur: len * 0.8, type: 'square', vol: 0.05, bus: musicBus });
        if (s % 4 === 0) tone(t, midi(chord[0] - 12), { dur: len * 1.8, type: 'triangle', vol: 0.25, bus: musicBus });
        if (s % 8 === 0) tone(t, 120, { dur: 0.1, vol: 0.25, slideTo: 50, bus: musicBus });
        if (s % 8 === 4) noise(t, { dur: 0.08, freq: 1800, vol: 0.12, bus: musicBus });
        if (s % 2 === 1) noise(t, { dur: 0.02, freq: 9000, type: 'highpass', vol: 0.04, bus: musicBus });
      },
    },
    jazz: {
      name: 'Jazz club', bpm: 112, swing: 0.33,
      chords: [[62, 65, 69, 72], [55, 59, 62, 65], [60, 64, 67, 71], [57, 61, 64, 67]],
      step(t, s, chord, len) {
        if (s % 4 === 0) { // walking bass, one note per beat
          const walk = [0, 4, 7, 9][s / 4];
          tone(t, midi(chord[0] - 24 + walk), { dur: len * 3.5, type: 'triangle', vol: 0.32, bus: musicBus });
        }
        if (s === 2 || s === 10) chord.slice(1).forEach((n) => tone(t, midi(n), { dur: len * 2, type: 'sine', vol: 0.07, bus: musicBus }));
        if (s % 4 === 0 || s % 4 === 3) noise(t, { dur: 0.15, freq: 7000, q: 3, vol: 0.05, bus: musicBus }); // ride
        if (s === 4 || s === 12) noise(t, { dur: 0.05, freq: 9000, type: 'highpass', vol: 0.04, bus: musicBus });
      },
    },
    zen: {
      name: 'Zen garden', bpm: 60, swing: 0,
      chords: [[62, 64, 67, 69, 72], [60, 62, 64, 67, 69]],
      step(t, s, chord, len) {
        if (s === 0) tone(t, midi(chord[0] - 24), { dur: len * 16, type: 'sine', vol: 0.35, attack: 0.5, bus: musicBus });
        if (s % 2 === 0 && Math.random() < 0.45) {
          const n = chord[Math.floor(Math.random() * chord.length)] + (Math.random() < 0.3 ? 12 : 0);
          tone(t, midi(n), { dur: 2.5, type: 'triangle', vol: 0.18, attack: 0.002, bus: musicBus });
          tone(t + 0.3, midi(n), { dur: 2, type: 'sine', vol: 0.06, bus: musicBus }); // echo
        }
      },
    },
  };

  function startMusic(id) {
    stopMusic();
    const track = TRACKS[id];
    if (!track || !ensure()) return;
    musicTrack = id;
    const len = 60 / track.bpm / 4; // a 16th note
    let step = 0;
    let bar = 0;
    let next = ctx.currentTime + 0.1;
    musicBus.gain.cancelScheduledValues(ctx.currentTime);
    musicBus.gain.setValueAtTime(0.0001, ctx.currentTime);
    musicBus.gain.exponentialRampToValueAtTime(0.22, ctx.currentTime + 1.5);
    // Lookahead scheduler: queue notes ~0.2s ahead so timing stays tight.
    musicTimer = setInterval(() => {
      if (ctx.state !== 'running') return;
      while (next < ctx.currentTime + 0.2) {
        const swing = step % 2 === 1 ? len * track.swing : 0;
        track.step(next + swing, step, track.chords[bar % track.chords.length], len);
        next += len;
        step = (step + 1) % 16;
        if (step === 0) bar++;
      }
    }, 50);
  }

  function stopMusic() {
    clearInterval(musicTimer);
    musicTimer = null;
    musicTrack = null;
    if (ctx) {
      musicBus.gain.cancelScheduledValues(ctx.currentTime);
      musicBus.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.2);
    }
  }

  // Duck the music under the victory fanfare.
  function duck(seconds) {
    if (!ctx || !musicTimer) return;
    const now = ctx.currentTime;
    musicBus.gain.cancelScheduledValues(now);
    musicBus.gain.setTargetAtTime(0.03, now, 0.1);
    musicBus.gain.setTargetAtTime(0.22, now + seconds, 0.5);
  }

  window.WSAudio = {
    play,
    duck,
    setSfx(on) { sfxOn = !!on; },
    get sfxOn() { return sfxOn; },
    startMusic,
    stopMusic,
    get musicTrack() { return musicTrack; },
    tracks: Object.fromEntries(Object.entries(TRACKS).map(([k, v]) => [k, v.name])),
  };
})();
