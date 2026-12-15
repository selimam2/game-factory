// Accounts API core: same contract as lib/accounts-dev.js (see backend/README.md).
// Accounts are leaderboard identities only: purchases are owned by the player's App Store /
// Google Play account and checked on the phone, never stored here.
// Storage is injected so the logic runs unchanged on DynamoDB in Lambda and in memory in tests.
//
// Items (one table, partition key `pk`; GSI "byAccount" on acct + gsk):
//   ACC#<id>              account   {id, kind: temp|registered, name, username, email, passwordHash, createdAt, registeredAt}
//                         name is what leaderboards show: guest_<hex> for guests, the username once registered.
//   EMAIL#<email>         email     {accountId}            unique email -> account
//   USER#<username lc>    username  {accountId}            unique username (case-insensitive) -> account
//   TOK#<sha256(token)>   device    {id, acct, gsk: DEV#<id>, platform, name, createdAt, lastSeen}
//   SCR#<game>#<board>#<acct>  score {acct, gsk: SCR#<game>#<board>, lb: <game>#<board>, lbs: score, name, at}
//                         at = UTC ISO time the score was achieved. GSI "leaderboard" on lb + lbs ranks a board.
//                         rp = the game's replay of a daily attempt (JSON string, optional), for re-simulation.
//   ARCH#<game>#<board>   archive marker: the closed daily board was copied to cold storage.
//   CLM#...               legacy purchase claims (no longer used; removed with their account).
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

/** Name a guest shows on leaderboards until it signs up. */
export function guestName() { return 'guest_' + randomBytes(4).toString('hex'); }

// Usernames: 3-16 letters, digits or _, unique ignoring case. "guest…" is reserved for guests.
// A small blocklist keeps the obvious abuse off public boards (not a full moderation system).
const BLOCKED = ['admin', 'moderator', 'support', 'official', 'fuck', 'shit', 'cunt', 'nigg', 'fag', 'rape', 'nazi', 'hitler', 'porn', 'whore', 'slut', 'bitch', 'dick', 'pussy', 'cock', 'retard'];
export function checkUsername(u) {
  if (typeof u !== 'string' || !/^[A-Za-z0-9_]{3,16}$/.test(u)) throw new HttpError(400, 'username: 3-16 letters, digits or _', 'bad_username');
  const l = u.toLowerCase();
  if (l.startsWith('guest') || BLOCKED.some((b) => l.replace(/_/g, '').includes(b))) throw new HttpError(400, 'that username is not allowed', 'bad_username');
  return u;
}

// Boards: "endless", "daily:2026-12-20", ... A daily board only takes scores within a day of the
// server's UTC date, which covers every timezone's local date (UTC-12 to UTC+14).
const BOARD = /^[a-z0-9_-]{1,20}(:[a-z0-9_-]{1,20})?$/;
export const MAX_SCORE = 10000000, TOP = 20, AROUND = 2;
export function checkBoard(board, nowMs, forWrite) {
  if (typeof board !== 'string' || !BOARD.test(board)) throw new HttpError(400, 'invalid board', 'bad_request');
  if (!board.startsWith('daily:')) return;
  const m = /^daily:(\d{4}-\d{2}-\d{2})$/.exec(board), t = m ? Date.parse(m[1] + 'T00:00:00Z') : NaN;
  if (isNaN(t)) throw new HttpError(400, 'invalid board', 'bad_request');
  if (forWrite && Math.abs(t - Math.floor(nowMs / DAY) * DAY) > DAY) throw new HttpError(400, 'this daily board is closed', 'board_closed');
}
/**
 * Is the board current: endless-style boards always are; a daily board only while it still takes
 * scores (its date within a day of the server's UTC date, i.e. "today" somewhere). Renames on
 * sign-up or login only touch current boards: closed days are history and keep the name they had.
 */
export function isCurrent(board, nowMs) {
  if (!board.startsWith('daily:')) return true;
  try { checkBoard(board, nowMs, true); return true; } catch { return false; }
}
// Daily boards are one attempt per day: the first score stands. Other boards keep the best.
export const firstWins = (board) => board.startsWith('daily:');
/**
 * Optional per-game board allowlist (game_apps.<game>.boards): exact names, or prefixes ending in ':'
 * ('daily:' allows every daily board). Unset or null allows any valid board name.
 */
