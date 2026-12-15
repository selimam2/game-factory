// Bring a game built from an older template up to the current release template, the step Glimflip needed
// by hand: shared modules, store.json, codemagic.yaml, configs, publisher details, bundle ID and policy URLs.
// A shared file is replaced only if the game's copy equals some past template version (factory git history),
// so game-specific edits are never lost: otherwise the new file is written next to it as <file>.template-new.
import {readFileSync,writeFileSync,existsSync,readdirSync,mkdirSync} from 'node:fs';
import {join,dirname,basename} from 'node:path';
import {execFileSync} from 'node:child_process';

const SHARED=['www/src/monetization.js','www/src/accounts.js','scripts/test-ad-privacy.cjs','scripts/test-ios-store.cjs',
  'codemagic.yaml','docs/PUBLISHING.md','CLAUDE.md'];
const PUBLISHER_FIELDS=['publisher','email','admobPublisherId','retention','iosUsesNonExemptEncryption'];
const IGNORE=['node_modules/','ios/','android/','builds/'];
const TEST_ID=/3940256099942544/;
const norm=s=>s.replace(/\r\n/g,'\n');
const readJson=p=>JSON.parse(readFileSync(p,'utf8'));
const field=(text,key)=>text.match(new RegExp(key+"\\s*:\\s*['\"]([^'\"]*)['\"]"))?.[1];

function templateHistory(factory,file){
  try{
    const out=execFileSync('git',['-C',factory,'log','--format=%H','--','template/'+file],{encoding:'utf8'});
    return out.split('\n').filter(Boolean).map(h=>{
      try{return norm(execFileSync('git',['-C',factory,'show',h+':template/'+file],{encoding:'utf8',maxBuffer:1<<24}))}catch{return null}
    }).filter(Boolean);
  }catch{return []}
}

/** A game already set up for release, whose publisher details and URL pattern the new game should follow. */
export function findReference(gamesDir,except){
  for(const slug of existsSync(gamesDir)?readdirSync(gamesDir):[]){
    if(slug===except) continue;
    const f=join(gamesDir,slug,'store.json');
    if(existsSync(f)&&readJson(f).publisher&&/^https:/.test(readJson(f).privacy||'')) return join(gamesDir,slug);
  }
  return null;
}

export const urlKey=name=>name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');

/**
 * opts: {factory, slug, reference (game dir), bundlePrefix, bundleId, dryRun}
 * Returns {changes:[...], warnings:[...]}.
 */
