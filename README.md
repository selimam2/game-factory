# 🏭 Game Factory

An agentic software factory for **mobile games**. Type a game idea, or a feature for an existing
game, and a team of Codex or Claude Code agents designs it, builds it, playtests it on a virtual phone,
fixes what they find and hands you something playable. Every game ships with ads plus a
**$0.99 "Remove Ads"** in-app purchase, tied to a player account that works across phones.

```
idea ─► Designer ─► Engineer ─► 📱 Playtest ─► QA/Fixer ─┐ (up to 3 rounds)
              docs/design.md      www/        headless      ▲             │
                                              Chrome 390×844 └─────────────┘
                                                               ─► merge (new game) / your review (feature)
```

## Run it
```
npm install
npm start                # → http://localhost:4321
```
Requires Node 20+, Git, Google Chrome (or Edge), and the selected agent CLI.
The **Agent** selector defaults to Codex. Sign in with ChatGPT using `codex login`.
The factory checks the login and uses the Codex workspace-write sandbox. Set
`CODEX_BIN` if the executable is outside PATH. Claude Code uses the existing Claude login.
The setting persists across restarts and applies to new jobs, Resume and Request changes.
Running and queued jobs keep their selected provider.
After a limit or crash, select an agent and **Resume** to retain finished stages.
After Discard or Reject, **Retry** starts from main on a fresh branch in the same game.
The previous log stays available. Repeat clicks open the same retry. There is no automatic fallback.
Codex input includes cached tokens. Token counts are not a measure of remaining plan quota.


## How it works
- **New game**: the template (`template/`) is copied to `games/<slug>/` as its own git repo. The job runs on
  branch `job-<id>` in a git worktree (`work/<id>/`). Stages:
  1. **Designer** writes `docs/design.md`: core loop, touch controls, tuning numbers, juice, monetization placement, acceptance criteria and store listing.
  2. **Engineer** implements it in `www/` (vanilla JS canvas, no build step, offline).
  3. **Playtest** (`lib/playtest.js`) opens the game as a 390×844 touch phone, plays blind, takes screenshots and
     checks the hard contracts: no errors, no overflow, Play button, `__factory.getState()`, Remove Ads buy, persist,
     restore, no ads after purchase, account claim stored.
  4. **QA/Fixer** reads the report, looks at the screenshots, reviews the code against the spec and fixes it. It repeats until green or for 3 rounds.
  5. New games auto-merge to `main` when green; otherwise they wait for you.
- **Feature**: same pipeline on a branch of an existing game. You play the branch in the dashboard's phone preview,
  then **Accept** (merge), **Request changes** (sends your notes back through build + QA) or **Reject**.
- **Package Android**: `npm install` + `npx cap add/sync android` + `gradlew assembleDebug` produces
  `games/<slug>/android/app/build/outputs/apk/debug/app-debug.apk`. It needs the Android SDK (`ANDROID_HOME`) and JDK 17–21.
  The JDK is taken from `javaHome` in config.json, else a `jdk*` folder next to the SDK, else `JAVA_HOME`.
  Install it on a phone: enable USB debugging, then `adb install -r app-debug.apk`.
- **iOS (Codemagic)**: there's no Mac locally, so builds run on Codemagic's cloud Macs (500 free M2 minutes a month, then about $0.095/min).
  Each game has `codemagic.yaml` with `ios-check` (unsigned simulator build) and `ios-testflight` (signed, uploaded to TestFlight).
  The game's iOS panel pushes `main` to the game's git remote, starts the workflow over the Codemagic API, follows it and
  downloads the artifacts to `games/<slug>/builds/<buildId>/`. One-time Apple/Codemagic setup: the game's `docs/PUBLISHING.md`.
  The API token is stored in `data/secrets.json` (gitignored), or set `CM_API_TOKEN`.

## Money
- `template/www/src/monetization.js`: banner on menus, frequency-capped interstitials on game over, and a $0.99 non-consumable
  `remove_ads`, through AdMob (`@capacitor-community/admob`) and store billing (`cordova-plugin-purchase`) in the app,
  simulated in the browser preview.
