import {mkdirSync,writeFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
// Generate each native density directly at its output resolution.
export async function storeArt(page,out,title) {
  const items=[['icon.png',1024,1024],['play-icon.png',512,512],['feature.png',1024,500],['splash.png',2732,2732]];
  for(const [name,n] of Object.entries({mdpi:48,hdpi:72,xhdpi:96,xxhdpi:144,xxxhdpi:192})){
    for(const kind of ['','_round','_foreground']){
      const width=kind==='_foreground'?n*2.25:n;
      items.push(['android/mipmap-'+name+'/ic_launcher'+kind+'.png',width,width]);
    }
  }
  for(const [name,w,h] of items){
    const image=await page.evaluate(({name,w,h,title})=>{
      const canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
      const c=canvas.getContext('2d',{alpha:name.includes('foreground')});
      const feature=w!==h, splash=name==='splash.png', fg=name.includes('foreground');
      if(!fg){
        const bg=c.createRadialGradient(w*.4,h*.45,0,w*.4,h*.45,w*.75);
        bg.addColorStop(0,'#162349'); bg.addColorStop(1,'#060817'); c.fillStyle=bg;c.fillRect(0,0,w,h);
      }
      c.save();c.translate(feature?250:w/2,h/2);
      const unit=h*(fg?.57:splash?.21:feature?.84:.96)/100;c.scale(unit,unit);
      const line=(color,width,pts)=>{
        c.beginPath();c.lineJoin='round';c.lineCap='round';
        pts.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));
        c.strokeStyle=color;c.shadowBlur=unit*4;c.shadowColor=color;c.lineWidth=width;c.stroke();
      };
      const cyan='#37f5ff',pink='#ff487d';
      if(/^glimflip$/i.test(title)){
        line(cyan,3,[[-31,22],[-31,-19]]);line(pink,3,[[31,-22],[31,19]]);
        line(pink,2,[[31,1],[20,10],[31,18]]);
        line(cyan,3,[[-27,21],[-14,9],[-4,16],[13,-7]]);
        c.translate(12,-12);c.rotate(.37);c.fillStyle='#ebffff';c.shadowColor=cyan;c.shadowBlur=unit*8;c.fillRect(-10,-10,20,20);
        c.fillStyle=cyan;c.fillRect(-6,-6,12,12);
      } else {
        c.fillStyle=cyan;c.textAlign='center';c.textBaseline='middle';c.font='900 48px Arial';c.fillText(title.slice(0,2).toUpperCase(),0,1,68);
      }
      c.restore();
      if(feature){
        c.fillStyle='#f2f9ff';c.font='900 85px Arial';c.textBaseline='middle';c.fillText(title,475,245,505);
        c.fillStyle='#37f5ff';c.fillRect(480,315,150,6);
      }
      return canvas.toDataURL().split(',')[1];
    },{name,w,h,title});
    const dest=join(out,name);mkdirSync(dirname(dest),{recursive:true});
    if(name==='icon.png'||name==='feature.png'){
      // Canvas PNGs include an alpha channel even for opaque images.
      await page.setViewportSize({width:w,height:h});
      await page.setContent('<body style="margin:0"><img style="display:block" src="data:image/png;base64,'+image+'"></body>');
      await page.evaluate(()=>document.images[0].decode());
      const png=await page.screenshot({path:dest});
      if(png[25]!==2)throw Error('Store asset needs 24-bit RGB');
    } else writeFileSync(dest,Buffer.from(image,'base64'));
  }
  // Replace stock Capacitor splash art across portrait and landscape resource variants.
  const {copyFileSync}=await import('node:fs');
  for(const dir of ['drawable',...['port','land'].flatMap(o=>['mdpi','hdpi','xhdpi','xxhdpi','xxxhdpi'].map(d=>'drawable-'+o+'-'+d))]){
    mkdirSync(join(out,'android',dir),{recursive:true});
    copyFileSync(join(out,'splash.png'),join(out,'android',dir,'splash.png'));
  }
}
