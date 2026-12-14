// Accounts API core: same contract as lib/accounts-dev.js (see backend/README.md).
// Storage and store verification are injected so the logic runs unchanged on
// DynamoDB in Lambda and on an in-memory store in tests.
//
// Items (one table, partition key `pk`; GSI "byAccount" on acct + gsk):
//   ACC#<id>              account   {id, kind: temp|registered, email, passwordHash, createdAt, registeredAt}
//   EMAIL#<email>         email     {accountId}            unique email -> account
//   TOK#<sha256(token)>   device    {id, acct, gsk: DEV#<id>, platform, name, createdAt, lastSeen}
//   CLM#<store>#<txn>     claim     {acct?, gsk: CLM#..., gameId, sku, store, transactionId, raw, grantedAt}
//                         acct is removed when ownerless, so a store transaction can never be reused by someone else.
//   SCR#<game>#<board>#<acct>  best score {acct, gsk: SCR#<game>#<board>, lb: <game>#<board>, lbs: score, name}
//                         GSI "leaderboard" on lb + lbs (number) ranks a board.
import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
export class HttpError extends Error {
  constructor(status, msg, code) { super(msg); this.status = status; this.code = code; }
}
const sha = (s) => createHash('sha256').update(s).digest('hex');
const newId = (p) => p + '_' + randomBytes(12).toString('base64url');
const now = () => new Date().toISOString();
const DAY = 86400000;
const conflict = (e) => e?.name === 'ConditionalCheckFailedException';

// Players get a generated nickname on their first score: no free text to moderate, no personal data.
const ADJ = ['Neon', 'Swift', 'Lucky', 'Brave', 'Cosmic', 'Electric', 'Silent', 'Turbo', 'Pixel', 'Crimson',
  'Golden', 'Frost', 'Shadow', 'Solar', 'Lunar', 'Rapid', 'Bright', 'Wild', 'Hyper', 'Mystic'];
const NOUN = ['Fox', 'Comet', 'Tiger', 'Falcon', 'Otter', 'Wolf', 'Panda', 'Raven', 'Lynx', 'Orca',
  'Gecko', 'Bolt', 'Spark', 'Nova', 'Drift', 'Pulse', 'Echo', 'Viper', 'Koala', 'Badger'];
export function nickname() { const r = randomBytes(3); return ADJ[r[0] % ADJ.length] + NOUN[r[1] % NOUN.length] + (10 + (r[2] % 90)); }

// Boards: "endless", "daily:2026-12-20", ... A daily board only takes scores within a day of the
// server's UTC date, which covers every timezone's local date (UTC-12 to UTC+14).
const BOARD = /^[a-z0-9_-]{1,20}(:[a-z0-9_-]{1,20})?$/;
export const MAX_SCORE = 10000000, TOP = 20;
export function checkBoard(board, nowMs, forWrite) {
  if (typeof board !== 'string' || !BOARD.test(board)) throw new HttpError(400, 'invalid board', 'bad_request');
  if (!board.startsWith('daily:')) return;
  const m = /^daily:(\d{4}-\d{2}-\d{2})$/.exec(board), t = m ? Date.parse(m[1] + 'T00:00:00Z') : NaN;
  if (isNaN(t)) throw new HttpError(400, 'invalid board', 'bad_request');
  if (forWrite && Math.abs(t - Math.floor(nowMs / DAY) * DAY) > DAY) throw new HttpError(400, 'this daily board is closed', 'board_closed');
}

