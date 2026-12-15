// Offline: App Store Connect sync against a fake API, from a brand-new app record to a filled-in draft.
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,cpSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {asc} from '../lib/asc.js';
import {desired,sync} from '../lib/appstore.js';

const game=mkdtempSync(join(tmpdir(),'appstore-'));
cpSync(fileURLToPath(new URL('../template',import.meta.url)),game,{recursive:true});
writeFileSync(join(game,'capacitor.config.json'),JSON.stringify({appId:'com.studio.rift',appName:'Rift'}));
writeFileSync(join(game,'store.json'),JSON.stringify({publisher:'Studio',email:'a@b.co',privacy:'https://s.co/p',
  support:'https://s.co/s',subtitle:'Sub',short:'Short',description:'Desc',keywords:'a,b',help:'Tap.'}));
const shots=join(game,'shots');mkdirSync(shots);
for(const f of ['iphone67-1-menu.png','iphone67-2-play.png','ipad129-1-menu.png']) writeFileSync(join(shots,f),Buffer.from('png'+f));

const want=desired(game,{reviewContact:{contactFirstName:'A',contactLastName:'B',contactEmail:'a@b.co',contactPhone:'1'}});
assert.equal(want.copyright,new Date().getFullYear()+' Studio');
assert.equal(want.version.marketingUrl,'https://s.co/s');
assert.equal(want.ageRating.advertising,true);

