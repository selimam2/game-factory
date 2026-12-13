// Accounts API, as a Supabase Edge Function (Deno).
// Base URL: https://<project>.supabase.co/functions/v1/accounts/v1
// Same contract as lib/accounts-dev.js in the factory (used by previews).
//
// Env (supabase secrets set ...):
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY   (provided automatically)
//   GAME_APPS                    JSON: {"<gameId>": {"android": "com.studio.game", "ios": "com.studio.game"}}
//   GOOGLE_SERVICE_ACCOUNT_JSON  service account with "View financial data" in Play Console
//   APPLE_ISSUER_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY (App Store Connect API "In-App Purchase" key, .p8 contents)
//   ALLOW_DEV_RECEIPTS=true      only on a staging project: accepts simulated purchases
//
// Deploy with --no-verify-jwt: phones authenticate with their own device token.
import { createClient } from 'npm:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const authAnon = () => createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { auth: { persistSession: false } });
const GAME_APPS: Record<string, { android?: string; ios?: string }> = JSON.parse(Deno.env.get('GAME_APPS') || '{}');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};
class HttpError extends Error { constructor(public status: number, msg: string, public code: string) { super(msg); } }
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const b64url = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256 = async (s: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))).map((b) => b.toString(16).padStart(2, '0')).join('');
const must = <T>(r: { data: T; error: unknown }) => { if (r.error) throw r.error; return r.data; };

// ------------------------------------------------------------------ helpers
async function deviceFromToken(req: Request) {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  if (!token) throw new HttpError(401, 'missing device token', 'unauthorized');
  const { data } = await db.from('devices').select('*').eq('token_hash', await sha256(token)).maybeSingle();
  if (!data) throw new HttpError(401, 'unknown device', 'unauthorized');
  await db.from('devices').update({ last_seen: new Date().toISOString() }).eq('id', data.id);
  return data as { id: string; account_id: string };
}

async function me(dev: { id: string; account_id: string }) {
  const account = must(await db.from('accounts').select('id, kind, email').eq('id', dev.account_id).single());
  const devices = must(await db.from('devices').select('id, platform, name, last_seen').eq('account_id', dev.account_id).order('created_at')) as any[];
  const claims = must(await db.from('claims').select('game_id, sku, store, granted_at').eq('account_id', dev.account_id)) as any[];
  return {
    account,
    devices: devices.map((d) => ({ id: d.id, platform: d.platform, name: d.name, lastSeen: d.last_seen, current: d.id === dev.id })),
    claims: claims.map((c) => ({ gameId: c.game_id, sku: c.sku, store: c.store, grantedAt: c.granted_at })),
  };
}

async function newTempAccount() {
  return must(await db.from('accounts').insert({ kind: 'temp' }).select('id').single()) as { id: string };
}