export function boardAllowed(allowed, board) {
  if (!Array.isArray(allowed)) return true;
  return allowed.some((b) => (b.endsWith(':') ? board.startsWith(b) : board === b));
}
/** When a score was achieved, UTC ISO. Phones may report it for scores queued offline: up to 48 h ago. */
export function achievedAt(value, nowMs) {
  const t = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return new Date(Number.isFinite(t) && t <= nowMs + 300000 && t >= nowMs - 2 * DAY ? Math.min(t, nowMs) : nowMs).toISOString();
}
/**
 * Which score an account keeps when a guest's score on the same board is merged into it:
 * daily boards keep the score achieved first (the later one is discarded), others keep the best.
 */
export function guestWins(board, guest, account) {
  if (!account) return true;
  return firstWins(board) ? guest.at < account.at : guest.score > account.score;
}
/** A daily attempt's replay, kept with its (first) score so it can be re-simulated: JSON, at most 12 KB. */
export function replayOf(board, replay) {
  if (!firstWins(board) || !replay || typeof replay !== 'object') return null;
  const s = JSON.stringify(replay);
  return s.length <= 12000 ? s : null;
}
/** A daily attempt whose replay shows no input at all (the cube was never flipped) isn't ranked. */
export function noInput(board, replay) {
  return firstWins(board) && !!replay && typeof replay === 'object' && Array.isArray(replay.flips) && replay.flips.length === 0;
}
/** Archive document for a board: rows ranked like the live board (competition ranking). */
export function boardDocument(gameId, board, rows, archivedAt) {
  let rank = 0;
  return {
    gameId, board, archivedAt, total: rows.length,
    rows: rows.map((x, i) => {
      if (i === 0 || x.score !== rows[i - 1].score) rank = i + 1;
      return { rank, name: x.name, score: x.score, at: x.at };
    }),
  };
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
 * @param store  {get(pk), put(item, {ifAbsent}), update(pk, set, remove, {ifExists, ifAcct, ifBelow}), del(pk),
 *               byAccount(acct, prefix), top(lb, limit), countAbove(lb, score), all(lb), near(lb, score, n)}
 *               put with ifAbsent rejects with {code:'exists'} when the item exists. all(lb): every row, best first.
 *               near: {above: the n closest higher scores (lowest first), same: up to n + 1 rows with this score,
 *               below: the n closest lower scores (highest first)}.
 * @param opts   {games: gameIds accepted for scores and archived (null = any, none archived), clock: () => ms}
 */
export function createAccounts({ store, games = null, boards = {}, clock = Date.now, log = console }) {
  async function newAccount() {
    const a = { pk: 'ACC#' + newId('acc'), kind: 'temp', email: null, name: guestName(), createdAt: now() };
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
    await ensureName(acc);
    const devices = settle(await store.byAccount(acc.id, 'DEV#'), acc.id, [dev, ...add], drop)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      account: { id: acc.id, kind: acc.kind, name: acc.name, username: acc.username ?? null, email: acc.email ?? null },
      devices: devices.map((d) => ({ id: d.id, platform: d.platform, name: d.name, lastSeen: d.lastSeen, current: d.id === dev.id })),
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

  // Accounts made before guest names existed get one on first use; registered ones show their username.
  async function ensureName(acc) {
    const want = acc.username || acc.name || guestName();
    if (acc.name !== want) { acc.name = want; await store.update(acc.pk, { name: want }, [], { ifExists: true }); }
    return acc.name;
  }
  // Promotion is a find-and-replace of the account's name on its current boards only (see isCurrent):
  // past days keep the name they were played under, like the archived copies.
  async function renameScores(acctId, name) {
    for (const x of await store.byAccount(acctId, 'SCR#'))
      if (x.acct === acctId && x.name !== name && isCurrent(x.board, clock())) await store.update(x.pk, { name }, [], { ifExists: true }).catch(() => {});
  }
  const scorePk = (gameId, board, acctId) => 'SCR#' + gameId + '#' + board + '#' + acctId;
  // Keeps the account's best score on a board (or the first, with firstOnly). Returns the stored score.
  async function writeBest(gameId, board, acc, score, at, firstOnly, rp) {
    const pk = scorePk(gameId, board, acc.id);
    try {
      await store.put({ pk, acct: acc.id, gsk: 'SCR#' + gameId + '#' + board, lb: gameId + '#' + board, lbs: score, name: acc.name, gameId, board, at, ...(rp ? { rp } : {}) }, { ifAbsent: true });
      return score;
    } catch (e) { if (e.code !== 'exists') throw e; }
    if (!firstOnly) {
      try { await store.update(pk, { lbs: score, name: acc.name, at }, [], { ifBelow: score }); return score; }
      catch (e) { if (!conflict(e)) throw e; }
    }
    const cur = await store.get(pk);
    if (cur && cur.name !== acc.name) await store.update(pk, { name: acc.name }, [], { ifExists: true }).catch(() => {});
    return cur?.lbs ?? score;
  }
  // Competition ranking: 1 + the number of strictly higher scores. The board index is eventually
  // consistent, so the count is clamped to include the caller's own fresh score.
  async function standing(lb, score) {
    const above = await store.countAbove(lb, score), total = await store.countAbove(lb, -1);
    return { rank: above + 1, total: Math.max(total, above + 1) };
  }

  // The players just above and below the caller, ranked (competition ranking: ties share a rank),
  // so a player outside the top sees where they stand: up to AROUND rows each side, plus ties.
  async function aroundMe(lb, mine, myRank) {
    const near = await store.near(lb, mine.lbs, AROUND);
    const rankOf = async (x) => (await store.countAbove(lb, x.lbs)) + 1;
    const row = async (x, rank) => ({ rank: rank ?? await rankOf(x), name: x.name, score: x.lbs, me: x.acct === mine.acct });
    const tied = near.same.filter((x) => x.acct !== mine.acct).slice(0, AROUND);
    return [
      ...await Promise.all(near.above.slice(0, AROUND).reverse().map((x) => row(x))),
      { rank: myRank, name: mine.name, score: mine.lbs, me: true },
      ...tied.map((x) => ({ rank: myRank, name: x.name, score: x.lbs, me: false })),
      ...await Promise.all(near.below.slice(0, AROUND).map((x) => row(x))),
    ];
  }

  // Login on a guest phone: the guest's scores join the account (see guestWins for boards both
  // played), under the account's name on current boards; then the guest is deleted once no phone uses it.
  async function mergeGuestInto(fromId, target, skipDevicePk) {
    const from = await account(fromId);
    if (!from || from.kind !== 'temp' || fromId === target.id) return;
    const name = await ensureName(target);
    for (const x of await store.byAccount(fromId, 'SCR#')) {
      if (x.acct !== fromId) continue;
      const pk = scorePk(x.gameId, x.board, target.id);
      const t = await store.get(pk);
      if (guestWins(x.board, { score: x.lbs, at: x.at || '' }, t && { score: t.lbs, at: t.at || '' }))
        await store.put({ ...x, pk, acct: target.id, name: isCurrent(x.board, clock()) ? name : x.name });
      await store.del(x.pk);
    }
    for (const c of await store.byAccount(fromId, 'CLM#')) await store.del(c.pk); // legacy claims
    // Index lag can still list the phone that just left: ignore it.
    if (!(await store.byAccount(fromId, 'DEV#')).some((d) => d.pk !== skipDevicePk)) await store.del(from.pk);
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

    if (method === 'GET' && path === '/me') return me(dev);

    // Purchases are no longer stored by the server: the phone's store account owns them.
    if (path === '/claims') throw new HttpError(410, 'purchases are restored from the App Store or Google Play', 'gone');

    if (method === 'POST' && path === '/account/register') {
      if (acc.kind === 'registered') throw new HttpError(400, 'already registered', 'already_registered');
      const username = checkUsername(body.username);
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254 || String(body.password || '').length < 8 || String(body.password).length > 200)
        throw new HttpError(400, 'valid email and 8+ char password required', 'bad_request');
      const userPk = 'USER#' + username.toLowerCase();
      try { await store.put({ pk: userPk, accountId: acc.id }, { ifAbsent: true }); }
      catch (e) { if (e.code === 'exists') throw new HttpError(409, 'username already taken', 'username_taken'); throw e; }
      try { await store.put({ pk: 'EMAIL#' + email, accountId: acc.id }, { ifAbsent: true }); }
      catch (e) {
        await store.del(userPk);
        if (e.code === 'exists') throw new HttpError(409, 'email already registered', 'email_taken');
        throw e;
      }
      await store.update(acc.pk, { kind: 'registered', email, username, name: username, passwordHash: await hashPw(String(body.password)), registeredAt: now() });
      await renameScores(acc.id, username);
      return me(dev);
    }

    if (method === 'POST' && path === '/account/login') {
      // Log in with the email or the username.
      const id = String(body.login ?? body.email ?? body.username ?? '').trim().toLowerCase();
      const link = id && await store.get((id.includes('@') ? 'EMAIL#' : 'USER#') + id);
      const target = link && await account(link.accountId);
      const ok = target && target.kind === 'registered' && await checkPw(String(body.password || ''), target.passwordHash);
      if (!ok) throw new HttpError(401, 'wrong login or password', 'bad_credentials');
      const old = dev.acct;
      await store.update(dev.pk, { acct: target.id });
      dev.acct = target.id;
      await mergeGuestInto(old, target, dev.pk);
      return me(dev);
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
      if (!boardAllowed(boards[gameId], board)) throw new HttpError(400, 'unknown board', 'unknown_board');
      if (!Number.isInteger(score) || score < 0 || score > MAX_SCORE) throw new HttpError(400, 'invalid score', 'bad_request');
      await ensureName(acc);
      // No input at all (an app opened and left to crash, e.g. an automated launch): accepted, never ranked.
      if (noInput(board, body.replay)) return { board, name: acc.name, score, rank: 0, total: await store.countAbove(gameId + '#' + board, -1), unranked: true };
      const best = await writeBest(gameId, board, acc, score, achievedAt(body.achievedAt, clock()), firstWins(board), replayOf(board, body.replay));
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
      const around = meRow ? await aroundMe(lb, mine, meRow.rank) : [];
      return { board, total, top: rows, me: meRow, around };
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
      for (const x of await store.byAccount(acc.id, 'SCR#')) await store.del(x.pk);
      for (const c of await store.byAccount(acc.id, 'CLM#')) await store.del(c.pk);
      if (acc.email) await store.del('EMAIL#' + acc.email);
      if (acc.username) await store.del('USER#' + acc.username.toLowerCase());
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

  /**
   * Copies closed daily boards (2-8 days old) of every configured game to cold storage, once each:
   * put(key, json) writes `daily/<gameId>/<yyyy-mm-dd>.json`. The live board stays readable.
   * Returns the keys written.
   */
  async function archive(put, nowMs = clock()) {
    const today = Math.floor(nowMs / DAY) * DAY, written = [];
    for (const gameId of games || []) {
      for (let k = 2; k <= 8; k++) {
        const date = new Date(today - k * DAY).toISOString().slice(0, 10), board = 'daily:' + date, mark = 'ARCH#' + gameId + '#' + board;
        if (await store.get(mark)) continue;
        // The leaderboard index doesn't project `at`: read it from the items (once a day, small boards).
        const items = await store.all(gameId + '#' + board), rows = [];
        for (let i = 0; i < items.length; i += 25) {
          rows.push(...await Promise.all(items.slice(i, i + 25).map(async (x) => {
            const full = x.at === undefined ? (await store.get(x.pk)) || x : x;
            return { name: full.name, score: full.lbs, at: full.at ?? null };
          })));
        }
        const key = 'daily/' + gameId + '/' + date + '.json';
        if (rows.length) { await put(key, JSON.stringify(boardDocument(gameId, board, rows, now()))); written.push(key); }
        try { await store.put({ pk: mark, archivedAt: now(), total: rows.length, key: rows.length ? key : null }, { ifAbsent: true }); }
        catch (e) { if (e.code !== 'exists') throw e; }
      }
    }
    return written;
  }
  return { handle, archive };
}
