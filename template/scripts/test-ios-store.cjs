// Exercise the actual iOS adapter with a simulated native boundary, never StoreKit.
// The plugin's store.js runs against a fake PurchasePlugin. Remove Ads ownership comes from the
// store account only: an accounts backend may be configured (leaderboards) but is never consulted.
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');

const PURCHASE = ['available', 'missing', 'restricted', 'retry'];
const RESTORE = ['restore-owned', 'restore-none', 'restore-unlisted', 'restore-timeout', 'restore-restricted',
  'restart-refund', 'purchase-sk2', 'accounts-ignored', 'purchase-cancel', 'purchase-error', 'sandbox-ads', 'production-ads'];
const mode = process.argv[2];
if (!mode) {
  for (const name of [...PURCHASE, ...RESTORE]) {
    execFileSync(process.execPath, [__filename, name], {stdio:'inherit', timeout:20000});
  }
  console.log('StoreKit 2 adapter simulations passed (purchase + restore)');
  process.exit(0);
}
const sku = (require('fs').readFileSync(require('path').join(__dirname,'..','www','src','monetization.config.js'),'utf8')
  .match(/removeAdsProductId:\s*'([^']+)'/)||[])[1] || 'remove_ads';
setTimeout(()=>process.exit(2), 15000);

// Fake PurchasePlugin. Mirrors PurchasePlugin.swift: init() and restore() report every current
// entitlement as a "transactionUpdated" event (state Restored, isFinished for finished ones) before
// resolving; restore() runs AppStore.sync() first.
function storeKit(o) {
  const listeners = {};
  const emit = (name, data) => (listeners[name] || []).forEach((f) => f(data));
  const entitlement = (id) => ({state:'PaymentTransactionStateRestored', transactionIdentifier:id, productId:sku,
    quantity:1, isFinished:true, transactionDate:String(Date.now())});
  const plugin = {
    loads: 0, restores: 0,
    addListener(name, fn) { (listeners[name] = listeners[name] || []).push(fn); return Promise.resolve({remove() {}}); },
    init: async () => { for (const id of o.launch || []) emit('transactionUpdated', entitlement(id)); return {}; },
    getStorefront: async () => ({countryCode:'CAN'}),
    canMakePayments: async () => ({canMakePayments:o.canPay !== false}),
    loadReceipts: async () => ({receipt:null}),
    refreshReceipts: async () => ({receipt:o.env ? {bundleIdentifier:'b', appVersion:'1', environment:o.env} : null}),
    finish: async ({transactionId}) => emit('transactionUpdated', {state:'PaymentTransactionStateFinished', transactionIdentifier:transactionId, productId:sku}),
    async load({productIds}) {
      plugin.loads++;
      if (o.listed === false) return {validProducts:[], invalidProductIds:productIds};
      return {validProducts:[{id:sku, title:'Remove Ads', description:'Once', price:'$0.99', priceMicros:990000, currency:'CAD'}], invalidProductIds:[]};
    },
    async purchase({productId}) {
      // Mirrors PurchasePlugin.swift: cancel emits Failed (6777006) and resolves; a StoreKit error rejects.
      if (o.buy === 'cancel') { emit('transactionUpdated', {state:'PaymentTransactionStateFailed', errorCode:6777006, errorText:'Payment cancelled', productId, transactionIdentifier:''}); return; }
      if (o.buy === 'error') throw new Error('Purchase failed: Unable to Complete Request');
      emit('transactionUpdated', {state:'PaymentTransactionStatePurchased', transactionIdentifier:'2002', productId, quantity:1, transactionDate:String(Date.now())});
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

// Boots the game's scripts in a fresh context, like an app launch. `storage` survives restarts.
function launch({plugin, storage = new Map(), fast = false, fetch, admob}) {
  const timers = fast ? (fn, ms, ...a) => setTimeout(fn, ms >= 1000 ? ms / 100 : ms, ...a) : setTimeout;
  const env = {
    console:{log(){}, info(){}, debug(){}, warn(){}, error:console.error}, setTimeout:timers, clearTimeout, setInterval, clearInterval,
    location:{search:'', protocol:'capacitor:', origin:'capacitor://localhost'}, navigator:{userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'},
    addEventListener(){}, atob,
    document:{addEventListener(){}, documentElement:{classList:{toggle(){}}, style:{setProperty(){}}}},
    localStorage:{getItem:(k) => storage.has(k) ? storage.get(k) : null, setItem:(k, v) => storage.set(k, String(v))},
    Capacitor:{isNativePlatform:()=>true, getPlatform:()=>'ios', Plugins:{PurchasePlugin:plugin, ...(admob ? {AdMob:admob} : {})}},
  };
  if (fetch) {
    env.fetch = fetch;
    env.ACCOUNTS_CONFIG = {apiBase:'auto', nativeApiBase:'https://acct.test/v1', gameId:'g'};
  }
  env.window = env;
  vm.createContext(env);
  const names = [...(fetch ? ['accounts'] : []), 'monetization.config', 'ios-capacitor-plugin', 'ios-store', 'monetization'];
  for (const name of names) {
    const path = 'www/src/' + name + '.js';
    vm.runInContext(fs.readFileSync(path, 'utf8'), env, {filename:path});
  }
  return env;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (m) => console.log('  ✓ ' + mode + ': ' + m);
// The Remove Ads button's text after a failed purchase.
const purchaseIssue = (env) => env.Monetization.purchaseMessage();

async function restore() {
  const m = (env) => env.Monetization;
  const tapRestore = async (env) => {
    const started = Date.now();
    const owned = await m(env).restorePurchases();
    return {owned, text:m(env).restoreMessage(), ms:Date.now() - started};
  };
  if (mode === 'restore-owned' || mode === 'restore-unlisted') {
    // A new phone or a reinstall: nothing reported at launch, the purchase comes back with AppStore.sync().
    const plugin = storeKit({owned:['1001'], listed:mode !== 'restore-unlisted'});
    const env = launch({plugin});
    assert.equal(m(env).adsEnabled(), true);
    const r = await tapRestore(env);
    assert.deepEqual([r.owned, r.text, m(env).adsEnabled()], [true, 'Ads removed ✓', false]);
    if (mode === 'restore-unlisted') assert.ok(plugin.loads >= 1, 'product listing was attempted and failed');
    ok(mode === 'restore-unlisted' ? 'restores even though the product is not listed' : 'StoreKit entitlement restores, ads go away');
    return;
  }
  if (mode === 'restore-none') {
    const env = launch({plugin:storeKit({owned:[]})});
    const r = await tapRestore(env);
    assert.deepEqual([r.owned, r.text, m(env).adsEnabled()], [false, 'No purchase found', true]); ok('nothing owned: "No purchase found", ads stay');
    return;
  }
  if (mode === 'restore-timeout') {
    const env = launch({plugin:storeKit({hang:true}), fast:true});
    const r = await tapRestore(env);
    assert.deepEqual([r.owned, r.text, m(env).adsEnabled()], [false, 'Couldn\'t reach the store · retry', true]);
    assert.ok(r.ms < 5000, 'bounded wait'); ok('store timeout: settles with a retry message');
    return;
  }
  if (mode === 'restore-restricted') {
    const r = await tapRestore(launch({plugin:storeKit({owned:[], canPay:false})}));
    assert.deepEqual([r.owned, r.text], [false, 'Purchases restricted']); ok('restricted purchases are reported');
    return;
  }
  if (mode === 'restart-refund') {
    // StoreKit reports the entitlement at launch: ads are off without a tap, and stay off offline
    // (cached) until a launch where StoreKit no longer reports it (refunded).
    const storage = new Map();
    const env = launch({plugin:storeKit({launch:['1001']}), storage});
    await wait(1200);
    assert.equal(m(env).adsEnabled(), false); ok('launch entitlement removes ads without a tap');
    const again = launch({plugin:storeKit({launch:['1001']}), storage});
    assert.equal(m(again).adsEnabled(), false); ok('ad-free immediately on the next launch (cached)');
    const refunded = launch({plugin:storeKit({}), storage});
    assert.equal(m(refunded).adsEnabled(), false); await wait(1200);
    assert.equal(m(refunded).adsEnabled(), true); ok('a refund (no entitlement at launch) brings ads back');
    return;
  }
  if (mode === 'purchase-cancel' || mode === 'purchase-error') {
    const env = launch({plugin:storeKit({buy:mode.slice(9)})});
    const bought = await m(env).purchaseRemoveAds();
    assert.equal(bought, false); assert.equal(m(env).adsEnabled(), true);
    const text = mode === 'purchase-cancel' ? 'Purchase cancelled' : 'Unable to Complete Request · retry';
    assert.equal(purchaseIssue(env), text); ok('the button says what StoreKit answered: ' + text);
    return;
  }
  if (mode === 'sandbox-ads' || mode === 'production-ads') {
    // TestFlight / App Review (StoreKit sandbox) show Google's test units; App Store installs the live ones.
    const shown = [];
    const admob = {
      addListener: async () => ({remove() {}}),
      requestConsentInfo: async () => ({status:'NOT_REQUIRED', canRequestAds:true, isConsentFormAvailable:false}),
      trackingAuthorizationStatus: async () => ({status:'denied'}), requestTrackingAuthorization: async () => ({}),
      initialize: async (o) => { admob.testing = o.initializeForTesting; },
      showBanner: async (o) => { shown.push(o.adId); }, hideBanner: async () => {}, removeBanner: async () => {},
    };
    const env = launch({plugin:storeKit({env:mode === 'sandbox-ads' ? 'Sandbox' : 'Production'}), admob});
    m(env).showBanner();
    await wait(300);
    const live = env.MONETIZATION_CONFIG.admob.ios.banner;
    if (mode === 'sandbox-ads') { assert.deepEqual(shown, ['ca-app-pub-3940256099942544/2934735716']); assert.equal(admob.testing, true); ok('sandbox builds show Google test ads'); }
    else { assert.deepEqual(shown, [live]); assert.equal(admob.testing, false); ok('App Store installs show the live banner'); }
    return;
  }
  if (mode === 'purchase-sk2' || mode === 'accounts-ignored') {
    // accounts-ignored: a leaderboard backend is configured; purchases and restores never call it.
    const calls = [];
    const fetch = mode === 'accounts-ignored' ? async (url, opts = {}) => {
      calls.push((opts.method || 'GET') + ' ' + url.replace('https://acct.test/v1', ''));
      const body = url.endsWith('/devices') ? {deviceToken:'t', me:{account:{id:'a', kind:'temp', name:'guest_0badc0de'}, devices:[]}} : {account:{id:'a', kind:'temp', name:'guest_0badc0de'}, devices:[]};
      return {ok:true, status:200, text:async () => JSON.stringify(body)};
    } : null;
    const storage = new Map();
    const env = launch({plugin:storeKit({}), storage, fetch});
    const bought = await m(env).purchaseRemoveAds();
    assert.equal(bought, true); assert.equal(m(env).adsEnabled(), false); ok('a StoreKit 2 purchase removes ads');
    assert.equal(launch({plugin:storeKit({launch:['2002']}), storage, fetch}).Monetization.adsEnabled(), false); ok('and they stay off after a restart');
    if (fetch) {
      const r = await tapRestore(env);
      assert.equal(r.owned, true);
      assert.ok(!calls.some((c) => /claims/.test(c)), calls.join(', ')); assert.equal(env.Accounts.name(), 'guest_0badc0de');
      ok('the accounts backend is only used for identity, never for purchases');
    }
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
      // store.js loads once (twice on retry), then the purchase loads again before buying.
      const expected = (mode === 'available' && loads === 2) || (mode === 'retry' && loads === 3);
      process.exit(expected && productId === sku ? 0 : 1);
    }
  };
  const env = launch({plugin});
  env.Monetization.purchaseRemoveAds().then(ok=>{
    const expected = (mode === 'missing' && loads === 2) || (mode === 'restricted' && loads === 1);
    process.exit(!ok && expected && env.Monetization.adsEnabled() ? 0 : 1);
  });
}
