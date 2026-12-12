import { chromium } from 'playwright-core';
// Smoke test without any AI agents: accounts/claims semantics + playtest of the template game.
// Usage: npm test
import { spawn } from 'node:child_process';
import { mkdtempSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createDevAccounts } from '../lib/accounts-dev.js';
import { playtest } from '../lib/playtest.js';

const CODE = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(join(tmpdir(), 'factory-test-'));
let pass = 0;
const ok = (name) => { pass++; console.log('  ✓', name); };

// ------------------------------------------------------------ accounts model
{
  const A = createDevAccounts(join(home, 'acc.json'));
  const call = (tok, m, p, b) => { const r = A.handle(m, p, tok ? { authorization: 'Bearer ' + tok } : {}, b); return r; };
  const phone = () => { const r = call(null, 'POST', '/devices', { platform: 'android', name: 'Pixel' }); assert.equal(r.status, 200); return r.body; };

  const p1 = phone();
  assert.equal(p1.me.account.kind, 'temp'); ok('new phone gets a temp account');
  let r = call(p1.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't1' } });
  assert.equal(r.body.claims.length, 1); ok('temp account can own a claim');
  r = call(p1.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'google_play', receipt: {} });
  assert.equal(r.status, 400); ok('dev backend rejects unverifiable store receipts');
  r = call(p1.deviceToken, 'POST', '/account/register', { email: 'A@x.com', password: 'password1' });
  assert.equal(r.body.account.kind, 'registered'); assert.equal(r.body.account.id, p1.me.account.id); assert.equal(r.body.claims.length, 1);
  ok('register upgrades the same account and keeps claims');

  const p2 = phone();
  call(p2.deviceToken, 'POST', '/claims', { gameId: 'g2', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't2' } });
  call(p2.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't3' } }); // duplicate sku
  r = call(p2.deviceToken, 'POST', '/account/login', { email: 'a@x.com', password: 'wrong-pass' });
  assert.equal(r.status, 401); ok('wrong password rejected');
  r = call(p2.deviceToken, 'POST', '/account/login', { email: 'a@x.com', password: 'password1' });
  assert.equal(r.body.account.id, p1.me.account.id);
  assert.deepEqual(r.body.claims.map((c) => c.gameId).sort(), ['g1', 'g2']);
  assert.equal(r.body.devices.length, 2);
  ok('login on 2nd phone: n phones → 1 account, temp claims merged without duplicates');
  assert.ok(!A.dump().accounts[p2.me.account.id]); ok('orphaned temp account removed after merge');

  const p3 = phone();
  r = call(p3.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't1' } });
  assert.equal(r.status, 409); ok('a receipt cannot be claimed by a second account');

  const p2dev = A.dump().devices; const p2id = Object.values(p2dev).find((d) => d.accountId === p1.me.account.id && d.id !== p1.me.devices[0].id).id;
  r = call(p1.deviceToken, 'DELETE', '/devices/' + p2id);
  assert.equal(r.body.devices.length, 1); assert.equal(call(p2.deviceToken, 'GET', '/me').status, 401);
  ok('registered user can unlink another phone');

  r = call(p1.deviceToken, 'POST', '/account/logout');
  assert.equal(r.body.account.kind, 'temp'); assert.equal(r.body.claims.length, 0); ok('logout gives the phone a fresh temp account');
  r = call(p1.deviceToken, 'POST', '/account/login', { email: 'a@x.com', password: 'password1' });
  assert.equal(r.body.claims.length, 2); ok('log back in restores claims');
  r = call(p1.deviceToken, 'DELETE', '/account');
  assert.equal(r.body.deleted, true); assert.equal(call(p1.deviceToken, 'GET', '/me').status, 401);
  r = call(phone().deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't1' } });
  assert.equal(r.status, 200); assert.equal(r.body.claims.length, 1);
  assert.equal(A.dump().claims.filter((c) => c.transactionId === 'dev:t1').length, 1);
  ok('account deletion removes account + phones; purchaser can re-claim the receipt');
}

// ------------------------------------------------------------ server + playtest of the template
const PORT = 4400 + Math.floor(Math.random() * 400);
const srv = spawn(process.execPath, [join(CODE, 'server.js')], { env: { ...process.env, FACTORY_HOME: home, CODEX_BIN: join(home,'missing-codex.exe'), PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => srv.stdout.on('data', (d) => String(d).includes('running') && r()));
try {
  const base = `http://127.0.0.1:${PORT}`;
  const gameDir = join(home, 'template-game');
  cpSync(join(CODE, 'template'), gameDir, { recursive: true });
  const imp = await (await fetch(base + '/api/games/import', { method: 'POST', body: JSON.stringify({ path: gameDir, name: 'template' }) })).json();
  assert.equal(imp.slug, 'template'); ok('import an existing game');
  const st = await (await fetch(base + '/api/state')).json();
  assert.ok(st.games.template); ok('state API');
  const choose = provider => fetch(base + '/api/settings/provider', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({provider})});
  assert.equal(st.provider,'codex');
  assert.equal((await choose('claude')).status,200);
  assert.equal((await choose('unsupported')).status,400);
  assert.equal((await (await fetch(base+'/api/state')).json()).provider,'claude');
  assert.equal((await (await choose('codex')).json()).provider,'codex');
  ok('provider defaults to Codex and allows switching only between Claude and Codex');
  const html = await (await fetch(base + '/ui/../../package.json')).text();
  assert.ok(!html.includes('playwright-core')); ok('static server blocks path traversal');

  const browser = await chromium.launch({channel:'chrome'});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(base);
    await page.locator('#idea').fill('Test a missing agent');
    await page.locator('#build').click();
    await page.getByRole('button',{name:'Discard'}).click();
    await page.getByRole('button',{name:'Retry with Codex'}).waitFor();
    await page.selectOption('#provider','claude');
    await page.getByRole('button',{name:'Retry with Claude'}).waitFor();
    await page.selectOption('#provider','codex');
    await page.getByRole('button',{name:'Retry with Codex'}).click();
    await page.getByRole('button',{name:'Resume with Codex'}).waitFor();
    const after = await (await fetch(base+'/api/state')).json();
    const jobs = Object.values(after.jobs);
    assert.equal(jobs.length,2);
    const retry = jobs.find(j=>j.retryOf);
    assert.equal(after.jobs[retry.retryOf].status,'rejected');
    assert.equal(retry.status,'failed');
    assert.equal(retry.slug,after.jobs[retry.retryOf].slug);
    assert.equal((await fetch(base+'/api/jobs/'+retry.id+'/retry',{method:'POST'})).status,400);
    ok('dashboard recovers from missing agent, discard and retry with the selected provider');
  } finally { await browser.close(); }

  const report = await playtest({ url: `${base}/play/template/index.html`, outDir: join(home, 'pt'), log: (t) => console.log('     ', t) });
  assert.equal(report.pass, true, 'template playtest should pass: ' + JSON.stringify(report.checks.filter((c) => !c.pass)));
  ok(`template game passes the phone playtest (${report.checks.length} checks, ${report.screenshots.length} screenshots)`);
  console.log('     screenshots in', join(home, 'pt'));
} finally {
  srv.kill();
}
console.log(`\n${pass} checks passed`);
if (!process.env.KEEP) rmSync(home, { recursive: true, force: true });
