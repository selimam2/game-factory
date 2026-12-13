import {readFileSync as read,writeFileSync as write,cpSync} from 'node:fs';
import {join} from 'node:path';
export function configureAndroid(game, build, version, art) {
  const cfg=JSON.parse(read(join(game,'capacitor.config.json')));
  const appId=cfg.plugins.AdMob.appIdAndroid;
  if(!/^ca-app-pub-\d{16}~\d{10}$/.test(appId)) throw Error('Invalid Android AdMob app id');
  const root=join(game,'android');
  function edit(file,fn){const p=join(root,file);write(p,fn(read(p,'utf8')))}
  edit('variables.gradle',s=>s.replace(/(compileSdkVersion|targetSdkVersion)\s*=\s*\d+/g,'$1 = 36'));
  edit('build.gradle',s=>s.replace('com.android.tools.build:gradle:8.7.2','com.android.tools.build:gradle:8.10.1'));
  edit('app/build.gradle',s=>s.replace(/versionCode \d+/,'versionCode '+build).replace(/versionName "[^"]*"/,'versionName "'+version+'"'));
  edit('app/src/main/AndroidManifest.xml',s=>{
    s=s.replace('android:allowBackup="true"','android:allowBackup="false"');
    s=s.replace(/\s*<meta-data android:name="com\.google\.android\.gms\.ads\.APPLICATION_ID"[^>]*\/>/g,'');
    s=s.replace(/\s*<meta-data android:name="com\.google\.android\.gms\.ads\.DELAY_APP_MEASUREMENT_INIT"[^>]*\/>/g,'');
    return s.replace(/<application[^>]*>/,m=>m+'\n        <meta-data android:name="com.google.android.gms.ads.DELAY_APP_MEASUREMENT_INIT" android:value="true"/>\n        <meta-data android:name="com.google.android.gms.ads.APPLICATION_ID" android:value="'+appId+'"/>');
  });
  if(art) edit('app/src/main/res/values/ic_launcher_background.xml',s=>s.replace(/#[0-9a-f]+/i,'#090D23'));
  if(art) cpSync(art,join(root,'app/src/main/res'),{recursive:true});
}
