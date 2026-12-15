#!/usr/bin/env node
// npm run appstore -- <game slug or path> [--apply] [--screenshots] [--replace-screenshots] [--build latest]
//   Audits the game's App Store Connect record against store.json and, with --apply, fixes what the API can:
//   bundle ID, listing, category, age rating, price, availability, review details, screenshots, build,
//   and the remove_ads purchase. Without --apply nothing is written.
// npm run appstore -- defaults --from <app id>
//   Saves publisher defaults (review contact, age-rating answers) from an app you already set up
//   into data/appstore.json, so every later game starts from them.
import {existsSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readSigning} from '../lib/testflight.js';
import {asc,fromSigning} from '../lib/asc.js';
import {desired,sync,AGE_RATING_BASE} from '../lib/appstore.js';
import {storeScreenshots} from '../lib/store-shots.js';

const ROOT=process.env.FACTORY_ROOT||resolve(dirname(fileURLToPath(import.meta.url)),'..');
const DATA=join(ROOT,'data'), DEFAULTS=join(DATA,'appstore.json');
const args=process.argv.slice(2);
const flag=n=>args.includes(n), value=n=>args.includes(n)?args[args.indexOf(n)+1]:undefined;
const target=args.find(a=>!a.startsWith('--')&&a!==value('--from')&&a!==value('--build'));
if(!target){console.error('usage: npm run appstore -- <slug|path> [--apply] [--screenshots] [--build latest]\n       npm run appstore -- defaults --from <app id>');process.exit(2);}

const api=asc(fromSigning((await readSigning(join(DATA,'testflight.dpapi'))).values));

if(target==='defaults'){
  const appId=value('--from');
  const version=(await api.all('/v1/apps/'+appId+'/appStoreVersions?filter[platform]=IOS'))[0];
  const review=await api.one('/v1/appStoreVersions/'+version.id+'/appStoreReviewDetail');
  const info=(await api.all('/v1/apps/'+appId+'/appInfos'))[0];
  const age=await api.one('/v1/appInfos/'+info.id+'/ageRatingDeclaration');
  const pick=(o,keys)=>Object.fromEntries(keys.filter(k=>o?.[k]!==undefined).map(k=>[k,o[k]]));
  const out={from:appId,savedAt:new Date().toISOString(),
    reviewContact:pick(review,['contactFirstName','contactLastName','contactPhone','contactEmail']),
    ageRating:pick(age,Object.keys(AGE_RATING_BASE))};
  writeFileSync(DEFAULTS,JSON.stringify(out,null,2)+'\n');
  console.log('Saved '+DEFAULTS+' (review contact and age-rating answers from app '+appId+').');
  process.exit(0);
}

const game=existsSync(target)?resolve(target):join(ROOT,'games',target);
if(!existsSync(join(game,'capacitor.config.json'))){console.error('Not a game: '+game);process.exit(2);}
const defaults=existsSync(DEFAULTS)?JSON.parse(readFileSync(DEFAULTS,'utf8')):{};
const want=desired(game,defaults);
console.log(`${want.name} · ${want.bundleId}${flag('--apply')?'':' · dry run (add --apply to write)'}`);

let shots;
if(flag('--screenshots')){
  shots=join(game,'store-assets','screenshots');
  mkdirSync(shots,{recursive:true});
  await storeScreenshots(game,shots,()=>{});
  console.log('Captured screenshots in '+shots+' — look at them before uploading.');
} else if(existsSync(join(game,'store-assets','screenshots'))) shots=join(game,'store-assets','screenshots');

const {checks}=await sync(api,want,{apply:flag('--apply'),log:console.log,screenshots:shots,replaceScreenshots:flag('--replace-screenshots'),
  reviewShot:shots&&join(shots,'iphone67-1-menu.png'),build:value('--build')});
const todo=checks.filter(c=>!c.ok&&!c.manual), manual=checks.filter(c=>c.manual&&!c.ok);
console.log(`\n${checks.length-todo.length-manual.length} ok · ${todo.length} to fix${flag('--apply')?'':' (--apply)'} · ${manual.length} manual`);
process.exit(todo.length?1:0);
