// Lambda accounts backend: the same account/claim scenarios as the dev backend, on an
// in-memory store that mimics DynamoDB (conditional writes, sparse account index), run
// with an always-fresh index and with a lagging one (index reads see only the state at
// the start of each request, the worst case DynamoDB's eventually consistent GSI allows).
// Plus Apple/Google verification against fake store servers with real signing keys.
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPublicKey, verify as cverify } from 'node:crypto';
import { createAccounts, HttpError } from '../backend/aws/lambda/core.mjs';
import { createVerifier } from '../backend/aws/lambda/verify.mjs';
import { createDevAccounts } from '../lib/accounts-dev.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ok = (m) => console.log('  ✓ ' + m);
const clone = (o) => structuredClone(o);

function memoryStore({ lag }) {
  const items = new Map();
  let index = new Map();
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
    async top(lb, limit) {
      return [...index.values()].filter((i) => i.lb === lb).sort((a, b) => b.lbs - a.lbs).slice(0, limit).map(clone);
    },
    async countAbove(lb, score) { return [...index.values()].filter((i) => i.lb === lb && i.lbs > score).length; },
    // Called between requests: the index catches up.
    settle() { index = new Map([...items].map(([k, v]) => [k, clone(v)])); },
  };
  if (!lag) index = items;
  return store;
}

