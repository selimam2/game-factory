# Mobile game project (built by Game Factory)

A free-to-play mobile game: HTML5 canvas, packaged for Android/iOS with Capacitor.
It earns money from ads, plus one **$0.99 "Remove Ads"** in-app purchase.

## Layout
- `www/` is the whole game: plain HTML/CSS/JS, **no build step, no npm packages at runtime, no CDN scripts**. Must work offline.
  - `www/src/game.js`: the game (scenes, gameplay, UI). Split it into more files under `www/src/` when it grows, and add the `<script>` tags to `www/index.html` in dependency order.
  - `www/src/engine.js`: canvas/loop/input/audio/storage helpers (`window.Engine`). Extend it if needed; keep its API working. The loop calls `scene.update(dt)` with a **fixed** step (`Engine.STEP`, 1/120 s) however fast the screen refreshes: gameplay must depend only on `dt` and inputs, never on frame time, `performance.now()` or `Date` (use a seeded random for anything that must be the same for every player, e.g. a daily challenge).
  - `www/src/monetization.js`: ads + purchase (`window.Monetization`). **Do not modify.** Only `monetization.config.js` may be tuned.
  - Assets: draw with canvas/vector shapes or put small files in `www/assets/`. No copyrighted or third-party art, music or names.
- `docs/design.md`: the game design (source of truth). `docs/features/*.md`: feature specs.
- `capacitor.config.json` / `package.json`: native packaging only.

## Hard contracts (an automated playtest checks these)
1. **Portrait phone first** (tested at 390×844, touch). Everything playable by thumb: taps, swipes, holds. No hover, no keyboard required. Tap targets ≥ 44px. Respect `env(safe-area-inset-*)`.
2. The game never scrolls or overflows horizontally. No console errors.
3. `window.__factory.getState()` returns a small JSON snapshot that includes at least `scene` (`'menu' | 'play' | 'gameover' | ...`) and `score`. It must change while playing.
   If a run can survive ~20 s without input (auto-fire, idle survival), also expose `window.__factory.endRun()`, which ends the current run through the normal game-over path (release QA uses it to test retries). Choice screens between waves are fine: QA taps their first button.
4. Monetization:
   - The menu screen and the game-over screen both call `Monetization.mountStoreButtons(el)`, which renders `[data-remove-ads]` and `[data-restore-purchases]`. A menu may instead show only Remove Ads (`mountStoreButtons(el, {parts: 'buy'})`) plus an info button `[data-info]` that opens a sheet with `Monetization.mountInfoLinks(el)` (Restore Purchases, Ad privacy, Privacy policy, Support) and a `[data-info-close]` button.
   - Call `Monetization.onGameOver()` exactly once per game over, and wait for its promise before showing the game-over UI (an interstitial may be showing).
   - Banner: `Monetization.showBanner()` on menus and game over. `Monetization.hideBanner()` during active gameplay unless the design says otherwise. Keep the bottom `var(--mz-banner-h)` px free of controls and important HUD.
   - Never show ads, or pressure players to buy, during active gameplay. Never interrupt a run.
   - Once "Remove Ads" is bought, no banner and no interstitial ever appear again (the module enforces this; don't work around it).
5. Starting a run from the menu takes one tap on a button with the `data-play` attribute.
   If the game has a pause button, give it `data-pause`; the pause screen's `getState().scene` is `'pause'` and its Resume button has `data-resume`. Leaving the app (visibilitychange) must pause a run the same way (`scene.pause`). Release QA backgrounds the app mid-run and taps `[data-resume]`.
6. Accounts: `www/src/accounts.js` (`window.Accounts`) is shared infrastructure. **Do not modify it** or `accounts.config.js`. Accounts are leaderboard identities only: a guest (shown as guest_<hex>) until the player signs up with a username; many phones per account. Purchases are not in accounts: Remove Ads ownership comes from the phone's App Store / Google Play account (`monetization.js`). The menu calls `Monetization.mountAccountButton(el)`. Never gate gameplay behind registration.

## Quality bar
Juicy and readable on a small screen: clear goal in 3 seconds, instant restart, increasing difficulty, a persistent best score (`Engine.storage`), sound via `Engine.audio.beep` (muted until first touch), short haptics via `Engine.vibrate`. A run lasts 30 s to 3 min. Steady 60 fps: avoid allocations in hot loops.

## Previewing
Open `www/index.html` through any static server. Add `?factory_test=1` to auto-approve the simulated purchase and skip ad delays.

## Store listing
When creating a game, fill in store.json with a truthful short description (80 characters or fewer), full description, subtitle (30 characters or fewer), keywords and help. Never invent a publisher, contact details, policy URL or production credentials. Never mark a manual review complete.
