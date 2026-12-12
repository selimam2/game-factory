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
- iOS: needs a Mac with Xcode. `npx cap add ios`, `npx cap sync ios`, `npx cap open ios`, then Archive.

## 5. Store listing
- [ ] Privacy policy URL (ads collect device identifiers). Data safety form (Play) / privacy nutrition label (Apple): declare advertising ID usage.
- [ ] Content rating questionnaire; "Contains ads" = yes; "In-app purchases" = yes.
- [ ] Screenshots: the factory's playtest screenshots (390×844 @2x) are a starting point.