async function scenarios(lag) {
  const store = memoryStore({ lag });
  let appleRevoked = false;
  const verify = {
    async app_store(gameId, sku, receipt) {
      if (!/^\d+$/.test(receipt.transactionId || '')) throw new HttpError(402, 'transaction not found', 'invalid_receipt');
      if (appleRevoked) throw new HttpError(402, 'purchase was refunded', 'revoked');
      return { transactionId: receipt.transactionId, raw: { transactionId: receipt.transactionId, checked: Date.now() } };
    },
    async google_play() { throw new HttpError(500, 'Google service account not configured', 'server_config'); },
  };
  const A = createAccounts({ store, verify, allowDevReceipts: true, log: { warn() {}, error() {} } });
  const call = async (tok, m, p, b) => { const r = await A.handle(m, p, tok ? { authorization: 'Bearer ' + tok } : {}, b); store.settle(); return r; };
  const phone = async () => { const r = await call(null, 'POST', '/devices', { platform: 'ios', name: 'iPhone' }); assert.equal(r.status, 200); return r.body; };
  const tag = lag ? ' (lagging index)' : '';

  const p1 = await phone();
  assert.equal(p1.me.account.kind, 'temp'); assert.equal(p1.me.devices.length, 1); ok('new phone gets a temp account and sees itself' + tag);
  let r = await call(p1.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't1' } });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.claims.length, 1); ok('claim is visible in the same response' + tag);
  r = await call(p1.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'other', store: 'dev', receipt: { transactionId: 'x' } });
  assert.equal(r.status, 400); ok('only the remove_ads sku is accepted');
  r = await call(p1.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'google_play', receipt: { purchaseToken: 'p' } });
  assert.equal(r.status, 500); assert.equal(r.body.code, 'server_config'); ok('unconfigured store is reported, not granted');
  r = await call(p1.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'app_store', receipt: { transactionId: 'fake' } });
  assert.equal(r.status, 402); ok('unverifiable Apple transaction rejected');
  r = await call(p1.deviceToken, 'POST', '/account/register', { email: 'A@x.com', password: 'password1' });
  assert.equal(r.body.account.kind, 'registered'); assert.equal(r.body.account.id, p1.me.account.id); assert.equal(r.body.claims.length, 1);
  ok('register upgrades the same account and keeps claims' + tag);

  const p2 = await phone();
  r = await call(p2.deviceToken, 'POST', '/account/register', { email: 'a@x.com', password: 'password2' });
  assert.equal(r.status, 409); assert.equal(r.body.code, 'email_taken'); ok('email is unique (case-insensitive)');
  await call(p2.deviceToken, 'POST', '/claims', { gameId: 'g2', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't2' } });
  await call(p2.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't3' } });
  r = await call(p2.deviceToken, 'POST', '/account/login', { email: 'a@x.com', password: 'wrong-pass' });
  assert.equal(r.status, 401); ok('wrong password rejected');
  r = await call(p2.deviceToken, 'POST', '/account/login', { email: 'nobody@x.com', password: 'password1' });
  assert.equal(r.status, 401); ok('unknown email rejected the same way');
  r = await call(p2.deviceToken, 'POST', '/account/login', { email: 'a@x.com', password: 'password1' });
  assert.equal(r.body.account.id, p1.me.account.id);
  assert.deepEqual(r.body.claims.map((c) => c.gameId).sort(), ['g1', 'g2']);
  assert.equal(r.body.devices.length, 2);
  ok('login on 2nd phone merges temp claims without duplicates, in the same response' + tag);
  assert.ok(!store.items.has('ACC#' + p2.me.account.id)); ok('orphaned temp account removed after merge' + tag);

  const p3 = await phone();
  r = await call(p3.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't1' } });
  assert.equal(r.status, 409); assert.equal(r.body.code, 'claimed_elsewhere'); ok('a receipt cannot be claimed by a second account');
  r = await call(p3.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't3' } });
  assert.equal(r.status, 200); assert.equal(r.body.claims.length, 1); ok('a receipt left ownerless by a merge can be re-claimed by its holder');

  const p2id = r && (await call(p1.deviceToken, 'GET', '/me')).body.devices.find((d) => !d.current).id;
  r = await call(p1.deviceToken, 'DELETE', '/devices/' + p2id);
  assert.equal(r.body.devices.length, 1, 'unlinked phone gone from the response' + tag);
  assert.equal((await call(p2.deviceToken, 'GET', '/me')).status, 401);
  ok('registered user can unlink another phone' + tag);

  r = await call(p1.deviceToken, 'POST', '/account/logout');
  assert.equal(r.body.account.kind, 'temp'); assert.equal(r.body.claims.length, 0); ok('logout gives the phone a fresh temp account');
  r = await call(p1.deviceToken, 'POST', '/account/login', { email: 'a@x.com', password: 'password1' });
  assert.equal(r.body.claims.length, 2); ok('log back in restores claims');

  // Apple purchase, then a refund detected by the daily refresh.
  r = await call(p1.deviceToken, 'POST', '/claims', { gameId: 'g3', sku: 'remove_ads', store: 'app_store', receipt: { transactionId: '2000000123' } });
  assert.equal(r.status, 200); assert.ok(r.body.claims.some((c) => c.gameId === 'g3')); ok('verified Apple purchase granted' + tag);
  const clm = [...store.items.values()].find((i) => i.pk === 'CLM#app_store#2000000123');
  clm.raw.checked = Date.now() - 2 * 86400000; store.settle();
  r = await call(p1.deviceToken, 'GET', '/me');
  assert.ok(r.body.claims.some((c) => c.gameId === 'g3')); ok('daily refresh keeps a valid purchase');
  const checkedAt = store.items.get('CLM#app_store#2000000123').raw.checked;
  await call(p1.deviceToken, 'GET', '/me');
  assert.equal(store.items.get('CLM#app_store#2000000123').raw.checked, checkedAt); ok('a purchase checked within a day is not rechecked');
  store.items.get('CLM#app_store#2000000123').raw.checked = 0; store.settle();
  const realApple = verify.app_store;
  verify.app_store = async () => { throw new Error('network down'); };
  r = await call(p1.deviceToken, 'GET', '/me');
  verify.app_store = realApple;
  assert.ok(r.body.claims.some((c) => c.gameId === 'g3')); ok('a store outage never removes ownership');
  store.items.get('CLM#app_store#2000000123').raw.checked = 0; store.settle();
  appleRevoked = true;
  await call(p1.deviceToken, 'GET', '/me');
  r = await call(p1.deviceToken, 'GET', '/me');
  assert.ok(!r.body.claims.some((c) => c.gameId === 'g3')); ok('refunded Apple purchase removed on refresh');

  r = await call(p1.deviceToken, 'DELETE', '/account');
  assert.equal(r.body.deleted, true); assert.equal((await call(p1.deviceToken, 'GET', '/me')).status, 401);
  assert.ok(!store.items.has('EMAIL#a@x.com')); ok('delete account removes phones and frees the email');
  const p4 = await phone();
  r = await call(p4.deviceToken, 'POST', '/claims', { gameId: 'g1', sku: 'remove_ads', store: 'dev', receipt: { transactionId: 't1' } });
  assert.equal(r.status, 200); assert.equal(r.body.claims.length, 1); ok('the purchaser can re-claim an ownerless receipt' + tag);
  r = await call('nope', 'GET', '/me'); assert.equal(r.status, 401); ok('unknown token rejected');
  r = await call(p4.deviceToken, 'GET', '/nope'); assert.equal(r.status, 404); ok('unknown route is 404');
}

