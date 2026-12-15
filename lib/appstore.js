// App Store Connect sync: what the Glimflip release did by hand, as one repeatable audit/apply pass.
// desired()  reads the game (store.json, capacitor.config.json) + publisher defaults (data/appstore.json)
// sync()     compares it with App Store Connect and, with apply, fixes what the API can fix.
// The API cannot create the app record, sign agreements, answer App Privacy or press Submit: those are
// reported as manual steps with the exact values to use.
import {readFileSync,existsSync,readdirSync} from 'node:fs';
import {join} from 'node:path';

const read=p=>JSON.parse(readFileSync(p,'utf8'));
const EDITABLE=new Set(['PREPARE_FOR_SUBMISSION','DEVELOPER_REJECTED','REJECTED','METADATA_REJECTED','INVALID_BINARY']);
export const SHOT_TYPES={iphone67:['APP_IPHONE_67',1290,2796],ipad129:['APP_IPAD_PRO_3GEN_129',2048,2732]};

export const AGE_RATING_BASE={ // a casual ad-supported arcade game, 4+ (Glimflip's reviewed answers)
  alcoholTobaccoOrDrugUseOrReferences:'NONE',contests:'NONE',gamblingSimulated:'NONE',gunsOrOtherWeapons:'NONE',
  horrorOrFearThemes:'NONE',matureOrSuggestiveThemes:'NONE',medicalOrTreatmentInformation:'NONE',
  profanityOrCrudeHumor:'NONE',sexualContentGraphicAndNudity:'NONE',sexualContentOrNudity:'NONE',
  violenceCartoonOrFantasy:'NONE',violenceRealistic:'NONE',violenceRealisticProlongedGraphicOrSadistic:'NONE',
  advertising:true,ageAssurance:false,gambling:false,healthOrWellnessTopics:false,lootBox:false,
  messagingAndChat:false,parentalControls:false,socialMedia:false,unrestrictedWebAccess:false,
  userGeneratedContent:false,datingAndRelationships:false,sharedLocation:false,
};

export function desired(gameDir,defaults={}){
  const cfg=read(join(gameDir,'capacitor.config.json'));
  const meta=existsSync(join(gameDir,'store.json'))?read(join(gameDir,'store.json')):{};
  const name=cfg.appName, year=new Date().getFullYear();
  const leaderboard=/leaderboard/i.test(readFileSync(join(gameDir,'www','src','game.js'),'utf8'));
  // Product IDs are unique across the whole developer account: each game sets its own in monetization.config.js.
  const productId=readFileSync(join(gameDir,'www','src','monetization.config.js'),'utf8').match(/removeAdsProductId:\s*'([^']+)'/)?.[1]||'remove_ads';
  const iap={productId,name:'Remove Ads',price:'0.99',
    description:'Pay once to remove banner and full-screen ads.',
    reviewNote:'On the main menu, tap Remove Ads. This one-time purchase removes banner and interstitial ads. '+
      'Restore Purchases is in the info card on the main menu. No game account is required.',...meta.iap};
  const notes=meta.reviewNotes||[
    name+': '+(meta.help||meta.short||''),
    'No sign-in is needed to play. Every phone starts as a guest; the optional account (Sign in on the main menu) only puts a chosen username on leaderboards. Account deletion: Sign in > Delete account, or Delete guest account.',
    'In-app purchase: "Remove Ads" ('+iap.productId+', non-consumable, $'+iap.price+') removes banner and interstitial ads. Restore Purchases is in the info card on the main menu.',
    'Ads are Google AdMob with the Google UMP consent form; Ad privacy choices appear in the info card where Google requires them.',
  ].join('\n\n');
  return {
    name,bundleId:meta.iosBundleId||cfg.appId,sku:(meta.iosBundleId||cfg.appId).split('.').pop(),
    info:{name,subtitle:meta.subtitle,privacyPolicyUrl:meta.privacy},
    version:{description:meta.description,keywords:meta.keywords,supportUrl:meta.support,
      marketingUrl:meta.marketing||meta.support},
    copyright:meta.copyright||(meta.publisher?year+' '+meta.publisher:null),
    category:meta.category||'GAMES',subcategory:meta.subcategory||null,
    ageRating:{...AGE_RATING_BASE,...(leaderboard?{contests:'INFREQUENT_OR_MILD'}:{}),...defaults.ageRating,...meta.ageRating},
    review:defaults.reviewContact?{...defaults.reviewContact,notes,demoAccountRequired:false}:null,
    iap,
  };
}

