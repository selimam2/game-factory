// Game Factory server: dashboard + API + game previews + dev accounts backend.
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, createReadStream } from 'node:fs';
import { join, normalize, extname, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFactory } from './lib/factory.js';
import { createDevAccounts } from './lib/accounts-dev.js';

const ROOT = process.env.FACTORY_HOME || dirname(fileURLToPath(import.meta.url));
const CODE = dirname(fileURLToPath(import.meta.url));
const config = { port: 4321, model: null, concurrency: 2, maxQaRounds: 3, autoMergeNewGames: true,
  ...(existsSync(join(ROOT, 'config.json')) ? JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8')) : {}) };
const PORT = Number(process.env.PORT || config.port);

const factory = createFactory({ root: ROOT, code: CODE, port: PORT, config });
const accounts = createDevAccounts(join(factory.dirs.DATA, 'accounts.json'));

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.md': 'text/markdown; charset=utf-8' };

function sendFile(res, base, rel) {
  if (!base) return send(res, 404, 'not found');
  let p = normalize(join(base, decodeURIComponent(rel || 'index.html')));
  if (!p.startsWith(normalize(base + sep)) && p !== normalize(base)) return send(res, 403, 'forbidden');
  if (existsSync(p) && statSync(p).isDirectory()) p = join(p, 'index.html');
  if (!existsSync(p)) return send(res, 404, 'not found');
  res.writeHead(200, { 'Content-Type': MIME[extname(p).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  createReadStream(p).pipe(res);
}
function send(res, status, body) {
  const json = typeof body !== 'string';
  res.writeHead(status, { 'Content-Type': json ? 'application/json' : 'text/plain' });
  res.end(json ? JSON.stringify(body) : body);
}
async function readBody(req) {
  let b = '';
  for await (const c of req) { b += c; if (b.length > 1e6) throw new Error('body too large'); }
  return b ? JSON.parse(b) : {};
}

const sseClients = new Set();
factory.events.on('event', (e) => { const msg = `data: ${JSON.stringify(e)}\n\n`; for (const r of sseClients) r.write(msg); });

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  let m;
  try {
    // ---------------------------------------------------- dashboard
    if (req.method === 'GET' && (path === '/' || path.startsWith('/ui/'))) return sendFile(res, join(CODE, 'public'), path === '/' ? 'index.html' : path.slice(4));

    // ---------------------------------------------------- previews
    if ((m = path.match(/^\/play\/([\w-]+)\/(.*)$/))) return sendFile(res, factory.gameDir(m[1]), m[2]);
    if ((m = path.match(/^\/w\/([\w-]+)\/(.*)$/))) return sendFile(res, factory.previewDir(m[1]), m[2]);
    if ((m = path.match(/^\/runs\/([\w-]+)\/(.*)$/))) return sendFile(res, factory.runsDir(m[1]), m[2]);
    if ((m = path.match(/^\/(play|w)\/([\w-]+)$/))) { res.writeHead(302, { Location: path + '/' }); return res.end(); }

    // ---------------------------------------------------- dev accounts backend (same API as backend/aws/lambda)
    if ((m = path.match(/^\/acct\/v1(\/.*)$/))) {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const r = accounts.handle(req.method, m[1], req.headers, body);
      return send(res, r.status, r.body);
    }

    // ---------------------------------------------------- API
    if (path === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': hi\n\n');
      sseClients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
      return;
    }
    if (req.method === 'GET' && path === '/api/state') return send(res, 200, { ...factory.state(), config: { model: config.model, concurrency: config.concurrency, maxQaRounds: config.maxQaRounds, codemagicToken: factory.hasCodemagicToken() } });
    if (req.method === 'GET' && path === '/api/accounts') return send(res, 200, accounts.dump());
    if (req.method === 'GET' && (m = path.match(/^\/api\/jobs\/([\w-]+)\/log$/))) return send(res, 200, factory.log(m[1]));

    if (req.method === 'POST') {
      const body = await readBody(req);
      if (path === '/api/settings/provider') {
        if (!['codex','claude'].includes(body.provider)) return send(res,400,{error:'Choose Codex or Claude'});
        factory.setProvider(body.provider);
        return send(res,200,{ provider: body.provider });
      }
      if (path === '/api/games') {
        if (!body.idea || body.idea.trim().length < 5) return send(res, 400, { error: 'describe the game idea' });
        return send(res, 200, await factory.createGame(body.idea.trim()));
      }
      if (path === '/api/games/import') return send(res, 200, await factory.importGame(body.path, body.name));
      if ((m = path.match(/^\/api\/games\/([\w-]+)\/features$/))) {
        if (!body.request || body.request.trim().length < 5) return send(res, 400, { error: 'describe the feature' });
        return send(res, 200, factory.addFeature(m[1], body.request.trim()));
      }
      if ((m = path.match(/^\/api\/games\/([\w-]+)\/release$/))) return send(res,200,factory.prepareRelease(m[1]));
      if ((m = path.match(/^\/api\/games\/([\w-]+)\/package$/))) return send(res, 200, factory.packageAndroid(m[1]));
      if ((m = path.match(/^\/api\/games\/([\w-]+)\/ios$/))) return send(res, 200, factory.buildIos(m[1], body.workflow || 'ios-check'));
      if ((m = path.match(/^\/api\/games\/([\w-]+)\/ios-settings$/))) return send(res, 200, await factory.setIosSettings(m[1], body));
      if (path === '/api/settings/codemagic') { factory.setCodemagicToken(body.token); return send(res, 200, { ok: true, codemagicToken: factory.hasCodemagicToken() }); }
      if ((m = path.match(/^\/api\/jobs\/([\w-]+)\/(accept|reject|cancel|resume|revise|retry)$/))) {
        const [, id, action] = m;
        if (action === 'retry') return send(res,200,factory.retry(id));
        if (action === 'revise') factory.revise(id, String(body.notes || '').trim() || 'Polish and fix anything that feels off.');
        else await factory[action](id);
        return send(res, 200, factory.state().jobs[id]);
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 400, { error: e.message });
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`\n  🏭 Game Factory running at http://localhost:${PORT}\n`);
});