// impl: 'lambda' (core on the in-memory DynamoDB stand-in) or 'dev' (lib/accounts-dev.js, used by previews).
async function leaderboards(lag, impl = 'lambda') {
  const store = memoryStore({ lag });
  let nowMs = Date.parse('2026-12-20T15:00:00Z');
  const devDir = impl === 'dev' ? mkdtempSync(join(tmpdir(), 'acct-dev-')) : null;
  const A = impl === 'dev'
    ? createDevAccounts(join(devDir, 'acc.json'), { clock: () => nowMs })
    : createAccounts({ store, verify: {}, games: ['g'], clock: () => nowMs, log: { warn() {}, error() {} } });
  const call = async (tok, m, p, b) => { const r = await A.handle(m, p, tok ? { authorization: 'Bearer ' + tok } : {}, b); store.settle(); return r; };
  const phone = async () => (await call(null, 'POST', '/devices', { platform: 'ios' })).body.deviceToken;
  const post = (tok, score, board = 'daily:2026-12-20', gameId = 'g') => call(tok, 'POST', '/scores', { gameId, board, score });
  const board = (tok, b = 'daily:2026-12-20') => call(tok, 'GET', '/scores/g/' + encodeURIComponent(b));
  const tag = lag ? ' (lagging index)' : '';

  const a = await phone(), b = await phone(), c = await phone();
  let r = await post(a, 120);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.rank, 1); assert.equal(r.body.total, 1);
  assert.match(r.body.name, /^[A-Z][a-z]+[A-Z][a-z]+\d{2}$/); ok('first score: rank 1 of 1 and a generated nickname' + tag);
  const nameA = r.body.name;
  assert.equal((await call(a, 'GET', '/me')).body.account.name, nameA); ok('nickname is on the account');
  r = await post(b, 300); assert.equal(r.body.rank, 1);
  r = await post(c, 120); assert.equal(r.body.rank, 2); ok('ties share a rank (competition ranking)' + tag);
  r = await post(a, 400); assert.equal(r.body.score, 120); assert.equal(r.body.rank, 2); ok('daily board: the first score stands, a replay can\'t raise it' + tag);
  r = await post(a, 70, 'endless'); r = await post(a, 50, 'endless'); assert.equal(r.body.score, 70); ok('a lower score never replaces the best');
  r = await post(a, 90, 'endless'); assert.equal(r.body.score, 90); ok('a higher score replaces the best on other boards' + tag);
  r = await board(c);
  assert.deepEqual(r.body.top.map((x) => [x.rank, x.score, x.me]), [[1, 300, false], [2, 120, false], [2, 120, true]]);
  assert.equal(r.body.top.find((x) => !x.me && x.score === 120).name, nameA); assert.deepEqual([r.body.me.rank, r.body.me.score], [2, 120]); assert.equal(r.body.total, 3);
  ok('board lists the top scores with the caller marked');
  const d = await phone();
  r = await board(d); assert.equal(r.body.me, null); assert.equal(r.body.total, 3); ok('a player without a score sees the board and no rank');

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

  // Login merges a temp account's scores into the registered one, keeping the better score.
  await call(a, 'POST', '/account/register', { email: 'lb@x.com', password: 'password1' });
  const e = await phone();
  await post(e, 999); await post(e, 77, 'endless');
  r = await call(e, 'POST', '/account/login', { email: 'lb@x.com', password: 'password1' });
  assert.equal(r.status, 200);
  r = await board(e);
  assert.deepEqual([r.body.me.score, r.body.me.name, r.body.total], [120, nameA, 3]); ok('login merge: on a daily board the account\'s own score stands, under its name' + tag);
  r = await board(e, 'endless'); assert.equal(r.body.me.score, 90); ok('merge keeps the better endless score');

  r = await call(a, 'DELETE', '/account');
  r = await board(b); assert.equal(r.body.total, 2); assert.ok(!r.body.top.some((x) => x.name === nameA)); ok('deleting an account removes its scores' + tag);
  nowMs += 3 * 86400000;
  r = await post(b, 1); assert.equal(r.body.code, 'board_closed'); ok('old daily boards close for new scores');
  r = await board(b); assert.equal(r.status, 200); ok('old boards can still be read');
  if (devDir) rmSync(devDir, { recursive: true, force: true });
}

