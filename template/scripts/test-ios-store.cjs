// Exercise the actual iOS adapter with a simulated native boundary, never StoreKit.
// Purchase modes run the plugin's store.js against a fake PurchasePlugin. Restore modes also load
// the real accounts.js against a fake accounts server that follows the claims contract.
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');

const PURCHASE = ['available', 'missing', 'restricted', 'retry'];
const RESTORE = ['restore-local', 'restore-backend', 'restore-none', 'restore-unlisted', 'restore-guest',
  'restore-registered', 'restore-timeout', 'restore-restricted', 'purchase-backend',
  'reconcile-launch', 'reconcile-retry', 'reconcile-refused', 'multi-game'];
const mode = process.argv[2];
if (!mode) {
  for (const name of [...PURCHASE, ...RESTORE]) {
    execFileSync(process.execPath, [__filename, name], {stdio:'inherit', timeout:20000});
  }
  console.log('StoreKit 2 adapter simulations passed (purchase + restore)');
  process.exit(0);
}
const sku = 'remove_ads';
setTimeout(()=>process.exit(2), 15000);

// Fake PurchasePlugin. Mirrors PurchasePlugin.swift: init() and restore() report every current
// entitlement as a "transactionUpdated" event (state Restored, isFinished for finished ones) before
// resolving; restore() runs AppStore.sync() first.
function storeKit(o) {
  const listeners = {};
  const emit = (name, data) => (listeners[name] || []).forEach((f) => f(data));
  const entitlement = (id) => ({state:'PaymentTransactionStateRestored', transactionIdentifier:id, productId:sku,
    quantity:1, isFinished:true, transactionDate:String(Date.now()), jwsRepresentation:jws(id)});
  const plugin = {
    loads: 0, restores: 0, listeners,
    addListener(name, fn) { (listeners[name] = listeners[name] || []).push(fn); return Promise.resolve({remove() {}}); },
    init: async () => { for (const id of o.launch || []) emit('transactionUpdated', entitlement(id)); return {}; },
    getStorefront: async () => ({countryCode:'CAN'}),
    canMakePayments: async () => ({canMakePayments:o.canPay !== false}),
    loadReceipts: async () => ({receipt:null}),
    refreshReceipts: async () => ({receipt:null}),
    finish: async ({transactionId}) => emit('transactionUpdated', {state:'PaymentTransactionStateFinished', transactionIdentifier:transactionId, productId:sku}),
    async load({productIds}) {
      plugin.loads++;
      if (o.listed === false) return {validProducts:[], invalidProductIds:productIds};
      return {validProducts:[{id:sku, title:'Remove Ads', description:'Once', price:'$0.99', priceMicros:990000, currency:'CAD'}], invalidProductIds:[]};
    },
    async purchase({productId}) {
      if (o.purchase) return o.purchase(productId, emit);
      plugin.purchased = productId;
    },
    restore() {
      plugin.restores++;
      if (o.hang) return new Promise(() => {}); // AppStore.sync() never answers
      for (const id of o.owned || []) emit('transactionUpdated', entitlement(id));
      emit('restoreCompleted', {});
      return Promise.resolve();
    },
  };
  return plugin;
}
function jws(id) {
  return 'h.' + Buffer.from(JSON.stringify({transactionId:id, originalTransactionId:id, productId:sku})).toString('base64url') + '.s';
}

