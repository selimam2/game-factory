// Standalone signer. No keystore or password is ever passed to game code or Gradle.
import {readFileSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
export function eligible(report,meta,bytes,testing=false){
  if(!Array.isArray(report.checks)||!report.checks.length||report.failed!==0||
     report.checks.some(c=>!c.pass && c.severity!=='warn')) throw Error('Release QA failed or missing');
  const blocks=report.platforms.android.filter(t=>!testing||!t.startsWith('Complete manual'));
  if(blocks.length)throw Error('Release blocked: '+blocks.join('. '));
  if(createHash('sha256').update(bytes).digest('hex')!==meta.sha256)throw Error('Bundle differs from the assessed build');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(!process.argv[2])throw Error('Pass a release report directory');
  const dir=resolve(process.argv[2]),source=join(dir,'candidate-unsigned.aab');
  const json=f=>JSON.parse(readFileSync(join(dir,f),'utf8'));
  const test=process.argv.includes('--internal');
  eligible(json('report.json'),json('bundle.json'),readFileSync(source),test);
  const keystore=process.env.GF_UPLOAD_KEY;
  if(!keystore||!existsSync(keystore))throw Error('Set GF_UPLOAD_KEY to the private upload keystore path outside the project.');
  const alias=process.env.GF_UPLOAD_ALIAS||'upload';
  const bin=process.env.GF_JDK?join(process.env.GF_JDK,'bin','jarsigner'):'jarsigner';
  const output=join(dir,test?'internal.aab':'play-release.aab');
  if(existsSync(output))throw Error('Already signed. Create a new release for a new version number.');
  execFileSync(bin,['-keystore',keystore,'-signedjar',output,source,alias],{stdio:'inherit'});
  execFileSync(bin,['-verify',output],{stdio:'inherit'});
  console.log('Signed locally, no upload:',output);
}
