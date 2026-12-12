/*
 * PLACEHOLDER GAME ("Tap Dodge"). The factory's builder agent replaces the
 * gameplay in this file. Keep these contracts (see CLAUDE.md):
 *  - window.__factory.getState() returns a JSON-able snapshot
 *  - Menu + Game Over screens contain Monetization.mountStoreButtons(...)
 *  - Monetization.onGameOver() is called once per game over
 *  - Menu has Monetization.mountAccountButton(...) (register / log in)
 */
(function () {
  'use strict';
  var E = Engine, ui = document.getElementById('ui');
  var best = E.storage.get('best', 0);
  var state = { scene: 'menu', score: 0, best: best, lives: 1, playerX: 0 };

  function overlay(html) {
    ui.innerHTML = '<div class="panel">' + html + '</div>';
    return ui.querySelector('.panel');
  }
  function clearUI() { ui.innerHTML = ''; }

  // ------------------------------------------------------------ menu
  var Menu = {
    enter: function () {
      state.scene = 'menu';
      var p = overlay('<h1>Tap Dodge</h1><p>Tap left or right to dodge.</p><button class="big" data-play>Play</button>');
      p.querySelector('[data-play]').onclick = function () { E.setScene(Play); };
      Monetization.mountStoreButtons(p);
      Monetization.mountAccountButton(p.querySelector('.mz-store'));
      Monetization.showBanner();
    },
    draw: function (c, W, H) { c.fillStyle = '#14141f'; c.fillRect(0, 0, W, H); },
  };

  // ------------------------------------------------------------ play
  var blocks, t, px, speed;
  var Play = {
    enter: function () {
      state.scene = 'play'; state.score = 0; clearUI(); Monetization.hideBanner();
      blocks = []; t = 0; speed = 220; px = E.W / 2;
    },
    update: function (dt) {
      var W = E.W, H = E.H;
      E.input.taps().forEach(function (tp) { px += tp.x < W / 2 ? -W / 4 : W / 4; });
      E.input.swipes().forEach(function (s) { if (s.dir === 'left') px -= W / 4; if (s.dir === 'right') px += W / 4; });
      px = Math.max(30, Math.min(W - 30, px));
      t += dt; speed += dt * 8;
      if (t > 0.6) { t = 0; blocks.push({ x: Math.random() * (W - 60) + 30, y: -30 }); }
      var py = H - 120;
      for (var i = blocks.length - 1; i >= 0; i--) {
        var b = blocks[i]; b.y += speed * dt;
        if (Math.abs(b.x - px) < 44 && Math.abs(b.y - py) < 40) { return gameOver(); }
        if (b.y > H + 40) { blocks.splice(i, 1); state.score++; E.audio.beep(660, 0.05); }
      }
      state.playerX = Math.round(px);
    },
    draw: function (c, W, H) {
      c.fillStyle = '#14141f'; c.fillRect(0, 0, W, H);
      c.fillStyle = '#ff4d6d'; blocks.forEach(function (b) { c.fillRect(b.x - 22, b.y - 22, 44, 44); });
      c.fillStyle = '#4dd2ff'; c.beginPath(); c.arc(px, H - 120, 22, 0, Math.PI * 2); c.fill();
      c.fillStyle = '#fff'; c.font = '700 32px system-ui'; c.textAlign = 'center';
      c.fillText(state.score, W / 2, 70);
    },
  };

  function gameOver() {
    E.audio.beep(120, 0.3, 'sawtooth'); E.vibrate(40);
    if (state.score > best) { best = state.score; E.storage.set('best', best); }
    state.best = best;
    E.setScene(Over);
  }

  // ------------------------------------------------------------ game over
  var Over = {
    enter: function () {
      state.scene = 'gameover';
      Monetization.onGameOver().then(function () {
        if (state.scene !== 'gameover') return;
        var p = overlay('<h2>Game Over</h2><p class="score">' + state.score + '</p><p>Best: ' + best + '</p>' +
          '<button class="big" data-retry>Play Again</button><button data-menu>Menu</button>');
        p.querySelector('[data-retry]').onclick = function () { E.setScene(Play); };
        p.querySelector('[data-menu]').onclick = function () { E.setScene(Menu); };
        Monetization.mountStoreButtons(p);
        Monetization.showBanner();
      });
    },
    draw: function (c, W, H) { c.fillStyle = '#14141f'; c.fillRect(0, 0, W, H); },
  };

  window.__factory = {
    getState: function () { return JSON.parse(JSON.stringify(state)); },
  };
  E.setScene(Menu);
})();