const db={bundles:[],app:null,writes:[],uploads:0};
const page=data=>Response.json({data,links:{}});
const res=(type,id,attributes={},relationships)=>({type,id,attributes,relationships});
async function request(url,o){
  const u=new URL(url), p=u.pathname, m=o.method;
  if(u.hostname==='upload.test'){db.uploads++;return new Response(null,{status:200});}
  assert.match(o.headers.authorization,/^Bearer test$/);
  const body=o.body&&JSON.parse(o.body);
  if(m!=='GET') db.writes.push(m+' '+p);
  if(p==='/v1/bundleIds'&&m==='GET') return page(db.bundles);
  if(p==='/v1/bundleIds'){ assert.equal(body.data.attributes.identifier,'com.studio.rift'); db.bundles.push(res('bundleIds','b1',body.data.attributes)); return Response.json({data:db.bundles[0]},{status:201}); }
  if(p==='/v1/apps') return page(db.app?[res('apps','app1',{name:'Rift',bundleId:'com.studio.rift',contentRightsDeclaration:null})]:[]);
  if(p==='/v1/apps/app1'&&m==='PATCH') return Response.json({data:res('apps','app1',body.data.attributes)});
  if(p==='/v1/apps/app1/appInfos') return page([res('appInfos','i1',{state:'PREPARE_FOR_SUBMISSION'},{primaryCategory:{data:null}})]);
  if(p==='/v1/appInfos/i1/appInfoLocalizations') return page([res('appInfoLocalizations','il',{locale:'en-US',name:'Rift'})]);
  if(p==='/v1/appInfoLocalizations/il'){ assert.deepEqual(Object.keys(body.data.attributes).sort(),['privacyPolicyUrl','subtitle']); return Response.json({data:body.data}); }
  if(p==='/v1/appInfos/i1'&&m==='PATCH'){ assert.equal(body.data.relationships.primaryCategory.data.id,'GAMES'); return Response.json({data:body.data}); }
  if(p==='/v1/appInfos/i1/ageRatingDeclaration') return Response.json({data:res('ageRatingDeclarations','age',{advertising:false})});
  if(p==='/v1/ageRatingDeclarations/age'){ assert.equal(body.data.attributes.advertising,true); return Response.json({data:body.data}); }
  if(p==='/v1/apps/app1/appPriceSchedule') return new Response('{"errors":[]}',{status:404});
  if(p==='/v1/apps/app1/appPricePoints') return page([res('appPricePoints','pp-free',{customerPrice:'0.0'}),res('appPricePoints','pp1',{customerPrice:'0.99'})]);
  if(p==='/v1/appPriceSchedules'){ assert.equal(body.included[0].relationships.appPricePoint.data.id,'pp-free'); return Response.json({data:res('appPriceSchedules','app1')},{status:201}); }
  if(p==='/v1/apps/app1/appAvailabilityV2') return new Response('{}',{status:404});
  if(p==='/v1/territories') return page([res('territories','USA'),res('territories','CAN')]);
  if(p==='/v2/appAvailabilities'){ assert.equal(body.included.length,2); assert.equal(body.included[1].relationships.territory.data.id,'CAN'); return Response.json({data:res('appAvailabilities','av')},{status:201}); }
  if(p==='/v1/apps/app1/appStoreVersions') return page([res('appStoreVersions','v1',{versionString:'1.0',appStoreState:'PREPARE_FOR_SUBMISSION'})]);
  if(p==='/v1/appStoreVersions/v1'&&m==='PATCH'){ assert.match(body.data.attributes.copyright,/Studio$/); return Response.json({data:body.data}); }
  if(p==='/v1/appStoreVersions/v1/appStoreVersionLocalizations') return page([res('appStoreVersionLocalizations','vl',{locale:'en-US'})]);
  if(p==='/v1/appStoreVersionLocalizations/vl'){ assert.equal(body.data.attributes.keywords,'a,b'); return Response.json({data:body.data}); }
  if(p==='/v1/appStoreVersions/v1/appStoreReviewDetail') return new Response('{}',{status:404});
  if(p==='/v1/appStoreReviewDetails'){ assert.match(body.data.attributes.notes,/remove_ads/); assert.equal(body.data.relationships.appStoreVersion.data.id,'v1'); return Response.json({data:res('appStoreReviewDetails','rd')},{status:201}); }
  if(p==='/v1/appStoreVersionLocalizations/vl/appScreenshotSets') return page([]);
  if(p==='/v1/appScreenshotSets'&&m==='POST') return Response.json({data:res('appScreenshotSets','set-'+body.data.attributes.screenshotDisplayType)},{status:201});
  if(/^\/v1\/appScreenshotSets\/.*\/appScreenshots$/.test(p)) return page([]);
  if((p==='/v1/appScreenshots'||p==='/v1/inAppPurchaseAppStoreReviewScreenshots')&&m==='POST')
    return Response.json({data:res(p.split('/')[2],'s'+db.writes.length,{uploadOperations:[{method:'PUT',url:'https://upload.test/x',offset:0,length:body.data.attributes.fileSize,requestHeaders:[]}]})},{status:201});
  if(/^\/v1\/(appScreenshots|inAppPurchaseAppStoreReviewScreenshots)\/s\d+$/.test(p)){ assert.equal(body.data.attributes.uploaded,true); assert.match(body.data.attributes.sourceFileChecksum,/^[a-f0-9]{32}$/); return Response.json({data:body.data}); }
  if(p==='/v1/appStoreVersions/v1/build') return new Response('{}',{status:404});
  if(p==='/v1/builds') return page([res('builds','build7',{version:'7'})]);
  if(p==='/v1/appStoreVersions/v1/relationships/build'){ assert.equal(body.data.id,'build7'); return new Response(null,{status:204}); }
  if(p==='/v1/apps/app1/betaGroups') return page([]);
  if(p==='/v1/betaGroups'){ assert.equal(body.data.attributes.isInternalGroup,true); assert.equal(body.data.attributes.hasAccessToAllBuilds,true); return Response.json({data:res('betaGroups','g1',body.data.attributes)},{status:201}); }
  if(p==='/v1/users') return page([res('users','u1',{username:'dev@studio.test',firstName:'A',lastName:'B'})]);
  if(p==='/v1/betaTesters'){ assert.equal(body.data.attributes.email,'dev@studio.test'); assert.equal(body.data.relationships.betaGroups.data[0].id,'g1'); return Response.json({data:res('betaTesters','t1')},{status:201}); }
  if(p==='/v1/apps/app1/inAppPurchasesV2') return page([]);
  if(p==='/v2/inAppPurchases'){ assert.equal(body.data.attributes.inAppPurchaseType,'NON_CONSUMABLE'); assert.equal(body.data.attributes.productId,'remove_ads'); return Response.json({data:res('inAppPurchases','iap1',body.data.attributes)},{status:201}); }
  if(p==='/v2/inAppPurchases/iap1/inAppPurchaseLocalizations') return page([]);
  if(p==='/v1/inAppPurchaseLocalizations') return Response.json({data:res('inAppPurchaseLocalizations','l')},{status:201});
  if(p==='/v1/inAppPurchasePriceSchedules/iap1/manualPrices') return page([]);
  if(p==='/v2/inAppPurchases/iap1/pricePoints') return page([res('inAppPurchasePricePoints','p099',{customerPrice:'0.99'})]);
  if(p==='/v1/inAppPurchasePriceSchedules'){ assert.equal(body.included[0].relationships.inAppPurchasePricePoint.data.id,'p099'); return Response.json({data:res('inAppPurchasePriceSchedules','iap1')},{status:201}); }
  if(p==='/v2/inAppPurchases/iap1/inAppPurchaseAvailability') return new Response('{}',{status:404});
  if(p==='/v1/inAppPurchaseAvailabilities'){ assert.equal(body.data.relationships.availableTerritories.data.length,2); return Response.json({data:res('inAppPurchaseAvailabilities','a')},{status:201}); }
  if(p==='/v2/inAppPurchases/iap1/appStoreReviewScreenshot') return new Response('{}',{status:404});
  throw Error('unexpected '+m+' '+p);
}
const api=asc({jwt:'test'},request);