// Reinstall / new phone: a verified receipt moves the claim off a guest account, never off a registered one.
// impl 'lambda' uses Apple receipts (verified by a stub); 'dev' uses the dev backend's simulated receipts.
async function claimTransfer(lag, impl = 'lambda') {
  const store = memoryStore({ lag });
  const devDir = impl === 'dev' ? mkdtempSync(join(tmpdir(), 'acct-dev-')) : null;
  const verify = {
    async app_store(gameId, sku, receipt) {
      if (!/^\d+$/.test(receipt.transactionId || '')) throw new HttpError(402, 'transaction not found', 'invalid_receipt');
      return { transactionId: receipt.transactionId, raw: { transactionId: receipt.transactionId, checked: Date.now() } };
    },
  };
  const A = impl === 'dev' ? createDevAccounts(join(devDir, 'acc.json'))
    : createAccounts({ store, verify, log: { warn() {}, error() {} } });
  const storeName = impl === 'dev' ? 'dev' : 'app_store';
  const call = async (tok, m, p, b) => { const r = await A.handle(m, p, tok ? { authorization: 'Bearer ' + tok } : {}, b); store.settle(); return r; };
  const phone = async () => (await call(null, 'POST', '/devices', { platform: 'ios' })).body.deviceToken;
  const claim = (tok, txn, gameId = 'g') => call(tok, 'POST', '/claims', { gameId, sku: 'remove_ads', store: storeName, receipt: { transactionId: txn } });
  const claims = async (tok) => (await call(tok, 'GET', '/me')).body.claims.filter((c) => c.gameId === 'g').length;
  const tag = ' [' + impl + (lag ? ', lagging index' : '') + ']';

  const first = await phone();
  let r = await claim(first, '5000000001');
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.claims.length, 1);
  const reinstall = await phone();
  r = await claim(reinstall, '5000000001');
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.claims.length, 1);
  assert.equal(await claims(first), 0, 'the old guest no longer owns it');
  ok('claim transfer from guest: a reinstall with the receipt takes the purchase over' + tag);
  r = await claim(reinstall, '5000000001');
  assert.equal(r.status, 200); assert.equal(r.body.claims.length, 1); ok('re-claiming your own purchase is idempotent' + tag);

  // The receipt holder already owns Remove Ads through another transaction: nothing moves, no error.
  const other = await phone();
  await claim(other, '5000000002');
  r = await claim(reinstall, '5000000002');
  assert.equal(r.status, 200); assert.equal(r.body.claims.length, 1);
  assert.equal(await claims(other), 1); ok('one claim per account: an owner of the product does not collect a second transaction' + tag);

  r = await call(reinstall, 'POST', '/account/register', { email: 'buyer@x.com', password: 'password1' });
  assert.equal(r.status, 200);
  const third = await phone();
  r = await claim(third, '5000000001');
  assert.equal(r.status, 409); assert.equal(r.body.code, 'claimed_elsewhere');
  assert.equal(await claims(reinstall), 1); ok('keep 409 for registered: a registered owner keeps the purchase, the player is told to log in' + tag);
  r = await call(third, 'POST', '/account/login', { email: 'buyer@x.com', password: 'password1' });
  assert.equal(r.status, 200); assert.equal(r.body.claims.length, 1); ok('logging in gets the purchase on the new phone' + tag);

  // Multi-game: claims are per game. One account owns Remove Ads in several games independently,
  // and a transaction claimed for one game can't be claimed for another (not even off a guest).
  r = await claim(third, '5000000003', 'g2');
  assert.equal(r.status, 200); assert.deepEqual(r.body.claims.map((c) => c.gameId).sort(), ['g', 'g2']);
  ok('multi-game: an account owns Remove Ads per game' + tag);
  const guest = await phone();
  await claim(guest, '5000000004', 'g');
  r = await claim(third, '5000000004', 'g3');
  assert.equal(r.status, 409); assert.equal(r.body.code, 'invalid_receipt');
  assert.equal(await claims(guest), 1); ok('multi-game: a transaction never moves to another game' + tag);

  // Deleted account: claim ownerless, the receipt holder re-claims it on a fresh guest account.
  r = await call(third, 'DELETE', '/account'); assert.equal(r.body.deleted, true);
  const fresh = await phone();
  r = await claim(fresh, '5000000001');
  assert.equal(r.status, 200); assert.equal(r.body.claims.length, 1); ok('a deleted account\'s claim stays ownerless until the receipt holder re-claims it' + tag);
  if (devDir) rmSync(devDir, { recursive: true, force: true });
}

