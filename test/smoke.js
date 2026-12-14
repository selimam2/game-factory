import { chromium } from 'playwright-core';
// Smoke test without any AI agents: accounts semantics + playtest of the template game.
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

// ------------------------------------------------------------ accounts model (leaderboard identities)
// Full contract in test/accounts-lambda.js; this is the dev backend the previews use.
{
  const A = createDevAccounts(join(home, 'acc.json'));
  const call = (tok, m, p, b) => A.handle(m, p, tok ? { authorization: 'Bearer ' + tok } : {}, b);
  const phone = () => { const r = call(null, 'POST', '/devices', { platform: 'android', name: 'Pixel' }); assert.equal(r.status, 200); return r.body; };

  const p1 = phone();
  assert.equal(p1.me.account.kind, 'temp'); assert.match(p1.me.account.name, /^guest_/); ok('new phone gets a guest account with a guest name');
  let r = call(p1.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't1' } });
  assert.equal(r.status, 410); ok('purchases are not stored by accounts');
  r = call(p1.deviceToken, 'POST', '/account/register', { username: 'Smoke_Test', email: 'A@x.com', password: 'password1' });
  assert.equal(r.body.account.kind, 'registered'); assert.equal(r.body.account.id, p1.me.account.id); assert.equal(r.body.account.name, 'Smoke_Test');
  ok('sign-up promotes the same account to its username');
  const p2 = phone();
  r = call(p2.deviceToken, 'POST', '/account/login', { login: 'smoke_test', password: 'password1' });
  assert.equal(r.body.account.id, p1.me.account.id); assert.equal(r.body.devices.length, 2);
  assert.ok(!A.dump().accounts[p2.me.account.id]); ok('login on a 2nd phone: n phones → 1 account, the guest is merged and removed');
  r = call(p1.deviceToken, 'DELETE', '/account');
  assert.equal(r.body.deleted, true); assert.equal(call(p1.deviceToken, 'GET', '/me').status, 401); ok('account deletion signs out its phones');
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