async function hashPw(pw) {
  const salt = randomBytes(16);
  return 'scrypt:' + salt.toString('hex') + ':' + (await scrypt(pw, salt, 32)).toString('hex');
}
async function checkPw(pw, stored) {
  const [, salt, h] = String(stored || '').split(':');
  if (!salt || !h) return false;
  const a = await scrypt(pw, Buffer.from(salt, 'hex'), 32), b = Buffer.from(h, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * @param store  {get(pk), put(item, {ifAbsent}), update(pk, set, remove, {ifExists, ifAcct}), del(pk), byAccount(acct, prefix)}
 *               put with ifAbsent rejects with {code:'exists'} when the item exists.
 * @param verify {app_store(gameId, sku, receipt), google_play(gameId, sku, receipt)} -> {transactionId, raw}
 *               throw HttpError(402, ..., 'revoked') for refunded/canceled purchases.
 * @param opts   {allowDevReceipts, games: gameIds accepted for scores (null = any), clock: () => ms}
 * Leaderboard storage: store.top(lb, limit) -> items by lbs desc; store.countAbove(lb, score) -> count with lbs > score.
 * update(..., {ifBelow: n}) only writes when the item's lbs < n.
 */
export function createAccounts({ store, verify, allowDevReceipts = false, games = null, clock = Date.now, log = console }) {
  async function newAccount() {
    const a = { pk: 'ACC#' + newId('acc'), kind: 'temp', email: null, createdAt: now() };
    a.id = a.pk.slice(4);
    await store.put(a, { ifAbsent: true });
    return a;
  }
  const account = (id) => store.get('ACC#' + id);

  // The account index is eventually consistent, so merge in what this request just wrote (add)
  // and leave out what it just removed (drop). The calling device is always included.
  function settle(items, acctId, add, drop) {
    const byPk = new Map(items.map((i) => [i.pk, i]));
    for (const i of add) byPk.set(i.pk, i);
    return [...byPk.values()].filter((i) => i.acct === acctId && !drop.includes(i.pk));
  }
  async function me(dev, { add = [], drop = [] } = {}) {
    const acc = await account(dev.acct);
    if (!acc) throw new HttpError(401, 'unknown device', 'unauthorized');
    const devices = settle(await store.byAccount(acc.id, 'DEV#'), acc.id, [dev, ...add.filter((i) => i.gsk?.startsWith('DEV#'))], drop)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const claims = settle(await store.byAccount(acc.id, 'CLM#'), acc.id, add.filter((i) => i.gsk?.startsWith('CLM#')), drop);
    return {
      account: { id: acc.id, kind: acc.kind, email: acc.email ?? null, name: acc.name ?? null },
      devices: devices.map((d) => ({ id: d.id, platform: d.platform, name: d.name, lastSeen: d.lastSeen, current: d.id === dev.id })),
      claims: claims.map(({ gameId, sku, store: s, grantedAt }) => ({ gameId, sku, store: s, grantedAt })),
    };
  }

  async function auth(headers) {
    const h = headers.authorization || headers.Authorization || '';
    const token = h.replace(/^Bearer /, '');
    if (!token) throw new HttpError(401, 'missing device token', 'unauthorized');
    const dev = await store.get('TOK#' + sha(token));
    if (!dev) throw new HttpError(401, 'unknown device', 'unauthorized');
    dev.lastSeen = now();
    await store.update(dev.pk, { lastSeen: dev.lastSeen }).catch(() => {});
    return dev;
  }

  async function setOwner(claim, acct, extra = {}) {
    const set = { ...extra, acct };
    await store.update(claim.pk, set, [], { ifExists: true });
    Object.assign(claim, set);
  }
  const disown = (claim) => store.update(claim.pk, {}, ['acct'], { ifExists: true });

  async function ensureName(acc) {
    if (acc.name) return acc.name;
    acc.name = nickname();
    await store.update(acc.pk, { name: acc.name }, [], { ifExists: true });
    return acc.name;
  }
  const scorePk = (gameId, board, acctId) => 'SCR#' + gameId + '#' + board + '#' + acctId;
  // Daily boards are one attempt per day: the first score stands, so replaying (e.g. after a
  // reinstall) can't raise a rank. Other boards keep the account's best.
  const firstWins = (board) => board.startsWith('daily:');
  // Keeps the account's best score on a board (or the first, with firstOnly). Returns the stored score.
  async function writeBest(gameId, board, acc, score, firstOnly = false) {
    const pk = scorePk(gameId, board, acc.id), at = now();
    try {
      await store.put({ pk, acct: acc.id, gsk: 'SCR#' + gameId + '#' + board, lb: gameId + '#' + board, lbs: score, name: acc.name, gameId, board, at }, { ifAbsent: true });
      return score;
    } catch (e) { if (e.code !== 'exists') throw e; }
    if (firstOnly) return (await store.get(pk))?.lbs ?? score;
    try { await store.update(pk, { lbs: score, name: acc.name, at }, [], { ifBelow: score }); return score; }
    catch (e) { if (!conflict(e)) throw e; return (await store.get(pk))?.lbs ?? score; }
  }
  // Competition ranking: 1 + the number of strictly higher scores. The board index is eventually
  // consistent, so the count is clamped to include the caller's own fresh score.
  async function standing(lb, score) {
    const above = await store.countAbove(lb, score), total = await store.countAbove(lb, -1);
    return { rank: above + 1, total: Math.max(total, above + 1) };
  }

  // Moves claims of a temp account into target; duplicates become ownerless (receipt stays reserved).
  async function mergeTempInto(fromId, targetId, skipDevicePk) {
    const from = await account(fromId);
    if (!from || from.kind !== 'temp' || fromId === targetId) return [];
    const moved = [];
    const owned = new Set((await store.byAccount(targetId, 'CLM#')).map((c) => c.gameId + '#' + c.sku));
    for (const c of await store.byAccount(fromId, 'CLM#')) {
      if (c.acct !== fromId) continue;
      const key = c.gameId + '#' + c.sku;
      if (owned.has(key)) await disown(c);
      else { await setOwner(c, targetId); owned.add(key); moved.push(c); }
    }
    // Scores follow the player. Where both played the same board the better score wins, except on
    // daily boards, where the account's existing score stands (a guest replay can't raise it).
    const temp = await store.byAccount(fromId, 'SCR#');
    if (temp.length) {
      const target = await account(targetId), theirs = new Map((await store.byAccount(targetId, 'SCR#')).map((x) => [x.gsk, x.lbs]));
      await ensureName(target);
      for (const x of temp) {
        if (x.acct !== fromId) continue;
        const has = theirs.has(x.gsk);
        if (!has || (!firstWins(x.board) && !(theirs.get(x.gsk) >= x.lbs))) await writeBest(x.gameId, x.board, target, x.lbs);
        await store.del(x.pk);
      }
    }
    // Index lag can still list the phone that just left: ignore it.
    if (!(await store.byAccount(fromId, 'DEV#')).some((d) => d.pk !== skipDevicePk)) await store.del(from.pk);
    return moved;
  }

  // Recheck store purchases at most once a day. A store outage never removes ownership.
  async function refreshOwnership(acctId) {
    const due = (await store.byAccount(acctId, 'CLM#')).filter((c) => c.store !== 'dev' && Date.now() - (c.raw?.checked || 0) >= DAY);
    await Promise.all(due.map(async (c) => {
      try {
        if (c.store === 'google_play' && !c.raw?.purchaseToken) return;
        const receipt = c.store === 'google_play' ? c.raw : { transactionId: c.raw?.transactionId || c.transactionId };
        const r = await verify[c.store](c.gameId, c.sku, receipt);
        if (r.transactionId === c.transactionId) await store.update(c.pk, { raw: r.raw }, [], { ifAcct: acctId });
      } catch (e) {
        if (e instanceof HttpError && e.code === 'revoked') await store.update(c.pk, { raw: { revoked: true } }, ['acct'], { ifAcct: acctId });
        else log.warn('Purchase refresh unavailable', c.store, e?.message);
      }
    }));
  }

  async function route(method, path, headers, body) {
    if (method === 'POST' && path === '/devices') {
      const acc = await newAccount();
      const token = randomBytes(32).toString('base64url');
      const d = {
        pk: 'TOK#' + sha(token), id: newId('dev'), acct: acc.id,
        platform: String(body.platform || 'web').slice(0, 20), name: String(body.name || '').slice(0, 60),
        createdAt: now(), lastSeen: now(),
      };
      d.gsk = 'DEV#' + d.id;
      await store.put(d, { ifAbsent: true });
      return { deviceToken: token, me: await me(d) }; // me() always includes the calling device
    }

    const dev = await auth(headers);
    const acc = await account(dev.acct);
    if (!acc) throw new HttpError(401, 'unknown device', 'unauthorized');

    if (method === 'GET' && path === '/me') {
      await refreshOwnership(acc.id);
      return me(dev);
    }

    if (method === 'POST' && path === '/claims') {
      const { gameId, sku, store: storeName, receipt = {} } = body;
      if (!gameId || typeof gameId !== 'string' || sku !== 'remove_ads') throw new HttpError(400, 'gameId and sku required', 'bad_request');
      let v;
      if (storeName === 'app_store' || storeName === 'google_play') v = await verify[storeName](gameId, sku, receipt || {});
      else if (storeName === 'dev' && allowDevReceipts && receipt?.transactionId) v = { transactionId: 'dev:' + receipt.transactionId, raw: null };
      else throw new HttpError(400, 'unsupported store', 'unsupported_store');

      const pk = 'CLM#' + storeName + '#' + v.transactionId;
      const owns = (await store.byAccount(acc.id, 'CLM#')).some((c) => c.gameId === gameId && c.sku === sku);
      let existing = await store.get(pk);
      if (!existing && !owns) {
        const item = { pk, acct: acc.id, gsk: 'CLM#' + gameId + '#' + sku + '#' + storeName + '#' + v.transactionId, gameId, sku, store: storeName, transactionId: v.transactionId, raw: v.raw, grantedAt: now() };
        try { await store.put(item, { ifAbsent: true }); existing = item; }
        catch (e) { if (e.code !== 'exists') throw e; existing = await store.get(pk); }
      }
      if (existing) {
        if (existing.gameId !== gameId || existing.sku !== sku) throw new HttpError(409, 'different game or product', 'invalid_receipt');
        if (existing.acct && existing.acct !== acc.id) {
          // The caller holds a receipt the store just verified, so it is the purchaser. A guest
          // (temp) owner is a phone that reinstalled or was replaced: nobody can log into it again,
          // so the claim moves to the receipt holder. A registered owner keeps it (log in instead).
          const owner = await account(existing.acct);
          if (owner && owner.kind !== 'temp') throw new HttpError(409, 'purchase belongs to another account: log in to it', 'claimed_elsewhere');
          if (!owns) {
            // Conditional on the guest still owning it, so two phones racing can't both take it.
            try { await store.update(existing.pk, { acct: acc.id, grantedAt: now(), raw: v.raw }, [], { ifAcct: existing.acct }); }
            catch (e) { if (conflict(e)) throw new HttpError(409, 'Purchase was not linked. Refresh and retry.', 'claimed_elsewhere'); throw e; }
            Object.assign(existing, { acct: acc.id });
          }
        }
        // Ownerless (its account was deleted, or a duplicate on merge): the purchaser re-claims it.
        else if (!existing.acct && !owns) await setOwner(existing, acc.id, { grantedAt: now(), raw: v.raw });
      }
      const current = await me(dev, { add: existing ? [existing] : [] });
      if (!current.claims.some((c) => c.gameId === gameId && c.sku === sku))
        throw new HttpError(409, 'Purchase was not linked. Refresh and retry.', 'claimed_elsewhere');
      return current;
    }

    if (method === 'POST' && path === '/account/register') {
      const email = String(body.email || '').trim().toLowerCase();
      if (acc.kind === 'registered') throw new HttpError(400, 'already registered', 'already_registered');
      if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254 || String(body.password || '').length < 8 || String(body.password).length > 200)
        throw new HttpError(400, 'valid email and 8+ char password required', 'bad_request');
      try { await store.put({ pk: 'EMAIL#' + email, accountId: acc.id }, { ifAbsent: true }); }
      catch (e) { if (e.code === 'exists') throw new HttpError(409, 'email already registered', 'email_taken'); throw e; }
      await store.update(acc.pk, { kind: 'registered', email, passwordHash: await hashPw(String(body.password)), registeredAt: now() });
      return me(dev);
    }

    if (method === 'POST' && path === '/account/login') {
      const email = String(body.email || '').trim().toLowerCase();
      const link = email && await store.get('EMAIL#' + email);
      const target = link && await account(link.accountId);
      const ok = target && target.kind === 'registered' && await checkPw(String(body.password || ''), target.passwordHash);
      if (!ok) throw new HttpError(401, 'wrong email or password', 'bad_credentials');
      const old = dev.acct;
      await store.update(dev.pk, { acct: target.id });
      dev.acct = target.id;
      const moved = await mergeTempInto(old, target.id, dev.pk);
      return me(dev, { add: moved });
    }

    if (method === 'POST' && path === '/account/logout') {
      if (acc.kind !== 'registered') throw new HttpError(400, 'not logged in', 'not_registered');
      const fresh = await newAccount();
      await store.update(dev.pk, { acct: fresh.id });
      dev.acct = fresh.id;
      return me(dev);
    }

    if (method === 'POST' && path === '/scores') {
      const { gameId, board, score } = body;
      if (typeof gameId !== 'string' || !/^[\w-]{1,64}$/.test(gameId) || (games && !games.includes(gameId))) throw new HttpError(400, 'unknown game', 'unknown_game');
      checkBoard(board, clock(), true);
      if (!Number.isInteger(score) || score < 0 || score > MAX_SCORE) throw new HttpError(400, 'invalid score', 'bad_request');
      await ensureName(acc);
      const best = await writeBest(gameId, board, acc, score, firstWins(board));
      return { board, name: acc.name, score: best, ...(await standing(gameId + '#' + board, best)) };
    }

    const sm = path.match(/^\/scores\/([\w-]{1,64})\/([^/]{1,60})$/);
    if (method === 'GET' && sm) {
      const gameId = sm[1], board = decodeURIComponent(sm[2]), lb = gameId + '#' + board;
      checkBoard(board, clock(), false);
      const top = await store.top(lb, TOP);
      const mine = await store.get(scorePk(gameId, board, acc.id));
      let rank = 0;
      const rows = top.map((x, i) => {
        if (i === 0 || x.lbs !== top[i - 1].lbs) rank = i + 1;
        return { rank, name: x.name, score: x.lbs, me: x.acct === acc.id };
      });
      const meRow = mine && mine.acct === acc.id ? { name: mine.name, score: mine.lbs, ...(await standing(lb, mine.lbs)) } : null;
      const total = Math.max((await store.countAbove(lb, -1)), rows.length, meRow ? meRow.total : 0);
      if (meRow) delete meRow.total;
      return { board, total, top: rows, me: meRow };
    }

    const m = path.match(/^\/devices\/([\w-]+)$/);
    if (method === 'DELETE' && m) {
      if (m[1] === dev.id) throw new HttpError(400, 'use logout for this phone', 'bad_request');
      const other = (await store.byAccount(acc.id, 'DEV#')).find((d) => d.id === m[1]);
      if (!other) throw new HttpError(404, 'no such device', 'not_found');
      await store.del(other.pk);
      return me(dev, { drop: [other.pk] });
    }

    if (method === 'DELETE' && path === '/account') {
      for (const d of await store.byAccount(acc.id, 'DEV#')) await store.del(d.pk);
      // Claims become ownerless; only someone holding the store receipt (the purchaser) can re-claim them.
      for (const c of await store.byAccount(acc.id, 'CLM#')) await disown(c);
      for (const x of await store.byAccount(acc.id, 'SCR#')) await store.del(x.pk);
      if (acc.email) await store.del('EMAIL#' + acc.email);
      await store.del(acc.pk);
      return { deleted: true };
    }

    throw new HttpError(404, 'not found', 'not_found');
  }

  /** (method, path, headers, body) -> {status, body} */
  async function handle(method, path, headers = {}, body = {}) {
    try {
      return { status: 200, body: await route(method, path, headers, body || {}) };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.message, code: e.code } };
      log.error(e);
      return { status: 500, body: { error: 'internal error', code: 'internal' } };
    }
  }
  return { handle };
}
