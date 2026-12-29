# Releasing a game

From a merged game to App Store review. For setup, see [setup.md](setup.md).

## Release preparation

Choose **Prepare release** inside a merged game. Each run saves an assessment, browser captures, artwork, draft listing and website, and, with the Android toolchain installed, an unsigned release bundle. The assessment records outstanding account and store checks even when packaging succeeds. See [the publishing guide](../template/docs/PUBLISHING.md) for signing and TestFlight.

Factory releases use the game repository on disk. Make sure the main checkout contains the exact files you intend to test. Browser tests have their own temporary accounts database. The extended test covers phone and tablet layouts, a simulated visibility change, pause, offline play, three retries, save recovery, optional daily challenges and a one-minute soak. Games with different controls should adapt the selectors in lib/release-qa.js. No real account is required to prepare local candidates.

New games inherit the shared template. Existing games keep their local files. The signing command reads secrets only in the local terminal.

## From merged game to App Store review (what Glimflip needed, scripted)

```
npm run upgrade-game -- <slug> --listing --site ../my-website   # older games: current template, store.json, bundle ID, policy pages
npm run appstore -- <slug> --screenshots                            # capture 6.7" iPhone + 12.9" iPad shots, audit App Store Connect (dry run)
npm run appstore -- <slug> --apply                                  # register bundle ID / fill the record through the API
```

- **upgrade-game** works on branch `release-prep` of the game. A shared file (monetization.js, accounts.js, codemagic.yaml, CLAUDE.md…) is replaced only when it equals a past template version in factory git history; an edited one gets `<file>.template-new` beside it. Publisher details, the backend URL and the policy-URL pattern come from a game already set up for release (`--like <slug>`). Placeholder app IDs become `<prefix>.<name>` for iOS (prefix from data/testflight.json). `--listing` has an agent write the store copy into store.json. `--site` writes privacy and support pages into the site repo on branch `game/<name>` and never pushes: merging publishes them. The game's AdMob units and the backend's GAME_APPS entry are printed as to-dos.
- **appstore** reads store.json, capacitor.config.json and `data/appstore.json` (publisher review contact and age-rating answers; create it once with `npm run appstore -- defaults --from <app id>` from an app you already submitted). It checks and, with `--apply`, sets: bundle ID, content rights, name/subtitle/privacy URL, category, age rating, free price, availability, copyright, description/keywords/URLs, review contact and notes, screenshots, the newest processed build (`--build latest`), a TestFlight internal group with the team's users (so builds are installable), and the Remove Ads purchase (per-game product ID from `removeAdsProductId`, $0.99, all territories, review screenshot). Apple's API cannot create the app record, accept agreements, answer App Privacy or submit; it prints the exact values for those.
- Recommended order: upgrade-game → AdMob IDs → merge site pages → `appstore --apply` (registers the bundle ID) → create the app record → Build → TestFlight → `appstore --screenshots --apply --build latest` → App Privacy → Submit.
