import {chromium} from 'playwright-core';
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createDevAccounts} from './accounts-dev.js';
import {playtest} from './playtest.js';

export async function releaseQA(game,out,log=console.log) {
  const temp=mkdtempSync(join(tmpdir(),'release-qa-'));
  const accounts=createDevAccounts(join(temp,'accounts.json'));
  const base=resolve(game,'www');
  const server=createServer(async(req,res)=>{
    try {
      const path=new URL(req.url,'http://localhost').pathname;
      if(path.startsWith('/acct/v1/')){
        let body=''; for await(const part of req)body+=part;
        const r=accounts.handle(req.method,path.slice(8),req.headers,JSON.parse(body||'{}'));
        res.writeHead(r.status,{'Content-Type':'application/json'}); res.end(JSON.stringify(r.body));return;
      }
      const file=resolve(base, path==='/'?'index.html':decodeURIComponent(path.slice(1)));
      if(!file.startsWith(base+sep))throw Error();
      let data=readFileSync(file);
      // A browser test must never create accounts or submit test receipts in production.
      if(file===join(base,'src','accounts.config.js'))data=Buffer.concat([data,Buffer.from("\nwindow.ACCOUNTS_CONFIG.apiBase='auto';")]);
      res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.html')?'text/html':'application/octet-stream');
      res.end(data);
    }catch{res.writeHead(404);res.end()}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const url='http://127.0.0.1:'+server.address().port+'/';
  const checks=[];
  const check=(name,pass,detail='')=>{checks.push({name,pass:!!pass,detail});log((pass?'PASS ':'FAIL ')+name+' '+detail)};
  let browser;
  try {
    const standard=await playtest({url,outDir:join(out,'playtest'),log:()=>{}});
    checks.push(...standard.checks);
    browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
    for(const [label,width,height,dpr] of [['compact',320,568,1],['android',360,640,3],['iphone',440,956,3],['ipad',1032,1376,2]]){
      const ctx=await browser.newContext({viewport:{width,height},hasTouch:true,isMobile:true,deviceScaleFactor:dpr});
      const page=await ctx.newPage();
      page.setDefaultTimeout(4500);
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      const state=()=>page.evaluate(()=>window.__factory.getState());
      const tap=s=>page.locator(s).first().tap();
      const has=async s=>page.locator(s).first().isVisible();
      const shot=async name=>{
        const d=join(out,'screenshots',label);mkdirSync(d,{recursive:true});
        await page.screenshot({path:join(d,name+'.png'),style:'#mz-banner { visibility:hidden !important }'});
      };
      // Choice screens (upgrade picks, level-ups...): tap the first game button, as a player would.
      // Store, account, info and pause controls are never chosen.
      const choose=async()=>{
        const r=await page.evaluate(()=>{
          const b=[...document.querySelectorAll('button:not([disabled])')].find(b=>{
            const r=b.getBoundingClientRect();
            return r.width&&r.height&&!b.closest('.mz-store,.mz-info,.mz-account,#mz-banner')&&
              !b.matches('[data-remove-ads],[data-restore-purchases],[data-info],[data-info-close],[data-pause],[data-account]');
          });
          if(!b)return null;const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};
        });
        if(r)await page.touchscreen.tap(r.x,r.y);
        return !!r;
      };
      // Reach game over: idle play first; games whose runs survive idling expose __factory.endRun().
      const untilOver=async(timeout=25000)=>{
        const begin=Date.now();
        while(Date.now()-begin<timeout){
          const s=String((await state()).scene);
          if(/over|dead|lost|end/.test(s))return;
          if(/^play$|running/.test(s)){if(Date.now()-begin>3000)await page.evaluate(()=>window.__factory.endRun?.())}
          else if(!/pause|resolv/.test(s))await choose();
          await page.waitForTimeout(300);
        }
        throw Error('No game over within '+timeout/1000+'s (idle play). Add window.__factory.endRun() if a run survives idling.');
      };
      const scene=(pattern,timeout=5000)=>page.waitForFunction(pattern=>new RegExp(pattern,'i').test(window.__factory.getState().scene),pattern,{timeout});
      try{
        await page.goto(url+'?factory_test=1');
        await page.waitForSelector('[data-play]');
        await page.evaluate(()=>window.Accounts?.ready);
        await shot('menu');
        check(label+' visible menu controls',await page.evaluate(()=>[...document.querySelectorAll('button')].every(b=>{
          const r=b.getBoundingClientRect();return !r.width||!r.height||(r.left>=-1&&r.top>=-1&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1)
        })));
        if(await has('[data-guide]')){
          await tap('[data-guide]');await page.waitForTimeout(350);await shot('guide');
          check(label+' guide readable',await page.evaluate(()=>{const g=document.querySelector('.g-body');return !g||g.scrollWidth<=g.clientWidth+1}));
          await tap('[data-guide-close]');
        }
        await tap('[data-play]');await scene('^play$|running|gameplay');
        await page.waitForTimeout(420);await shot('gameplay');
        if(label==='iphone'){
          await page.evaluate(()=>{window.__frameTimes=[];let last=performance.now();function frame(now){window.__frameTimes.push(now-last);last=now;if(window.__frameTimes.length<120)requestAnimationFrame(frame)}requestAnimationFrame(frame)});
        }
        const start=await state();
        if(await has('[data-pause]')){
          if(label==='compact'){
            await page.evaluate(()=>{
              Object.defineProperty(document,'hidden',{configurable:true,value:true});
              document.dispatchEvent(new Event('visibilitychange'));
              delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));
            });
            await scene('pause');check('background transition pauses a run',true);
          }else{await tap('[data-pause]');await scene('pause')}
          const a=await state();await page.waitForTimeout(350);const b=await state();
          check(label+' pause freezes gameplay',a.score===b.score&&a.time===b.time);
          await tap('[data-resume]');await scene('^play$|running');
        }
        await ctx.setOffline(true);
        const beforeTap=await state();
        await page.touchscreen.tap(width/2,height*.60);await page.waitForTimeout(250);
        const after=await state();
        check(label+' offline progression',JSON.stringify(start)!==JSON.stringify(after));
        // Compare with the moment of the tap. A run that crashed into a hazard before the tap lands
        // (random course, no input for a few seconds) proves nothing either way: skip it, don't fail.
        const live=s=>/^play$|running/.test(String(s&&s.scene));
        if(typeof beforeTap.flips==='number'&&live(beforeTap)&&live(after))check(label+' tap flips cube',after.flips>beforeTap.flips);
        await ctx.setOffline(false);
        if(label==='iphone'){
          const metric=await page.evaluate(()=>({frames:window.__frameTimes.length,heap:performance.memory?.usedJSHeapSize}));
          check('browser renders frames',metric.frames>0,JSON.stringify(metric));
          const samples=[];
          const duration=60000;
          const begin=Date.now();let lastProgress=begin,prev='',restarts=0;
          await page.evaluate(()=>{window.__qaFrames=0;requestAnimationFrame(function tick(){window.__qaFrames++;requestAnimationFrame(tick)})});
          while(Date.now()-begin<duration){
            const snap=await state();
            const sig=JSON.stringify(snap);
            if(prev!==sig){lastProgress=Date.now();prev=sig}
            if(Date.now()-lastProgress>8000)throw Error('No observable progress for eight seconds in '+snap.scene);
            if(/over|dead|lost|end/.test(snap.scene)){
              if(await has('[data-retry],[data-play]')){
                await tap('[data-retry],[data-play]');restarts++;
              }
            } else if(/play|running/.test(snap.scene))await page.touchscreen.tap(width*(samples.length%2?.7:.3),height*.61);
            else if(!/pause|resolv|menu/.test(snap.scene))await choose();
            samples.push(await page.evaluate(()=>performance.memory?.usedJSHeapSize||0));
            await page.waitForTimeout(480);
          }
          const frames=await page.evaluate(()=>window.__qaFrames);
          const fps=Math.round(frames*1000/(Date.now()-begin));
          check('60s soak without a stalled scene',true);
          const detail=JSON.stringify({fps,restarts,peakJsBytes:Math.max(...samples)});
          checks.push({name:'Browser frame rate at least 25 fps',pass:fps>=25,severity:'warn',detail});
          log('Soak '+detail);
        }
        if(label==='android'){
          for(let run=0;run<3;run++){
            await untilOver();
            await page.waitForTimeout(600);
            if(!run)await shot('score');
            await tap('[data-retry],[data-play]');await scene('^play$|running');
            check('retry '+(run+1)+' returns to gameplay',true);
          }
          const best=(await state()).best;
          await page.reload();await page.waitForSelector('[data-play]');
          if(typeof best==='number')check('best survives restart',(await state()).best===best);
          if(await has('[data-daily]')){
            // An animated control never passes a stability wait. Hit-test a real tap,
            // including the disabled state, and assert the resulting scene.
            const dailyTap=async()=>{
              const r=await page.locator('[data-daily]').boundingBox();
              await page.touchscreen.tap(r.x+r.width/2,r.y+r.height/2);
            };
            await dailyTap();await scene('^play$');
            const daily=await state();
            await page.reload();await page.waitForSelector('[data-play]');
            check('daily attempt survives restart',(await state()).dailyAvailable===false);
            await dailyTap();await page.waitForTimeout(300);
            // The one ranked attempt is used: a second tap stays on the menu or starts an
            // unranked mode (e.g. practice), never another ranked daily run.
            const again=await state();
            check('daily blocks a second run',again.dailyAvailable===false&&(again.scene==='menu'||(!!again.mode&&again.mode!=='daily')),'scene '+again.scene+', mode '+again.mode);
            if(daily.dailySeed)check('daily seed stable',(await state()).dailySeed===daily.dailySeed);
          }
        }
        if(label==='compact'){
          await page.evaluate(()=>{for(const k of Object.keys(localStorage))localStorage.setItem(k,'{bad json')});
          await page.reload();await page.waitForSelector('[data-play]');await tap('[data-play]');await scene('^play$|running');
          check('corrupt save can start a run',true);
        }
      }catch(e){check(label+' interaction sequence',false,e.message.slice(0,250));await shot('failure').catch(()=>{})}
      finally{check(label+' runtime errors absent',!errors.length,errors.slice(0,3).join(', '));await ctx.close()}
    }
    return checks;
  }finally{await browser?.close();server.close();rmSync(temp,{recursive:true,force:true})}
}