// ------------------------------------------------------------------ store verification
async function signJwt(header: object, payload: object, key: CryptoKey, alg: AlgorithmIdentifier | EcdsaParams) {
  const enc = (o: object) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const input = `${enc(header)}.${enc(payload)}`;
  const sig = await crypto.subtle.sign(alg, key, new TextEncoder().encode(input));
  return `${input}.${b64url(sig)}`;
}
function pemToDer(pem: string) {
  const b = atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

/** Google Play: purchases.products.get. Returns a stable transaction id. */
async function verifyGooglePlay(gameId: string, sku: string, receipt: any) {
  const pkg = GAME_APPS[gameId]?.android;
  if (!pkg) throw new HttpError(400, `no android package configured for game ${gameId}`, 'unknown_game');
  if (!receipt.purchaseToken) throw new HttpError(400, 'purchaseToken required', 'bad_request');
  const sa = JSON.parse(Deno.env.get('GOOGLE_SERVICE_ACCOUNT_JSON') || 'null');
  if (!sa) throw new HttpError(500, 'GOOGLE_SERVICE_ACCOUNT_JSON not set', 'server_config');
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(sa.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const assertion = await signJwt({ alg: 'RS256', typ: 'JWT' }, {
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }, key, { name: 'RSASSA-PKCS1-v1_5' });
  const tok = await (await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  })).json();
  if (!tok.access_token) throw new HttpError(502, 'google auth failed', 'store_error');
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/purchases/products/${encodeURIComponent(sku)}/tokens/${encodeURIComponent(receipt.purchaseToken)}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${tok.access_token}` } });
  if (r.status === 404 || r.status === 400) throw new HttpError(402, 'purchase not found', 'invalid_receipt');
  if (!r.ok) throw new HttpError(502, `google play ${r.status}`, 'store_error');
  const p = await r.json();
  if (p.purchaseState === 1) throw new HttpError(402, 'purchase canceled', 'revoked');
  if (p.purchaseState !== 0) throw new HttpError(402, 'purchase not completed', 'invalid_receipt'); // 0 purchased, 1 canceled, 2 pending
  return { transactionId: p.orderId || `token:${await sha256(receipt.purchaseToken)}`, raw: { purchaseToken: receipt.purchaseToken, checked: Date.now() } };
}

/** Apple: App Store Server API, Get Transaction Info. */
async function verifyAppStore(gameId: string, sku: string, receipt: any) {
  const bundleId = GAME_APPS[gameId]?.ios;
  if (!bundleId) throw new HttpError(400, `no ios bundle id configured for game ${gameId}`, 'unknown_game');
  if (!receipt.transactionId) throw new HttpError(400, 'transactionId required', 'bad_request');
  const pk = Deno.env.get('APPLE_PRIVATE_KEY');
  if (!pk) throw new HttpError(500, 'APPLE_PRIVATE_KEY not set', 'server_config');
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(pk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const jwt = await signJwt({ alg: 'ES256', kid: Deno.env.get('APPLE_KEY_ID'), typ: 'JWT' }, {
    iss: Deno.env.get('APPLE_ISSUER_ID'), iat: now, exp: now + 1800, aud: 'appstoreconnect-v1', bid: bundleId,
  }, key, { name: 'ECDSA', hash: 'SHA-256' });
  const path = `/inApps/v1/transactions/${encodeURIComponent(receipt.transactionId)}`;
  let r = await fetch(`https://api.storekit.apple.com${path}`, { headers: { Authorization: `Bearer ${jwt}` } });
  if (r.status === 404) r = await fetch(`https://api.storekit-sandbox.apple.com${path}`, { headers: { Authorization: `Bearer ${jwt}` } });
  if (r.status === 404) throw new HttpError(402, 'transaction not found', 'invalid_receipt');
  if (!r.ok) throw new HttpError(502, `app store ${r.status}`, 'store_error');
  const { signedTransactionInfo } = await r.json();
  // Fetched directly from Apple over TLS, so the payload is trusted without re-verifying the JWS chain.
  const t = JSON.parse(atob(signedTransactionInfo.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
  if (t.bundleId !== bundleId || t.productId !== sku) throw new HttpError(402, 'receipt is for a different product', 'invalid_receipt');
  if (t.revocationDate) throw new HttpError(402, 'purchase was refunded', 'revoked');
  return { transactionId: t.originalTransactionId || t.transactionId, raw: { transactionId: t.transactionId, checked: Date.now() } };
}

// Refresh on use, once a day per purchase. A store outage is never evidence of a refund.
async function refreshOwnership(id: string) {
  const list = must(await db.from('claims').select('game_id,sku,store,transaction_id,raw').eq('account_id',id)) as any[];
  await Promise.all(list.filter(c => c.store !== 'dev' && Date.now() - (c.raw?.checked || 0) >= 86400000).map(async c => {
    const match = { account_id: id, store: c.store, transaction_id: c.transaction_id };
    try {
      if (c.store === 'google_play' && !c.raw?.purchaseToken) return;
      const result = c.store === 'google_play'
        ? await verifyGooglePlay(c.game_id,c.sku,c.raw)
        : await verifyAppStore(c.game_id,c.sku,{ transactionId: c.raw?.transactionId || c.transaction_id });
      if (result.transactionId === c.transaction_id)
        must(await db.from('claims').update({raw: result.raw}).match(match));
    } catch (e) {
      if (e instanceof HttpError && e.code === 'revoked') {
        must(await db.from('claims').update({account_id:null, raw:{revoked:true}}).match(match));
      } else console.warn('Purchase refresh unavailable',c.store);
    }
  }));
}

// ------------------------------------------------------------------ routes
async function route(req: Request, method: string, path: string) {
  const body = method === 'POST' ? await req.json().catch(() => ({})) : {};

  if (method === 'POST' && path === '/devices') {
    const acc = await newTempAccount();
    const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const dev = must(await db.from('devices').insert({
      account_id: acc.id, token_hash: await sha256(token),
      platform: String(body.platform || 'web').slice(0, 20), name: String(body.name || '').slice(0, 60),
    }).select('id, account_id').single()) as any;
    return { deviceToken: token, me: await me(dev) };
  }

  const dev = await deviceFromToken(req);
  const account = must(await db.from('accounts').select('*').eq('id', dev.account_id).single()) as any;

  if (method === 'GET' && path === '/me') {
    await refreshOwnership(account.id);
    return me(dev);
  }

  if (method === 'POST' && path === '/claims') {
    const { gameId, sku, store, receipt = {} } = body;
    if (!gameId || sku !== 'remove_ads') throw new HttpError(400, 'gameId and sku required', 'bad_request');
    let v: { transactionId: string; raw: unknown };
    if (store === 'google_play') v = await verifyGooglePlay(gameId, sku, receipt);
    else if (store === 'app_store') v = await verifyAppStore(gameId, sku, receipt);
    else if (store === 'dev' && Deno.env.get('ALLOW_DEV_RECEIPTS') === 'true' && receipt.transactionId) v = { transactionId: `dev:${receipt.transactionId}`, raw: null };
    else throw new HttpError(400, 'unsupported store', 'unsupported_store');

    const { data: existing, error: lookupError } = await db.from('claims').select('account_id,game_id,sku').eq('store', store).eq('transaction_id', v.transactionId).maybeSingle();
    if (lookupError) throw lookupError;
    if (existing && (existing.game_id !== gameId || existing.sku !== sku)) throw new HttpError(409,'different game or product','invalid_receipt');
    if (existing && existing.account_id && existing.account_id !== account.id) throw new HttpError(409, 'purchase belongs to another account: log in to it', 'claimed_elsewhere');
    // 23505 below = this account already owns the sku via another purchase: fine.
    if (!existing) {
      const { error } = await db.from('claims').insert({ account_id: account.id, game_id: gameId, sku, store, transaction_id: v.transactionId, raw: v.raw });
      if (error && error.code !== '23505') throw error;
    } else if (!existing.account_id) {
      // Ownerless (its account was deleted, or it was a duplicate on merge): the purchaser re-claims it.
      const { error } = await db.from('claims').update({ account_id: account.id, game_id: gameId, sku, granted_at: new Date().toISOString(), raw: v.raw })
        .eq('store', store).eq('transaction_id', v.transactionId).is('account_id', null);
      if (error && error.code !== '23505') throw error;
    }
    const current = await me(dev);
    if (!current.claims.some(c=>c.gameId===gameId && c.sku===sku))
      throw new HttpError(409,'Purchase was not linked. Refresh and retry.','claimed_elsewhere');
    return current;
  }

  if (method === 'POST' && path === '/account/register') {
    const email = String(body.email || '').trim().toLowerCase();
    if (account.kind === 'registered') throw new HttpError(400, 'already registered', 'already_registered');
    if (!/^\S+@\S+\.\S+$/.test(email) || String(body.password || '').length < 8) throw new HttpError(400, 'valid email and 8+ char password required', 'bad_request');
    const { data, error } = await db.auth.admin.createUser({ email, password: body.password, email_confirm: false });
    if (error) throw error.message?.toLowerCase().includes('already') ? new HttpError(409, 'email already registered', 'email_taken') : error;
    must(await db.from('accounts').update({ kind: 'registered', auth_user_id: data.user.id, email, registered_at: new Date().toISOString() }).eq('id', account.id));
    return me(dev);
  }

  if (method === 'POST' && path === '/account/login') {
    const email = String(body.email || '').trim().toLowerCase();
    const { data, error } = await authAnon().auth.signInWithPassword({ email, password: String(body.password || '') });
    if (error || !data.user) throw new HttpError(401, 'wrong email or password', 'bad_credentials');
    const target = must(await db.from('accounts').select('id').eq('auth_user_id', data.user.id).single()) as any;
    must(await db.rpc('move_device', { p_device: dev.id, p_target: target.id }));
    return me({ id: dev.id, account_id: target.id });
  }

  if (method === 'POST' && path === '/account/logout') {
    if (account.kind !== 'registered') throw new HttpError(400, 'not logged in', 'not_registered');
    const acc = await newTempAccount();
    must(await db.from('devices').update({ account_id: acc.id }).eq('id', dev.id));
    return me({ id: dev.id, account_id: acc.id });
  }

  const m = path.match(/^\/devices\/([0-9a-f-]{36})$/);
  if (method === 'DELETE' && m) {
    if (m[1] === dev.id) throw new HttpError(400, 'use logout for this phone', 'bad_request');
    const { data } = await db.from('devices').delete().eq('id', m[1]).eq('account_id', account.id).select('id');
    if (!data?.length) throw new HttpError(404, 'no such device', 'not_found');
    return me(dev);
  }

  if (method === 'DELETE' && path === '/account') {
    // claims.account_id -> null (rows kept so receipts can't be reused), devices cascade.
    must(await db.from('accounts').delete().eq('id', account.id));
    if (account.auth_user_id) {
      const {error}=await db.auth.admin.deleteUser(account.auth_user_id);
      if(error) throw error;
    }
    return { deleted: true };
  }

  throw new HttpError(404, 'not found', 'not_found');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const path = new URL(req.url).pathname.replace(/^.*?\/accounts\/v1/, '') || '/';
  try {
    return json(200, await route(req, req.method, path));
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message, code: e.code });
    console.error(e);
    return json(500, { error: 'internal error', code: 'internal' });
  }
});
