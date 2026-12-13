# Accounts & claims backend (Supabase)

One backend for **all** your games. It stores who owns what:

```
account (temp | registered) ──1:n── claims   { game_id, sku: "remove_ads", store, transaction_id }
account                     ──1:n── devices  (phones)
```

- First launch: the phone calls `POST /devices` and silently gets a **temp** account plus a secret device token.
- **Register** (`/account/register`): the same account becomes `registered` (Supabase Auth user), so its claims are kept.
- **Log in** on another phone (`/account/login`): that phone moves to the registered account. The claims of its old temp account are merged in (no duplicates), and the empty temp account is deleted.
- **Purchases**: the phone sends the store receipt to `POST /claims`. The function verifies it with Google Play or the App Store **server-side**, then writes the claim. Each store transaction can belong to only one account (`409 claimed_elsewhere` otherwise).
- **Log out** gives the phone a fresh temp account. **Unlink** removes another phone. **Delete account** (required by Apple) removes the account and its phones. Its claims become ownerless, and the purchaser can re-claim them with the same receipt.
- Clients never read the tables directly: RLS is on with no policies, and only the Edge Function (service role) touches data.

The Game Factory runs an identical local copy of this API (`lib/accounts-dev.js`, data in `data/accounts.json`) so previews and playtests work offline. See it in the dashboard under **Accounts & claims (dev)**.

## API (`/functions/v1/accounts/v1`)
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

`device` auth = `Authorization: Bearer <deviceToken>`; only its SHA-256 is stored.

## Deploy (about 15 minutes)
1. Create a project at supabase.com (the free tier is fine). Use the Supabase CLI with `npx supabase login`. Prefix subsequent CLI commands with `npx` when using that installation.
2. From this folder, run `supabase init` if config.toml is absent, then `supabase link --project-ref <ref>`, then `supabase db push` (creates the tables).
3. Secrets:
   ```
   supabase secrets set GAME_APPS='{"<gameId>":{"android":"com.factorygames.x","ios":"com.factorygames.x"}}'
   supabase secrets set GOOGLE_SERVICE_ACCOUNT_JSON="$(cat service-account.json)"
   supabase secrets set APPLE_ISSUER_ID=... APPLE_KEY_ID=... APPLE_PRIVATE_KEY="$(cat AuthKey_XXXX.p8)"
   ```
   `gameId` is each game's slug (in `www/src/accounts.config.js`). For Google, create a service account in Google Cloud, invite it in Play Console → Users & permissions, and grant "View financial data". For Apple: App Store Connect → Users and Access → Integrations → In-App Purchase key.
4. `supabase functions deploy accounts --no-verify-jwt` (phones authenticate with device tokens, not Supabase JWTs).
5. Supabase dashboard → Authentication → Providers → Email: decide whether to require email confirmation. The function creates users with `email_confirm: false`, so turn confirmations off, or add a confirm-email flow.
6. In each game set `apiBase` in `www/src/accounts.config.js` to `https://<ref>.supabase.co/functions/v1/accounts/v1`.

For a staging project you can `supabase secrets set ALLOW_DEV_RECEIPTS=true` so simulated purchases work there. Never set it in production.

> Status: the dev backend is covered by `npm test`. The Supabase function implements the same contract but hasn't been run against live Supabase, Google Play or App Store credentials yet. Test it with a staging project and license-tester / sandbox purchases before launch.


## Ownership refresh
For new purchases, the server keeps the Google purchase token or Apple transaction ID in the private claims table. Treat this data as sensitive. On the next online account refresh after 24 hours, recheck the store. Only an explicit cancellation or revocation removes ownership. A provider error preserves the current entitlement. Legacy Google claims without tokens need a fresh validation before periodic checks are possible. This is refresh-based, not immediate push notification delivery. Test store outages, refunds and repurchases on staging. Merge game-apps.json into the shared GAME_APPS map, preserving other titles.
