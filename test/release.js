import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createHash} from 'node:crypto';
import {inspect} from '../lib/store-pack.js';
import {eligible} from '../lib/sign-bundle.js';
const source=readFileSync('template/www/src/monetization.js','utf8');
const pause=()=>new Promise(resolve=>setImmediate(resolve));
async function simulate(os,mode){
  let claim=false,adCount=0,approved=false,receipt=null,consent=false,storeError;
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
    register(){},when:()=>callbacks,error(fn){storeError=fn},initialize:async()=>[],owned:()=>false,
    get:()=>({getOffer:()=>({order:async()=>{
      if(mode==='cancel')return {code:1};
      if(mode==='error'){storeError({message:'mock'});return}
      if(mode==='offline')throw Error('disconnected');
      store.validator({transaction:{id:'order',purchaseToken:'proof'}},r=>{
        approved=r.ok;
        if(r.ok) callbacks.onfinished();
      });
    }})}),restorePurchases:async()=>{}
  };
  const Accounts={enabled:true,hasClaim:()=>claim,onChange(){},refresh:async()=>{},
    async submitClaim(sku,platform,r){
      receipt={sku,platform,r};
      if(mode==='rejected')throw Error('invalid');
      claim=mode!=='missing';
    }};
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
  assert.equal(ok,mode==='valid');assert.equal(approved,mode==='valid');
  assert.equal(m.adsEnabled(),mode!=='valid');
  if(receipt){
    assert.equal(receipt.platform,os==='ios'?'app_store':'google_play');
    assert.equal(receipt.r.transactionId,'order');assert.equal(receipt.r.purchaseToken,'proof');
  }
  if(ok){await m.showBanner();assert.equal(adCount,1);assert.equal(await m.restorePurchases(),true)}
}
for(const os of ['android','ios'])for(const mode of ['valid','denied','cancel','error','offline','rejected','missing'])await simulate(os,mode);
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
console.log('14 native adapter simulations and 6 signing checks passed');

if(Number(process.versions.node.split('.')[0])>=22){
  const {stripTypeScriptTypes}=await import('node:module');
  if(stripTypeScriptTypes){
    const fn=readFileSync('backend/supabase/functions/accounts/index.ts','utf8');
    const js=stripTypeScriptTypes(fn.slice(fn.indexOf('async function refreshOwnership'),fn.indexOf('// ------------------------------------------------------------------ routes')));
    for(const mode of ['valid','revoked','offline','recent']){
      const changes=[];
      const row={sku:'remove_ads',transaction_id:'order',game_id:'demo',store:'google_play',raw:{purchaseToken:'token',checked:mode==='recent'?Date.now():0}};
      const db={from:()=>({select:()=>({eq:()=>[row]}),update:x=>({match:m=>changes.push([x,m])})})};
      class HttpError extends Error {}
      const verifyGooglePlay=async()=>{
        if(mode==='offline')throw Error('network');
        if(mode==='revoked')throw Object.assign(new HttpError(),{code:'revoked'});
        return {transactionId:'order',raw:{checked:Date.now()}};
      };
      const refresh=runInNewContext(js+';refreshOwnership',{db,verifyGooglePlay,HttpError,must:r=>r,console:{warn(){}}});
      await refresh('account');
      assert.equal(changes.length,['revoked','valid'].includes(mode)?1:0);
      if(changes.length)assert.equal(changes[0][1].account_id,'account');
      if(mode==='revoked')assert.equal(changes[0][0].account_id,null);
    }
    console.log('4 store refresh checks passed');
  }
}
