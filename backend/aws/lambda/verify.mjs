// Store receipt verification (server-side), Node built-ins only.
//   Apple:  App Store Server API "Get Transaction Info", In-App Purchase key (.p8, ES256).
//   Google: Play Developer API purchases.products.get, service account (RS256).
// A thrown HttpError(402, ..., 'revoked') means refunded/canceled; anything else is "unknown",
// and callers must never treat it as proof the purchase is gone.
import { createPrivateKey, sign, createHash } from 'node:crypto';
import { HttpError } from './core.mjs';

const b64url = (b) => Buffer.from(b).toString('base64url');
function jwt(header, payload, key, alg) {
  const input = b64url(JSON.stringify(header)) + '.' + b64url(JSON.stringify(payload));
  const sig = alg === 'ES256'
    ? sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' })
    : sign('sha256', Buffer.from(input), key);
  return input + '.' + b64url(sig);
}
// Secrets Manager values sometimes arrive with literal "\n": restore real newlines.
const pem = (s) => String(s || '').replace(/\\n/g, '\n');

/**
 * @param cfg {gameApps: {[gameId]: {ios?, android?}}, apple: {issuerId, keyId, privateKey}, googleServiceAccount: {client_email, private_key}}
 */
export function createVerifier(cfg, fetchImpl = fetch) {
  const apps = cfg.gameApps || {};

  async function app_store(gameId, sku, receipt) {
    const bundleId = apps[gameId]?.ios;
    if (!bundleId) throw new HttpError(400, `no ios bundle id configured for game ${gameId}`, 'unknown_game');
    if (!receipt?.transactionId || !/^\d{1,30}$/.test(String(receipt.transactionId))) throw new HttpError(400, 'transactionId required', 'bad_request');
    const a = cfg.apple || {};
    if (!a.privateKey || !a.keyId || !a.issuerId) throw new HttpError(500, 'Apple In-App Purchase key not configured', 'server_config');
    const now = Math.floor(Date.now() / 1000);
    const token = jwt({ alg: 'ES256', kid: a.keyId, typ: 'JWT' },
      { iss: a.issuerId, iat: now, exp: now + 1800, aud: 'appstoreconnect-v1', bid: bundleId },
      createPrivateKey(pem(a.privateKey)), 'ES256');
    const path = `/inApps/v1/transactions/${encodeURIComponent(receipt.transactionId)}`;
    const get = (host) => fetchImpl(host + path, { headers: { Authorization: `Bearer ${token}` } });
    // Production first; TestFlight and sandbox purchases only exist in the sandbox environment.
    // Production answers 401 (not 404) for an app that is not released yet, so try sandbox then too.
    // A key that is actually wrong is refused by sandbox as well and still ends as store_error.
    let r = await get('https://api.storekit.apple.com');
    if (r.status === 404 || r.status === 401) r = await get('https://api.storekit-sandbox.apple.com');
    if (r.status === 404 || r.status === 400) throw new HttpError(402, 'transaction not found', 'invalid_receipt');
    if (!r.ok) throw new HttpError(502, `app store ${r.status}`, 'store_error');
    const { signedTransactionInfo } = await r.json();
    // Fetched directly from Apple over TLS, so the payload is trusted without re-verifying the JWS chain.
    const t = JSON.parse(Buffer.from(String(signedTransactionInfo).split('.')[1] || '', 'base64url').toString('utf8'));
    if (t.bundleId !== bundleId || t.productId !== sku) throw new HttpError(402, 'receipt is for a different product', 'invalid_receipt');
    if (t.revocationDate) throw new HttpError(402, 'purchase was refunded', 'revoked');
    return { transactionId: String(t.originalTransactionId || t.transactionId), raw: { transactionId: String(t.transactionId), checked: Date.now() } };
  }

  let googleToken = null; // {value, exp}
  async function googleAccess() {
    const sa = cfg.googleServiceAccount;
    if (!sa?.client_email || !sa?.private_key) throw new HttpError(500, 'Google service account not configured', 'server_config');
    if (googleToken && googleToken.exp > Date.now() + 60000) return googleToken.value;
    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt({ alg: 'RS256', typ: 'JWT' }, {
      iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher',
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
    }, createPrivateKey(pem(sa.private_key)), 'RS256');
    const r = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    const tok = await r.json().catch(() => ({}));
    if (!tok.access_token) throw new HttpError(502, 'google auth failed', 'store_error');
    googleToken = { value: tok.access_token, exp: Date.now() + (tok.expires_in || 3600) * 1000 };
    return googleToken.value;
  }

  async function google_play(gameId, sku, receipt) {
    const pkg = apps[gameId]?.android;
    if (!pkg) throw new HttpError(400, `no android package configured for game ${gameId}`, 'unknown_game');
    if (!receipt?.purchaseToken) throw new HttpError(400, 'purchaseToken required', 'bad_request');
    const access = await googleAccess();
    const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/purchases/products/${encodeURIComponent(sku)}/tokens/${encodeURIComponent(receipt.purchaseToken)}`;
    const r = await fetchImpl(url, { headers: { Authorization: `Bearer ${access}` } });
    if (r.status === 404 || r.status === 400) throw new HttpError(402, 'purchase not found', 'invalid_receipt');
    if (!r.ok) throw new HttpError(502, `google play ${r.status}`, 'store_error');
    const p = await r.json();
    if (p.purchaseState === 1) throw new HttpError(402, 'purchase canceled', 'revoked');
    if (p.purchaseState !== 0) throw new HttpError(402, 'purchase not completed', 'invalid_receipt'); // 0 purchased, 1 canceled, 2 pending
    const id = p.orderId || 'token:' + createHash('sha256').update(receipt.purchaseToken).digest('hex');
    return { transactionId: id, raw: { purchaseToken: receipt.purchaseToken, checked: Date.now() } };
  }

  return { app_store, google_play };
}