/** Screenshot files per set type from a directory holding iphone67-*.png / ipad129-*.png. */
export function screenshotFiles(dir){
  if(!dir||!existsSync(dir)) return {};
  const out={};
  for(const f of readdirSync(dir).filter(f=>f.endsWith('.png')).sort()){
    const kind=Object.keys(SHOT_TYPES).find(k=>f.startsWith(k+'-'));
    if(kind)(out[kind]??=[]).push(join(dir,f));
  }
  return out;
}

const same=(a,b)=>(a??'')===(b??'');
const diffs=(want,have)=>Object.entries(want).filter(([k,v])=>v!==undefined&&v!==null&&!same(v,have?.[k]))
  .map(([k])=>k);

/**
 * opts: {apply, log, screenshots: dir, reviewShot: png path, build: 'latest'|false}
 * Returns {checks:[{key,ok,detail,manual?}], appId}.
 */
export async function sync(api,want,opts={}){
  const log=opts.log||(()=>{}), apply=!!opts.apply, checks=[];
  const check=(key,ok,detail='',manual=false)=>{checks.push({key,ok,detail,manual});log((ok?'ok    ':manual?'MANUAL':'todo  ')+' '+key+(detail?' — '+detail:''));};
  const fix=async(key,detail,fn)=>{
    if(!apply) return check(key,false,detail);
    try{ await fn(); check(key,true,'fixed: '+detail); }
    catch(e){ check(key,false,'failed: '+e.message); }
  };

  // 1. Bundle ID (the API can register it; the factory's ID must match the record you create).
  const bundles=await api.all('/v1/bundleIds?filter[identifier]='+encodeURIComponent(want.bundleId));
  const bundle=bundles.find(b=>b.identifier===want.bundleId);
  if(bundle) check('bundle id',true,want.bundleId);
  else await fix('bundle id','register '+want.bundleId,()=>api.create('bundleIds',
    {identifier:want.bundleId,name:want.name.replace(/[^\w ]/g,''),platform:'IOS'}));

  // 2. App record: only the web UI can create it.
  const app=(await api.all('/v1/apps?filter[bundleId]='+encodeURIComponent(want.bundleId))).find(a=>a.bundleId===want.bundleId);
  if(!app){
    check('app record',false,`App Store Connect → Apps → + New App: platform iOS, name "${want.name}", language English (U.S.), bundle ID ${want.bundleId}, SKU ${want.sku}, full access. Then rerun.`,true);
    return {checks};
  }
  check('app record',true,app.name+' '+app.id);
  if(app.contentRightsDeclaration!=='DOES_NOT_USE_THIRD_PARTY_CONTENT')
    await fix('content rights','declare no third-party content',()=>api.update('apps',app.id,{contentRightsDeclaration:'DOES_NOT_USE_THIRD_PARTY_CONTENT'}));
  else check('content rights',true);

  // 3. App info: name, subtitle, privacy URL, category, age rating (editable only before review).
  const infos=await api.all('/v1/apps/'+app.id+'/appInfos?include=primaryCategory,ageRatingDeclaration');
  const info=infos.find(i=>EDITABLE.has(i.state)||EDITABLE.has(i.appStoreState))||infos[0];
  const infoEditable=EDITABLE.has(info.state)||EDITABLE.has(info.appStoreState);
  if(!infoEditable) check('app info editable',true,'locked while '+info.state+' (checks below are read-only)');
  const infoLoc=(await api.all('/v1/appInfos/'+info.id+'/appInfoLocalizations')).find(l=>l.locale==='en-US');
  const infoDiff=diffs(want.info,infoLoc);
  if(!infoDiff.length) check('name, subtitle, privacy URL',true);
  else if(!infoEditable) check('name, subtitle, privacy URL',false,'differs from store.json: '+infoDiff.join(', '));
  else await fix('name, subtitle, privacy URL',infoDiff.join(', '),()=>api.update('appInfoLocalizations',infoLoc.id,
    Object.fromEntries(infoDiff.map(k=>[k,want.info[k]]))));
  const cat=info._rel?.primaryCategory?.data?.id;
  if(cat===want.category) check('category',true,cat);
  else if(!infoEditable) check('category',false,'is '+cat+', want '+want.category);
  else await fix('category',want.category,()=>api.update('appInfos',info.id,null,
    {primaryCategory:['appCategories',want.category],...(want.subcategory?{primarySubcategoryOne:['appCategories',want.subcategory]}:{})}));
  const age=await api.one('/v1/appInfos/'+info.id+'/ageRatingDeclaration');
  const ageDiff=age?diffs(want.ageRating,age):['missing'];
  if(!ageDiff.length) check('age rating',true);
  else if(!infoEditable||!age) check('age rating',false,'differs: '+ageDiff.join(', '));
  else await fix('age rating',ageDiff.join(', '),()=>api.update('ageRatingDeclarations',age.id,
    Object.fromEntries(ageDiff.map(k=>[k,want.ageRating[k]]))));

  // 4. Price (free) and availability.
  const priceSchedule=await api.one('/v1/apps/'+app.id+'/appPriceSchedule').catch(()=>null);
  const prices=priceSchedule?await api.all('/v1/appPriceSchedules/'+app.id+'/manualPrices').catch(()=>[]):[];
  if(prices.length) check('app price',true);
  else await fix('app price','free in all territories',async()=>{
    const free=(await api.all('/v1/apps/'+app.id+'/appPricePoints?filter[territory]=USA')).find(p=>Number(p.customerPrice)===0);
    await api.call('POST','/v1/appPriceSchedules',{data:{type:'appPriceSchedules',relationships:{
      app:{data:{type:'apps',id:app.id}},baseTerritory:{data:{type:'territories',id:'USA'}},
      manualPrices:{data:[{type:'appPrices',id:'${price}'}]}}},
      included:[{type:'appPrices',id:'${price}',attributes:{startDate:null},
        relationships:{appPricePoint:{data:{type:'appPricePoints',id:free.id}}}}]});
  });
  const avail=await api.one('/v1/apps/'+app.id+'/appAvailabilityV2').catch(()=>null);
  if(avail) check('availability',true);
  else await fix('availability','all territories except China mainland, new territories included',async()=>{
    // China mainland blocks the first review until a Security Assessment and AIGC filing are uploaded
    // (App Compliance); leave it out unless the game has those Chinese filings.
    const territories=(await api.all('/v1/territories')).filter(t=>t.id!=='CHN');
    await api.call('POST','/v2/appAvailabilities',{data:{type:'appAvailabilities',attributes:{availableInNewTerritories:true},
      relationships:{app:{data:{type:'apps',id:app.id}},territoryAvailabilities:{data:territories.map((t,i)=>({type:'territoryAvailabilities',id:'${t'+i+'}'}))}}},
      included:territories.map((t,i)=>({type:'territoryAvailabilities',id:'${t'+i+'}',attributes:{available:true},
        relationships:{territory:{data:{type:'territories',id:t.id}}}}))});
  });

  // 5. The version being prepared: copyright, listing text, review details, screenshots, build.
  const versions=await api.all('/v1/apps/'+app.id+'/appStoreVersions?filter[platform]=IOS');
  const version=versions.find(v=>EDITABLE.has(v.appStoreState));
  if(!version){
    const v=versions[0];
    check('editable version',true,v?v.versionString+' is '+v.appStoreState+' (nothing to edit)':'none');
  } else {
    check('editable version',true,version.versionString+' '+version.appStoreState);
    if(want.copyright&&!same(version.copyright,want.copyright))
      await fix('copyright',want.copyright,()=>api.update('appStoreVersions',version.id,{copyright:want.copyright}));
    else check('copyright',!!version.copyright,version.copyright||'set copyright or publisher in store.json');
    const loc=(await api.all('/v1/appStoreVersions/'+version.id+'/appStoreVersionLocalizations')).find(l=>l.locale==='en-US');
    const missing=Object.entries(want.version).filter(([,v])=>!v).map(([k])=>k);
    if(missing.length) check('listing text in store.json',false,'missing '+missing.join(', '));
    const locDiff=diffs(want.version,loc);
    if(!locDiff.length) check('description, keywords, URLs',true);
    else await fix('description, keywords, URLs',locDiff.join(', '),()=>api.update('appStoreVersionLocalizations',loc.id,
      Object.fromEntries(locDiff.map(k=>[k,want.version[k]]))));
    const review=await api.one('/v1/appStoreVersions/'+version.id+'/appStoreReviewDetail');
    if(!want.review) check('review contact',false,'run: npm run appstore -- defaults --from <app id> (copies contact from a published app)',true);
    else {
      const rDiff=diffs(want.review,review);
      if(review&&!rDiff.length) check('review details',true);
      else await fix('review details',review?rDiff.join(', '):'create',()=>review
        ?api.update('appStoreReviewDetails',review.id,Object.fromEntries(rDiff.map(k=>[k,want.review[k]])))
        :api.create('appStoreReviewDetails',want.review,{appStoreVersion:['appStoreVersions',version.id]}));
    }
    await screenshots(api,loc,opts,check,fix);
    const build=await api.one('/v1/appStoreVersions/'+version.id+'/build');
    const latest=(await api.all('/v1/builds?filter[app]='+app.id+'&filter[processingState]=VALID&filter[expired]=false&sort=-uploadedDate'))[0];
    if(!latest) check('build',false,'no processed build yet: run the TestFlight workflow (dashboard → iOS → Build → TestFlight)');
    else if(build?.id===latest.id) check('build',true,'build '+build.version);
    else if(build&&opts.build!=='latest') check('build',true,'build '+build.version+' attached; newest is '+latest.version+' (use --build latest)');
    else await fix('build','attach build '+latest.version,()=>api.call('PATCH','/v1/appStoreVersions/'+version.id+'/relationships/build',
      {data:{type:'builds',id:latest.id}}));
  }

  // 6. TestFlight: an internal group that receives every build, with the team's App Store Connect users.
  const groups=await api.all('/v1/apps/'+app.id+'/betaGroups');
  let group=groups.find(g=>g.isInternalGroup);
  const testers=group?await api.all('/v1/betaGroups/'+group.id+'/betaTesters'):[];
  if(group&&testers.length) check('TestFlight internal group',true,group.name+', '+testers.length+' tester(s)');
  else await fix('TestFlight internal group',group?'add team testers':'create "'+want.name+' internal" with the team',async()=>{
    group??=await api.create('betaGroups',{name:want.name+' internal',isInternalGroup:true,hasAccessToAllBuilds:true},{app:['apps',app.id]});
    // Internal testers must be App Store Connect users; the bulk relationship endpoint refuses them (409).
    for(const u of await api.all('/v1/users')) await api.create('betaTesters',
      {email:u.username,firstName:u.firstName,lastName:u.lastName},{betaGroups:[['betaGroups',group.id]]});
  });

  // 7. Remove Ads in-app purchase.
  await removeAds(api,app,want.iap,opts,check,fix);

  // 8. Things only a person can do in App Store Connect (until a version has been submitted).
  if(!version&&versions.length) return {checks,appId:app.id};
  check('agreements, tax, banking',false,'Business → Paid Apps Agreement must be Active before sandbox purchases work',true);
  check('app privacy',false,'App Privacy: see docs/PUBLISHING.md "App Privacy answers" (no public API)',true);
  check('submit',false,'First release: open the Remove Ads purchase and click Add for Review FIRST (the version page has no purchase picker), then on the version page Add for Review → the existing draft, then Submit for Review',true);
  return {checks,appId:app.id};
}

