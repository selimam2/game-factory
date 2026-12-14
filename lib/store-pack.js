import {readFileSync,writeFileSync,mkdirSync,existsSync,copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {storeArt} from './store-art.js';
import {releaseQA} from './release-qa.js';
const read=p=>readFileSync(p,'utf8');
const json=(p,value)=>writeFileSync(p,JSON.stringify(value,null,2)+'\n');
const escape=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const https=s=>{try{const u=new URL(s);return u.protocol==='https:'&&!u.username&&!u.password&&!/localhost|example\.|127\.0\.0\.1/.test(u.hostname)}catch{return false}};
export function inspect(game,slug){
  const cfg=JSON.parse(read(join(game,'capacitor.config.json')));
  const file=join(game,'store.json');
  const meta=existsSync(file)?JSON.parse(read(file)):{};
  const src=n=>read(join(game,'www','src',n));
  const ads=src('monetization.config.js'),acct=src('accounts.config.js');
  const field=(text,key)=>text.match(new RegExp('["\\x27]?'+key+'["\\x27]?\\s*:\\s*["\\x27]([^"\\x27]+)'))?.[1];
  const gameId=field(acct,'gameId');
  const common=[];
  if(!/^[a-zA-Z]\w*(\.[a-zA-Z]\w*){2,}$/.test(cfg.appId))common.push('Confirm bundle ID');
  if(!cfg.appName||cfg.appName.length>30||cfg.appName==='Factory Game')common.push('Choose a store title (30 characters max)');
  if(!meta.publisher||!/^.+@[^@]+\..+$/.test(meta.email||''))common.push('Fill publisher and public support email in store.json');
  if(!meta.retention)common.push('Review and specify privacy retention terms');
  if(!meta.short||meta.short.length>80||!meta.description||meta.description.length>4000)common.push('Complete the store listing in store.json');
  const api=field(acct,'apiBase'),deployed=https(api)||(/apiBase\s*:\s*['"]auto['"]/.test(acct)&&https(field(acct,'nativeApiBase')));
  if(!deployed||!gameId||gameId.includes('__'))common.push('Connect deployed accounts backend and stable game ID');
  if(!https(meta.privacy)||!https(meta.support)||!https(meta.deletion)||field(ads,'privacyUrl')!==meta.privacy)common.push('Host support, privacy and deletion pages and set matching privacyUrl');
  if(!src('monetization.js').includes('requestConsentInfo'))common.push('Upgrade consent integration');
  if(!src('accounts.js').includes('deleteAccount'))common.push('Implement account deletion');

  const platforms={};
  for(const os of ['android','ios']){
    const block=ads.match(new RegExp('["\\x27]?'+os+'["\\x27]?\\s*:\\s*\\{([^}]+)'))?.[1]||'';
    const id=field(block,'appId');
    const valid=(v,type)=>v&&!v.includes('3940256099942544')&&new RegExp('^ca-app-pub-\\d{16}'+type+'\\d{10}$').test(v);
    const issues=[...common];
    if(!valid(id,'~')||id!==cfg.plugins?.AdMob?.[os==='ios'?'appIdIos':'appIdAndroid']||!['banner','interstitial'].every(k=>valid(field(block,k),'/')))
      issues.push('Replace test AdMob app and unit IDs in both configs for '+os);
    if(meta.reviewed?.[os]!==true)issues.push('Complete manual review.md checks and set reviewed.'+os+' in store.json');
    platforms[os]=issues;
  }
  return {slug,gameId,cfg,meta,platforms};
}
export function documents(info,dir){
  const {cfg,meta,gameId}=info;
  const name=escape(cfg.appName),publisher=escape(meta.publisher||'[Publisher required]');
  const email=escape(meta.email||'[Support email required]');
  const site=join(dir,'website');mkdirSync(site,{recursive:true});
  const publisherId=meta.admobPublisherId;
  if(/^pub-\d{16}$/.test(publisherId||''))writeFileSync(join(site,'app-ads.txt'),'google.com, '+publisherId+', DIRECT, f08c47fec0942fa0\n');
  const page=(file,title,body)=>writeFileSync(join(site,file),'<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+name+' | '+title+'</title><style>body{background:#0b1020;color:#fafafa;font:18px/1.6 system-ui;max-width:680px;margin:6vh auto;padding:20px}a,h2{color:#66efff}</style><nav><a href="index.html">Support</a> · <a href="privacy.html">Privacy</a> · <a href="delete.html">Delete account</a></nav><h1>'+name+' · '+title+'</h1>'+body+'<footer>'+publisher+' · '+email+'</footer></html>');
  page('index.html','Support','<p>'+escape(meta.help||meta.short||cfg.appName)+'</p><h2>Purchases</h2><p>Use Restore Purchases in the game with the same store account. If you linked an account, sign in to it first.</p><p>For help, email '+email+' with your phone model, game version and a description of the issue. Never send a password.</p>');
  page('privacy.html','Privacy policy','<p>'+publisher+' provides '+name+'. Last updated '+new Date().toISOString().slice(0,10)+'.</p><p>Gameplay progress, settings and cached ownership are stored locally. The account service creates a guest account with a generated guest name and processes a device token, device name, platform, recent activity and the scores you post to leaderboards (with the time they were set). Signing up adds a username, which is shown publicly on leaderboards, an email and authentication data. We use Amazon Web Services (AWS) to host accounts and leaderboards; finished daily leaderboards (names, scores, times) are archived.</p><p>Apple or Google processes payments and keeps your purchases with your App Store or Google Play account; Restore Purchases asks the store on your device. We do not receive your payment card number or store purchase records.</p><p>Google AdMob may process IP addresses, device identifiers, app interactions and diagnostics for ad delivery, measurement and fraud prevention. Use Ad privacy in the game where available. See <a href="https://policies.google.com/privacy">Google privacy</a>.</p><p>Account, device and live leaderboard records are kept until deletion; archived daily leaderboards keep the name shown at the time. '+escape(meta.retention||'[Confirm retention periods and regional rights before publication]')+'</p><p>For access, correction or other privacy requests contact '+email+'. <a href="delete.html">Request deletion</a>.</p>');
  page('delete.html','Delete account','<p>In the game open Account, choose Delete account, and confirm. This deletes your shared account and unlinks all phones across games using it. Your scores are removed from live leaderboards. Local progress may remain until you clear app data. Purchases stay with your App Store or Google Play account.</p><p>Without the app, <a href="mailto:'+encodeURIComponent(meta.email||'').replace('%40','@')+'?subject=Account%20deletion%20request">request deletion by email</a> from your registered address. Include the game name. We will verify ownership before deletion. Do not send passwords or payment details.</p>');
  json(join(dir,'listing.json'),{title:cfg.appName,bundleId:cfg.appId,subtitle:meta.subtitle,shortDescription:meta.short,description:meta.description,keywords:meta.keywords,product:{id:'remove_ads',type:'non-consumable',priceUSD:0.99},...meta});
  json(join(dir,'game-apps.json'),{[gameId||info.slug]:{ios:meta.iosBundleId||cfg.appId,android:cfg.appId}});
  writeFileSync(join(dir,'review.md'),['# Manual store checks','','Drafts only. Review disclosures against the actual SDKs and retention settings.',
    ...['Set up individual publisher agreements, tax and banking.','Confirm package ID, supported devices, age rating, ads and audience.','Review Play Data safety and Apple App Privacy for email, device identifiers, purchases, app interactions, advertising data, diagnostics, IP-derived location and third-party SDK sharing.','Verify production account deletion from app and website and verify offline launch.','Check UMP consent choices and reopening. Verify tracking behavior and ATT requirements on iOS.','Disable dev receipts. Test valid, canceled, pending, restored, refunded and cross-device purchases in both store sandboxes.','Verify remote revocation and account transfers before selling.','Run on physical devices. Test airplane mode, background/resume, repeated play, battery, frame rate and memory.','Review screenshots on native builds. Review Apple privacy manifest, export compliance, age rating and SDK declarations.','Complete closed testing or TestFlight, then manually submit for review.'].map(t=>'- [ ] '+t)].join('\n'));
}
export async function prepare(game,slug,dir,log=console.log){
  mkdirSync(dir,{recursive:true});
  const info=inspect(game,slug);
  documents(info,dir);
  const art=join(dir,'art');
  const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
  try{await storeArt(await browser.newPage(),art,info.cfg.appName)}finally{await browser.close()}
  const custom=join(game,'store-assets');
  mkdirSync(custom,{recursive:true});
  for(const file of ['icon.png','splash.png']){
    const target=join(custom,file);
    if(!existsSync(target))copyFileSync(join(art,file),target);
  }
  const checks=await releaseQA(game,dir,log);
  const failed=checks.filter(c=>!c.pass&&c.severity!=='warn');
  const warnings=checks.filter(c=>!c.pass&&c.severity==='warn');
  const report={generatedAt:new Date().toISOString(),title:info.cfg.appName,dir,platforms:info.platforms,failed:failed.length,warnings:warnings.length,checks};
  json(join(dir,'report.json'),report);
  writeFileSync(join(dir,'report.md'),['# '+info.cfg.appName+' release assessment',report.generatedAt,'','Manual approval required. See review.md.',...Object.entries(info.platforms).flatMap(([os,items])=>['','## '+os,...items.map(t=>'- [ ] '+t)]),'','## Browser checks',...checks.map(c=>'- '+(c.pass?'PASS':c.severity==='warn'?'WARN':'FAIL')+' '+c.name+(c.pass&&c.severity!=='warn'?'':' '+c.detail))].join('\n'));
  return report;
}