// Fake accounts server: devices get guest (temp) accounts; POST /claims verifies numeric ids
// (a stand-in for Apple), moves a claim off a guest owner, and refuses one owned by a registered account.
function accountsServer(seed = {}) {
  const kinds = {old:seed.ownerKind || 'temp'}, tokens = {}, claims = {...(seed.claims || {})}, games = {};
  let n = 0;
  const server = {claims, games, posts:[], offline:false, kinds};
  const me = (acct) => ({account:{id:acct, kind:kinds[acct], email:null}, devices:[],
    claims:Object.keys(claims).filter((t) => claims[t] === acct).map((t) => ({gameId:games[t] || 'g', sku, store:'app_store'}))});
  const reply = (status, body) => ({ok:status < 300, status, text:async () => JSON.stringify(body)});
  server.fetch = async (url, opts = {}) => {
    if (server.offline) throw new TypeError('Network request failed');
    const path = url.replace('https://acct.test/v1', ''), body = opts.body ? JSON.parse(opts.body) : {};
    if (opts.method === 'POST' && path === '/devices') {
      const acct = 'acc' + (++n), token = 'tok' + n;
      kinds[acct] = 'temp'; tokens[token] = acct;
      return reply(200, {deviceToken:token, me:me(acct)});
    }
    const acct = tokens[String((opts.headers || {}).Authorization || '').slice(7)];
    if (!acct) return reply(401, {error:'unknown device', code:'unauthorized'});
    if (path === '/me') return reply(200, me(acct));
    if (opts.method === 'POST' && path === '/claims') {
      const id = String(body.receipt && body.receipt.transactionId);
      server.posts.push(id);
      assert.equal(body.store, 'app_store'); assert.equal(body.sku, sku);
      if (!/^\d+$/.test(id)) return reply(400, {error:'transactionId required', code:'bad_request'});
      const owner = claims[id];
      if (owner && (games[id] || 'g') !== body.gameId) return reply(409, {error:'different game or product', code:'invalid_receipt'});
      if (owner && owner !== acct && kinds[owner] !== 'temp') return reply(409, {error:'purchase belongs to another account: log in to it', code:'claimed_elsewhere'});
      claims[id] = acct; games[id] = body.gameId;
      return reply(200, me(acct));
    }
    return reply(404, {error:'not found', code:'not_found'});
  };
  return server;
}

