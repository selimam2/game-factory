// App Store screenshots at the exact sizes App Store Connect asks for (6.7" iPhone, 12.9" iPad),
// taken from the real game in a phone-sized browser with the local dev accounts backend and no ad banner.
import {chromium} from 'playwright-core';
import {createServer} from 'node:http';
import {mkdirSync,mkdtempSync,readFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createDevAccounts} from './accounts-dev.js';

export const DEVICES=[['iphone67',430,932,3],['ipad129',1024,1366,2]];

export function serveGame(game){
  const accounts=createDevAccounts(join(mkdtempSync(join(tmpdir(),'shots-')),'accounts.json'));
  const base=resolve(game,'www');
  const server=createServer(async(req,res)=>{
    try{
      const path=new URL(req.url,'http://localhost').pathname;
      if(path.startsWith('/acct/v1/')){
        let body='';for await(const part of req)body+=part;
        const r=accounts.handle(req.method,path.slice(8),req.headers,JSON.parse(body||'{}'));
        res.writeHead(r.status,{'Content-Type':'application/json'});res.end(JSON.stringify(r.body));return;
      }
      const file=resolve(base,path==='/'?'index.html':decodeURIComponent(path.slice(1)));
      if(!file.startsWith(base+sep))throw Error();
      let data=readFileSync(file);
      // Never reach the production accounts backend from a browser.
      if(file===join(base,'src','accounts.config.js'))data=Buffer.concat([data,Buffer.from("\nwindow.ACCOUNTS_CONFIG.apiBase='auto';")]);
      const type={js:'text/javascript',css:'text/css',html:'text/html',png:'image/png',svg:'image/svg+xml',json:'application/json'}[file.split('.').pop()];
      res.setHeader('Content-Type',type||'application/octet-stream');res.end(data);
    }catch{res.writeHead(404);res.end()}
  });
  return new Promise(r=>server.listen(0,'127.0.0.1',()=>r({server,url:'http://127.0.0.1:'+server.address().port+'/'})));
}

/** Writes <out>/<device>-<n>-<name>.png. Returns the file list. */
export async function storeScreenshots(game,out,log=console.log){
  mkdirSync(out,{recursive:true});
  const {server,url}=await serveGame(game);
  const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
  const files=[];
  try{
    for(const [device,width,height,dpr] of DEVICES){
      const ctx=await browser.newContext({viewport:{width,height},deviceScaleFactor:dpr,hasTouch:true,isMobile:true});
      const page=await ctx.newPage();
      const shot=async(n,name)=>{
        const f=join(out,`${device}-${n}-${name}.png`);
        await page.screenshot({path:f,style:'#mz-banner,.mz-banner{visibility:hidden !important}'});
        files.push(f);log('screenshot '+f);
      };
      await page.goto(url+'?factory_test=1');
      await page.waitForSelector('[data-play]');
      await page.evaluate(()=>window.Accounts?.ready);
      await page.waitForTimeout(800);
      await shot(1,'menu');
      await page.locator('[data-play]').first().tap();
      // Play like a thumb: drag around the lower middle (steering games) with short taps (tap games),
      // pick the first option on choice screens and restart after a game over, so shots show real action.
      const play=async ms=>{
        const end=Date.now()+ms;
        for(let i=0;Date.now()<end;i++){
          const scene=String(await page.evaluate(()=>window.__factory?.getState?.().scene).catch(()=>''));
          if(/over|dead|lost|end/i.test(scene)){
            const again=page.locator('[data-retry],[data-play]').first();
            if(await again.isVisible().catch(()=>false))await again.tap();
          } else if(!/^play$|running|pause|resolv|menu/i.test(scene)){
            const r=await page.evaluate(()=>{
              const b=[...document.querySelectorAll('button:not([disabled])')].find(b=>{const r=b.getBoundingClientRect();
                return r.width&&!b.closest('.mz-store,.mz-info,.mz-account')&&!b.matches('[data-pause],[data-info],[data-remove-ads],[data-restore-purchases]')});
              if(!b)return null;const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};
            });
            if(r)await page.touchscreen.tap(r.x,r.y);
          } else {
            const a=(i*0.9)%(2*Math.PI), x=width*(0.5+0.22*Math.cos(a)), y=height*(0.6+0.12*Math.sin(a));
            await page.mouse.move(width/2,height*0.6);await page.mouse.down();
            await page.mouse.move(x,y,{steps:4});await page.waitForTimeout(220);await page.mouse.up();
          }
          await page.waitForTimeout(120);
        }
      };
      await play(15000);await shot(2,'play');
      await play(20000);await shot(3,'action');
      // Results: games that can end a run on demand (__factory.endRun) get a game-over shot too.
      if(await page.evaluate(()=>!!window.__factory?.endRun)){
        await page.evaluate(()=>window.__factory.endRun());
        await page.waitForFunction(()=>/over|dead|lost|end/i.test(window.__factory.getState().scene),null,{timeout:15000}).catch(()=>{});
        await page.waitForTimeout(1800);
        await shot(4,'results');
      }
      await ctx.close();
    }
  }finally{await browser.close();server.close();}
  return files;
}
