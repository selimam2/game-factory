import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createHash} from 'node:crypto';
import {inspect} from '../lib/store-pack.js';
import {eligible} from '../lib/sign-bundle.js';
const source=readFileSync('template/www/src/monetization.js','utf8');
const pause=()=>new Promise(resolve=>setImmediate(resolve));
async function simulate(os,mode){
  let owned=false,adCount=0,consent=false,storeError;
  const callbacks={};
  for(const k of ['productUpdated','approved','verified','finished','receiptUpdated'])callbacks[k]=fn=>{callbacks['on'+k]=fn;return callbacks};
  const AdMob={
    requestConsentInfo:async()=>({status:'REQUIRED',isConsentFormAvailable:true}),
    showConsentForm:async()=>({canRequestAds:mode!=='denied',privacyOptionsRequirementStatus:'REQUIRED'}),
    initialize:async()=>{consent=true},
    showBanner:async()=>{assert.ok(consent);adCount++},hideBanner:async()=>{},
    prepareInterstitial:async()=>{assert.ok(consent)},showInterstitial:async()=>{adCount++}
  };
  const store={
    register(){},when:()=>callbacks,error(fn){storeError=fn},initialize:async()=>[],owned:()=>owned,
    get:()=>({getOffer:()=>({order:async()=>{
      if(mode==='cancel')return {code:1};
      if(mode==='error'){storeError({message:'mock'});return}
      if(mode==='offline')throw Error('disconnected');
      owned=true;callbacks.onfinished();
    }})}),restorePurchases:async()=>{}
  };
  // Accounts are leaderboard identities: monetization must never consult them for ownership.
  const never=()=>{throw Error('monetization must not use accounts for purchases')};
  const Accounts={enabled:true,ready:Promise.resolve(),hasClaim:never,submitClaim:never,refresh:never,onChange(){}};
  const window={Accounts,Capacitor:{isNativePlatform:()=>true,getPlatform:()=>os,Plugins:{AdMob}},
    CdvPurchase:{store,Platform:{APPLE_APPSTORE:'ios',GOOGLE_PLAY:'android'},ProductType:{NON_CONSUMABLE:1}},
    MONETIZATION_CONFIG:{removeAdsProductId:'remove_ads',admob:{[os]:{banner:'banner',interstitial:'inter'}}}};
  runInNewContext(source,{window,location:{search:''},console:{warn(){},error:console.error},
    document:{documentElement:{classList:{toggle(){}},style:{setProperty(){}}}},
    setTimeout:(fn,n)=>setTimeout(fn,n).unref(),clearTimeout});
  const m=window.Monetization;
  await m.showBanner();await pause();
  assert.equal(adCount,mode==='denied'?0:1);
  if(mode==='denied'){await m.maybeShowInterstitial();assert.equal(adCount,0);return}
  const ok=await Promise.race([m.purchaseRemoveAds(),new Promise((_,reject)=>setTimeout(()=>reject(Error('pending purchase')),1000).unref())]);
  assert.equal(ok,mode==='valid');
  assert.equal(m.adsEnabled(),mode!=='valid');
  if(ok){await m.showBanner();assert.equal(adCount,1);assert.equal(await m.restorePurchases(),true)}
}
for(const os of ['android','ios'])for(const mode of ['valid','denied','cancel','error','offline'])await simulate(os,mode);
// Match the standalone iOS build. No accounts backend or live purchase.
async function missingOffer(available) {
  let updates=0, orders=0, owned=false;
  const callbacks={};
  for(const key of ['productUpdated','approved','verified','finished','receiptUpdated'])
    callbacks[key]=fn=>{callbacks['on'+key]=fn;return callbacks};
  const store={
    minTimeBetweenUpdates:600000,
    register(){},when:()=>callbacks,error(){},initialize:async()=>[],
    owned:()=>owned,restorePurchases:async()=>{},
    update:async()=>{assert.equal(store.minTimeBetweenUpdates,0);updates++},
    get:()=>updates && available ? {getOffer:()=>({order:async()=>{
      orders++;owned=true;callbacks.onfinished();
    }})} : undefined
  };
  const window={Capacitor:{isNativePlatform:()=>true,getPlatform:()=>'ios',Plugins:{}},
    CdvPurchase:{store,Platform:{APPLE_APPSTORE:'ios'},ProductType:{NON_CONSUMABLE:1}},
    MONETIZATION_CONFIG:{removeAdsProductId:'remove_ads'}};
  runInNewContext(source,{window,location:{search:''},console,
    document:{documentElement:{classList:{toggle(){}},style:{setProperty(){}}}},
    setTimeout:(fn,n)=>setTimeout(fn,n).unref(),clearTimeout});
  const m=window.Monetization;
  assert.equal(await m.purchaseRemoveAds(),available);
  assert.equal(await m.purchaseRemoveAds(),available);
  assert.equal(store.minTimeBetweenUpdates,600000);
  assert.equal(orders,available?1:0);
  assert.equal(updates,1);
  assert.equal(m.adsEnabled(),!available);
  if(available)assert.equal(await m.restorePurchases(),true);
}
await missingOffer(true);
await missingOffer(false);
console.log('Standalone purchase recovery and missing product checks passed');
const bytes=Buffer.from('sample'),manifest={sha256:createHash('sha256').update(bytes).digest('hex')};
const report={failed:0,checks:[{pass:true}],platforms:inspect('template','test').platforms};
assert.throws(()=>eligible(report,manifest,bytes,true),/blocked/);
report.platforms.android=['Complete manual review'];
assert.throws(()=>eligible(report,manifest,bytes),/blocked/);
eligible(report,manifest,bytes,true);
report.platforms.android=[];
assert.throws(()=>eligible(report,manifest,Buffer.from('changed')),/differs/);
assert.throws(()=>eligible({...report,failed:1},manifest,bytes),/QA/);
eligible(report,manifest,bytes);
console.log('12 native adapter simulations and 6 signing checks passed');
// Store refresh checks for the production backend live in test/accounts-lambda.js.