export function upgradeGame(game,opts){
  const {factory,slug}=opts, T=join(factory,'template');
  const changes=[], warnings=[];
  const write=(rel,text,why)=>{
    const f=join(game,rel), old=existsSync(f)?readFileSync(f,'utf8'):null;
    if(old!==null&&norm(old)===norm(text)) return;
    changes.push(rel+' — '+why);
    if(!opts.dryRun){ mkdirSync(dirname(f),{recursive:true}); writeFileSync(f,text); }
  };

  // 1. Shared files.
  for(const rel of SHARED){
    const fresh=readFileSync(join(T,rel),'utf8'), f=join(game,rel);
    if(!existsSync(f)) { write(rel,fresh,'added from template'); continue; }
    const mine=norm(readFileSync(f,'utf8'));
    if(mine===norm(fresh)) continue;
    if(templateHistory(factory,rel).includes(mine)) write(rel,fresh,'updated to the current template');
    else { write(rel+'.template-new',fresh,'game copy was edited: merge by hand'); warnings.push(rel+' has game-specific edits; compare with '+basename(rel)+'.template-new'); }
  }

  // 2. Configs: template layout, game values kept.
  const cap=readJson(join(game,'capacitor.config.json'));
  const name=cap.appName, ref=opts.reference;
  const refStore=ref?readJson(join(ref,'store.json')):{};
  const oldAds=readFileSync(join(game,'www/src/monetization.config.js'),'utf8');
  const store={...readJson(join(T,'store.json')),...(existsSync(join(game,'store.json'))?readJson(join(game,'store.json')):{})};
  const firstPrep=!store.iosBundleId; // no Apple identity yet: nothing has been sold under the old IDs
  for(const k of PUBLISHER_FIELDS) if(!store[k]&&refStore[k]!==undefined) store[k]=refStore[k];
  const key=urlKey(name);
  // Reference https://site/<refkey>/privacy → https://site/<key>/privacy
  const refKey=refStore.privacy&&new URL(refStore.privacy).pathname.split('/').filter(Boolean)[0];
  const swap=u=>u&&refKey?u.replace('/'+refKey+'/','/'+key+'/').replace(new RegExp('/'+refKey+'$'),'/'+key):'';
  for(const k of ['privacy','support','deletion']) if(!store[k]) store[k]=swap(refStore[k]);
  if(!store.iosBundleId){
    const placeholder=/^com\.(factorygames|example)\./.test(cap.appId);
    store.iosBundleId=opts.bundleId||(placeholder&&opts.bundlePrefix?opts.bundlePrefix+'.'+key.replace(/-/g,''):cap.appId);
  }
  write('store.json',JSON.stringify(store,null,2)+'\n','publisher, policy URLs, bundle ID');

  let ads=readFileSync(join(T,'www/src/monetization.config.js'),'utf8');
  for(const os of ['android','ios']){
    const block=oldAds.match(new RegExp(os+"\\s*:\\s*\\{([^}]+)"))?.[1]||'';
    for(const k of ['appId','banner','interstitial']){
      const v=field(block,k);
      if(v&&!TEST_ID.test(v)) ads=ads.replace(new RegExp('('+os+"\\s*:\\s*\\{[^}]*?"+k+"\\s*:\\s*')[^']*"),'$1'+v);
    }
  }
  ads=ads.replace(/privacyUrl:\s*'[^']*'/,"privacyUrl: '"+store.privacy+"'").replace(/supportUrl:\s*'[^']*'/,"supportUrl: '"+store.support+"'");
  if(/personalizedAds:\s*true/.test(oldAds)) ads=ads.replace(/personalizedAds:\s*false/,'personalizedAds: true');
  // Apple product IDs are unique across the developer account, so a second game cannot reuse remove_ads.
  const oldSku=field(oldAds,'removeAdsProductId');
  const sku=oldSku&&oldSku!=='remove_ads'?oldSku:(firstPrep?store.iosBundleId+'.remove_ads':'remove_ads');
  ads=ads.replace(/removeAdsProductId:\s*'[^']*'/,"removeAdsProductId: '"+sku+"'");
  write('www/src/monetization.config.js',ads,'template config, game ad IDs and policy URLs');

  const oldAcct=readFileSync(join(game,'www/src/accounts.config.js'),'utf8');
  const gameId=[field(oldAcct,'gameId')].find(v=>v&&!v.includes('__'))||slug;
  const apiBase=field(oldAcct,'nativeApiBase')||(ref&&field(readFileSync(join(ref,'www/src/accounts.config.js'),'utf8'),'nativeApiBase'));
  let acct=readFileSync(join(T,'www/src/accounts.config.js'),'utf8').replace('__GAME_ID__',gameId);
  if(apiBase) acct=acct.replace(/nativeApiBase:\s*null/,"nativeApiBase: '"+apiBase+"'");
  write('www/src/accounts.config.js',acct,'gameId '+gameId+(apiBase?', deployed backend':''));
  warnings.push('Leaderboards: add "'+gameId+'" → {ios: '+store.iosBundleId+', android: '+cap.appId+'} to GAME_APPS (backend/aws terraform game_apps) and redeploy');

  // 3. Packaging: template dependencies, ignore rules.
  const pkg=readJson(join(game,'package.json')), tpkg=readJson(join(T,'package.json'));
  write('package.json',JSON.stringify({...pkg,dependencies:{...pkg.dependencies,...tpkg.dependencies},
    devDependencies:{...pkg.devDependencies,...tpkg.devDependencies},scripts:{...tpkg.scripts,...pkg.scripts}},null,2)+'\n','template dependencies');
  const gi=existsSync(join(game,'.gitignore'))?readFileSync(join(game,'.gitignore'),'utf8'):'';
  const missing=IGNORE.filter(l=>!gi.split(/\r?\n/).includes(l));
  if(missing.length) write('.gitignore',gi.replace(/\n?$/,'\n')+missing.join('\n')+'\n','ignore '+missing.join(' '));

  // 4. Things to look at.
  const design=existsSync(join(game,'docs/design.md'))?readFileSync(join(game,'docs/design.md'),'utf8'):'';
  if(design&&!design.slice(0,400).includes(name)) warnings.push('docs/design.md title does not mention "'+name+'" (the app name): update it so agents and listings agree');
  for(const k of ['subtitle','short','description','keywords','help']) if(!store[k]) { warnings.push('store.json listing copy is empty: run with --listing'); break; }
  if(TEST_ID.test(ads)) warnings.push('AdMob: still Google test IDs. Create the app and banner + interstitial units in AdMob, then paste the IDs into www/src/monetization.config.js and capacitor.config.json');
  return {changes,warnings,store,name,key};
}

export const LISTING_PROMPT=`Fill in the store listing fields of store.json for this game: subtitle (30 characters or fewer), short (80 characters or fewer), description (up to 4000 characters, plain text, short paragraphs), keywords (comma-separated, 100 characters or fewer in total, no spaces after commas, do not repeat the app name), help (one or two sentences on how to play).
Read capacitor.config.json (appName is the game's name), docs/design.md, docs/features/*.md (later specs override earlier ones and design.md) and www/src/ to describe the game as it actually plays now. Be truthful: describe only shipped features, no superlatives, no claims about other games or rankings.
Change only those five fields in store.json. Do not touch any other file or field.`;
