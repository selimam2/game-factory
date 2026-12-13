import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createFactory } from '../lib/factory.js';

const root = mkdtempSync(join(tmpdir(),'factory-recovery-'));
const calls = [];
const runners = {
  claude: async () => { throw Error("You've hit your 5-hour limit"); },
  codex: async ({cwd,systemPrompt}) => {
    const designer = systemPrompt.includes('designer');
    calls.push(designer ? 'design' : 'build');
    if (!designer) throw Error('simulated build crash');
    writeFileSync(join(cwd,'docs/design.md'),'# Test design');
    return {text:'Designed',costUsd:0,turns:1,durationMs:1};
  }
};
const open = () => createFactory({root, code:process.cwd(), port:0, config:{ concurrency:1 }, runners});
async function settle(job) {
  for(let i=0;i<400 && ['running','queued'].includes(job.status);i++) await delay(50);
  assert.ok(!['running','queued'].includes(job.status), 'job did not settle');
}
try {
  delete process.env.CM_API_TOKEN;
  mkdirSync(join(root,'data'));
  writeFileSync(join(root,'data','testflight.json'),JSON.stringify({prefix:'com.studio',owner:'studio'}));
  let f=open();
  f.setProvider('claude');
  const first=await f.createGame('Recovery test game');
  const game=f.state().games[first.slug];
  assert.match(game.ios.bundleId,/^com\.studio\.gamerecovery-test-game-[a-f0-9]{4}$/);
  assert.equal(JSON.parse(readFileSync(join(game.path,'store.json'))).iosBundleId,game.ios.bundleId);
  assert.match(game.ios.signingStatus,/token/);
  await settle(first);
  assert.equal(first.status,'interrupted');
  assert.equal(first.stages[0].status,'pending');
  assert.ok(first.stages[0].endedAt);
  assert.throws(()=>f.retry(first.id));
  await f.reject(first.id);
  assert.equal(first.status,'rejected');
  assert.ok(!existsSync(first.worktree));
  f=open();
  f.setProvider('codex');
  const retry=f.retry(first.id);
  assert.equal(retry.provider,'codex');
  assert.equal(retry.slug,first.slug);
  assert.equal(retry.request,first.request);
  assert.notEqual(retry.id,first.id);
  assert.equal(f.retry(first.id).id,retry.id);
  await settle(retry);
  assert.equal(retry.status,'failed');
  assert.match(retry.error,/simulated build crash/);
  assert.equal(retry.stages[0].status,'done');
  assert.equal(retry.stages[1].status,'failed');
  assert.equal(Object.keys(f.state().games).length,1);
  assert.equal(Object.keys(f.state().jobs).length,2);
  assert.ok(f.log(first.id).some(e=>e.text.includes('5-hour limit')));
  f.resume(retry.id);
  await settle(retry);
  assert.deepEqual(calls,['design','build','build']);
  assert.equal(readFileSync(join(retry.worktree,'docs/design.md'),'utf8'),'# Test design');
  assert.equal(open().retry(first.id).id,retry.id);
  console.log('Recovery checks passed: limit, discard, restart, switch, retry, duplicate click, crash, resume and retained work');
} finally {
  rmSync(root,{recursive:true,force:true});
}
