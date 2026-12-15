#!/usr/bin/env node
// npm run upgrade-game -- <slug> [--dry-run] [--listing] [--site <publisher site repo>] [--bundle <id>] [--like <slug>]
//   Moves an older game onto the current release template (see lib/upgrade-game.js), on branch release-prep.
//   --listing  has an agent write the store listing copy into store.json from the design docs and code.
//   --site     writes privacy + support pages into the site repo (Next.js app/<key>/...) on a branch; never pushes.
import {readFileSync,existsSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {upgradeGame,findReference,LISTING_PROMPT} from '../lib/upgrade-game.js';
import {sitePages,writeSitePages,gameFeatures} from '../lib/site-pages.js';
import {runAgent} from '../lib/claude.js';

const CODE=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const ROOT=process.env.FACTORY_ROOT||CODE;
const args=process.argv.slice(2);
const flag=n=>args.includes(n), value=n=>args.includes(n)?args[args.indexOf(n)+1]:undefined;
const slug=args.find((a,i)=>!a.startsWith('--')&&!args[i-1]?.match(/^--(site|bundle|like)$/));
if(!slug){console.error('usage: npm run upgrade-game -- <slug> [--dry-run] [--listing] [--site <dir>] [--bundle <id>] [--like <slug>]');process.exit(2);}
const game=join(ROOT,'games',slug), dry=flag('--dry-run');
const git=(cwd,...a)=>execFileSync('git',['-C',cwd,...a],{encoding:'utf8'}).trim();
const settings=existsSync(join(ROOT,'data','testflight.json'))?JSON.parse(readFileSync(join(ROOT,'data','testflight.json'),'utf8')):{};
const reference=value('--like')?join(ROOT,'games',value('--like')):findReference(join(ROOT,'games'),slug);

if(!dry){
  if(git(game,'status','--porcelain')) {console.error(game+' has uncommitted changes. Commit or stash them first.');process.exit(1);}
  const branch=git(game,'branch','--show-current');
  if(branch!=='release-prep') git(game,'checkout',...(git(game,'branch','--list','release-prep')?['release-prep']:['-b','release-prep']));
}
const r=upgradeGame(game,{factory:CODE,slug,reference,bundlePrefix:settings.prefix,bundleId:value('--bundle'),dryRun:dry});
console.log(`${r.name} (${slug})${reference?' · publisher details from '+reference.split(/[\\/]/).pop():''}${dry?' · dry run':''}`);
for(const c of r.changes) console.log('  changed '+c);

if(flag('--listing')&&!dry){
  console.log('Writing the store listing with an agent…');
  await runAgent({cwd:game,prompt:LISTING_PROMPT,onEvent:e=>{if(e.type==='tool')console.log('  · '+e.text)}});
  const s=JSON.parse(readFileSync(join(game,'store.json'),'utf8'));
  for(const [k,max] of [['subtitle',30],['short',80],['description',4000],['keywords',100]])
    if(!s[k]||s[k].length>max) console.log(`  ! ${k} is ${s[k]?s[k].length+' characters (max '+max+')':'empty'}`);
  r.warnings=r.warnings.filter(w=>!w.includes('listing copy'));
}

if(value('--site')&&!dry){
  const site=resolve(value('--site'));
  const store=JSON.parse(readFileSync(join(game,'store.json'),'utf8'));
  if(git(site,'status','--porcelain')) {console.error(site+' has uncommitted changes; skipped site pages.');}
  else {
    const branch='game/'+r.key;
    git(site,'checkout',...(git(site,'branch','--list',branch)?[branch]:['-b',branch]));
    const files=writeSitePages(site,sitePages({name:r.name,key:r.key,store,features:gameFeatures(game)}));
    git(site,'add',...files);
    if(git(site,'status','--porcelain')) git(site,'commit','-m',`Add ${r.name} privacy policy and support pages`);
    console.log(`  site pages on ${site} branch ${branch}: ${files.join(', ')} (not pushed; merge to publish ${store.privacy})`);
  }
}

if(!dry&&git(game,'status','--porcelain')){
  git(game,'add','-A');
  git(game,'commit','-m','Release prep: current template, store details, bundle ID and policy URLs');
  console.log('  committed on branch release-prep');
}
for(const w of r.warnings) console.log('  ! '+w);
