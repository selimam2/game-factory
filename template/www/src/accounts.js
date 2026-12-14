/*
 * Accounts: claims (entitlements) that an account owns across your games.
 *
 *   account (temp | registered) 1 ── n claims   {gameId, sku}
 *   account                     1 ── n devices  (phones)
 *
 * Every phone silently gets a temp account on first launch. register() turns
 * that same account into a registered one (claims kept). login() on another
 * phone moves that phone onto the registered account and merges its temp
 * claims. Claims are only ever written by the server after verifying a store
 * receipt.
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
  var ENABLED = !!base;
  var K_TOKEN = 'acct.token', K_ME = 'acct.me';

  function load(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  var token = load(K_TOKEN);
  var me = load(K_ME); // cached {account, devices, claims}; lets entitlements work offline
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

  /** Creates a temp account + device on first run. */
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
      if (e.status === 401) { // device was unlinked or account deleted: start fresh as a temp account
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
    onChange: function (cb) { listeners.push(cb); },
    refresh: refresh,

    /** Does the current account own `sku` for this game (or `gameId`)? Uses the cache when offline. */
    hasClaim: function (sku, gameId) {
      gameId = gameId || CFG.gameId;
      return !!(me && me.claims && me.claims.some(function (c) { return c.gameId === gameId && c.sku === sku; }));
    },
    /**
     * Leaderboards. Keeps this account's best score on `board` (e.g. 'daily:2026-12-20' or 'endless').
     * Resolves {board, name, score, rank, total}; the server gives each player a generated nickname.
     */
    submitScore: function (board, score) {
      if (!ENABLED) return Promise.reject(new Error('accounts backend not configured'));
      return ensureDevice().then(function () {
        return call('POST', '/scores', { gameId: CFG.gameId, board: board, score: score });
      }).then(function (r) {
        if (me && me.account && r && r.name && me.account.name !== r.name) { me.account.name = r.name; save(K_ME, me); }
        return r;
      });
    },
    /** Top scores of `board` plus the caller's standing: {board, total, top: [{rank, name, score, me}], me: {rank, name, score} | null}. */
    leaderboard: function (board) {
      if (!ENABLED) return Promise.reject(new Error('accounts backend not configured'));
      return ensureDevice().then(function () {
        return call('GET', '/scores/' + encodeURIComponent(CFG.gameId) + '/' + encodeURIComponent(board));
      });
    },
    /** Send a store receipt; the server verifies it and grants the claim. Resolves with `me`. */
    submitClaim: function (sku, store, receipt) {
      return ensureDevice().then(function () {
        return call('POST', '/claims', { gameId: CFG.gameId, sku: sku, store: store, receipt: receipt });
      }).then(setMe);
    },
    register: function (email, password) {
      return ensureDevice().then(function () { return call('POST', '/account/register', { email: email, password: password }); }).then(setMe);
    },
    login: function (email, password) {
      return ensureDevice().then(function () { return call('POST', '/account/login', { email: email, password: password }); }).then(setMe);
    },
    logout: function () { return call('POST', '/account/logout').then(setMe); },
    unlinkDevice: function (deviceId) { return call('DELETE', '/devices/' + encodeURIComponent(deviceId)).then(setMe); },
    /** Required by Apple for apps that let users create accounts. */
    deleteAccount: function () {
      return call('DELETE', '/account').then(function () { token = null; save(K_TOKEN, null); setMe(null); return refresh(); });
    },

    /** Adds an "Account" button that opens the account sheet (register / log in / devices / purchases). */
    mountAccountButton: function (container) {
      if (!ENABLED) return null;
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'acct-btn'; b.setAttribute('data-account', '');
      function render() { b.textContent = api.isRegistered() ? 'Account: ' + me.account.email : 'Save progress & purchases'; }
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
          e.code === 'bad_credentials' ? 'Wrong email or password.' : e.message;
      });
    }
    function render() {
      var a = me && me.account;
      var claims = (me && me.claims) || [];
      var claimHtml = claims.length ? claims.map(function (c) { return '<div class="row"><span>' + esc(c.gameId) + '</span><span>' + esc(c.sku) + '</span></div>'; }).join('') : '<p class="sub">No purchases yet.</p>';
      if (a && a.kind === 'registered') {
        var devs = (me.devices || []).map(function (d) {
          return '<div class="row"><span>' + esc(d.name || d.platform) + (d.current ? ' <b>(this phone)</b>' : '') + '</span>' +
            (d.current ? '' : '<button data-unlink="' + esc(d.id) + '">Remove</button>') + '</div>';
        }).join('');
        card.innerHTML = '<h3>' + esc(a.email) + '</h3><p class="sub">Purchases are shared by every phone signed in to this account.</p>' +
          '<h4>Purchases</h4>' + claimHtml + '<h4>Phones</h4>' + devs +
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
      card.innerHTML = '<div class="tabs"><button data-m="register" class="' + (mode === 'register' ? 'primary' : '') + '">Create account</button>' +
        '<button data-m="login" class="' + (mode === 'login' ? 'primary' : '') + '">Log in</button></div>' +
        '<p class="sub" style="margin-top:12px">' + (mode === 'register' ? 'Keep your purchases if you lose or change your phone, and use them on all your phones.' : 'Log in to get your purchases on this phone.') + '</p>' +
        '<input type="email" placeholder="Email" autocomplete="email" data-email><input type="password" placeholder="Password (8+ characters)" autocomplete="' + (mode === 'register' ? 'new-password' : 'current-password') + '" data-pw>' +
        '<div class="err"></div><button class="primary" data-go>' + (mode === 'register' ? 'Create account' : 'Log in') + '</button>' +
        '<h4>Purchases on this phone</h4>' + claimHtml + '<button data-close>Not now</button>' +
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
        if (!/^\S+@\S+\.\S+$/.test(em)) { err2.textContent = 'Enter a valid email.'; return; }
        if (pw.length < 8) { err2.textContent = 'Password must be at least 8 characters.'; return; }
        busy(mode === 'register' ? api.register(em, pw) : api.login(em, pw), err2);
      };
    }
    render();
  }

  window.Accounts = api;
})();
