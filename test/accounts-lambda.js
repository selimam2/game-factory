// Accounts backend (leaderboard identities): the Lambda core on an in-memory store that mimics
// DynamoDB (conditional writes, sparse account index), run with an always-fresh index and with a
// lagging one (index reads see only the state at the start of each request, the worst case
// DynamoDB's eventually consistent GSI allows), and the dev backend used by previews, on the same
// scenarios so both keep one contract.
import assert from 'node:assert/strict';
import { createAccounts } from '../backend/aws/lambda/core.mjs';
import { createDevAccounts } from '../lib/accounts-dev.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ok = (m) => console.log('  ✓ ' + m);
const clone = (o) => structuredClone(o);
const GUEST = /^guest_[0-9a-f]{8}$/;

export function memoryStore({ lag }) {
  const items = new Map();
  let index = new Map();
  const byScore = (lb) => [...index.values()].filter((i) => i.lb === lb).sort((a, b) => b.lbs - a.lbs);
  // The leaderboard index projects keys, name and acct only (see terraform), like DynamoDB would.
  const projected = ({ pk, lb, lbs, name, acct }) => ({ pk, lb, lbs, name, acct });
  const store = {
    items,
    async get(pk) { return items.has(pk) ? clone(items.get(pk)) : null; },
    async put(item, { ifAbsent = false } = {}) {
      if (ifAbsent && items.has(item.pk)) throw Object.assign(new Error('exists'), { code: 'exists' });
      items.set(item.pk, clone(item));
      if (!lag) index = items;
    },
    async update(pk, set = {}, remove = [], { ifExists = false, ifAcct, ifBelow } = {}) {
      const cur = items.get(pk);
      const fail = () => Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
      if ((ifExists || ifAcct !== undefined || ifBelow !== undefined) && !cur) throw fail();
      if (ifAcct !== undefined && cur.acct !== ifAcct) throw fail();
      if (ifBelow !== undefined && !(cur.lbs < ifBelow)) throw fail();
      const next = { ...(cur || { pk }), ...clone(set) };
      for (const k of remove) delete next[k];
      items.set(pk, next);
      if (!lag) index = items;
    },
    async del(pk) { items.delete(pk); if (!lag) index = items; },
    async byAccount(acct, prefix) {
      return [...index.values()].filter((i) => i.acct === acct && i.gsk?.startsWith(prefix)).map(clone);
    },
    async top(lb, limit) { return byScore(lb).slice(0, limit).map(projected); },
    async all(lb) { return byScore(lb).map(projected); },
    async near(lb, score, n) {
      const rows = byScore(lb);
      return {
        above: rows.filter((i) => i.lbs > score).reverse().slice(0, n).map(projected),
        same: rows.filter((i) => i.lbs === score).slice(0, n + 1).map(projected),
        below: rows.filter((i) => i.lbs < score).slice(0, n).map(projected),
      };
    },
    async countAbove(lb, score) { return [...index.values()].filter((i) => i.lb === lb && i.lbs > score).length; },
    // Called between requests: the index catches up.
    settle() { index = new Map([...items].map(([k, v]) => [k, clone(v)])); },
  };
  if (!lag) index = items;
  return store;
}

// impl: 'lambda' (core on the in-memory DynamoDB stand-in) or 'dev' (lib/accounts-dev.js, used by previews).
function backend(lag, impl, clock, games, boards = {}) {
  const store = memoryStore({ lag });
  const devDir = impl === 'dev' ? mkdtempSync(join(tmpdir(), 'acct-dev-')) : null;
  const A = impl === 'dev'
    ? createDevAccounts(join(devDir, 'acc.json'), { clock, games, boards })
    : createAccounts({ store, games, boards, clock, log: { warn() {}, error() {} } });
  const call = async (tok, m, p, b) => { const r = await A.handle(m, p, tok ? { authorization: 'Bearer ' + tok } : {}, b); store.settle(); return r; };
  const phone = async () => { const r = await call(null, 'POST', '/devices', { platform: 'ios', name: 'iPhone' }); assert.equal(r.status, 200); return r.body; };
  return { A, store, call, phone, tag: ' [' + impl + (lag ? ', lagging index' : '') + ']', cleanup: () => devDir && rmSync(devDir, { recursive: true, force: true }) };
}