async function stores() {
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pemOf = (k) => k.export({ type: 'pkcs8', format: 'pem' });
  const calls = [];
  const jws = (payload) => 'x.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.y';
  const checkJwt = (token, pub, alg) => {
    const [h, p, s] = token.split('.');
    const ok = alg === 'ES256'
      ? cverify('sha256', Buffer.from(h + '.' + p), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))
      : cverify('sha256', Buffer.from(h + '.' + p), pub, Buffer.from(s, 'base64url'));
    assert.ok(ok, alg + ' signature verifies');
    return JSON.parse(Buffer.from(p, 'base64url').toString());
  };
  let appleProdStatus = 404;
  let txn = { bundleId: 'com.samielimam.gimflip', productId: 'remove_ads', transactionId: '42', originalTransactionId: '41' };
  const fakeFetch = async (url, opts = {}) => {
    calls.push(url);
    const res = (status, body) => ({ status, ok: status < 300, json: async () => body });
    if (url.startsWith('https://api.storekit.apple.com')) return res(appleProdStatus, {});
    if (url.startsWith('https://api.storekit-sandbox.apple.com')) {
      const claims = checkJwt(opts.headers.Authorization.slice(7), createPublicKey(ec.privateKey), 'ES256');
      assert.equal(claims.bid, 'com.samielimam.gimflip'); assert.equal(claims.aud, 'appstoreconnect-v1'); assert.equal(claims.iss, 'issuer');
      if (url.endsWith('/401401')) return res(401, {});
      return url.endsWith('/404404') ? res(404, {}) : res(200, { signedTransactionInfo: jws(txn) });
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      const a = new URLSearchParams(opts.body).get('assertion');
      assert.equal(checkJwt(a, createPublicKey(rsa.privateKey), 'RS256').iss, 'sa@x.iam');
      return res(200, { access_token: 'gtok', expires_in: 3600 });
    }
    if (url.startsWith('https://androidpublisher.googleapis.com/')) {
      assert.equal(opts.headers.Authorization, 'Bearer gtok');
      assert.ok(url.includes('/applications/com.x.game/purchases/products/remove_ads/tokens/tok1'));
      return res(200, { purchaseState: 0, orderId: 'GPA.1' });
    }
    throw new Error('unexpected ' + url);
  };
  const v = createVerifier({
    gameApps: { g: { ios: 'com.samielimam.gimflip', android: 'com.x.game' } },
    // Escaped newlines, as a .p8 often looks after being pasted into a JSON secret.
    apple: { issuerId: 'issuer', keyId: 'KID', privateKey: pemOf(ec.privateKey).replace(/\n/g, '\\n') },
    googleServiceAccount: { client_email: 'sa@x.iam', private_key: pemOf(rsa.privateKey) },
  }, fakeFetch);

  let r = await v.app_store('g', 'remove_ads', { transactionId: '42' });
  assert.equal(r.transactionId, '41'); assert.equal(calls.length, 2); ok('Apple: ES256 token, production then sandbox, original transaction id');
  await assert.rejects(v.app_store('g', 'remove_ads', { transactionId: '404404' }), (e) => e.code === 'invalid_receipt'); ok('Apple: unknown transaction rejected');
  appleProdStatus = 401; calls.length = 0;
  r = await v.app_store('g', 'remove_ads', { transactionId: '42' });
  assert.equal(r.transactionId, '41'); assert.equal(calls.length, 2); ok('Apple: unreleased app (production 401) falls back to sandbox');
  await assert.rejects(v.app_store('g', 'remove_ads', { transactionId: '404404' }), (e) => e.code === 'invalid_receipt'); ok('Apple: unreleased app, unknown transaction rejected');
  await assert.rejects(v.app_store('g', 'remove_ads', { transactionId: '401401' }), (e) => e.code === 'store_error'); ok('Apple: key refused by both environments is a store error, not a grant');
  appleProdStatus = 404;
  await assert.rejects(v.app_store('g', 'remove_ads', { transactionId: '../x' }), (e) => e.code === 'bad_request'); ok('Apple: malformed transaction id rejected');
  await assert.rejects(v.app_store('other', 'remove_ads', { transactionId: '1' }), (e) => e.code === 'unknown_game'); ok('Apple: unknown game rejected');
  txn = { ...txn, productId: 'coins' };
  await assert.rejects(v.app_store('g', 'remove_ads', { transactionId: '42' }), (e) => e.code === 'invalid_receipt'); ok('Apple: receipt for another product rejected');
  txn = { ...txn, productId: 'remove_ads', revocationDate: 1 };
  await assert.rejects(v.app_store('g', 'remove_ads', { transactionId: '42' }), (e) => e.code === 'revoked'); ok('Apple: refunded purchase reported as revoked');
  r = await v.google_play('g', 'remove_ads', { purchaseToken: 'tok1' });
  assert.equal(r.transactionId, 'GPA.1'); ok('Google: RS256 service account token, order id returned');
}

console.log('Lambda accounts backend');
await scenarios(false);
await scenarios(true);
await leaderboards(false);
await leaderboards(true);
console.log('Dev backend (previews) leaderboard parity');
await leaderboards(false, 'dev');
console.log('Claim transfer (reinstall) on both backends');
await claimTransfer(false);
await claimTransfer(true);
await claimTransfer(false, 'dev');
await stores();
console.log('Lambda accounts checks passed');