let r=await sync(api,want,{});
assert.equal(db.writes.length,0);
assert.deepEqual(r.checks.map(c=>c.key),['bundle id','app record']);
assert.match(r.checks[1].detail,/New App.*com\.studio\.rift.*SKU rift/);
assert.equal(r.checks[1].manual,true);
console.log('  ✓ dry run writes nothing and names the app record to create');

r=await sync(api,want,{apply:true});
assert.deepEqual(db.writes,['POST /v1/bundleIds']);
console.log('  ✓ apply registers the bundle ID');

db.app=true;db.writes=[];
r=await sync(api,want,{apply:true,screenshots:shots,reviewShot:join(shots,'iphone67-1-menu.png'),build:'latest'});
const failed=r.checks.filter(c=>!c.ok&&!c.manual);
assert.deepEqual(failed,[],JSON.stringify(failed));
for(const w of ['PATCH /v1/apps/app1','PATCH /v1/appInfoLocalizations/il','PATCH /v1/appInfos/i1','PATCH /v1/ageRatingDeclarations/age',
  'POST /v1/appPriceSchedules','POST /v2/appAvailabilities','PATCH /v1/appStoreVersions/v1','PATCH /v1/appStoreVersionLocalizations/vl',
  'POST /v1/appStoreReviewDetails','PATCH /v1/appStoreVersions/v1/relationships/build','POST /v2/inAppPurchases',
  'POST /v1/inAppPurchaseLocalizations','POST /v1/betaGroups','POST /v1/betaTesters','POST /v1/inAppPurchasePriceSchedules','POST /v1/inAppPurchaseAvailabilities'])
  assert.ok(db.writes.includes(w),'missing '+w);
assert.equal(db.writes.filter(w=>w==='POST /v1/appScreenshotSets').length,2);
assert.equal(db.uploads,4);
assert.deepEqual(r.checks.filter(c=>c.manual).map(c=>c.key),['agreements, tax, banking','app privacy','submit']);
console.log('  ✓ apply fills listing, rating, price, availability, review, screenshots, build and Remove Ads');
console.log('App Store Connect sync checks passed');