// Boots the game's scripts in a fresh context, like an app launch. `storage` survives restarts.
function launch({plugin, server, storage = new Map(), fast = false}) {
  const timers = fast ? (fn, ms, ...a) => setTimeout(fn, ms >= 1000 ? ms / 100 : ms, ...a) : setTimeout;
  const env = {
    console:{log(){}, info(){}, debug(){}, warn(){}, error:console.error}, setTimeout:timers, clearTimeout, setInterval, clearInterval,
    location:{search:'', protocol:'capacitor:', origin:'capacitor://localhost'}, navigator:{userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'},
    addEventListener(){}, atob,
    document:{addEventListener(){}, documentElement:{classList:{toggle(){}}, style:{setProperty(){}}}},
    localStorage:{getItem:(k) => storage.has(k) ? storage.get(k) : null, setItem:(k, v) => storage.set(k, String(v))},
    Capacitor:{isNativePlatform:()=>true, getPlatform:()=>'ios', Plugins:{PurchasePlugin:plugin}},
  };
  if (server) {
    env.fetch = server.fetch;
    env.ACCOUNTS_CONFIG = {apiBase:'auto', nativeApiBase:'https://acct.test/v1', gameId:'g'};
  }
  env.window = env;
  vm.createContext(env);
  const names = [...(server ? ['accounts'] : []), 'monetization.config', 'ios-capacitor-plugin', 'ios-store', 'monetization'];
  for (const name of names) {
    const path = 'www/src/' + name + '.js';
    vm.runInContext(fs.readFileSync(path, 'utf8'), env, {filename:path});
  }
  return env;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (m) => console.log('  ✓ ' + mode + ': ' + m);

async function restore() {
  const m = (env) => env.Monetization;
  const tapRestore = async (env) => {
    const started = Date.now();
    const owned = await m(env).restorePurchases();
    return {owned, text:m(env).restoreMessage(), ms:Date.now() - started};
  };
  if (mode === 'restore-local') { // owned + no backend
    const storage = new Map();
    const env = launch({plugin:storeKit({owned:['1001']}), storage});
    assert.equal(m(env).adsEnabled(), true);
    const r = await tapRestore(env);
    assert.deepEqual([r.owned, r.text, m(env).adsEnabled()], [true, 'Ads removed ✓', false]);
    ok('StoreKit entitlement restores without a backend');
    const again = launch({plugin:storeKit({launch:['1001']}), storage});
    assert.equal(m(again).adsEnabled(), false); ok('still ad-free after a restart');
    return;
  }
  if (mode === 'restore-backend' || mode === 'restore-unlisted') {
    // A new phone: StoreKit reports the purchase at launch, while the accounts server is unreachable,
    // so the launch-time claim fails. The tap comes within 60 s, when the plugin no longer re-runs
    // approved() for that transaction: restore must submit the claim itself.
    const server = accountsServer(), storage = new Map();
    server.offline = true;
    const plugin = storeKit({launch:['1001'], owned:['1001'], listed:mode !== 'restore-unlisted'});
    const env = launch({plugin, server, storage});
    await wait(1500);
    server.offline = false;
    const r = await tapRestore(env);
    assert.equal(r.owned, true, r.text); assert.equal(r.text, 'Ads removed ✓');
    assert.equal(env.Accounts.hasClaim(sku), true); assert.equal(m(env).adsEnabled(), false);
    assert.equal(Object.values(server.claims).length, 1);
    if (mode === 'restore-unlisted') assert.ok(plugin.loads >= 1, 'product listing was attempted and failed');
    ok(mode === 'restore-unlisted' ? 'restores even though the product is not listed' : 'claims the owned transaction and removes ads');
    // Restart offline under an Apple ID that owns nothing: StoreKit's flag is dropped at launch,
    // and the cached claim alone keeps ads off.
    server.offline = true;
    const offline = launch({plugin:storeKit({}), server, storage});
    assert.equal(m(offline).adsEnabled(), false); await wait(1500);
    assert.equal(storage.get('mz.removeAds'), '0', 'Apple flag re-checked at launch');
    assert.equal(m(offline).adsEnabled(), false); ok('ads stay off after an offline restart (cached claim)');
    return;
  }
  if (mode === 'restore-none') {
    const server = accountsServer();
    const env = launch({plugin:storeKit({owned:[]}), server});
    const r = await tapRestore(env);
    assert.deepEqual([r.owned, r.text, m(env).adsEnabled()], [false, 'No purchase found', true]);
    assert.equal(server.posts.length, 0); ok('nothing owned: "No purchase found", ads stay');
    return;
  }
  if (mode === 'restore-guest' || mode === 'restore-registered') {
    // Reinstall: the purchase is claimed by the phone's previous guest account (or a registered one).
    const server = accountsServer({claims:{'1001':'old'}, ownerKind:mode === 'restore-guest' ? 'temp' : 'registered'});
    const env = launch({plugin:storeKit({owned:['1001']}), server});
    await wait(800);
    const r = await tapRestore(env);
    if (mode === 'restore-guest') {
      assert.deepEqual([r.owned, r.text, m(env).adsEnabled()], [true, 'Ads removed ✓', false]);
      assert.equal(server.claims['1001'], env.Accounts.account().id); assert.equal(env.Accounts.hasClaim(sku), true);
      ok('a claim held by the old guest account moves to this phone');
    } else {
      assert.equal(r.text, 'Bought on another account · log in');
      assert.equal(server.claims['1001'], 'old'); assert.equal(env.Accounts.hasClaim(sku), false);
      // Source of truth is Apple ∪ claims: Apple says this Apple ID owns it, so ads are off here.
      assert.equal(r.owned, true); assert.equal(m(env).adsEnabled(), false);
      ok('registered owner keeps the claim; the player is told to log in (ads off via Apple)');
    }
    const ids = new Set(server.posts);
    assert.ok(server.posts.length <= ids.size + 1, 'claims are deduplicated: ' + server.posts.join(','));
    return;
  }
  if (mode === 'restore-timeout') {
    const server = accountsServer();
    const env = launch({plugin:storeKit({hang:true}), server, fast:true});
    const r = await tapRestore(env);
    assert.deepEqual([r.owned, r.text, m(env).adsEnabled()], [false, 'Couldn\'t reach the store · retry', true]);
    assert.ok(r.ms < 5000, 'bounded wait'); ok('store timeout: settles with a retry message');
    return;
  }
  if (mode === 'restore-restricted') {
    const env = launch({plugin:storeKit({owned:[], canPay:false}), server:accountsServer()});
    const r = await tapRestore(env);
    assert.deepEqual([r.owned, r.text], [false, 'Purchases restricted']); ok('restricted purchases are reported');
    return;
  }
  if (mode === 'reconcile-launch') {
    // Reinstall, no tap: StoreKit reports the purchase at launch and it propagates to the new
    // guest account on its own (moved off the old guest).
    const server = accountsServer({claims:{'1001':'old'}});
    const env = launch({plugin:storeKit({launch:['1001']}), server});
    await wait(2500);
    assert.equal(env.Accounts.hasClaim(sku), true); assert.equal(server.claims['1001'], env.Accounts.account().id);
    assert.equal(m(env).adsEnabled(), false); ok('launch entitlement reaches the account without a tap');
    return;
  }
  if (mode === 'reconcile-retry') {
    // Offline at launch: Apple alone removes ads. Once an account refresh succeeds, the union is
    // recomputed and the claim is pushed, then everything goes quiet (fixed point, no loop).
    const server = accountsServer();
    server.offline = true;
    const env = launch({plugin:storeKit({launch:['1001']}), server});
    await wait(1500);
    assert.equal(m(env).adsEnabled(), false); assert.equal(server.posts.length, 0);
    server.offline = false;
    await env.Accounts.refresh(); await wait(800);
    assert.equal(env.Accounts.hasClaim(sku), true); ok('claim pushed after the account comes online');
    const posts = server.posts.length;
    await env.Accounts.refresh(); await wait(800);
    assert.equal(server.posts.length, posts); ok('settled: further account changes post nothing');
    return;
  }
  if (mode === 'reconcile-refused') {
    const server = accountsServer({claims:{'1001':'old'}, ownerKind:'registered'});
    const env = launch({plugin:storeKit({launch:['1001'], owned:['1001']}), server});
    await wait(2500);
    const posts = server.posts.length;
    assert.ok(posts >= 1); assert.equal(m(env).adsEnabled(), false);
    await env.Accounts.refresh(); await env.Accounts.refresh(); await wait(800);
    assert.equal(server.posts.length, posts); ok('a refused transaction is not retried on every change');
    const r = await tapRestore(env);
    assert.equal(server.posts.length, posts + 1); assert.equal(r.text, 'Bought on another account · log in');
    ok('a tap retries it once');
    return;
  }
  if (mode === 'multi-game') {
    // The account owns Remove Ads in another game only: this game keeps its ads.
    const server = accountsServer();
    const env = launch({plugin:storeKit({owned:[]}), server});
    await wait(800);
    const acct = env.Accounts.account().id;
    server.claims['9009'] = acct; server.games['9009'] = 'other-game';
    await env.Accounts.refresh();
    assert.equal(env.Accounts.hasClaim(sku, 'other-game'), true); assert.equal(env.Accounts.hasClaim(sku), false);
    assert.equal(m(env).adsEnabled(), true);
    let r = await tapRestore(env);
    assert.deepEqual([r.owned, r.text], [false, 'No purchase found']); ok('another game\'s claim does not remove this game\'s ads');
    // A transaction already claimed for another game can't be claimed here.
    const env2 = launch({plugin:storeKit({owned:['9009']}), server});
    await wait(800);
    r = await tapRestore(env2);
    assert.equal(env2.Accounts.hasClaim(sku), false); assert.equal(server.games['9009'], 'other-game');
    assert.equal(r.text, 'Ads removed ✓', 'Apple still owns it on this phone, so ads are off (Apple ∪ claims)');
    ok('a transaction claimed for another game stays there');
    return;
  }
  if (mode === 'purchase-backend') {
    // SK2 validator bodies carry the product id as transaction.id: the claim must use the JWS transaction.
    const server = accountsServer();
    const plugin = storeKit({purchase:(productId, emit) => {
      emit('transactionUpdated', {state:'PaymentTransactionStatePurchased', transactionIdentifier:'2002', productId, quantity:1,
        transactionDate:String(Date.now()), jwsRepresentation:jws('2002')});
    }});
    const env = launch({plugin, server});
    const bought = await m(env).purchaseRemoveAds();
    assert.equal(bought, true); assert.deepEqual(server.posts.filter((p) => p === sku), []);
    assert.equal(server.claims['2002'], env.Accounts.account().id); assert.equal(m(env).adsEnabled(), false);
    ok('purchase claims the StoreKit transaction id, not the product id');
  }
}

if (RESTORE.includes(mode)) {
  restore().then(() => process.exit(0), (e) => { console.error(mode, e); process.exit(1); });
} else {
  let loads = 0;
  const plugin = {
    addListener() {},
    init: async () => ({}),
    getStorefront: async () => ({countryCode:'CAN'}),
    canMakePayments: async () => ({canMakePayments:mode !== 'restricted'}),
    loadReceipts: async () => ({receipt:null}),
    async load({productIds}) {
      loads++;
      assert.equal(productIds.join(','), sku);
      if (mode === 'missing' || (mode === 'retry' && loads === 1))
        return {validProducts:[], invalidProductIds:productIds};
      const product = {id:sku, title:'Remove Ads', description:'Once', price:'$0.99', priceMicros:990000, currency:'CAD'};
      return {validProducts:[product], invalidProductIds:[]};
    },
    async purchase({productId}) {
      const expected = (mode === 'available' && loads === 1) || (mode === 'retry' && loads === 2);
      process.exit(expected && productId === sku ? 0 : 1);
    }
  };
  const env = launch({plugin});
  env.Monetization.purchaseRemoveAds().then(ok=>{
    const expected = (mode === 'missing' && loads === 2) || (mode === 'restricted' && loads === 1);
    process.exit(!ok && expected && env.Monetization.adsEnabled() ? 0 : 1);
  });
}