// TestFlight preflight: a deployed backend is either apiBase as https, or 'auto' + https nativeApiBase.
{
  const {cpSync,mkdtempSync,rmSync,writeFileSync:wf}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=mkdtempSync(join(tmpdir(),'preflight-'));
  cpSync('template',dir,{recursive:true});
  const need='Connect deployed accounts backend and stable game ID';
  const blocked=(cfg)=>{wf(join(dir,'www/src/accounts.config.js'),'window.ACCOUNTS_CONFIG = {'+cfg+", gameId: 'my-game' };");
    return JSON.stringify(inspect(dir,'my-game')).includes(need);};
  assert.equal(blocked("apiBase: 'auto', nativeApiBase: null"),true);
  assert.equal(blocked("apiBase: 'auto', nativeApiBase: 'https://abc.lambda-url.ca-central-1.on.aws/v1'"),false);
  assert.equal(blocked("apiBase: 'https://abc.lambda-url.ca-central-1.on.aws/v1'"),false);
  assert.equal(blocked("apiBase: 'auto', nativeApiBase: 'http://insecure.example/v1'"),true);
  rmSync(dir,{recursive:true,force:true});
  console.log('Accounts backend preflight checks passed');
}

// Personalized ads: Apple's tracking prompt (ATT) decides on iOS; off by default.
{
  async function ads(os, personalizedAds, att) {
    const log = [], calls = { ask: 0 };
    let status = att === 'unknown' ? 'notDetermined' : att;
    const AdMob = {
      requestConsentInfo: async () => ({ status: 'OBTAINED', canRequestAds: true, privacyOptionsRequirementStatus: 'NOT_REQUIRED' }),
      showConsentForm: async () => ({}), initialize: async () => { log.push('init:' + status); },
      trackingAuthorizationStatus: async () => ({ status }),
      requestTrackingAuthorization: async () => { calls.ask++; status = att === 'unknown' ? 'authorized' : status; },
      showBanner: async (o) => { log.push('banner npa=' + o.npa); }, hideBanner: async () => {},
      prepareInterstitial: async (o) => { log.push('inter npa=' + o.npa); }, showInterstitial: async () => {},
    };
    const window = { Capacitor: { isNativePlatform: () => true, getPlatform: () => os, Plugins: { AdMob } },
      MONETIZATION_CONFIG: { removeAdsProductId: 'remove_ads', personalizedAds, admob: { [os]: { banner: 'b', interstitial: 'i' } } } };
    runInNewContext(source, { window, location: { search: '' }, console: { warn() {}, error: console.error },
      document: { documentElement: { classList: { toggle() {} }, style: { setProperty() {} } } }, setTimeout: (fn, n) => setTimeout(fn, n).unref(), clearTimeout });
    const m = window.Monetization;
    await m.showBanner(); await pause(); await pause();
    await m.maybeShowInterstitial();
    return { log, asked: calls.ask };
  }
  let r = await ads('ios', true, 'unknown');
  assert.equal(r.asked, 1); assert.ok(r.log.includes('banner npa=false') && r.log.includes('inter npa=false'), r.log.join());
  assert.ok(r.log.indexOf('init:authorized') >= 0, 'prompt answered before AdMob initializes');
  r = await ads('ios', true, 'denied');
  assert.equal(r.asked, 0); assert.ok(r.log.includes('banner npa=true'), r.log.join());
  r = await ads('ios', false, 'unknown');
  assert.equal(r.asked, 0); assert.ok(r.log.includes('banner npa=true'), r.log.join());
  r = await ads('android', true, 'notDetermined');
  assert.equal(r.asked, 0); assert.ok(r.log.includes('banner npa=false'), r.log.join());
  console.log('Personalized ads: ATT asked once on iOS, personalized only when allowed, off by default');
}
