// Lambda entry point.
//  - Function URL (payload format 2.0): the accounts API. Base URL for games:
//    https://<id>.lambda-url.<region>.on.aws/v1
//  - EventBridge schedule {"action":"archive"}: copies closed daily leaderboards to S3.
//
// Env:
//   TABLE_NAME      DynamoDB table (see ../terraform)
//   GAME_APPS       JSON {"<gameId>": {ios, android, boards?}}: games that may post scores (and get archived);
//                   boards (optional) lists the board names a game may post to ('daily:' = every daily board)
//   ARCHIVE_BUCKET  S3 bucket for archived daily boards (archiving is skipped when unset)
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { createAccounts } from './core.mjs';
import { dynamoStore } from './dynamo.mjs';

let api = null;
function init() {
  const gameApps = JSON.parse(process.env.GAME_APPS || '{}');
  return createAccounts({
    store: dynamoStore(process.env.TABLE_NAME),
    games: Object.keys(gameApps), // scores only for configured games
    boards: Object.fromEntries(Object.entries(gameApps).map(([g, a]) => [g, a && a.boards])), // optional allowlists
  });
}

const reply = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export async function handler(event) {
  try {
    api ??= init();
  } catch (e) {
    api = null;
    console.error('init failed', e?.name, e?.message);
    return reply(500, { error: 'internal error', code: 'internal' });
  }
  if (event?.action === 'archive') {
    const bucket = process.env.ARCHIVE_BUCKET;
    if (!bucket) return { archived: [], skipped: 'ARCHIVE_BUCKET not set' };
    const s3 = new S3Client({});
    const archived = await api.archive((key, json) => s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: json, ContentType: 'application/json' })));
    console.log('archived', archived.length, archived.join(', '));
    return { archived };
  }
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
  const r = await api.handle(method, path, event.headers || {}, body);
  return reply(r.status, r.body);
}