async function screenshots(api,loc,opts,check,fix){
  const files=screenshotFiles(opts.screenshots);
  const sets=await api.all('/v1/appStoreVersionLocalizations/'+loc.id+'/appScreenshotSets');
  for(const [kind,[type]] of Object.entries(SHOT_TYPES)){
    const set=sets.find(s=>s.screenshotDisplayType===type);
    let have=set?await api.all('/v1/appScreenshotSets/'+set.id+'/appScreenshots'):[];
    if(have.length&&opts.replaceScreenshots&&files[kind]?.length){
      if(!opts.apply){ check('screenshots '+kind,false,'replace '+have.length+' with '+files[kind].length+' new'); continue; }
      for(const s of have) await api.call('DELETE','/v1/appScreenshots/'+s.id);
      have=[];
    }
    if(have.length) { check('screenshots '+kind,true,have.length+' uploaded'); continue; }
    if(!files[kind]?.length) { check('screenshots '+kind,false,'none uploaded; run with --screenshots (captures them)'); continue; }
    await fix('screenshots '+kind,files[kind].length+' files',async()=>{
      const s=set||await api.create('appScreenshotSets',{screenshotDisplayType:type},{appStoreVersionLocalization:['appStoreVersionLocalizations',loc.id]});
      for(const f of files[kind])
        await api.upload('appScreenshots',{appScreenshotSet:['appScreenshotSets',s.id]},f.split(/[\\/]/).pop(),readFileSync(f));
    });
  }
}

