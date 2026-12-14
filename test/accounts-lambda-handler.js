// Runs the real Lambda handler (index.mjs) and DynamoDB adapter (dynamo.mjs) end to end
// against a stand-in AWS SDK that interprets the DynamoDB expressions the adapter sends
// (SET/REMOVE updates, conditional puts and updates, begins_with GSI queries).
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ok = (m) => console.log('  ✓ ' + m);
const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'acct-lambda-'));
try {
  cpSync(join(here, '../backend/aws/lambda'), join(dir, 'lambda'), { recursive: true });
  const mod = (name, src) => {
    const d = join(dir, 'node_modules', ...name.split('/'));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'package.json'), JSON.stringify({ name, type: 'module', main: 'index.js' }));
    writeFileSync(join(d, 'index.js'), src);
  };
  mod('@aws-sdk/client-dynamodb', 'export class DynamoDBClient {}');
  mod('@aws-sdk/client-s3', `
    export class PutObjectCommand { constructor(input) { this.input = input; } }
    export class S3Client { async send(c) { (globalThis.__s3 = globalThis.__s3 || []).push(c.input); return {}; } }`);
  mod('@aws-sdk/lib-dynamodb', `
    const cmd = (n) => class { constructor(input) { this.name = n; this.input = input; } };
    export const GetCommand = cmd('Get'), PutCommand = cmd('Put'), UpdateCommand = cmd('Update'), DeleteCommand = cmd('Delete'), QueryCommand = cmd('Query');
    const table = globalThis.__table = new Map();
    const fail = () => Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
    function cond(expr, item, names = {}, values = {}) {
      if (!expr) return true;
      return expr.split(' AND ').every((c) => {
        let m;
        if ((m = /^attribute_not_exists\\((\\w+)\\)$/.exec(c))) return !item || item[m[1]] === undefined;
        if ((m = /^attribute_exists\\((\\w+)\\)$/.exec(c))) return !!item && item[m[1]] !== undefined;
        if ((m = /^(#\\w+) = (:\\w+)$/.exec(c))) return !!item && item[names[m[1]]] === values[m[2]];
        if ((m = /^(#\\w+) < (:\\w+)$/.exec(c))) return !!item && item[names[m[1]]] < values[m[2]];
        throw new Error('unsupported condition ' + c);
      });
    }
    export const DynamoDBDocumentClient = { from: () => ({ async send(c) {
      const i = c.input, clone = (o) => o && structuredClone(o);
      assert(i.TableName === 'tbl', 'table name');
      if (c.name === 'Get') return { Item: clone(table.get(i.Key.pk)) };
      if (c.name === 'Put') { if (!cond(i.ConditionExpression, table.get(i.Item.pk))) throw fail();
        const it = clone(i.Item); for (const k in it) if (it[k] === undefined) delete it[k]; table.set(it.pk, it); return {}; }
      if (c.name === 'Delete') { table.delete(i.Key.pk); return {}; }
      if (c.name === 'Update') {
        const cur = table.get(i.Key.pk), names = i.ExpressionAttributeNames || {}, values = i.ExpressionAttributeValues || {};
        if (!cond(i.ConditionExpression, cur, names, values)) throw fail();
        const next = { ...(clone(cur) || { pk: i.Key.pk }) };
        const m = /^(?:SET (.+?))?(?: ?REMOVE (.+))?$/.exec(i.UpdateExpression);
        assert(m && (m[1] || m[2]), 'update expression ' + i.UpdateExpression);
        for (const part of (m[1] || '').split(', ').filter(Boolean)) {
          const [n, v] = part.split(' = '); assert(n in names && v in values, 'placeholders ' + part); next[names[n]] = clone(values[v]);
        }
        for (const n of (m[2] || '').split(', ').filter(Boolean)) { assert(n in names, 'remove ' + n); delete next[names[n]]; }
        table.set(i.Key.pk, next); return {};
      }
      if (c.name === 'Query' && i.IndexName === 'leaderboard') {
        const v = i.ExpressionAttributeValues, rows = [...table.values()].filter((x) => x.lb === v[':l']);
        if (i.KeyConditionExpression === 'lb = :l AND lbs > :s' && i.Select === 'COUNT') return { Count: rows.filter((x) => x.lbs > v[':s']).length };
        const m = /^lb = :l AND lbs (>|<|=) :s$/.exec(i.KeyConditionExpression);
        if (m) {
          const pick = rows.filter((x) => m[1] === '>' ? x.lbs > v[':s'] : m[1] === '<' ? x.lbs < v[':s'] : x.lbs === v[':s'])
            .sort((a, b) => i.ScanIndexForward ? a.lbs - b.lbs : b.lbs - a.lbs);
          return { Items: pick.slice(0, i.Limit).map(clone) };
        }
        assert(i.KeyConditionExpression === 'lb = :l' && i.ScanIndexForward === false, 'top query shape');
        return { Items: rows.sort((a, b) => b.lbs - a.lbs).slice(0, i.Limit).map(clone) };
      }
      if (c.name === 'Query') {
        assert(i.IndexName === 'byAccount' && i.KeyConditionExpression === 'acct = :a AND begins_with(gsk, :p)', 'query shape');
        const v = i.ExpressionAttributeValues;
        return { Items: [...table.values()].filter((x) => x.acct === v[':a'] && String(x.gsk || '').startsWith(v[':p'])).map(clone) };
      }
      throw new Error('unexpected ' + c.name);
    } }) };
    function assert(c, m) { if (!c) throw new Error('bad request: ' + m); }`);

  process.env.TABLE_NAME = 'tbl';
  process.env.GAME_APPS = JSON.stringify({ g: { ios: 'com.x' } });
  process.env.ARCHIVE_BUCKET = 'archive-bucket';
  const { handler } = await import(pathToFileURL(join(dir, 'lambda', 'index.mjs')).href);
  const call = async (method, path, body, token) => {
    const r = await handler({ rawPath: path, requestContext: { http: { method } }, headers: token ? { authorization: 'Bearer ' + token } : {}, body: body && JSON.stringify(body) });
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };

  console.log('Lambda handler + DynamoDB adapter');
  let r = await call('POST', '/v1/devices', { platform: 'ios', name: 'iPhone' });
  assert.equal(r.status, 200); assert.match(r.body.me.account.name, /^guest_/); const t1 = r.body.deviceToken; ok('POST /v1/devices creates a guest account');
  r = await call('POST', '/accounts/v1/claims', { gameId: 'g', sku: 'remove_ads' }, t1);
  assert.equal(r.status, 410); ok('legacy /accounts/v1 prefix also routes; /claims is gone');
  const today = 'daily:' + new Date().toISOString().slice(0, 10);
  r = await call('POST', '/v1/scores', { gameId: 'g', board: today, score: 50 }, t1);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.rank, 1);
  r = await call('POST', '/v1/account/register', { username: 'Hero_1', email: 'x@y.z', password: 'password1' }, t1);
  assert.equal(r.body.account.kind, 'registered'); assert.equal(r.body.account.name, 'Hero_1');
  assert.equal(globalThis.__table.get('USER#hero_1').accountId, r.body.account.id); ok('register: conditional username + email puts, SET update');
  r = await call('POST', '/v1/devices', { platform: 'android' }); const t2 = r.body.deviceToken;
  r = await call('POST', '/v1/account/register', { username: 'Other', email: 'X@y.z', password: 'password2' }, t2);
  assert.equal(r.status, 409); assert.ok(!globalThis.__table.has('USER#other')); ok('duplicate email blocked, username released');
  r = await call('POST', '/v1/account/login', { login: 'HERO_1', password: 'password1' }, t2);
  assert.equal(r.body.devices.length, 2); ok('login by username moves the phone');
  r = await call('POST', '/v1/scores', { gameId: 'g', board: today, score: 90 }, t1); assert.equal(r.body.score, 50); assert.equal(r.body.name, 'Hero_1');
  r = await call('POST', '/v1/scores', { gameId: 'g', board: 'endless', score: 10 }, t1);
  r = await call('POST', '/v1/scores', { gameId: 'g', board: 'endless', score: 20 }, t1); assert.equal(r.body.score, 20);
  r = await call('POST', '/v1/scores', { gameId: 'nope', board: today, score: 1 }, t1); assert.equal(r.body.code, 'unknown_game');
  r = await call('GET', '/v1/scores/g/' + encodeURIComponent(today), null, t2);
  assert.equal(r.body.top[0].score, 50); assert.equal(r.body.top[0].name, 'Hero_1'); assert.equal(r.body.total, 1);
  r = await call('GET', '/v1/scores/g/' + encodeURIComponent(today), null, t1);
  assert.deepEqual(r.body.around.map((x) => [x.rank, x.score, x.me]), [[1, 50, true]]); ok('around: range queries on the leaderboard index');
  ok('scores: conditional best-score update, top query, count query, GAME_APPS gate, renamed row');

  // Scheduled archive: a board closed three days ago is written to S3 once.
  const old = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  globalThis.__table.set('SCR#g#daily:' + old + '#x', { pk: 'SCR#g#daily:' + old + '#x', acct: 'x', gsk: 'SCR#g#daily:' + old, lb: 'g#daily:' + old, lbs: 7, name: 'Old_Timer', at: old + 'T10:00:00.000Z' });
  r = await handler({ action: 'archive' });
  assert.deepEqual(r.archived, ['daily/g/' + old + '.json']);
  const put = globalThis.__s3[0];
  assert.equal(put.Bucket, 'archive-bucket'); assert.equal(put.Key, 'daily/g/' + old + '.json');
  assert.deepEqual(JSON.parse(put.Body).rows, [{ rank: 1, name: 'Old_Timer', score: 7, at: old + 'T10:00:00.000Z' }]);
  r = await handler({ action: 'archive' }); assert.deepEqual(r.archived, []); assert.equal(globalThis.__s3.length, 1);
  ok('scheduled archive writes closed boards to S3, once');

  r = await call('DELETE', '/v1/account', null, t1);
  assert.equal(r.body.deleted, true); assert.ok(!globalThis.__table.has('USER#hero_1')); assert.ok(!globalThis.__table.has('EMAIL#x@y.z'));
  ok('delete account frees the username and email');
  r = await call('GET', '/v1/me', null, t2); assert.equal(r.status, 401); ok('deleted account phones are signed out');
  r = await handler({ rawPath: '/v1/devices', requestContext: { http: { method: 'POST' } }, headers: {}, body: '{bad' });
  assert.equal(r.statusCode, 400); ok('invalid JSON is a 400');
  r = await handler({ rawPath: '/v1/devices', requestContext: { http: { method: 'POST' } }, headers: {}, body: 'x'.repeat(20000) });
  assert.equal(r.statusCode, 413); ok('oversized body rejected');
  console.log('Lambda handler checks passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
