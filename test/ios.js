// Offline test of the iOS (Codemagic) job: fake Codemagic API + local bare git remote.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, cpSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const CODE = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(join(tmpdir(), 'factory-ios-'));
let pass = 0;
const ok = (n) => { pass++; console.log('  ✓', n); };

// ---------------------------------------------------------------- fake Codemagic
const calls = [];
let buildPolls = 0, nextOutcome = 'finished', buildSeq = 0;
const IPA = Buffer.from('fake-simulator-zip');
const cm = createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const u = new URL(req.url, 'http://x');
  calls.push({ method: req.method, path: u.pathname, query: u.search, token: req.headers['x-auth-token'], body: body ? JSON.parse(body) : null });
  const json = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.headers['x-auth-token'] !== 'tok-123' && !u.pathname.startsWith('/dl/')) return json(401, { error: 'bad token' });
  if (req.method === 'GET' && u.pathname === '/user/apps') return json(200, { data: [{ id: 'app123', appName: 'remote' }] });
  if (req.method === 'POST' && u.pathname === '/apps/app123/builds') { buildPolls = 0; return json(202, { data: { id: `b${++buildSeq}` } }); }
  const m = u.pathname.match(/^\/builds\/(b\d+)$/);
  if (req.method === 'GET' && m) {
    buildPolls++;
    if (buildPolls === 1) return json(404, { error: 'not yet' });
    const st = ['queued', 'building', nextOutcome][Math.min(buildPolls - 2, 2)];
    return json(200, { data: { id: m[1], status: st, artifacts: st === 'finished' ? [{ name: 'App-simulator.zip', short_lived_download_url: `http://127.0.0.1:${cm.address().port}/dl/App-simulator.zip` }] : [] } });
  }
  if (u.pathname === '/dl/App-simulator.zip') { res.writeHead(200); return res.end(IPA); }
  json(404, { error: 'nope' });
});
await new Promise((r) => cm.listen(0, '127.0.0.1', r));

// ---------------------------------------------------------------- factory server
const PORT = 4800 + Math.floor(Math.random() * 400);
const srv = spawn(process.execPath, [join(CODE, 'server.js')], {
  env: { ...process.env, FACTORY_HOME: home, PORT: String(PORT), CODEMAGIC_API_BASE: `http://127.0.0.1:${cm.address().port}`, CODEMAGIC_POLL_MS: '50' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((r) => srv.stdout.on('data', (d) => String(d).includes('running') && r()));
const base = `http://127.0.0.1:${PORT}`;
const post = async (p, b) => { const r = await fetch(base + p, { method: 'POST', body: JSON.stringify(b || {}) }); const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; };
const waitJob = async (id) => { for (let i = 0; i < 200; i++) { const j = (await (await fetch(base + '/api/state')).json()).jobs[id]; if (!['queued', 'running'].includes(j.status)) return j; await new Promise((r) => setTimeout(r, 100)); } throw new Error('timeout'); };

try {
  // An "old" game without codemagic.yaml.
  const gameDir = join(home, 'oldgame');
  cpSync(join(CODE, 'template'), gameDir, { recursive: true });
  rmSync(join(gameDir, 'codemagic.yaml'));
  await post('/api/games/import', { path: gameDir, name: 'oldgame' });
  const remote = join(home, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);

  await assert.rejects(post('/api/games/oldgame/ios', { workflow: 'ios-check' }), /token/); ok('refuses to build without a Codemagic token');
  const st = await post('/api/settings/codemagic', { token: 'tok-123' });
  assert.equal(st.codemagicToken, true);
  const state = await (await fetch(base + '/api/state')).json();
  assert.ok(!JSON.stringify(state).includes('tok-123')); ok('token saved and never returned by the API');
  await assert.rejects(post('/api/games/oldgame/ios-settings', { remote: 'not a url; rm -rf' }), /remote must be/); ok('rejects malformed remote URLs');
  await post('/api/games/oldgame/ios-settings', { remote: pathToFileURL(remote).href });

  let job = await waitJob((await post('/api/games/oldgame/ios', { workflow: 'ios-check' })).id);
  assert.equal(job.status, 'done', job.error);
  ok('iOS check job completes: push → build → download');
  const files = execFileSync('git', ['--git-dir', remote, 'ls-tree', '--name-only', 'main']).toString();
  assert.match(files, /codemagic\.yaml/); ok('codemagic.yaml added to the old game and pushed to the remote');
  assert.match(readFileSync(join(gameDir, '.gitignore'), 'utf8'), /builds\//); ok('builds/ ignored in the game repo');
  const start = calls.find((c) => c.method === 'POST' && c.path === '/apps/app123/builds');
  assert.deepEqual(start.body, { workflow_id: 'ios-check', branch: 'main' }); assert.equal(start.token, 'tok-123');
  ok('starts the right workflow on main with the token header (app id found by repo name)');
  assert.equal(job.artifacts.length, 1); assert.ok(existsSync(job.artifacts[0])); assert.deepEqual(readFileSync(job.artifacts[0]), IPA);
  ok('artifact downloaded into games/<slug>/builds/<buildId>/');
  assert.equal(job.codemagic.status, 'finished'); assert.match(job.codemagic.url, /codemagic\.io\/app\/app123\/build\/b1/);

  nextOutcome = 'failed';
  job = await waitJob((await post('/api/games/oldgame/ios', { workflow: 'ios-testflight' })).id);
  assert.equal(job.status,'failed'); assert.match(job.error,/TestFlight preflight/);
  ok('blocks TestFlight before pushing sample ads or missing backend settings');
  job = await waitJob((await post('/api/games/oldgame/ios', { workflow: 'ios-check' })).id);
  assert.equal(job.status, 'failed'); assert.match(job.error, /failed.*codemagic\.io\/app\/app123\/build\/b2/);
  ok('a failed Codemagic build fails the job with a link to its logs');
  nextOutcome='finished';
  job=await waitJob((await post('/api/games/oldgame/ios',{workflow:'ios-sideload'})).id);
  assert.equal(job.status,'failed'); assert.match(job.error,/No IPA downloaded/);
  assert.equal(calls.filter(c=>c.method==='POST'&&c.path.endsWith('/builds')).at(-1).body.workflow_id,'ios-sideload');
  ok('sideload rejects a simulator ZIP and requests the device workflow');
  assert.equal(calls.filter((c) => c.path === '/user/apps').length, 1); ok('app id remembered after the first lookup');
} finally {
  srv.kill(); cm.close();
}
console.log(`\n${pass} iOS checks passed`);
if (!process.env.KEEP) rmSync(home, { recursive: true, force: true });
