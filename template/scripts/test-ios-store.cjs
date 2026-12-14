// Exercise the actual iOS adapter with a simulated native boundary, never StoreKit.
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');

const mode = process.argv[2];
if (!mode) {
  for (const name of ['available', 'missing', 'restricted', 'retry']) {
    execFileSync(process.execPath, [__filename, name], {stdio:'inherit', timeout:12000});
  }
  console.log('StoreKit 2 adapter simulations passed');
  process.exit(0);
}
const sku = 'remove_ads';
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
const env = {
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  location:{search:''}, navigator:{userAgent:'iPhone'}, addEventListener(){},
  document:{addEventListener(){}, documentElement:{classList:{toggle(){}}, style:{setProperty(){}}}},
  localStorage:{getItem:()=>null, setItem(){}},
  Capacitor:{isNativePlatform:()=>true, getPlatform:()=>'ios', Plugins:{PurchasePlugin:plugin}}
};
env.window = env;
vm.createContext(env);
for (const name of ['monetization.config','ios-capacitor-plugin','ios-store','monetization']) {
  const path = 'www/src/'+name+'.js';
  vm.runInContext(fs.readFileSync(path,'utf8'), env, {filename:path});
}
setTimeout(()=>process.exit(2), 10000);
env.Monetization.purchaseRemoveAds().then(ok=>{
  const expected = (mode === 'missing' && loads === 2) || (mode === 'restricted' && loads === 1);
  process.exit(!ok && expected && env.Monetization.adsEnabled() ? 0 : 1);
});