- `template/www/src/accounts.js` + `backend/`: purchases are **claims owned by an account**. Each phone starts with a temp account, and
  registering keeps the claims. Logging in on another phone merges them. Receipts are verified server-side (AWS Lambda).
  See [backend/README.md](backend/README.md).
- Each game has `docs/PUBLISHING.md`: the checklist to get from test ads to real money on Play/App Store.

## Config (`config.json`, optional)
```json
{ "port": 4321, "model": null, "concurrency": 2, "maxQaRounds": 3, "autoMergeNewGames": true,
  "androidHome": null, "javaHome": null, "gradleHome": null }
```
Set `codexModel` for Codex or `model` for Claude. Leave these unset to use CLI defaults.

## Layout
```
server.js            dashboard + API + previews + dev accounts API
lib/factory.js       jobs, queue, pipeline, git worktrees, Android packaging
lib/claude.js        runs `claude -p` agents, streams their progress
lib/playtest.js      phone playtest (playwright-core + your Chrome)
lib/accounts-dev.js  local copy of the accounts API
prompts/             designer / builder / QA prompts
template/            the mobile game starter every game is built from
backend/aws/         production accounts backend (Lambda + DynamoDB, Terraform)
games/ work/ data/   generated (gitignored)
```

`npm test` runs the accounts model tests, a full phone playtest of the template and an offline iOS/Codemagic job test (fake API + local git remote). It needs no agents and no network.

## Release preparation

Choose **Prepare release** inside a merged game. Each run saves an assessment, browser captures, artwork, draft listing and website, and, with the Android toolchain installed, an unsigned release bundle. The assessment records outstanding account and store checks even when packaging succeeds. See [the publishing guide](template/docs/PUBLISHING.md) for signing and TestFlight.

Factory releases use the game repository on disk. Make sure the main checkout contains the exact files you intend to test. Browser tests have their own temporary accounts database. The extended test covers phone and tablet layouts, a simulated visibility change, pause, offline play, three retries, save recovery, optional daily challenges and a one-minute soak. Games with different controls should adapt the selectors in lib/release-qa.js. No real account is required to prepare local candidates.

New games inherit the shared template. Existing games keep their local files. The signing command reads secrets only in the local terminal.

## From merged game to App Store review (what Glimflip needed, scripted)

```
npm run upgrade-game -- <slug> --listing --site D:\portfolio-site   # older games: current template, store.json, bundle ID, policy pages
npm run appstore -- <slug> --screenshots                            # capture 6.7" iPhone + 12.9" iPad shots, audit App Store Connect (dry run)
npm run appstore -- <slug> --apply                                  # register bundle ID / fill the record through the API
```

- **upgrade-game** works on branch `release-prep` of the game. A shared file (monetization.js, accounts.js, codemagic.yaml, CLAUDE.md…) is replaced only when it equals a past template version in factory git history; an edited one gets `<file>.template-new` beside it. Publisher details, the backend URL and the policy-URL pattern come from a game already set up for release (`--like <slug>`). Placeholder app IDs become `<prefix>.<name>` for iOS (prefix from data/testflight.json). `--listing` has an agent write the store copy into store.json. `--site` writes privacy and support pages into the site repo on branch `game/<name>` and never pushes: merging publishes them. The game's AdMob units and the backend's GAME_APPS entry are printed as to-dos.
- **appstore** reads store.json, capacitor.config.json and `data/appstore.json` (publisher review contact and age-rating answers; create it once with `npm run appstore -- defaults --from <app id>` from an app you already submitted). It checks and, with `--apply`, sets: bundle ID, content rights, name/subtitle/privacy URL, category, age rating, free price, availability, copyright, description/keywords/URLs, review contact and notes, screenshots, the newest processed build (`--build latest`), a TestFlight internal group with the team's users (so builds are installable), and the Remove Ads purchase (per-game product ID from `removeAdsProductId`, $0.99, all territories, review screenshot). Apple's API cannot create the app record, accept agreements, answer App Privacy or submit; it prints the exact values for those.
- Recommended order: upgrade-game → AdMob IDs → merge site pages → `appstore --apply` (registers the bundle ID) → create the app record → Build → TestFlight → `appstore --screenshots --apply --build latest` → App Privacy → Submit.
