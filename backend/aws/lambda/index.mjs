// Lambda entry point (Function URL, payload format 2.0).
// Base URL for games: https://<id>.lambda-url.<region>.on.aws/v1
//
// Env:
//   TABLE_NAME          DynamoDB table (see ../terraform)
//   GAME_APPS           JSON {"<gameId>": {"ios": "<bundle id>", "android": "<package>"}}
//   STORE_SECRET_ARN    Secrets Manager secret, JSON:
//                       {"APPLE_ISSUER_ID","APPLE_KEY_ID","APPLE_PRIVATE_KEY","GOOGLE_SERVICE_ACCOUNT_JSON"}
//                       Missing keys only disable that store.
//   ALLOW_DEV_RECEIPTS  "true" on staging only: accepts simulated purchases
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { createAccounts } from './core.mjs';
import { createVerifier } from './verify.mjs';
import { dynamoStore } from './dynamo.mjs';

let api = null;
async function init() {
  let s = {};
  if (process.env.STORE_SECRET_ARN) {
    const r = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: process.env.STORE_SECRET_ARN }));
    s = JSON.parse(r.SecretString || '{}');
  }
  const google = s.GOOGLE_SERVICE_ACCOUNT_JSON;
  const gameApps = JSON.parse(process.env.GAME_APPS || '{}');
  const verify = createVerifier({
    gameApps,
    apple: { issuerId: s.APPLE_ISSUER_ID, keyId: s.APPLE_KEY_ID, privateKey: s.APPLE_PRIVATE_KEY },
    googleServiceAccount: typeof google === 'string' && google ? JSON.parse(google) : google || null,
  });
  return createAccounts({
    store: dynamoStore(process.env.TABLE_NAME),
    games: Object.keys(gameApps), // scores only for configured games
    verify,
    allowDevReceipts: process.env.ALLOW_DEV_RECEIPTS === 'true',
  });
}

const reply = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export async function handler(event) {
  const method = event.requestContext?.http?.method || 'GET';
  // CORS is answered by the Function URL configuration; this is only a fallback.
  if (method === 'OPTIONS') return { statusCode: 204 };
  const path = (event.rawPath || '/').replace(/^\/(accounts\/)?v1(?=\/|$)/, '') || '/';
  let body = {};
  if (method === 'POST' && event.body) {
    if (event.body.length > 16384) return reply(413, { error: 'body too large', code: 'bad_request' });
    try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body); }
    catch { return reply(400, { error: 'invalid JSON', code: 'bad_request' }); }
  }
  try {
    api ??= await init();
  } catch (e) {
    api = null;
    console.error('init failed', e?.name, e?.message);
    return reply(500, { error: 'internal error', code: 'internal' });
  }
  const r = await api.handle(method, path, event.headers || {}, body);
  return reply(r.status, r.body);
}
