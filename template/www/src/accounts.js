/*
 * Accounts: the player's identity on leaderboards.
 *
 *   account (guest | registered) 1 ── n devices (phones)
 *   account                      1 ── n scores
 *
 * Every phone silently gets a guest account on first launch, shown on boards as guest_<hex>.
 * Signing up (username + email + password) promotes that same account: its scores are renamed
 * to the username. Logging in on a phone moves it onto the registered account and merges the
 * guest's scores (on a daily board both played, the score achieved later is discarded).
 * Purchases are not part of accounts: they belong to the phone's App Store / Google Play account.
 *
 * Shared infrastructure: game code must not modify this file.
 */
(function () {
  'use strict';
  var CFG = window.ACCOUNTS_CONFIG || {};
  var cap = window.Capacitor;
  var IS_NATIVE = !!(cap && cap.isNativePlatform && cap.isNativePlatform());
  var base = CFG.apiBase;
  // 'auto': phones use the deployed backend (nativeApiBase); browser previews use the factory's dev backend,
  // so previews and tests never touch production; file:// pages have no backend.
  if (base === 'auto') base = IS_NATIVE ? (CFG.nativeApiBase || null) : location.protocol === 'file:' ? null : location.origin + '/acct/v1';
  // Automated browsers (Playwright, WebDriver) that stub a native platform must never reach the
  // production backend: no guest accounts or scores from test runs. Real phones never set this.
  if (IS_NATIVE && navigator.webdriver) base = null;
  var ENABLED = !!base;
  var K_TOKEN = 'acct.token', K_ME = 'acct.me';

  function load(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  var token = load(K_TOKEN);
  var me = load(K_ME); // cached {account, devices}
  var listeners = [];
  var online = false;

  function emit() { listeners.forEach(function (f) { try { f(me); } catch (e) { console.error(e); } }); }
  function setMe(m) { me = m; save(K_ME, m); emit(); return m; }

  function call(method, path, body) {
    var headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    return fetch(base + path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) {
        return r.text().then(function (t) {
          var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) {}
          if (!r.ok) { var err = new Error((j && j.error) || ('HTTP ' + r.status)); err.status = r.status; err.code = j && j.code; throw err; }
          online = true;
          return j;
        });
      });
  }

  function platform() { return IS_NATIVE ? cap.getPlatform() : 'web'; }
  function deviceName() {
    var ua = navigator.userAgent;
    var m = ua.match(/\(([^)]+)\)/);
    return (m ? m[1].split(';').slice(0, 2).join(';') : 'Device').slice(0, 60);
  }

  /** Creates a guest account + device on first run. */
  var connecting;
  function ensureDevice() {
    if (token) return Promise.resolve();
    if (connecting) return connecting;
    return connecting = call('POST', '/devices', { platform: platform(), name: deviceName() }).then(function (r) {
      token = r.deviceToken; save(K_TOKEN, token); setMe(r.me);
    }).finally(function () { connecting = null; });
  }
  function refresh() {
    return ensureDevice().then(function () { return call('GET', '/me'); }).then(setMe).catch(function (e) {
      if (e.status === 401) { // device was unlinked or account deleted: start fresh as a guest
        token = null; save(K_TOKEN, null); setMe(null);
        return ensureDevice().then(function () { return me; });
      }
      console.warn('[accounts] offline, using cache:', e.message);
      return me;
    });
  }

  var ready = ENABLED ? refresh() : Promise.resolve(null);

  var api = {
    enabled: ENABLED,
    gameId: CFG.gameId,
    ready: ready,
    isOnline: function () { return online; },
    me: function () { return me; },
    account: function () { return me && me.account; },
    isRegistered: function () { return !!(me && me.account && me.account.kind === 'registered'); },
    /** The name this player shows on leaderboards: the username, or guest_<hex> for guests. */
    name: function () { return (me && me.account && (me.account.username || me.account.name)) || null; },
    onChange: function (cb) { listeners.push(cb); },
    refresh: refresh,

    /**
     * Leaderboards. Keeps this account's best score on `board` (e.g. 'daily:2026-12-20' or 'endless');
     * daily boards keep the first score. `achievedAt` (ms since epoch, optional) is when the score was
     * set, for scores sent later from an offline queue. `replay` (optional, JSON) is the game's record of
     * the run, kept with a daily score so it can be re-simulated. Resolves {board, name, score, rank, total}.
     */
    submitScore: function (board, score, achievedAt, replay) {
      if (!ENABLED) return Promise.reject(new Error('accounts backend not configured'));
      return ensureDevice().then(function () {
        var body = { gameId: CFG.gameId, board: board, score: score };
        if (typeof achievedAt === 'number' && isFinite(achievedAt)) body.achievedAt = achievedAt;
        if (replay && typeof replay === 'object') body.replay = replay;
        return call('POST', '/scores', body);
      }).then(function (r) {
        if (me && me.account && r && r.name && me.account.name !== r.name) { me.account.name = r.name; save(K_ME, me); }
        return r;
      });
    },
    /**
     * Top scores of `board` plus the caller's standing: {board, total, top: [{rank, name, score, me}] (top 20),
     * me: {rank, name, score} | null, around: [{rank, name, score, me}]}. `around` is the caller's
     * neighbourhood (two players above, the caller and ties, two below), for players outside the top.
     */
    leaderboard: function (board) {
      if (!ENABLED) return Promise.reject(new Error('accounts backend not configured'));
      return ensureDevice().then(function () {
        return call('GET', '/scores/' + encodeURIComponent(CFG.gameId) + '/' + encodeURIComponent(board));
      });
    },
    /** Sign up: promotes this phone's guest account to `username` (3-16 letters, digits or _). */
    register: function (o) {
      return ensureDevice().then(function () { return call('POST', '/account/register', { username: o.username, email: o.email, password: o.password }); }).then(setMe);
    },
    /** Log in with an email or a username. The guest's scores join the account. */
    login: function (login, password) {
      return ensureDevice().then(function () { return call('POST', '/account/login', { login: login, password: password }); }).then(setMe);
    },
    logout: function () { return call('POST', '/account/logout').then(setMe); },
    unlinkDevice: function (deviceId) { return call('DELETE', '/devices/' + encodeURIComponent(deviceId)).then(setMe); },
    /** Required by Apple for apps that let users create accounts. */
    deleteAccount: function () {
      return call('DELETE', '/account').then(function () { token = null; save(K_TOKEN, null); setMe(null); return refresh(); });
    },

    /** Adds an account button that opens the account sheet (sign up / log in / phones). */
    mountAccountButton: function (container) {
      if (!ENABLED) return null;
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'acct-btn'; b.setAttribute('data-account', '');
      function render() { b.textContent = api.isRegistered() ? 'Account: ' + api.name() : 'Sign in'; }
      api.onChange(render); render();
      b.onclick = function (e) { e.stopPropagation(); openSheet(); };
      container.appendChild(b);
      return b;
    },
  };

  // ---------------------------------------------------------------- account sheet UI
  var cssDone = false;
  function css() {
    if (cssDone) return; cssDone = true;
    var s = document.createElement('style');
    s.textContent =
      '.acct-sheet{position:fixed;inset:0;z-index:9600;background:rgba(0,0,0,.6);display:flex;align-items:flex-end;justify-content:center;font:15px system-ui;color:#111}' +
      '.acct-card{background:#fff;width:min(440px,100vw);max-height:90vh;overflow:auto;border-radius:18px 18px 0 0;padding:20px 20px calc(20px + env(safe-area-inset-bottom))}' +
      '.acct-card h3{margin:0 0 4px;font-size:19px}.acct-card .sub{color:#666;font-size:13px;margin:0 0 14px}' +
      '.acct-card input{display:block;width:100%;padding:12px;margin:8px 0;border:1px solid #ccc;border-radius:10px;font:16px system-ui}' +
      '.acct-card button{display:block;width:100%;padding:12px;margin-top:8px;border:0;border-radius:10px;font:600 15px system-ui;background:#eee;color:#111}' +
      '.acct-card button.primary{background:#0a84ff;color:#fff}.acct-card button.danger{background:none;color:#d00;font-weight:500}' +
      '.acct-card .row{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #eee;font-size:14px}' +
      '.acct-card .row button{width:auto;margin:0;padding:6px 10px;font-size:13px}' +
      '.acct-card .err{color:#d00;font-size:13px;min-height:18px}.acct-card .tabs{display:flex;gap:8px}.acct-card .tabs button{flex:1}';
    document.head.appendChild(s);
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function openSheet() {
    css();
    var o = document.createElement('div'); o.className = 'acct-sheet';
    var card = document.createElement('div'); card.className = 'acct-card';
    o.appendChild(card); document.body.appendChild(o);
    o.addEventListener('click', function (e) { if (e.target === o) o.remove(); });
    var mode = 'register';

    function busy(p, errEl) {
      errEl.textContent = '';
      return p.then(render).catch(function (e) {
        errEl.textContent = e.code === 'email_taken' ? 'That email already has an account: log in instead.' :
          e.code === 'username_taken' ? 'That username is taken.' :
          e.code === 'bad_credentials' ? 'Wrong login or password.' : e.message;
      });
    }
    function render() {
      var a = me && me.account;
      if (a && a.kind === 'registered') {
        var devs = (me.devices || []).map(function (d) {
          return '<div class="row"><span>' + esc(d.name || d.platform) + (d.current ? ' <b>(this phone)</b>' : '') + '</span>' +
            (d.current ? '' : '<button data-unlink="' + esc(d.id) + '">Remove</button>') + '</div>';
        }).join('');
        card.innerHTML = '<h3>' + esc(api.name()) + '</h3><p class="sub">' + esc(a.email || '') + ' · your scores show under this name.</p>' +
          '<h4>Phones</h4>' + devs +
          '<div class="err"></div><button data-logout>Log out of this phone</button><button data-close class="primary">Done</button>' +
          '<button class="danger" data-delete>Delete account</button>';
        var err = card.querySelector('.err');
        card.querySelector('[data-close]').onclick = function () { o.remove(); };
        card.querySelector('[data-logout]').onclick = function () { busy(api.logout(), err); };
        card.querySelector('[data-delete]').onclick = function () {
          if (card.querySelector('[data-delete]').textContent !== 'Tap again to permanently delete') {
            card.querySelector('[data-delete]').textContent = 'Tap again to permanently delete'; return;
          }
          busy(api.deleteAccount(), err);
        };
        card.querySelectorAll('[data-unlink]').forEach(function (b) { b.onclick = function () { busy(api.unlinkDevice(b.getAttribute('data-unlink')), err); }; });
        return;
      }
      var reg = mode === 'register';
      card.innerHTML = '<div class="tabs"><button data-m="register" class="' + (reg ? 'primary' : '') + '">Create account</button>' +
        '<button data-m="login" class="' + (!reg ? 'primary' : '') + '">Log in</button></div>' +
        '<p class="sub" style="margin-top:12px">' + (a ? 'You show on leaderboards as <b>' + esc(api.name()) + '</b>. ' : '') +
        (reg ? 'Pick a username to put your name on the boards and keep your scores on every phone.' : 'Log in to play under your username on this phone.') + '</p>' +
        (reg ? '<input type="text" placeholder="Username (3-16 letters, digits, _)" autocomplete="username" autocapitalize="off" maxlength="16" data-user>' : '') +
        '<input type="' + (reg ? 'email' : 'text') + '" placeholder="' + (reg ? 'Email' : 'Email or username') + '" autocomplete="' + (reg ? 'email' : 'username') + '" autocapitalize="off" data-email>' +
        '<input type="password" placeholder="Password (8+ characters)" autocomplete="' + (reg ? 'new-password' : 'current-password') + '" data-pw>' +
        '<div class="err"></div><button class="primary" data-go>' + (reg ? 'Create account' : 'Log in') + '</button>' +
        '<p class="sub" style="margin-top:12px">Purchases belong to your App Store or Google Play account: use Restore Purchases.</p>' +
        '<button data-close>Not now</button>' +
        (a ? '<button class="danger" data-delete-guest>Delete guest account</button>' : '');
      var err2 = card.querySelector('.err');
      var guestDelete = card.querySelector('[data-delete-guest]');
      if (guestDelete) guestDelete.onclick = function () {
        if (!guestDelete.dataset.confirm) {
          guestDelete.dataset.confirm = '1'; guestDelete.textContent = 'Tap again to delete guest account'; return;
        }
        busy(api.deleteAccount(), err2);
      };
      card.querySelectorAll('[data-m]').forEach(function (b) { b.onclick = function () { mode = b.getAttribute('data-m'); render(); }; });
      card.querySelector('[data-close]').onclick = function () { o.remove(); };
      card.querySelector('[data-go]').onclick = function () {
        var em = card.querySelector('[data-email]').value.trim(), pw = card.querySelector('[data-pw]').value;
        if (reg) {
          var un = card.querySelector('[data-user]').value.trim();
          if (!/^[A-Za-z0-9_]{3,16}$/.test(un)) { err2.textContent = 'Username: 3-16 letters, digits or _.'; return; }
          if (!/^\S+@\S+\.\S+$/.test(em)) { err2.textContent = 'Enter a valid email.'; return; }
          if (pw.length < 8) { err2.textContent = 'Password must be at least 8 characters.'; return; }
          busy(api.register({ username: un, email: em, password: pw }), err2);
        } else {
          if (!em) { err2.textContent = 'Enter your email or username.'; return; }
          busy(api.login(em, pw), err2);
        }
      };
    }
    render();
  }

  window.Accounts = api;
})();
