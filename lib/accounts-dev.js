// Local development implementation of the accounts API (same contract as
// backend/aws/lambda, the production Lambda). Stores data in data/accounts.json.
// Accepts store 'dev' receipts (simulated purchases) only.
//
//   accounts 1──n claims      accounts 1──n devices
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { nickname, checkBoard, MAX_SCORE, TOP, HttpError as CoreHttpError } from '../backend/aws/lambda/core.mjs';

export function createDevAccounts(file, { clock = Date.now } = {}) {
  let db = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { accounts: {}, devices: {}, claims: [] };
  db.scores ??= []; // {accountId, gameId, board, score, name, at}
  const persist = () => writeFileSync(file, JSON.stringify(db, null, 2));
  const id = (p) => p + '_' + randomBytes(9).toString('base64url');
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const now = () => new Date().toISOString();

  function hashPw(pw) { const salt = randomBytes(16); return salt.toString('hex') + ':' + scryptSync(pw, salt, 32).toString('hex'); }
  function checkPw(pw, stored) {
    const [salt, h] = stored.split(':');
    const a = scryptSync(pw, Buffer.from(salt, 'hex'), 32), b = Buffer.from(h, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }
  function newAccount() { const a = { id: id('acc'), kind: 'temp', email: null, createdAt: now() }; db.accounts[a.id] = a; return a; }
  function meFor(dev) {
    const a = db.accounts[dev.accountId];
    return {
      account: { id: a.id, kind: a.kind, email: a.email, name: a.name ?? null },
      devices: Object.values(db.devices).filter((d) => d.accountId === a.id)
        .map((d) => ({ id: d.id, platform: d.platform, name: d.name, lastSeen: d.lastSeen, current: d.id === dev.id })),
      claims: db.claims.filter((c) => c.accountId === a.id).map(({ gameId, sku, store, grantedAt }) => ({ gameId, sku, store, grantedAt })),
    };
  }
  // Moves claims from a temp account into `targetId`, then deletes the temp account if no phone uses it anymore.
  function mergeTempInto(fromId, targetId) {
    const from = db.accounts[fromId];
    if (!from || from.kind !== 'temp' || fromId === targetId) return;
    for (const c of db.claims.filter((c) => c.accountId === fromId)) {
      const dup = db.claims.some((x) => x.accountId === targetId && x.gameId === c.gameId && x.sku === c.sku);
      if (dup) c.accountId = null; // keep the store transaction reserved, owned by nobody
      else c.accountId = targetId;
    }
    db.claims = db.claims.filter((c) => c.accountId !== null || c.transactionId);
    // Scores follow the player; the better score wins where both played the same board.
    const target = db.accounts[targetId];
    for (const s of db.scores.filter((s) => s.accountId === fromId)) {
      const t = db.scores.find((x) => x.accountId === targetId && x.gameId === s.gameId && x.board === s.board);
      target.name ??= nickname();
      if (!t) Object.assign(s, { accountId: targetId, name: target.name });
      else if (s.score > t.score && !s.board.startsWith('daily:')) Object.assign(t, { score: s.score, at: s.at }); // daily: account's score stands
    }
    db.scores = db.scores.filter((s) => s.accountId !== fromId);
    if (!Object.values(db.devices).some((d) => d.accountId === fromId)) delete db.accounts[fromId];
  }
  function standing(gameId, board, score) {
    const list = db.scores.filter((s) => s.gameId === gameId && s.board === board);
    return { rank: list.filter((s) => s.score > score).length + 1, total: list.length };
  }

  class HttpError extends Error { constructor(status, msg, code) { super(msg); this.status = status; this.code = code; } }

  function auth(headers) {
    const t = (headers.authorization || '').replace(/^Bearer /, '');
    const dev = t && Object.values(db.devices).find((d) => d.tokenHash === sha(t));
    if (!dev || !db.accounts[dev.accountId]) throw new HttpError(401, 'unknown device', 'unauthorized');
    dev.lastSeen = now();
    return dev;
  }

  // (method, path, headers, body) -> {status, body}
  function handle(method, path, headers, body = {}) {
    try {
      const r = route(method, path, headers, body || {});
      persist();
      return { status: 200, body: r };
    } catch (e) {
      if (e instanceof HttpError || e instanceof CoreHttpError) return { status: e.status, body: { error: e.message, code: e.code } };
      throw e;
    }
  }

  function route(method, path, headers, body) {
    if (method === 'POST' && path === '/devices') {
      const a = newAccount();
      const token = randomBytes(32).toString('base64url');
      const d = { id: id('dev'), accountId: a.id, tokenHash: sha(token), platform: String(body.platform || 'web').slice(0, 20), name: String(body.name || '').slice(0, 60), createdAt: now(), lastSeen: now() };
      db.devices[d.id] = d;
      return { deviceToken: token, me: meFor(d) };
    }
    const dev = auth(headers);
    const acc = db.accounts[dev.accountId];

    if (method === 'GET' && path === '/me') return meFor(dev);

    if (method === 'POST' && path === '/claims') {
      const { gameId, sku, store, receipt = {} } = body;
      if (!gameId || !sku) throw new HttpError(400, 'gameId and sku required', 'bad_request');
      if (store !== 'dev') throw new HttpError(400, 'dev backend only accepts store "dev"', 'unsupported_store');
      const txn = `dev:${receipt.transactionId || ''}`;
      if (!receipt.transactionId) throw new HttpError(400, 'transactionId required', 'bad_request');
      const existing = db.claims.find((c) => c.transactionId === txn);
      if (existing && (existing.gameId !== gameId || existing.sku !== sku)) throw new HttpError(409, 'different game or product', 'invalid_receipt');
      const owns = db.claims.some((c) => c.accountId === acc.id && c.gameId === gameId && c.sku === sku);
      if (existing && existing.accountId && existing.accountId !== acc.id) {
        // Same rule as the Lambda: a guest owner (reinstalled or replaced phone) loses it to the receipt holder;
        // a registered owner keeps it and the player is told to log in.
        const owner = db.accounts[existing.accountId];
        if (owner && owner.kind !== 'temp') throw new HttpError(409, 'purchase belongs to another account: log in to it', 'claimed_elsewhere');
        if (!owns) { existing.accountId = acc.id; existing.grantedAt = now(); }
      }
      else if (existing && !existing.accountId && !owns) { existing.accountId = acc.id; existing.grantedAt = now(); } // ownerless receipt (deleted account): the purchaser re-claims it
      else if (!existing && !owns) db.claims.push({ id: id('clm'), accountId: acc.id, gameId, sku, store, transactionId: txn, grantedAt: now() });
      return meFor(dev);
    }

    if (method === 'POST' && path === '/account/register') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(email) || String(body.password || '').length < 8) throw new HttpError(400, 'valid email and 8+ char password required', 'bad_request');
      if (acc.kind === 'registered') throw new HttpError(400, 'already registered', 'already_registered');
      if (Object.values(db.accounts).some((a) => a.email === email)) throw new HttpError(409, 'email already registered', 'email_taken');
      Object.assign(acc, { kind: 'registered', email, passwordHash: hashPw(body.password), registeredAt: now() });
      return meFor(dev);
    }

    if (method === 'POST' && path === '/account/login') {
      const email = String(body.email || '').trim().toLowerCase();
      const target = Object.values(db.accounts).find((a) => a.email === email && a.kind === 'registered');
      if (!target || !checkPw(String(body.password || ''), target.passwordHash)) throw new HttpError(401, 'wrong email or password', 'bad_credentials');
      const old = dev.accountId;
      dev.accountId = target.id;
      mergeTempInto(old, target.id);
      return meFor(dev);
    }

    if (method === 'POST' && path === '/account/logout') {
      if (acc.kind !== 'registered') throw new HttpError(400, 'not logged in', 'not_registered');
      dev.accountId = newAccount().id;
      return meFor(dev);
    }

    // Leaderboards: same contract as backend/aws/lambda/core.mjs (any gameId is accepted here).
    if (method === 'POST' && path === '/scores') {
      const { gameId, board, score } = body;
      if (typeof gameId !== 'string' || !/^[\w-]{1,64}$/.test(gameId)) throw new HttpError(400, 'unknown game', 'unknown_game');
      checkBoard(board, clock(), true);
      if (!Number.isInteger(score) || score < 0 || score > MAX_SCORE) throw new HttpError(400, 'invalid score', 'bad_request');
      acc.name ??= nickname();
      let s = db.scores.find((x) => x.accountId === acc.id && x.gameId === gameId && x.board === board);
      if (!s) db.scores.push(s = { accountId: acc.id, gameId, board, score, name: acc.name, at: now() });
      else if (score > s.score && !board.startsWith('daily:')) Object.assign(s, { score, name: acc.name, at: now() }); // daily: first score stands
      return { board, name: acc.name, score: s.score, ...standing(gameId, board, s.score) };
    }
    let sm;
    if (method === 'GET' && (sm = path.match(/^\/scores\/([\w-]{1,64})\/([^/?]{1,60})$/))) {
      const gameId = sm[1], board = decodeURIComponent(sm[2]);
      checkBoard(board, clock(), false);
      const list = db.scores.filter((s) => s.gameId === gameId && s.board === board).sort((a, b) => b.score - a.score);
      let rank = 0;
      const top = list.slice(0, TOP).map((s, i) => {
        if (i === 0 || s.score !== list[i - 1].score) rank = i + 1;
        return { rank, name: s.name, score: s.score, me: s.accountId === acc.id };
      });
      const mine = list.find((s) => s.accountId === acc.id);
      return { board, total: list.length, top, me: mine ? { name: mine.name, score: mine.score, rank: standing(gameId, board, mine.score).rank } : null };
    }

    let m;
    if (method === 'DELETE' && (m = path.match(/^\/devices\/([\w-]+)$/))) {
      const other = db.devices[m[1]];
      if (!other || other.accountId !== acc.id) throw new HttpError(404, 'no such device', 'not_found');
      if (other.id === dev.id) throw new HttpError(400, 'use logout for this phone', 'bad_request');
      delete db.devices[other.id];
      return meFor(dev);
    }

    if (method === 'DELETE' && path === '/account') {
      for (const d of Object.values(db.devices)) if (d.accountId === acc.id) delete db.devices[d.id];
      // Claims become ownerless; only someone holding the store receipt (the purchaser) can re-claim them.
      for (const c of db.claims) if (c.accountId === acc.id) c.accountId = null;
      db.scores = db.scores.filter((s) => s.accountId !== acc.id);
      delete db.accounts[acc.id];
      return { deleted: true };
    }
    throw new HttpError(404, 'not found', 'not_found');
  }

  return { handle, dump: () => db };
}
