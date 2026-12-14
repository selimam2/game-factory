import { provision, readSigning } from './testflight.js';
// The factory: games, jobs, queue and the agent pipeline.
import { readFileSync, writeFileSync, existsSync, mkdirSync, cpSync, appendFileSync, rmSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { runCodex } from './codex.js';
import { runAgent as runClaude } from './claude.js';
import { git, commitAll } from './git.js';
import { configureAndroid } from './android-release.js';
import { prepare, inspect } from './store-pack.js';
import { playtest } from './playtest.js';
import { codemagic, TERMINAL } from './codemagic.js';

export const STAGES = {
  new: [['design', 'Design'], ['build', 'Build'], ['qa', 'Playtest + QA'], ['ship', 'Merge']],
  feature: [['design', 'Spec'], ['build', 'Build'], ['qa', 'Playtest + QA'], ['ship', 'Ready for review']],
  package: [['package', 'Package Android']],
  release: [['assess','Release checks and artwork'],['package','Build Android bundle']],
  ios: [['push', 'Push to git'], ['build', 'Codemagic build'], ['artifacts', 'Download']],
};

export function createFactory({ root, code = root, port, config, runners = { codex: runCodex, claude: runClaude } }) {
  const DATA = join(root, 'data'), GAMES = join(root, 'games'), WORK = join(root, 'work');
  const TEMPLATE = join(code, 'template'), PROMPTS = join(code, 'prompts');
  for (const d of [DATA, GAMES, WORK, join(DATA, 'jobs')]) mkdirSync(d, { recursive: true });
  const STATE = join(DATA, 'state.json');
  const events = new EventEmitter();
  events.setMaxListeners(100);

  let state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { games: {}, jobs: {} };
  // Jobs cut off by a server restart are re-queued; finished stages are kept. (Usage-limit pauses stay 'interrupted'.)
  state.provider ??= 'codex';
  for (const job of Object.values(state.jobs)) {
    if (['new','feature'].includes(job.kind)) job.provider ??= 'claude';
  }
  const requeued = [];
  for (const j of Object.values(state.jobs)) {
    if (j.status !== 'running' && j.status !== 'queued') continue;
    for (const st of j.stages) if (st.status === 'running') st.status = 'pending';
    j.status = 'queued';
    requeued.push(j.id);
  }
  const save = () => writeFileSync(STATE, JSON.stringify(state, null, 2));
  // If the factory folder was moved, re-point games and job worktrees to where they are now.
  const relocations = [];
  for (const g of Object.values(state.games)) {
    if (!g.imported && !existsSync(g.path) && existsSync(join(GAMES, g.slug))) g.path = join(GAMES, g.slug);
  }
  for (const j of Object.values(state.jobs)) {
    if (j.worktree && !existsSync(j.worktree) && existsSync(join(WORK, j.id))) {
      j.worktree = join(WORK, j.id);
      if (state.games[j.slug]) relocations.push(git(state.games[j.slug].path, ['worktree', 'repair', j.worktree]).catch((e) => console.warn('worktree repair failed:', e.message)));
    }
  }
  save();

  const kills = new Map(); // jobId -> kill fn
  const SECRETS = join(DATA, 'secrets.json');
  const secrets = existsSync(SECRETS) ? JSON.parse(readFileSync(SECRETS, 'utf8')) : {};
  const saveSecrets = () => writeFileSync(SECRETS, JSON.stringify(secrets, null, 2));
  const cmToken = () => secrets.codemagicToken || process.env.CM_API_TOKEN;
  const now = () => new Date().toISOString();
  const newId = () => Date.now().toString(36).slice(-5) + randomBytes(2).toString('hex');

  const jobDir = (id) => { const d = join(DATA, 'jobs', id); mkdirSync(d, { recursive: true }); return d; };
  function log(job, kind, text) {
    const entry = { t: now(), kind, text, stage: job.currentStage };
    appendFileSync(join(jobDir(job.id), 'log.jsonl'), JSON.stringify(entry) + '\n');
    events.emit('event', { type: 'log', jobId: job.id, entry });
  }
  function update(job, patch = {}) {
    Object.assign(job, patch, { updatedAt: now() });
    save();
    events.emit('event', { type: 'job', job });
    if (job.slug && state.games[job.slug]) events.emit('event', { type: 'game', game: state.games[job.slug] });
  }
  const stage = (job, key) => job.stages.find((s) => s.key === key);
  function setStage(job, key, patch) {
    const s = stage(job, key);
    Object.assign(s, patch);
    if (patch.status === 'running') { s.startedAt = now(); job.currentStage = key; }
    if (patch.status === 'done' || patch.status === 'failed') s.endedAt = now();
    update(job);
  }

  function render(name, vars) {
    let t = readFileSync(join(PROMPTS, name), 'utf8');
    t = t.replace(/\{\{#(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, k, body) => (vars[k] ? body : ''));
    return t.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? ''));
  }

  async function agent(job, role, prompt, cwd, extra = {}) {
    log(job, 'agent', `▶ ${role} agent started (${job.provider})`);
    const codex = job.provider === 'codex';
    const runAgent = runners[job.provider];
    const res = await runAgent({
      cwd, prompt, model: (codex ? config.codexModel : config.model) || undefined, ...extra,
      systemPrompt: `You are the ${role} agent of an autonomous game studio. Work without asking questions: make reasonable decisions and note them. Work only inside ${cwd}.`,
      onEvent: (e) => log(job, e.kind, e.text),
      registerKill: (k) => kills.set(job.id, k),
    });
    kills.delete(job.id);
    if (job.status === 'canceled') throw new Error('canceled');
    if (res.usage) {
      const usage = job.codexUsage ??= { input: 0, output: 0, cached: 0 };
      usage.input += res.usage.input_tokens || 0;
      usage.output += res.usage.output_tokens || 0;
      usage.cached += res.usage.cached_input_tokens || 0;
      log(job, 'info', `Codex tokens: ${res.usage.input_tokens} input (${res.usage.cached_input_tokens || 0} cached), ${res.usage.output_tokens} output`);
    }
    job.costUsd = +(job.costUsd + res.costUsd).toFixed(4);
    log(job, 'agent', `■ ${role} agent finished (${res.turns} turns, ${(res.durationMs / 1000).toFixed(0)}s${res.costUsd ? `, $${res.costUsd.toFixed(2)}` : ''})`);
    if (res.isError) throw new Error(`${role} agent error: ${res.text.slice(0, 300)}`);
    return res;
  }

  // ------------------------------------------------------------------ games
  /** The designer sets appName in capacitor.config.json; fall back to the design doc's first heading. */
  function gameTitle(dir) {
    try {
      const n = JSON.parse(readFileSync(join(dir, 'capacitor.config.json'), 'utf8')).appName;
      if (n && n !== 'Factory Game') return n.slice(0, 40);
    } catch {}
    const doc = existsSync(join(dir, 'docs/design.md')) ? readFileSync(join(dir, 'docs/design.md'), 'utf8') : '';
    const h = (doc.match(/^#\s+(.+)$/m) || [])[1];
    return h ? h.replace(/[*_`]/g, '').split(/\s+[—–-]\s+|:\s/)[0].trim().slice(0, 40) : null;
  }

  const signingFile = join(DATA,'testflight.dpapi');
  const settingsFile = join(DATA,'testflight.json');
  const defaults = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile,'utf8')) : null;
  const provisioning = new Map();
  function setupSigning(game) {
    if (!game.ios?.autoSigning || game.ios.signingReady) return;
    if (provisioning.has(game.slug)) return provisioning.get(game.slug);
    const ios=game.ios;
    const task=(async()=>{
      let result;
      try {
        if (!cmToken()) result={status:'Waiting for Codemagic token'};
        else {
          const origin=await git(game.path,['remote','get-url','origin']).catch(()=>'');
          result=await provision({...await readSigning(signingFile),token:cmToken(),slug:game.slug,
            remote:origin||ios.remote,appId:ios.codemagicAppId});
          if (result.appId && !origin && game.ios===ios)
            await git(game.path,['remote','add','origin',result.remote]);
        }
      } catch { result={status:'Signing setup failed. Check Codemagic access and local signing settings. Retrying automatically.'}; }
      if (game.ios!==ios) return;
      if (result.appId) Object.assign(ios,{remote:result.remote,codemagicAppId:result.appId,signingReady:true});
      if (ios.signingStatus!==result.status || result.appId) {
        ios.signingStatus=result.status;
        save();
        events.emit('event',{type:'game',game});
      }
    })().finally(()=>provisioning.delete(game.slug));
    provisioning.set(game.slug,task);
    return task;
  }
  async function syncSigning() {
    for (const game of Object.values(state.games)) await setupSigning(game);
  }
  if (defaults) {
    const sync=()=>syncSigning().catch(()=>console.warn('Unable to save TestFlight setup'));
    setInterval(sync, 120000).unref();
    setTimeout(sync, 1000).unref();
  }

  function slugify(s) {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-').filter(Boolean).slice(0, 4).join('-').slice(0, 30) || 'game';
  }

  async function createGame(idea) {
    const slug = `${slugify(idea)}-${randomBytes(2).toString('hex')}`;
    const path = join(GAMES, slug);
    cpSync(TEMPLATE, path, { recursive: true });
    let ios;
    if (defaults) {
      const file=join(path,'store.json');
      const store=JSON.parse(readFileSync(file,'utf8'));
      store.iosBundleId=defaults.prefix+'.game'+slug;
      writeFileSync(file,JSON.stringify(store,null,2)+'\n');
      ios={autoSigning:true,bundleId:store.iosBundleId,signingStatus:'Waiting for GitHub integration',repo:defaults.owner+'/'+slug};
    }
    const accCfg = join(path, 'www/src/accounts.config.js');
    writeFileSync(accCfg, readFileSync(accCfg, 'utf8').replace('__GAME_ID__', slug));
    await git(path, ['init', '-q', '-b', 'main']);
    await commitAll(path, 'Start from Game Factory mobile template');
    state.games[slug] = { slug, ios, name: idea.slice(0, 40), idea, path, createdAt: now(), jobIds: [] };
    save();
    setupSigning(state.games[slug])?.catch(()=>console.warn('Unable to save signing status'));
    return enqueue({ kind: 'new', slug, request: idea });
  }

  /** Register an existing web game folder (must contain www/index.html). */
  async function importGame(path, name) {
    path = resolve(path);
    if (!existsSync(join(path, 'www', 'index.html'))) throw new Error('expected a project with www/index.html (Game Factory layout)');
    if (!existsSync(join(path, '.git'))) { await git(path, ['init', '-q', '-b', 'main']); await commitAll(path, 'Import into Game Factory'); }
    const slug = slugify(name || path.split(/[\\/]/).pop());
    state.games[slug] = { slug, name: name || slug, path, createdAt: now(), jobIds: [], imported: true };
    save();
    events.emit('event', { type: 'game', game: state.games[slug] });
    return state.games[slug];
  }

  function enqueue({ kind, slug, request, retryOf, workflow }) {
    const id = newId();
    const job = {
      id, kind, slug, request, retryOf, workflow, provider: ['new','feature'].includes(kind) ? state.provider : undefined, status: 'queued', createdAt: now(), costUsd: 0, qaRounds: [],
      stages: STAGES[kind].map(([key, label]) => ({ key, label, status: 'pending' })),
    };
    if (retryOf) state.jobs[retryOf].retriedBy = id;
    state.jobs[id] = job;
    state.games[slug].jobIds.unshift(id);
    update(job);
    pump();
    return job;
  }

  // ------------------------------------------------------------------ queue
  function pump() {
    const running = Object.values(state.jobs).filter((j) => j.status === 'running');
    if (running.length >= (config.concurrency || 2)) return;
    const busy = new Set(running.map((j) => j.slug));
    const next = Object.values(state.jobs)
      .filter((j) => j.status === 'queued' && !busy.has(j.slug))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (!next) return;
    update(next, { status: 'running', error: null });
    run(next).finally(() => { kills.delete(next.id); pump(); });
    pump();
  }

  async function run(job) {
    try {
      if (job.kind === 'release') await release(job);
      else if (job.kind === 'package') await packageAndroid(job);
      else if (job.kind === 'ios') await iosBuild(job);
      else await pipeline(job);
    } catch (e) {
      if (job.status === 'canceled') { log(job, 'info', 'Canceled.'); return; }
      const s = job.stages.find((s) => s.status === 'running');
      const limited = /hit your .*limit|usage limit|rate limit|overloaded|quota exceeded|too many requests|\b429\b/i.test(e.message);
      if (s) setStage(job, s.key, { status: limited ? 'pending' : 'failed', endedAt: now() });
      log(job, limited ? 'warn' : 'error', limited ? `Paused: ${e.message}. Switch agents or wait for the limit to reset, then resume. Finished stages are kept.` : e.message);
      update(job, { status: limited ? 'interrupted' : 'failed', error: e.message });
    }
  }

  // ------------------------------------------------------------------ pipeline
  async function pipeline(job) {
    const game = state.games[job.slug];
    const wt = join(WORK, job.id);
    const branch = `job-${job.id}`;
    if (!existsSync(wt)) {
      log(job, 'info', `Creating branch ${branch}`);
      await git(game.path, ['worktree', 'add', '-q', '-b', branch, wt, 'main']).catch(async (e) => {
        if (!/already exists/.test(e.message)) throw e;
        await git(game.path, ['worktree', 'add', '-q', wt, branch]);
      });
      update(job, { branch, worktree: wt });
    }
    const vars = { request: job.request, jobId: job.id, slug: job.slug, slugId: job.slug.replace(/[^a-z0-9]/g, ''), [job.kind]: true, new: job.kind === 'new', feature: job.kind === 'feature' };

    if (stage(job, 'design').status !== 'done') {
      setStage(job, 'design', { status: 'running' });
      const r = await agent(job, 'designer', render('designer.md', vars), wt);
      await commitAll(wt, `${job.kind === 'new' ? 'Design' : 'Spec'}: ${job.request.slice(0, 60)}`);
      if (job.kind === 'new') {
        game.name = gameTitle(wt) || game.name; save();
      }
      setStage(job, 'design', { status: 'done', note: r.text.slice(-400) });
    }

    if (stage(job, 'build').status !== 'done') {
      setStage(job, 'build', { status: 'running' });
      const r = await agent(job, 'engineer', render('builder.md', vars), wt);
      await commitAll(wt, `Build: ${job.request.slice(0, 60)}`);
      setStage(job, 'build', { status: 'done', note: r.text.slice(-400) });
    }

    if (stage(job, 'qa').status !== 'done') {
      setStage(job, 'qa', { status: 'running' });
      const max = config.maxQaRounds || 3;
      let verdict = null, report = null;
      for (let round = job.qaRounds.length + 1; round <= max; round++) {
        report = await runPlaytest(job, wt, round);
        const shotsAbs = report.screenshots.map((s) => '`' + join(report.dir, s.file).replace(/\\/g, '/') + '`').join(', ');
        const r = await agent(job, 'QA', render('qa.md', {
          ...vars, round, maxRounds: max,
          reportPath: join(report.dir, 'report.json').replace(/\\/g, '/'), screenshots: shotsAbs,
        }), wt, { addDirs: [report.dir] });
        const m = r.text.trim().match(/VERDICT:\s*(PASS|FIXED|FAIL)([^\n]*)\s*$/i);
        if (!m && job.provider === 'codex') throw new Error('Codex QA returned no verdict. Check the agent log and resume.');
        verdict = m ? m[1].toUpperCase() : 'FIXED';
        log(job, 'info', `QA verdict: ${verdict}${m && m[2] ? m[2] : ''}`);
        job.qaRounds[round - 1].verdict = verdict; save();
        if (verdict === 'FIXED') { await commitAll(wt, `QA fixes (round ${round})`); continue; }
        break; // PASS or FAIL
      }
      // If the last thing that happened was a fix, verify it with one more playtest.
      if (!report || verdict === 'FIXED') report = await runPlaytest(job, wt, job.qaRounds.length + 1);
      const ok = report.pass && (job.provider !== 'codex' || !!verdict) && verdict !== 'FAIL';
      update(job, { qaPassed: ok });
      setStage(job, 'qa', { status: 'done', note: ok ? 'Playtest green' : `Needs attention: ${report.failed} failing checks${verdict === 'FAIL' ? ', QA reported a blocker' : ''}` });
    }

    setStage(job, 'ship', { status: 'running' });
    if (job.kind === 'new' && job.qaPassed && config.autoMergeNewGames !== false) {
      await merge(job);
      setStage(job, 'ship', { status: 'done', note: 'Merged into main' });
      update(job, { status: 'done' });
    } else {
      setStage(job, 'ship', { status: 'done', note: 'Waiting for your review' });
      update(job, { status: 'review' });
      log(job, 'info', 'Ready for review: play it in the preview, then Accept or Reject.');
    }
  }

  async function runPlaytest(job, wt, round) {
    const dir = join(jobDir(job.id), 'playtest', `r${round}`);
    rmSync(dir, { recursive: true, force: true });
    log(job, 'info', `📱 Playtest round ${round} (390×844 touch)…`);
    const report = await playtest({ url: `http://127.0.0.1:${port}/w/${job.id}/index.html`, outDir: dir, log: (t) => log(job, 'check', t) });
    report.dir = dir;
    job.qaRounds[round - 1] = { round, pass: report.pass, failed: report.failed, warnings: report.warnings, screenshots: report.screenshots };
    update(job);
    log(job, 'info', `Playtest round ${round}: ${report.pass ? 'PASS' : 'FAIL'} (${report.failed} failing, ${report.warnings} warnings)`);
    return report;
  }

  async function merge(job) {
    const game = state.games[job.slug];
    await commitAll(job.worktree, 'Final touches');
    await git(game.path, ['-c', 'user.name=Game Factory', '-c', 'user.email=factory@localhost', 'merge', '--no-ff', '-q', '-m', `${job.kind === 'new' ? 'New game' : 'Feature'}: ${job.request.slice(0, 70)}`, job.branch])
      .catch(async (e) => { await git(game.path, ['merge', '--abort']).catch(() => {}); throw new Error(`merge conflict, rerun the feature on the latest main (${e.message.split('\n')[0]})`); });
    await cleanup(job, false);
    log(job, 'info', '✔ Merged into main');
  }

  async function cleanup(job, deleteBranch = true) {
    const game = state.games[job.slug];
    if (job.worktree && existsSync(job.worktree)) await git(game.path, ['worktree', 'remove', '--force', job.worktree]).catch(() => rmSync(job.worktree, { recursive: true, force: true }));
    await git(game.path, ['worktree', 'prune']).catch(() => {});
    await git(game.path, ['branch', deleteBranch ? '-D' : '-d', job.branch]).catch(() => {});
  }

  // ------------------------------------------------------------------ Android packaging
  function sh(job, cmd, cwd, env = {}) {
    return new Promise((resolvePromise, reject) => {
      log(job, 'tool', `$ ${cmd}`);
      const p = spawn(cmd, { cwd, shell: true, windowsHide: true, env: { ...process.env, ...env } });
      kills.set(job.id, () => p.kill());
      const out = (d) => String(d).split(/\r?\n/).filter((l) => l.trim()).slice(-3).forEach((l) => log(job, 'text', l.slice(0, 200)));
      p.stdout.on('data', out); p.stderr.on('data', out);
      p.on('close', (c) => (c === 0 ? resolvePromise() : reject(new Error(`${cmd} exited with ${c}`))));
    });
  }
  function androidSdk() {
    const c = [config.androidHome, process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android', 'Sdk')].filter(Boolean);
    return c.find((p) => existsSync(p));
  }
  /** Android Gradle needs JDK 17–21. Prefer config.javaHome, then a jdk* folder next to the SDK, then JAVA_HOME. */
  function androidJdk(sdk) {
    if (config.javaHome && existsSync(config.javaHome)) return config.javaHome;
    if (sdk) {
      const parent = dirname(sdk);
      const jdk = existsSync(parent) && readdirSync(parent).filter((d) => /^jdk-?(17|21)/i.test(d)).sort().pop();
      if (jdk) return join(parent, jdk);
    }
    return process.env.JAVA_HOME;
  }
  async function release(job) {
    const game=state.games[job.slug];
    setStage(job,'assess',{status:'running'});
    const out=join(DATA,'releases',job.slug,job.id);
    const oldBundle=join(out,'bundle.json');
    if(existsSync(oldBundle)) rmSync(oldBundle);
    const r=await prepare(game.path,job.slug,out,t=>log(job,'check',t));
    if(job.status==='canceled') throw Error('canceled');
    const summary={dir:out,failed:r.failed,warnings:r.warnings,total:r.checks.length,platforms:r.platforms};
    update(job,{assessment:summary});
    setStage(job,'assess',{status:'done',note:r.failed+' failed checks, '+r.warnings+' warnings'});
    if (!androidSdk()) {
      setStage(job,'package',{status:'done',note:'No SDK. Report and artwork only.'});
      return update(job,{status:'done'});
    }
    await packageAndroid(job);
  }
  async function packageAndroid(job) {
    const game = state.games[job.slug];
    const p = game.path;
    setStage(job, 'package', { status: 'running' });
    const acc = readFileSync(join(p, 'www/src/accounts.config.js'), 'utf8');
    if (/apiBase:\s*'auto'/.test(acc) && !/nativeApiBase:\s*'https:\/\//.test(acc)) log(job, 'warn', "accounts.config.js has no deployed backend for phones: the native app keeps Remove Ads on the phone only until you set nativeApiBase to the deployed accounts URL (terraform output api_base, see backend/README.md).");
    await sh(job, existsSync(join(p,'package-lock.json'))?'npm ci --no-audit --no-fund':'npm install --no-audit --no-fund', p);
    if (!existsSync(join(p, 'android'))) await sh(job, 'npx cap add android', p);
    // AdMob needs the app id in the manifest.
    const manifest = join(p, 'android/app/src/main/AndroidManifest.xml');
    if (existsSync(manifest)) {
      const cfg = JSON.parse(readFileSync(join(p, 'capacitor.config.json'), 'utf8'));
      const appId = cfg.plugins?.AdMob?.appIdAndroid;
      let xml = readFileSync(manifest, 'utf8');
      if (appId && !xml.includes('com.google.android.gms.ads.APPLICATION_ID')) {
        xml = xml.replace(/(<application[^>]*>)/, `$1\n        <meta-data android:name="com.google.android.gms.ads.APPLICATION_ID" android:value="${appId}"/>`);
        writeFileSync(manifest, xml);
        log(job, 'info', 'Added AdMob APPLICATION_ID to AndroidManifest.xml');
      }
    }
    await sh(job, 'npx cap sync android', p);
    const sdk = androidSdk();
    if (!sdk) {
      setStage(job, 'package', { status: 'done', note: 'Android project ready; install Android Studio to build the APK' });
      log(job, 'warn', `Android project generated at ${join(p, 'android')}. No Android SDK found: install Android Studio, then click Package again (or open the folder in Android Studio) to build an APK.`);
      return update(job, { status: 'done' });
    }
    const bundle = job.kind==='release';
    const meta=JSON.parse(readFileSync(join(p,'package.json'),'utf8'));
    const version=/^\d+\.\d+\.\d+$/.test(meta.version)?meta.version:'1.0.0';
    const build=Math.max((game.versionCode||1)+1,Math.floor(Date.now()/1000)-1577836800);
    game.versionCode=build; update(job,{build,version});
    const art=bundle?join(job.assessment.dir,'art','android'):null;
    configureAndroid(p,build,version,art);
    const jdk = androidJdk(sdk);
    log(job, 'info', `Building Android app with SDK ${sdk}${jdk ? ` and JDK ${jdk}` : ''}…`);
    const env = { ANDROID_HOME: sdk, ...(jdk ? { JAVA_HOME: jdk } : {}), ...(config.gradleHome ? { GRADLE_USER_HOME: config.gradleHome } : {}) };
    const gradlew = join(p, 'android', process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
    await sh(job, `"${gradlew}" ${bundle?'bundleRelease':'assembleDebug'} --max-workers=2`, join(p, 'android'), env);
    if (bundle) {
      const aab=join(job.assessment.dir,'candidate-unsigned.aab');
      cpSync(join(p,'android/app/build/outputs/bundle/release/app-release.aab'),aab);
      const manifest={sha256:createHash('sha256').update(readFileSync(aab)).digest('hex'),version,build,createdAt:now()};
      writeFileSync(join(job.assessment.dir,'bundle.json'),JSON.stringify(manifest,null,2));
      setStage(job,'package',{status:'done',note:'Unsigned candidate. Signing and review required.'});
      update(job,{status:'done',artifacts:[aab,join(job.assessment.dir,'report.md')]});
      return;
    }
    const apkDir = join(p, 'android/app/build/outputs/apk/debug');
    const apk = existsSync(apkDir) && readdirSync(apkDir).find((f) => f.endsWith('.apk'));
    setStage(job, 'package', { status: 'done', note: apk ? `APK: ${join(apkDir, apk)}` : 'Build finished' });
    update(job, { status: 'done', apk: apk ? join(apkDir, apk) : null });
  }

  // ------------------------------------------------------------------ iOS via Codemagic
  async function iosBuild(job) {
    const game = state.games[job.slug];
    const p = game.path;
    const workflow = job.workflow || 'ios-check';
    if (workflow==='ios-testflight') {
      if (game.ios?.autoSigning) {
        await setupSigning(game);
        if (!game.ios.signingReady) throw Error(game.ios.signingStatus);
      }
      const blocks=inspect(p,job.slug).platforms.ios;
      // TestFlight is where physical and sandbox checks happen.
      const missing=blocks.filter(t=>!t.startsWith('Complete manual'));
      if(missing.length) throw Error('TestFlight preflight: '+missing.join('. '));
      const report=await prepare(p,job.slug,join(DATA,'releases',job.slug,job.id),t=>log(job,'check',t));
      if(job.status==='canceled'||report.failed) throw Error('Resolve release QA failures before TestFlight.');
    }
    const cm = codemagic(cmToken());

    setStage(job, 'push', { status: 'running' });
    if (!existsSync(join(p, 'codemagic.yaml'))) {
      cpSync(join(TEMPLATE, 'codemagic.yaml'), join(p, 'codemagic.yaml'));
      log(job, 'info', 'Added codemagic.yaml from the template');
    }
    if (workflow === 'ios-sideload' && !readFileSync(join(p,'codemagic.yaml'),'utf8').includes('  ios-sideload:'))
      throw Error('This game has an older codemagic.yaml. Merge the ios-sideload workflow from the template before pushing.');
    const gi = join(p, '.gitignore');
    const ignore = existsSync(gi) ? readFileSync(gi, 'utf8') : '';
    const missing = ['ios/', 'android/', 'builds/', 'node_modules/'].filter((l) => !ignore.split(/\r?\n/).includes(l));
    if (missing.length) writeFileSync(gi, ignore.replace(/\s*$/, '\n') + missing.join('\n') + '\n');
    await commitAll(p, 'iOS build config (Codemagic)');
    const remote = await git(p, ['remote', 'get-url', 'origin']).catch(() => '');
    if (!remote) throw new Error('This game has no git remote. Create a private GitHub/GitLab/Bitbucket repo, add it to Codemagic, and set its URL in the iOS panel.');
    await sh(job, 'git push -u origin main', p, { GIT_TERMINAL_PROMPT: '0' });
    setStage(job, 'push', { status: 'done', note: remote });

    setStage(job, 'build', { status: 'running' });
    let appId = game.ios?.codemagicAppId;
    if (!appId) {
      const repoName = remote.replace(/\.git$/, '').split(/[/:]/).pop();
      const apps = await cm.listApps(repoName);
      const hit = apps.filter((a) => (a.appName || a.name || a.app_name || '').toLowerCase() === repoName.toLowerCase());
      const pick = hit.length === 1 ? hit[0] : apps.length === 1 ? apps[0] : null;
      if (!pick) throw new Error(`Could not find the Codemagic app for ${repoName} (${apps.length} matches). Add the repo in Codemagic and paste its app id in the iOS panel.`);
      appId = pick.id || pick._id;
      game.ios = { ...(game.ios || {}), codemagicAppId: appId }; save();
      log(job, 'info', `Using Codemagic app ${appId}`);
    }
    const buildId = await cm.startBuild(appId, workflow, 'main');
    update(job, { codemagic: { appId, buildId, url: cm.buildUrl(appId, buildId) } });
    log(job, 'info', `▶ Codemagic build started (${workflow}): ${cm.buildUrl(appId, buildId)}`);
    let canceled = false;
    kills.set(job.id, () => { canceled = true; cm.cancelBuild(buildId).catch(() => {}); });

    let last = null, b = null;
    const started = Date.now();
    while (true) {
      if (canceled || job.status === 'canceled') throw new Error('canceled');
      b = await cm.getBuild(buildId).catch((e) => { log(job, 'warn', e.message); return null; });
      const st = b?.status;
      if (st && st !== last) { log(job, 'check', `Codemagic: ${st}`); last = st; update(job, { codemagic: { ...job.codemagic, status: st } }); }
      if (st && TERMINAL.has(st)) break;
      if (Date.now() - started > 3 * 3600e3) throw new Error('Codemagic build did not finish within 3 hours');
      await new Promise((r) => setTimeout(r, Number(process.env.CODEMAGIC_POLL_MS || 20000)));
    }
    if (last !== 'finished') {
      setStage(job, 'build', { status: 'failed', note: last });
      throw new Error(`Codemagic build ${last}. Logs: ${cm.buildUrl(appId, buildId)}`);
    }
    setStage(job, 'build', { status: 'done', note: 'finished' });

    setStage(job, 'artifacts', { status: 'running' });
    const outDir = join(p, 'builds', String(buildId));
    mkdirSync(outDir, { recursive: true });
    const saved = [];
    for (const a of b.artifacts || []) {
      const url = a.short_lived_download_url || a.url;
      if (!url) continue;
      const name = (a.name || new URL(url).pathname.split('/').pop() || `artifact-${saved.length}`).replace(/[\\/:*?"<>|]/g, '_');
      const r = await fetch(url);
      if (!r.ok) { log(job, 'warn', `Could not download ${name}: HTTP ${r.status}`); continue; }
      writeFileSync(join(outDir, name), Buffer.from(await r.arrayBuffer()));
      saved.push(join(outDir, name));
      log(job, 'info', `⬇ ${name}`);
    }
    const ipa = saved.find((f) => f.endsWith('.ipa'));
    if (workflow === 'ios-sideload' && !ipa) throw Error('No IPA downloaded. Check the Codemagic build artifacts at '+cm.buildUrl(appId,buildId));
    setStage(job, 'artifacts', { status: 'done', note: saved.length ? outDir : 'no artifacts' });
    if (workflow === 'ios-testflight') log(job, 'info', 'Uploaded to App Store Connect: it appears in TestFlight after Apple finishes processing (usually 5–30 min).');
    update(job, { status: 'done', artifacts: saved, ipa: ipa || null });
  }

  if (requeued.length) { console.log(`Re-queued ${requeued.length} job(s) interrupted by the last shutdown`); setTimeout(pump, 500); }

  // ------------------------------------------------------------------ public API
  return {
    events, state: () => state,
    setProvider(provider) {
      if (!['codex','claude'].includes(provider)) throw new Error('Choose Codex or Claude');
      state.provider = provider;
      save();
      events.emit('event', {type:'provider', provider});
    },
    dirs: { DATA, GAMES, WORK },
    createGame,
    importGame,
    addFeature(slug, request) {
      if (!state.games[slug]) throw new Error('unknown game');
      return enqueue({ kind: 'feature', slug, request });
    },
    buildIos(slug, workflow) {
      if (!state.games[slug]) throw new Error('unknown game');
      if (!['ios-check', 'ios-sideload', 'ios-testflight'].includes(workflow)) throw new Error('unknown iOS workflow');
      if (!cmToken()) throw new Error('Set your Codemagic API token first');
      const job = enqueue({ kind: 'ios', slug, workflow, request: workflow === 'ios-testflight' ? 'iOS build → TestFlight' : workflow === 'ios-sideload' ? 'iPhone sideload (unsigned IPA)' : 'iOS compile check (simulator)' });
      job.workflow = workflow; save();
      return job;
    },
    async setIosSettings(slug, { remote, codemagicAppId }) {
      const game = state.games[slug];
      if (!game) throw new Error('unknown game');
      if (remote !== undefined) {
        remote = String(remote).trim();
        if (remote && !/^(https:\/\/|git@|file:\/\/)[\w.@:/~%-]+$/.test(remote)) throw new Error('remote must be an https://, git@ or file:// URL');
        const has = await git(game.path, ['remote', 'get-url', 'origin']).catch(() => '');
        if (remote) await git(game.path, has ? ['remote', 'set-url', 'origin', remote] : ['remote', 'add', 'origin', remote]);
        else if (has) await git(game.path, ['remote', 'remove', 'origin']);
      }
      if (game.ios?.autoSigning) {
        game.ios.signingReady=false;
        game.ios.signingStatus='Checking signing settings';
      }
      game.ios = { ...(game.ios || {}), ...(remote !== undefined ? { remote } : {}), ...(codemagicAppId !== undefined ? { codemagicAppId: String(codemagicAppId).trim() || null } : {}) };
      await setupSigning(game);
      save();
      events.emit('event', { type: 'game', game });
      return game;
    },
    setCodemagicToken(token) { secrets.codemagicToken = String(token || '').trim() || undefined; saveSecrets(); },
    hasCodemagicToken: () => !!cmToken(),
    prepareRelease(slug) {
      const game=state.games[slug];
      if(!game) throw Error('Unknown game');
      const jobs=game.jobIds.map(id=>state.jobs[id]);
      if(!game.imported&&!jobs.some(j=>j.kind==='new'&&j.status==='done')) throw Error('Merge the first game build before preparing a release.');
      const active=jobs.find(j=>j.kind==='release'&&['running','queued'].includes(j.status));
      return active||enqueue({kind:'release',slug,request:'Store assets, QA and unsigned Android candidate'});
    },
    packageAndroid(slug) {
      if (!state.games[slug]) throw new Error('unknown game');
      return enqueue({ kind: 'package', slug, request: 'Package for Android' });
    },
    async accept(id) {
      const job = state.jobs[id];
      if (!job || job.status !== 'review') throw new Error('job is not waiting for review');
      try { await merge(job); } catch (e) { log(job, 'error', e.message); throw e; }
      update(job, { status: 'done', acceptedAt: now() });
    },
    async reject(id) {
      const job = state.jobs[id];
      if (!job || !['review', 'failed', 'interrupted', 'canceled'].includes(job.status) || !['new','feature'].includes(job.kind)) throw new Error('job cannot be rejected now');
      await cleanup(job, true);
      log(job, 'info', 'Rejected: branch discarded.');
      update(job, { status: 'rejected' });
    },
    cancel(id) {
      const job = state.jobs[id];
      if (!job || !['running', 'queued'].includes(job.status)) throw new Error('job is not running');
      update(job, { status: 'canceled' });
      kills.get(id)?.();
    },
    retry(id) {
      const job = state.jobs[id];
      if (!job || job.status !== 'rejected' || !['new','feature'].includes(job.kind))
        throw new Error('Only discarded game or feature attempts can be retried. Resume unfinished jobs instead.');
      if (job.retriedBy) return state.jobs[job.retriedBy];
      const game = state.games[job.slug];
      const jobs = game.jobIds.map(key => state.jobs[key]);
      if (jobs.some(j => ['running','queued','review'].includes(j.status)))
        throw new Error('Finish the active job for this game before retrying.');
      if (job.kind === 'new' && jobs.some(j => j.kind === 'new' && j.status === 'done'))
        throw new Error('This game has already shipped. Request a feature instead.');
      return enqueue({kind:job.kind, slug:job.slug, request:job.request, retryOf:id});
    },
    resume(id) {
      const job = state.jobs[id];
      if (!job || !['failed', 'interrupted', 'canceled'].includes(job.status)) throw new Error('job cannot be resumed');
      for (const s of job.stages) if (s.status !== 'done') {
        s.status = 'pending'; delete s.startedAt; delete s.endedAt;
      }
      // An interrupted QA call has no verdict and must not consume the last QA attempt.
      if (stage(job,'qa')?.status === 'pending' && job.qaRounds.at(-1) && !job.qaRounds.at(-1).verdict)
        job.qaRounds.pop();
      if (['new','feature'].includes(job.kind)) job.provider = state.provider;
      update(job, { status: 'queued', error: null });
      pump();
    },
    /** Send the job back through QA with your notes (works on jobs waiting for review). */
    revise(id, notes) {
      const job = state.jobs[id];
      if (!job || job.status !== 'review') throw new Error('job is not waiting for review');
      job.request = `${job.request}\n\nREVISION REQUESTED BY THE PRODUCER: ${notes}`;
      stage(job, 'build').status = 'pending'; stage(job, 'qa').status = 'pending'; stage(job, 'ship').status = 'pending';
      job.provider = state.provider;
      job.qaRounds = [];
      update(job, { status: 'queued' });
      pump();
    },
    log(id) {
      const f = join(DATA, 'jobs', id, 'log.jsonl');
      return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    },
    previewDir(jobId) { const j = state.jobs[jobId]; return j && j.worktree && existsSync(j.worktree) ? join(j.worktree, 'www') : null; },
    gameDir(slug) { const g = state.games[slug]; return g ? join(g.path, 'www') : null; },
    runsDir(jobId) { return join(DATA, 'jobs', jobId, 'playtest'); },
  };
}
