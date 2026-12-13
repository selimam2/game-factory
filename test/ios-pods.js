// Exercise the actual Codemagic step after Capacitor regenerates the Pods project.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const yaml = readFileSync(process.argv[2] || 'template/codemagic.yaml', 'utf8').replaceAll('\r','');
const step = yaml.split('    - &cap_ios\n')[1].split('    - &plist\n')[0];
const afterSync = step.split('        npx cap sync ios\n')[1];
const script = afterSync.split("node <<'NODE'\n")[1].split('\n        NODE')[0];
const cwd = mkdtempSync(join(tmpdir(), 'factory-pods-'));
try {
  const dir = join(cwd, 'ios/App/Pods/Pods.xcodeproj');
  mkdirSync(dir, {recursive:true});
  const file = join(dir, 'project.pbxproj');
  const input = ['14.0','"14.0"','12','14.5','14.0','14.0','14.0','15.0','16.2','"17.0"'];
  const project = versions => versions.map(v => 'IPHONEOS_DEPLOYMENT_TARGET = '+v+';').join('\n') + '\nOTHER = 14.0;';
  writeFileSync(file, project(input));
  for (let i=0; i<2; i++) {
    execFileSync(process.execPath, ['-e',script], {cwd});
    assert.equal(readFileSync(file,'utf8'), project(['15.0','"15.0"','15.0','15.0','15.0','15.0','15.0','15.0','16.2','"17.0"']));
  }
  console.log('Generated Pods deployment targets passed');
} finally {
  rmSync(cwd, {recursive:true,force:true});
}
