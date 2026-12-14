# Accounts & claims backend (AWS Lambda + DynamoDB)

One backend for **all** your games. It stores who owns what:

```
account (temp | registered) ──1:n── claims   { game_id, sku: "remove_ads", store, transaction_id }
account                     ──1:n── devices  (phones)
```

- First launch: the phone calls `POST /devices` and silently gets a **temp** account plus a secret device token.
- **Register** (`/account/register`): the same account becomes `registered` (email + scrypt password hash), so its claims are kept.
- **Log in** on another phone (`/account/login`): that phone moves to the registered account. The claims of its old temp account are merged in (no duplicates), and the empty temp account is deleted.
- **Purchases**: the phone sends the store receipt to `POST /claims`. The function verifies it with Google Play or the App Store **server-side**, then writes the claim. Each store transaction can belong to only one account and one game. If its owner is a guest (temp) account, the verified receipt holder takes it over (a reinstall or a new phone creates a new guest, and the old one can never be logged into again); if the owner is registered, the answer is `409 claimed_elsewhere` and the player must log in. A transaction already claimed for another game is `409 invalid_receipt`.
- **Ownership on the phone** is the union of the store's entitlements on that phone (StoreKit 2 re-reports them at every launch and on Restore) and the account's claims for the game. `monetization.js` reconciles the two to a fixed point: every Apple entitlement the account doesn't reflect is claimed, on launch, on any account change and on Restore.
- **Log out** gives the phone a fresh temp account. **Unlink** removes another phone. **Delete account** (required by Apple) removes the account and its phones. Its claims become ownerless, and the purchaser can re-claim them with the same receipt.
- Clients never touch the table directly: only the Lambda's IAM role can read or write it.

The Game Factory runs an identical local copy of this API (`lib/accounts-dev.js`, data in `data/accounts.json`) so previews and playtests work offline. See it in the dashboard under **Accounts & claims (dev)**.

## API (`<function url>/v1`)
| Method | Path | Auth | Body | Returns |
|---|---|---|---|---|
| POST | `/devices` | none | `{platform, name}` | `{deviceToken, me}` |
| GET | `/me` | device | | `me` = `{account, devices[], claims[]}` |
| POST | `/claims` | device | `{gameId, sku, store: google_play\|app_store, receipt}` | `me` |
| POST | `/account/register` | device | `{email, password}` | `me` |
| POST | `/account/login` | device | `{email, password}` | `me` |
| POST | `/account/logout` | device | | `me` |
| DELETE | `/devices/:id` | device | | `me` |
| DELETE | `/account` | device | | `{deleted: true}` |
| POST | `/scores` | device | `{gameId, board, score}` | `{board, name, score, rank, total}`: keeps the account's **best** score (**first** score on `daily:` boards) |
| GET | `/scores/:gameId/:board` | device | | `{board, total, top: [{rank, name, score, me}], me}` (top 20) |

`device` auth = `Authorization: Bearer <deviceToken>`; only its SHA-256 is stored.

### Leaderboards
- A board is any name like `endless` or `daily:2026-12-20`; each game's boards are separate. Ranking is competition style (ties share a rank).
- A `daily:<date>` board only takes scores within one day of the server's UTC date. That covers every timezone's local date, and old boards close for new scores but stay readable.
- On their first score, players get a generated nickname (e.g. `NeonFox42`), shown in `me.account.name`. There's no free text, so nothing to moderate.
- Daily boards are one attempt per day: the **first** score stands, including when logging in merges a guest account's scores. Other boards keep the best. Deleting an account deletes its scores.
- The Lambda only accepts scores for games listed in `game_apps`; the dev backend accepts any.
- Scores are trusted from the client. A cheater can post an inflated score; see the game's daily-challenge TODO for run validation.

## Layout
```
backend/aws/lambda/      index.mjs (Function URL handler), core.mjs (API logic), dynamo.mjs (storage), verify.mjs (Apple/Google)
backend/aws/terraform/   DynamoDB table, Lambda + public Function URL, IAM role, log group, Secrets Manager secret
test/accounts-lambda.js  the API scenarios on an in-memory DynamoDB stand-in (fresh and lagging index) + store checks
```
No npm dependencies: the AWS SDK v3 ships with the `nodejs22.x` runtime.

DynamoDB items (partition key `pk`; sparse GSI `byAccount` on `acct` + `gsk`):

| pk | holds |
|---|---|
| `ACC#<id>` | account: kind, email, password hash |
| `EMAIL#<email>` | unique email → account (conditional put) |
| `TOK#<sha256(device token)>` | device, `acct` = owning account |
| `CLM#<store>#<transaction id>` | claim; `acct` removed when ownerless, so a receipt can't be reused by anyone else |
| `SCR#<game>#<board>#<account>` | best score; GSI `leaderboard` (`lb` = `<game>#<board>`, `lbs` = score) ranks a board |

## Cost
On-demand DynamoDB + Lambda + a Function URL (free). At indie-game traffic this sits in the AWS free tier, apart from Secrets Manager (about $0.40/month). `reserved_concurrency` (default 10) caps how much the public URL can ever run at once.

## Deploy (about 15 minutes)
1. State: an S3 bucket for Terraform state (versioning + encryption on).
2. From `backend/aws/terraform`:
   ```
   terraform init -backend-config="bucket=<state-bucket>" -backend-config="key=game-factory/accounts.tfstate" \
     -backend-config="region=ca-central-1" -backend-config="use_lockfile=true" -backend-config="encrypt=true"
   terraform plan
   terraform apply
   ```
3. Store credentials: Terraform creates the secret `game-factory-accounts/store-credentials` with `{}`. Put the real JSON in it out of band, so keys never enter Terraform state:
   ```
   aws secretsmanager put-secret-value --secret-id game-factory-accounts/store-credentials --secret-string file://store-credentials.json
   ```
   with `{"APPLE_ISSUER_ID": "...", "APPLE_KEY_ID": "...", "APPLE_PRIVATE_KEY": "<.p8 contents>", "GOOGLE_SERVICE_ACCOUNT_JSON": {...}}`.
   - Apple: App Store Connect → Users and Access → Integrations → **In-App Purchase** key (not the App Store Connect API key). The issuer ID is the same.
   - Google: a Google Cloud service account invited in Play Console → Users & permissions with "View financial data". Leave it out until the game is on Google Play; Android claims are then refused with `server_config`.
   - The Lambda reads the secret on cold start. After changing it, run `aws lambda update-function-configuration --function-name game-factory-accounts --description "reload $(date +%s)"` to force fresh instances.
4. Add each published game to the `game_apps` variable (gameId → iOS bundle id / Android package) and apply.
5. In each game set `apiBase` in `www/src/accounts.config.js` to `terraform output -raw api_base`.

Staging: deploy a second copy with `-var name=game-factory-accounts-staging -var allow_dev_receipts=true` (and its own state key) to accept simulated purchases. Never set it in production.

> Status: the API logic is covered by `npm test`, including DynamoDB's eventually consistent index. It hasn't run against live AWS, App Store or Google Play yet. Smoke-test it (README API table) and make a TestFlight sandbox purchase before launch.

## Ownership refresh
For new purchases, the server keeps the Google purchase token or Apple transaction ID in the private claims table. Treat this data as sensitive. On the next online account refresh after 24 hours, recheck the store. Only an explicit cancellation or revocation removes ownership. A provider error preserves the current entitlement. Legacy Google claims without tokens need a fresh validation before periodic checks are possible. This is refresh-based, not immediate push notification delivery. Test store outages, refunds and repurchases on staging. Add each game to the shared `game_apps` Terraform variable, preserving other titles.