async function removeAds(api,app,iap,opts,check,fix){
  let product=(await api.all('/v1/apps/'+app.id+'/inAppPurchasesV2')).find(p=>p.productId===iap.productId);
  if(!product){
    if(!opts.apply) return check('remove_ads in-app purchase',false,'create '+iap.productId+', non-consumable, $'+iap.price+', all territories');
    try{
      product=await api.call('POST','/v2/inAppPurchases',{data:{type:'inAppPurchases',
        attributes:{name:iap.name,productId:iap.productId,inAppPurchaseType:'NON_CONSUMABLE',reviewNote:iap.reviewNote,familySharable:false},
        relationships:{app:{data:{type:'apps',id:app.id}}}}}).then(j=>({id:j.data.id,...j.data.attributes}));
      check('remove_ads in-app purchase',true,'created '+product.id);
    }catch(e){ return check('remove_ads in-app purchase',false,'failed: '+e.message+(e.status===409?' (product IDs are unique per developer account: set a game-specific removeAdsProductId in www/src/monetization.config.js)':'')); }
  } else check('remove_ads in-app purchase',true,product.state);
  const id=product.id;
  const locs=await api.all('/v2/inAppPurchases/'+id+'/inAppPurchaseLocalizations');
  if(locs.some(l=>l.locale==='en-US')) check('remove_ads localization',true);
  else await fix('remove_ads localization','en-US',()=>api.create('inAppPurchaseLocalizations',
    {locale:'en-US',name:iap.name,description:iap.description},{inAppPurchaseV2:['inAppPurchases',id]}));
  const prices=await api.all('/v1/inAppPurchasePriceSchedules/'+id+'/manualPrices').catch(()=>[]);
  if(prices.length) check('remove_ads price',true);
  else await fix('remove_ads price','$'+iap.price+' (USA base)',async()=>{
    const point=(await api.all('/v2/inAppPurchases/'+id+'/pricePoints?filter[territory]=USA')).find(p=>p.customerPrice===iap.price);
    if(!point) throw Error('no USA price point '+iap.price);
    await api.call('POST','/v1/inAppPurchasePriceSchedules',{data:{type:'inAppPurchasePriceSchedules',relationships:{
      inAppPurchase:{data:{type:'inAppPurchases',id}},baseTerritory:{data:{type:'territories',id:'USA'}},
      manualPrices:{data:[{type:'inAppPurchasePrices',id:'${p}'}]}}},
      included:[{type:'inAppPurchasePrices',id:'${p}',attributes:{startDate:null},relationships:{
        inAppPurchaseV2:{data:{type:'inAppPurchases',id}},inAppPurchasePricePoint:{data:{type:'inAppPurchasePricePoints',id:point.id}}}}]});
  });
  const avail=await api.one('/v2/inAppPurchases/'+id+'/inAppPurchaseAvailability').catch(()=>null);
  if(avail) check('remove_ads availability',true);
  else await fix('remove_ads availability','all territories',async()=>{
    const territories=await api.all('/v1/territories');
    await api.create('inAppPurchaseAvailabilities',{availableInNewTerritories:true},
      {inAppPurchase:['inAppPurchases',id],availableTerritories:territories.map(t=>['territories',t.id])});
  });
  const shot=await api.one('/v2/inAppPurchases/'+id+'/appStoreReviewScreenshot').catch(()=>null);
  if(shot) check('remove_ads review screenshot',true);
  else if(!opts.reviewShot||!existsSync(opts.reviewShot)) check('remove_ads review screenshot',false,'run with --screenshots (uses the menu capture)');
  else await fix('remove_ads review screenshot','menu screenshot',()=>api.upload('inAppPurchaseAppStoreReviewScreenshots',
    {inAppPurchaseV2:['inAppPurchases',id]},'remove-ads-review.png',readFileSync(opts.reviewShot)));
}