async function identities(lag, impl) {
  let nowMs = Date.parse('2026-12-20T15:00:00Z');
  const { store, call, phone, tag, cleanup } = backend(lag, impl, () => nowMs, null);
  const post = (tok, score, board = 'daily:2026-12-20', extra = {}) => call(tok, 'POST', '/scores', { gameId: 'g', board, score, ...extra });
  const board = async (tok, b = 'daily:2026-12-20') => (await call(tok, 'GET', '/scores/g/' + encodeURIComponent(b))).body;

  const p1 = await phone();
  // A day the guest played that has closed by the time it signs up: history, never renamed.
  nowMs = Date.parse('2026-12-17T15:00:00Z');
  await post(p1.deviceToken, 33, 'daily:2026-12-17');
  nowMs = Date.parse('2026-12-20T15:00:00Z');
  assert.equal(p1.me.account.kind, 'temp'); assert.match(p1.me.account.name, GUEST); assert.equal(p1.me.account.username, null);
  assert.equal(p1.me.devices.length, 1); ok('a new phone gets a guest account named guest_<hex>' + tag);
  let r = await post(p1.deviceToken, 120);
  assert.equal(r.body.name, p1.me.account.name); ok('guests appear on boards under their guest name' + tag);
  r = await call(p1.deviceToken, 'POST', '/claims', { gameId: 'g', sku: 'remove_ads', store: 'app_store', receipt: { transactionId: '1' } });
  assert.equal(r.status, 410); assert.equal(r.body.code, 'gone'); ok('purchase claims are gone: purchases belong to the store account' + tag);

  for (const username of [undefined, 'ab', 'a b', 'seventeen_chars_x', 'guest_me', 'GuestStar', 'TheAdmin', 'x_f_u_c_k']) {
    r = await call(p1.deviceToken, 'POST', '/account/register', { username, email: 'a@x.com', password: 'password1' });
    assert.equal(r.status, 400, String(username)); assert.equal(r.body.code, 'bad_username', String(username));
  }
  ok('usernames: 3-16 letters/digits/_, guest* reserved, blocklist' + tag);
  r = await call(p1.deviceToken, 'POST', '/account/register', { username: 'Neon_Ace', email: 'A@x.com', password: 'short' });
  assert.equal(r.status, 400); ok('sign-up needs an 8+ char password' + tag);
  r = await call(p1.deviceToken, 'POST', '/account/register', { username: 'Neon_Ace', email: 'A@x.com', password: 'password1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.account.kind, r.body.account.id, r.body.account.username, r.body.account.name], ['registered', p1.me.account.id, 'Neon_Ace', 'Neon_Ace']);
  ok('sign-up promotes the same account to the username' + tag);
  assert.equal((await board(p1.deviceToken)).top[0].name, 'Neon_Ace'); ok('promotion renames the account\'s rows on current boards' + tag);
  assert.equal((await board(p1.deviceToken, 'daily:2026-12-17')).top[0].name, p1.me.account.name); ok('closed days keep the guest name (history is not rewritten)' + tag);
  r = await call(p1.deviceToken, 'POST', '/account/register', { username: 'Other', email: 'b@x.com', password: 'password1' });
  assert.equal(r.body.code, 'already_registered');

  const p2 = await phone();
  r = await call(p2.deviceToken, 'POST', '/account/register', { username: 'neon_ACE', email: 'z@x.com', password: 'password2' });
  assert.equal(r.status, 409); assert.equal(r.body.code, 'username_taken'); ok('usernames are unique ignoring case' + tag);
  r = await call(p2.deviceToken, 'POST', '/account/register', { username: 'Second', email: 'a@X.com', password: 'password2' });
  assert.equal(r.status, 409); assert.equal(r.body.code, 'email_taken');
  r = await call(p2.deviceToken, 'POST', '/account/register', { username: 'Second', email: 'second@x.com', password: 'password2' });
  assert.equal(r.status, 200); ok('emails are unique; a failed sign-up does not reserve the username' + tag);
  r = await call(p2.deviceToken, 'POST', '/account/logout');
  assert.equal(r.body.account.kind, 'temp'); assert.match(r.body.account.name, GUEST); ok('logout gives the phone a fresh guest' + tag);
  r = await call(p2.deviceToken, 'POST', '/account/login', { login: 'second', password: 'password2' });
  assert.equal(r.body.account.username, 'Second'); ok('log in with the username (any case)' + tag);
  await call(p2.deviceToken, 'POST', '/account/logout');

  // Merge on login. Board both played today: the score achieved later is discarded, either way round.
  nowMs += 60000;
  const g1 = await phone();
  await post(g1.deviceToken, 999); // achieved after Neon_Ace's 120: discarded
  await post(g1.deviceToken, 70, 'endless');
  await post(p1.deviceToken, 50, 'endless');
  await post(g1.deviceToken, 30, 'daily:2026-12-19');
  nowMs = Date.parse('2026-12-16T12:00:00Z'); await post(g1.deviceToken, 12, 'daily:2026-12-16'); nowMs = Date.parse('2026-12-20T15:01:00Z');
  r = await call(g1.deviceToken, 'POST', '/account/login', { login: 'a@x.com', password: 'wrong-pass' });
  assert.equal(r.status, 401); assert.equal(r.body.code, 'bad_credentials');
  r = await call(g1.deviceToken, 'POST', '/account/login', { email: 'nobody@x.com', password: 'password1' });
  assert.equal(r.status, 401); ok('wrong password and unknown login are rejected alike' + tag);
  r = await call(g1.deviceToken, 'POST', '/account/login', { login: 'a@x.com', password: 'password1' });
  assert.equal(r.status, 200); assert.equal(r.body.account.username, 'Neon_Ace'); assert.equal(r.body.devices.length, 2);
  let b = await board(p1.deviceToken);
  assert.deepEqual(b.top.map((x) => [x.name, x.score]), [['Neon_Ace', 120]]);
  ok('login merge: today\'s board keeps the score achieved first (the later guest score is discarded)' + tag);
  assert.deepEqual((await board(p1.deviceToken, 'endless')).me && [(await board(p1.deviceToken, 'endless')).me.score, (await board(p1.deviceToken, 'endless')).me.name], [70, 'Neon_Ace']);
  ok('login merge: endless keeps the better score, under the username' + tag);
  assert.equal((await board(p1.deviceToken, 'daily:2026-12-19')).me.name, 'Neon_Ace'); ok('guest scores the account lacked move over, renamed on current boards' + tag);
  b = await board(p1.deviceToken, 'daily:2026-12-16');
  assert.deepEqual([b.me.score, b.me.name], [12, g1.me.account.name]); ok('a merged score on a closed day keeps the name it was played under' + tag);
  if (impl === 'lambda') { assert.ok(!store.items.has('ACC#' + g1.me.account.id)); ok('the merged guest is deleted' + tag); }

  // The guest played first: its earlier score replaces the account's later one (scores queued offline
  // carry achievedAt, so the order is by when they were set, not when they arrived).
  const p3 = await phone();
  await call(p3.deviceToken, 'POST', '/account/register', { username: 'Later_Bird', email: 'l@x.com', password: 'password3' });
  await post(p3.deviceToken, 40, 'daily:2026-12-21');
  const g2 = await phone();
  await post(g2.deviceToken, 15, 'daily:2026-12-21', { achievedAt: nowMs - 3600000 });
  r = await call(g2.deviceToken, 'POST', '/account/login', { login: 'Later_Bird', password: 'password3' });
  b = await board(p3.deviceToken, 'daily:2026-12-21');
  assert.deepEqual([b.me.score, b.me.name], [15, 'Later_Bird']); ok('login merge: an earlier guest score (offline achievedAt) replaces a later account score' + tag);
  r = await post(g2.deviceToken, 5, 'endless', { achievedAt: nowMs - 5 * 86400000 });
  assert.equal(r.status, 200); ok('achievedAt older than 48 h is clamped to now, not rejected' + tag);

  const unlink = (await call(p1.deviceToken, 'GET', '/me')).body.devices.find((d) => !d.current).id;
  r = await call(p1.deviceToken, 'DELETE', '/devices/' + unlink);
  assert.equal(r.body.devices.length, 1); assert.equal((await call(g1.deviceToken, 'GET', '/me')).status, 401); ok('a registered player can unlink another phone' + tag);

  r = await call(p1.deviceToken, 'DELETE', '/account');
  assert.equal(r.body.deleted, true); assert.equal((await call(p1.deviceToken, 'GET', '/me')).status, 401);
  b = await board(p2.deviceToken);
  assert.ok(!b.top.some((x) => x.name === 'Neon_Ace')); ok('delete account removes its phones and scores' + tag);
  const p4 = await phone();
  r = await call(p4.deviceToken, 'POST', '/account/register', { username: 'NEON_ace', email: 'a@x.com', password: 'password4' });
  assert.equal(r.status, 200); ok('a deleted account frees its username and email' + tag);
  r = await call('nope', 'GET', '/me'); assert.equal(r.status, 401);
  r = await call(p4.deviceToken, 'GET', '/nope'); assert.equal(r.status, 404); ok('unknown token 401, unknown route 404' + tag);
  cleanup();
}

async function leaderboards(lag, impl) {
  let nowMs = Date.parse('2026-12-20T15:00:00Z');
  const { A, store, call, phone, tag, cleanup } = backend(lag, impl, () => nowMs, impl === 'dev' ? null : ['g']);
  const tok = async () => (await phone()).deviceToken;
  const post = (t, score, board = 'daily:2026-12-20', gameId = 'g') => call(t, 'POST', '/scores', { gameId, board, score });
  const board = (t, b = 'daily:2026-12-20') => call(t, 'GET', '/scores/g/' + encodeURIComponent(b));

  const a = await tok(), b = await tok(), c = await tok(), d0 = await tok();
  let r = await post(a, 120);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.rank, 1); assert.equal(r.body.total, 1);
  assert.match(r.body.name, GUEST); ok('first score: rank 1 of 1' + tag);
  const nameA = r.body.name;
  r = await post(b, 300); assert.equal(r.body.rank, 1);
  r = await post(c, 120); assert.equal(r.body.rank, 2); ok('ties share a rank (competition ranking)' + tag);
  r = await post(a, 400); assert.equal(r.body.score, 120); assert.equal(r.body.rank, 2); ok('daily board: the first score stands, a replay can\'t raise it' + tag);
  r = await call(d0, 'POST', '/scores', { gameId: 'g', board: 'daily:2026-12-19', score: 7, replay: { v: 1, flips: [3, 9], steps: 400 } });
  r = await call(d0, 'POST', '/scores', { gameId: 'g', board: 'endless', score: 7, replay: { v: 1 } });
  const kept = impl === 'dev' ? A.dump().scores.filter((x) => x.score === 7).map((x) => x.rp || null)
    : [...store.items.values()].filter((x) => x.lbs === 7).map((x) => x.rp || null);
  assert.deepEqual(kept.sort(), [null, JSON.stringify({ v: 1, flips: [3, 9], steps: 400 })].sort()); ok('a daily score keeps its replay (endless scores don\'t)' + tag);
  const idle = await tok();
  r = await call(idle, 'POST', '/scores', { gameId: 'g', board: 'daily:2026-12-20', score: 45, replay: { v: 1, flips: [], steps: 300 } });
  assert.equal(r.status, 200); assert.equal(r.body.unranked, true); assert.equal(r.body.rank, 0);
  r = await board(idle); assert.equal(r.body.me, null); assert.ok(!r.body.top.some((x) => x.score === 45));
  ok('a daily run with no input (never flipped) is accepted but not ranked' + tag);
  r = await post(a, 70, 'endless'); r = await post(a, 50, 'endless'); assert.equal(r.body.score, 70); ok('a lower score never replaces the best');
  r = await post(a, 90, 'endless'); assert.equal(r.body.score, 90); ok('a higher score replaces the best on other boards' + tag);
  r = await board(c);
  assert.deepEqual(r.body.top.map((x) => [x.rank, x.score, x.me]), [[1, 300, false], [2, 120, false], [2, 120, true]]);
  assert.equal(r.body.top.find((x) => !x.me && x.score === 120).name, nameA); assert.deepEqual([r.body.me.rank, r.body.me.score], [2, 120]); assert.equal(r.body.total, 3);
  ok('board lists the top scores with the caller marked');
  const d = await tok();
  r = await board(d); assert.equal(r.body.me, null); assert.deepEqual(r.body.around, []); assert.equal(r.body.total, 3); ok('a player without a score sees the board and no rank');
  // Players around you: a board of 40 scores 10..400; the caller ties at 150 (rank 26 of 41, outside the top 20).
  const crowd = [];
  for (let s = 10; s <= 400; s += 10) { const t = await tok(); crowd.push(t); await post(t, s, 'daily:2026-12-21'); }
  const mid = await tok(); await post(mid, 150, 'daily:2026-12-21');
  r = await board(mid, 'daily:2026-12-21');
  assert.equal(r.body.top.length, 20); assert.ok(!r.body.top.some((x) => x.me));
  assert.deepEqual(r.body.around.map((x) => [x.rank, x.score, x.me]), [[24, 170, false], [25, 160, false], [26, 150, true], [26, 150, false], [28, 140, false], [29, 130, false]]);
  ok('around: the two closest players above and below, ties included, with true ranks' + tag);
  r = await board(crowd[39], 'daily:2026-12-21');
  assert.deepEqual(r.body.around.map((x) => [x.rank, x.score, x.me]), [[1, 400, true], [2, 390, false], [3, 380, false]]);
  r = await board(crowd[0], 'daily:2026-12-21');
  assert.deepEqual(r.body.around.map((x) => [x.rank, x.score]), [[39, 30], [40, 20], [41, 10]]); ok('around: first and last place clip at the ends' + tag);
  for (const [body, code] of [
    [{ gameId: 'g', board: 'daily:2026-12-22', score: 1 }, 'board_closed'],
    [{ gameId: 'g', board: 'daily:2026-12-18', score: 1 }, 'board_closed'],
    [{ gameId: 'g', board: 'daily:2026-13-40', score: 1 }, 'bad_request'],
    [{ gameId: 'g', board: 'Bad Board', score: 1 }, 'bad_request'],
    ...(impl === 'dev' ? [] : [[{ gameId: 'other', board: 'endless', score: 1 }, 'unknown_game']]), // dev accepts any game
    [{ gameId: 'g', board: 'endless', score: 1.5 }, 'bad_request'],
    [{ gameId: 'g', board: 'endless', score: -1 }, 'bad_request'],
    [{ gameId: 'g', board: 'endless', score: 1e9 }, 'bad_request'],
  ]) { r = await call(d, 'POST', '/scores', body); assert.equal(r.body.code, code, JSON.stringify(body)); }
  ok('rejects closed or malformed boards, unknown games and invalid scores');
  r = await post(d, 10, 'daily:2026-12-21'); assert.equal(r.status, 200); ok('tomorrow\'s board is open (timezones ahead of UTC)');
  r = await post(d, 10, 'daily:2026-12-19'); assert.equal(r.status, 200); ok('yesterday\'s board is open (timezones behind UTC)');
  nowMs += 3 * 86400000;
  r = await post(b, 1); assert.equal(r.body.code, 'board_closed'); ok('old daily boards close for new scores');
  r = await board(b); assert.equal(r.status, 200); ok('old boards can still be read');
  cleanup();
}

// Closed daily boards are copied to cold storage once, ranked, with when each score was set.
async function archive(lag, impl) {
  let nowMs = Date.parse('2026-12-20T15:00:00Z');
  const { A, call, phone, tag, cleanup } = backend(lag, impl, () => nowMs, ['g']);
  const t1 = (await phone()).deviceToken, t2 = (await phone()).deviceToken;
  await call(t1, 'POST', '/scores', { gameId: 'g', board: 'daily:2026-12-20', score: 50 });
  await call(t2, 'POST', '/scores', { gameId: 'g', board: 'daily:2026-12-20', score: 80 });
  await call(t1, 'POST', '/account/register', { username: 'Archivist', email: 'ar@x.com', password: 'password1' });
  const put = {};
  const run = async () => A.archive(async (key, json) => { put[key] = JSON.parse(json); });
  assert.deepEqual(await run(), []); ok('an open daily board is not archived yet' + tag);
  nowMs = Date.parse('2026-12-22T00:30:00Z');
  assert.deepEqual(await run(), ['daily/g/2026-12-20.json']);
  const doc = put['daily/g/2026-12-20.json'];
  assert.deepEqual(doc.rows.map((x) => [x.rank, x.name, x.score]), [[1, doc.rows[0].name, 80], [2, 'Archivist', 50]]);
  assert.ok(doc.rows.every((x) => typeof x.at === 'string' && x.at.startsWith('2026-12-20T15:00'))); assert.equal(doc.total, 2);
  ok('the closed board is archived ranked, with names and UTC times' + tag);
  assert.deepEqual(await run(), []); ok('each board is archived once' + tag);
  assert.equal((await call(t1, 'GET', '/scores/g/daily%3A2026-12-20')).body.total, 2); ok('the live board stays readable' + tag);
  cleanup();
}

// game_apps.<game>.boards: a game with an allowlist only takes scores on those boards; others are unchanged.
async function allowlist(lag, impl) {
  const { call, phone, tag, cleanup } = backend(lag, impl, () => Date.parse('2026-12-20T15:00:00Z'), ['rift', 'g'],
    { rift: ['score', 'kills', 'suns', 'scrap'], g: null, d: ['daily:'] });
  const t = (await phone()).deviceToken;
  const post = (gameId, board, score) => call(t, 'POST', '/scores', { gameId, board, score });
  for (const b of ['score', 'kills', 'suns', 'scrap']) assert.equal((await post('rift', b, 5)).status, 200, b);
  ok('a game with a board allowlist takes scores on its boards' + tag);
  let r = await post('rift', 'endless', 5);
  assert.equal(r.status, 400); assert.equal(r.body.code, 'unknown_board');
  assert.equal((await post('rift', 'daily:2026-12-20', 5)).status, 400);
  ok('and refuses any other board name' + tag);
  assert.equal((await post('g', 'anything', 5)).status, 200); ok('a game without an allowlist takes any valid board' + tag);
  cleanup();
}

console.log('Accounts backend (leaderboard identities)');
for (const impl of ['lambda', 'dev']) {
  for (const lag of impl === 'dev' ? [false] : [false, true]) {
    await identities(lag, impl);
    await leaderboards(lag, impl);
    await archive(lag, impl);
    await allowlist(lag, impl);
  }
}
console.log('Lambda accounts checks passed');
