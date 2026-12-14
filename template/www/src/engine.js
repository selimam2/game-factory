/*
 * Tiny mobile game engine: full-screen HiDPI canvas, game loop with dt,
 * unified touch/mouse input (tap, hold, drag, swipe), scenes, sfx, storage.
 * Shared infrastructure: extend it if needed, keep the public API stable.
 */
(function () {
  'use strict';
  var canvas = document.getElementById('game');
  var ctx = canvas.getContext('2d');
  var W = 0, H = 0, DPR = 1;

  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, 3);
    W = window.innerWidth; H = window.innerHeight;
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    if (scene && scene.resize) scene.resize(W, H);
  }

  // ---------------------------------------------------------------- input
  var input = {
    down: false, x: 0, y: 0, startX: 0, startY: 0, startT: 0,
    _taps: [], _swipes: [],
    /** Returns and clears taps since last frame: [{x,y}] */
    taps: function () { var t = this._taps; this._taps = []; return t; },
    /** Returns and clears swipes since last frame: [{dir:'left'|'right'|'up'|'down', dx, dy}] */
    swipes: function () { var s = this._swipes; this._swipes = []; return s; },
    keys: {},
  };
  function pos(e) { var r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  canvas.addEventListener('pointerdown', function (e) {
    var p = pos(e); input.down = true; input.x = input.startX = p.x; input.y = input.startY = p.y; input.startT = performance.now();
    audio.unlock();
  });
  window.addEventListener('pointermove', function (e) { if (!input.down) return; var p = pos(e); input.x = p.x; input.y = p.y; });
  window.addEventListener('pointerup', function (e) {
    if (!input.down) return;
    input.down = false;
    var p = pos(e), dx = p.x - input.startX, dy = p.y - input.startY, dt = performance.now() - input.startT;
    var dist = Math.hypot(dx, dy);
    if (dist > 30 && dt < 600) {
      var dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
      input._swipes.push({ dir: dir, dx: dx, dy: dy });
    } else if (dist <= 30) {
      input._taps.push({ x: p.x, y: p.y });
    }
  });
  window.addEventListener('pointercancel', function () { input.down = false; });
  // Keyboard is for desktop preview/testing only; the real game is touch-first.
  window.addEventListener('keydown', function (e) {
    input.keys[e.key] = true;
    var map = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
    if (map[e.key]) input._swipes.push({ dir: map[e.key], dx: 0, dy: 0 });
    if (e.key === ' ' || e.key === 'Enter') input._taps.push({ x: W / 2, y: H / 2 });
  });
  window.addEventListener('keyup', function (e) { input.keys[e.key] = false; });
  canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });

  // ---------------------------------------------------------------- audio
  var audio = {
    ctx: null, muted: false,
    unlock: function () {
      if (this.ctx) { if (this.ctx.state === 'suspended') this.ctx.resume(); return; }
      var AC = window.AudioContext || window.webkitAudioContext; if (AC) this.ctx = new AC();
    },
    /** Synth blip: beep(freq, durationSec, type, volume) */
    beep: function (f, d, type, vol) {
      if (this.muted || !this.ctx) return;
      var c = this.ctx, o = c.createOscillator(), g = c.createGain();
      o.type = type || 'square'; o.frequency.value = f || 440;
      g.gain.setValueAtTime(vol || 0.08, c.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + (d || 0.1));
      o.connect(g); g.connect(c.destination); o.start(); o.stop(c.currentTime + (d || 0.1));
    },
  };

  function vibrate(ms) { try { navigator.vibrate && navigator.vibrate(ms || 15); } catch (e) {} }

  var storage = {
    get: function (k, d) { try { var v = localStorage.getItem('g.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem('g.' + k, JSON.stringify(v)); } catch (e) {} },
  };

  // ---------------------------------------------------------------- loop
  var scene = null, last = 0, paused = false;
  function setScene(s) {
    if (scene && scene.exit) scene.exit();
    scene = s; input._taps = []; input._swipes = [];
    if (scene.enter) scene.enter();
    if (scene.resize) scene.resize(W, H);
  }
  // Game time is decoupled from the frame rate: scenes always advance in fixed steps of STEP
  // seconds, however long a frame took (60/90/120 Hz, dropped frames), so gameplay is identical on
  // every phone and a run can be replayed exactly from its inputs. Never use frame time in gameplay.
  var STEP = 1 / 120, MAX_STEPS = 15, acc = 0; // at most 1/8 s of catch-up per frame
  function frame(t) {
    var raw = last ? t - last : 0; last = t;
    if (!(raw > 0)) raw = 0;
    if (!paused && scene) {
      acc += Math.min(raw, 250) / 1000;
      var n = 0;
      while (acc >= STEP && n < MAX_STEPS) { if (scene.update) scene.update(STEP); acc -= STEP; n++; }
      if (n === MAX_STEPS) acc = 0; // far behind (a hitch): drop the backlog instead of spiralling
      if (scene.draw) scene.draw(ctx, W, H);
    } else acc = 0;
    requestAnimationFrame(frame);
  }
  document.addEventListener('visibilitychange', function () { paused = document.hidden; acc = 0; if (scene && scene.pause && paused) scene.pause(); });

  window.addEventListener('resize', resize);
  resize();
  requestAnimationFrame(frame);

  window.Engine = {
    canvas: canvas, ctx: ctx, input: input, audio: audio, storage: storage, vibrate: vibrate,
    setScene: setScene,
    /** Fixed simulation step (s): every scene.update(dt) gets exactly this. */
    STEP: STEP,
    get scene() { return scene; },
    get W() { return W; }, get H() { return H; },
    /** Safe-area-aware bottom inset in px (banner + home indicator) */
    bottomInset: function () {
      var v = getComputedStyle(document.documentElement).getPropertyValue('--mz-banner-h');
      return parseFloat(v) || 0;
    },
  };
})();
