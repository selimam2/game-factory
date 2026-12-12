# Publishing checklist

The factory gives you a working game with **test** ads and a **simulated** store.
To ship it and earn money:

## 1. Identity
- [ ] Pick the final name and set `appId` (for example `com.yourstudio.gamename`, which can never change after release) and `appName` in `capacitor.config.json`.
- [ ] App icon and splash screen: `npx @capacitor/assets generate` from a 1024×1024 `assets/icon.png`.

## 2. Ads (AdMob)
- [ ] Create an AdMob account, add the app (Android and iOS separately), and create one **Banner** and one **Interstitial** unit per platform.
- [ ] Put the ids in `www/src/monetization.config.js` and the app ids in `capacitor.config.json`, plus `AndroidManifest.xml` (`com.google.android.gms.ads.APPLICATION_ID`) and iOS `Info.plist` (`GADApplicationIdentifier`).
- [ ] Add an `app-ads.txt` to your website. Set up the GDPR/UMP consent message in AdMob (required in the EU/UK).
- [ ] iOS: add `NSUserTrackingUsageDescription` and SKAdNetwork ids to `Info.plist`.

## 3. Remove Ads, $0.99
- [ ] Google Play Console → Monetize → In-app products → create **`remove_ads`** (one-time / non-consumable), price $0.99, Active.
- [ ] App Store Connect → In-App Purchases → **Non-Consumable**, product id `remove_ads`, price tier $0.99. Accept the Paid Apps agreement.
- [ ] Test with license testers (Play) or a Sandbox account (iOS). "Restore Purchases" must work, since Apple rejects apps without it.
- [ ] Optional: server-side receipt validation (cordova-plugin-purchase supports a validator URL) to deter piracy.

## 4. Build
- Android: install Android Studio (SDK + JDK 21), then `npm install`, `npx cap add android`, `npx cap sync android`, `npx cap open android`, and Build → Generate Signed App Bundle (.aab).
- iOS, no Mac needed, through **Codemagic** (cloud Macs, 500 free min/month). One-time setup:
  1. Push the game to a private GitHub/GitLab/Bitbucket repo and add that repo as an app in Codemagic (codemagic.io).
  2. Factory dashboard → game → **iOS · Codemagic**: paste your Codemagic API token once (Teams → Personal Account → Integrations → Codemagic API) and the repo URL.
  3. **iOS check** compiles the app for the simulator. No Apple account needed; this verifies the iOS build works.
  4. For TestFlight and the App Store: join the Apple Developer Program ($99/yr), then
     - create the app in App Store Connect with the bundle id from `capacitor.config.json` (`appId`);
     - App Store Connect → Users and Access → Integrations → **App Store Connect API** → create a key (role App Manager), and download the .p8;
     - Codemagic → Team integrations → **Developer Portal** → add that key and name it **`GameFactory`** (the name codemagic.yaml uses);
     - generate a certificate key once: `ssh-keygen -t rsa -b 2048 -m PEM -f cert_key -q -N ""`. Then Codemagic → app → Environment variables → group **`ios_signing`** → `CERTIFICATE_PRIVATE_KEY` = contents of `cert_key` (mark it Secure). Keep the file safe: it's your distribution certificate's key.
  5. **Build → TestFlight** signs the app (creating the certificate and profile if needed) and uploads it. Install it on your iPhone through the TestFlight app.
  - Before release, set `apiBase` in `www/src/accounts.config.js` to your deployed accounts backend, and real AdMob ids.

## 5. Store listing
- [ ] Privacy policy URL (ads collect device identifiers). Data safety form (Play) / privacy nutrition label (Apple): declare advertising ID usage.
- [ ] Content rating questionnaire; "Contains ads" = yes; "In-app purchases" = yes.
- [ ] Screenshots: the factory's playtest screenshots (390×844 @2x) are a starting point.
