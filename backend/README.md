# Accounts & leaderboards backend (AWS Lambda + DynamoDB)

One backend for **all** your games. Accounts are **leaderboard identities**: they decide the name a
player shows on boards. They do not hold purchases.

```
account (guest | registered) ──1:n── devices  (phones)
account                      ──1:n── scores   { game, board, score, at (UTC) }
```

- First launch: the phone calls `POST /devices` and silently gets a **guest** account named `guest_<8 hex>` plus a secret device token.
- **Sign up** (`/account/register`, username + email + password): the same account becomes `registered` and its name becomes the username. Promotion is a find-and-replace of the name on the account's **current** boards only: endless-style boards and daily boards still open for scores (today, in some timezone). Closed days are history and keep the name they were played under, in DynamoDB and in the S3 archive, which is written once and never rewritten.
- **Log in** on a phone (`/account/login`, email **or** username): the phone moves to the registered account and the guest's scores are merged in (under the username on current boards; closed days keep their name). Where both have a score on the same board, **daily** boards keep the score achieved **first** (by its UTC time: the later one is discarded); other boards keep the **best**. The emptied guest is deleted.
- **Log out** gives the phone a fresh guest. **Unlink** removes another phone. **Delete account** (required by Apple) removes the account, its phones and its scores, and frees the username and email.
- **Purchases** are not stored here. Remove Ads belongs to the player's App Store / Google Play account; `monetization.js` asks the store on the phone (StoreKit 2 entitlements on iOS), including for Restore Purchases. `POST /claims` answers `410 gone`.
- Clients never touch the table directly: only the Lambda's IAM role can read or write it.

The Game Factory runs an identical local copy of this API (`lib/accounts-dev.js`, data in `data/accounts.json`) so previews and playtests work offline. See it in the dashboard under **Accounts & scores (dev)**.

## API (`<function url>/v1`)
| Method | Path | Auth | Body | Returns |
|---|---|---|---|---|
| POST | `/devices` | none | `{platform, name}` | `{deviceToken, me}` |
| GET | `/me` | device | | `me` = `{account: {id, kind, name, username, email}, devices[]}` |
| POST | `/account/register` | device | `{username, email, password}` | `me` (409 `username_taken` / `email_taken`, 400 `bad_username`) |
| POST | `/account/login` | device | `{login: email or username, password}` | `me` |
| POST | `/account/logout` | device | | `me` |
| DELETE | `/devices/:id` | device | | `me` |
| DELETE | `/account` | device | | `{deleted: true}` |
| POST | `/scores` | device | `{gameId, board, score, achievedAt?}` | `{board, name, score, rank, total}`: keeps the account's **best** score (**first** score on `daily:` boards) |
| GET | `/scores/:gameId/:board` | device | | `{board, total, top: [{rank, name, score, me}], me, around}`: top 20, plus `around` = the caller with up to 2 players above, ties, and 2 below (true ranks) |

`device` auth = `Authorization: Bearer <deviceToken>`; only its SHA-256 is stored.

Usernames: 3-16 letters, digits or `_`, unique ignoring case. Names starting with `guest` are reserved, and a small blocklist refuses obvious abuse. That is not full moderation: add reporting before boards get busy.

### Leaderboards
- A board is any name like `endless` or `daily:2026-12-20`; each game's boards are separate. Ranking is competition style (ties share a rank).
- A `daily:<date>` board only takes scores within one day of the server's UTC date. That covers every timezone's local date, and old boards close for new scores but stay readable.
- Every score stores `at`, the UTC time it was achieved. Phones may send `achievedAt` (ms since epoch) for scores queued offline; anything outside the last 48 hours is replaced by the server time.
- The Lambda only accepts scores for games listed in `game_apps`; the dev backend accepts any.
- Scores are trusted from the client. A cheater can post an inflated score; see the game's daily-challenge TODO for run validation.

### History (cold storage)
Every day at 00:30 UTC an EventBridge schedule invokes the Lambda with `{"action": "archive"}`. It copies each daily board that has closed (2-8 days old, so missed runs catch up) of every game in `game_apps`, once, to
`s3://<archive bucket>/daily/<gameId>/<yyyy-mm-dd>.json`:
```
{gameId, board, archivedAt, total, rows: [{rank, name, score, at}]}
```
Names are as shown at archive time; account ids are not archived. Objects move to Glacier Instant Retrieval after 30 days. Live boards stay in DynamoDB.

## Layout
```
backend/aws/lambda/      index.mjs (Function URL + schedule handler), core.mjs (API logic), dynamo.mjs (storage)
backend/aws/terraform/   DynamoDB table, Lambda + public Function URL, IAM role, log group, archive bucket + daily schedule
test/accounts-lambda.js  the API scenarios on an in-memory DynamoDB stand-in (fresh and lagging index) and on the dev backend
test/accounts-lambda-handler.js  the real handler + DynamoDB adapter + S3 archive against a stand-in AWS SDK
```
No npm dependencies: the AWS SDK v3 ships with the `nodejs22.x` runtime.

DynamoDB items (partition key `pk`; sparse GSI `byAccount` on `acct` + `gsk`):

| pk | holds |
|---|---|
| `ACC#<id>` | account: kind, name, username, email, password hash |
| `EMAIL#<email>` | unique email → account (conditional put) |
| `USER#<username, lower case>` | unique username → account (conditional put) |
| `TOK#<sha256(device token)>` | device, `acct` = owning account |
| `SCR#<game>#<board>#<account>` | score + `at`; GSI `leaderboard` (`lb` = `<game>#<board>`, `lbs` = score) ranks a board |
| `ARCH#<game>#<board>` | the board was archived to S3 |
| `CLM#…` | legacy purchase claims from earlier builds: unused, removed with their account |

## Cost
On-demand DynamoDB + Lambda + a Function URL (free) + a few KB a day in S3. At indie-game traffic this sits in the AWS free tier, apart from the legacy Secrets Manager secret (about $0.40/month; no longer read, safe to remove later). `reserved_concurrency` (default 10) caps how much the public URL can ever run at once.

## Deploy
1. State: an S3 bucket for Terraform state (versioning + encryption on).
2. From `backend/aws/terraform`:
   ```
   terraform init -backend-config="bucket=<state-bucket>" -backend-config="key=game-factory/accounts.tfstate" \
     -backend-config="region=ca-central-1" -backend-config="use_lockfile=true" -backend-config="encrypt=true"
   terraform plan
   terraform apply
   ```
3. Add each published game to the `game_apps` variable (gameId → iOS bundle id / Android package) and apply.
4. In each game set `nativeApiBase` (with `apiBase: 'auto'`) in `www/src/accounts.config.js` to `terraform output -raw api_base`.

> Status: the API logic is covered by `npm test`, including DynamoDB's eventually consistent index and the S3 archive.
