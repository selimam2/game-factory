# Publishing a factory game

Use the game dashboard's **Prepare release** button on a merged game. This creates a local report, unsigned Google Play candidate, listing text, screenshots, graphics and website drafts in the job directory under the factory's data/releases folder. It never submits the app. A finished preparation job can still have release blockers.

## One-time publisher setup

- For an individual launch use your verified legal name for the store agreements. Confirm the public contact address shown by each store. Use a dedicated public support email.
- Check the app name and final bundle identifier in capacitor.config.json before creating the store records. Keep the bundle ID and accounts gameId stable. Use a distinct ID for each new game.
- In store.json set publisher, email, support, deletion, privacy, retention and admobPublisherId. Set only public details here. Use HTTPS URLs. Keep credentials, signing files and passwords outside the game and factory repositories.
- Follow backend/README.md in the factory to deploy the shared accounts backend. Merge game-apps.json into the existing GAME_APPS map. Set the deployed URL as apiBase in www/src/accounts.config.js. Do not enable test receipts on production.
- Set up both platforms in AdMob. In www/src/monetization.config.js set privacyUrl to the same URL as store.json, then replace each platform's app, banner and interstitial IDs. Set the matching app IDs in capacitor.config.json. Enable consent messages in AdMob and verify the privacy options control. Review the actual SDKs for ATT, required-reason APIs, privacy manifests and disclosures. No personalized ads or tracking permission request is intended here.
- Use the store product ID remove_ads as a one-time non-consumable on both platforms. Select USD 0.99 or the appropriate local price. Complete banking, tax and paid product agreements. Test cancellation, pending, purchase, restore (same phone, after reinstall, second phone on the same store account), refunds, sign-up, login, logout and account deletion with store testers.
- Run Prepare release again. Review the website drafts and privacy statements, insert accurate retention and rights information, and publish at your chosen URLs. Serve app-ads.txt at the developer website root. Test the external deletion request inbox and the in-game guest and registered account deletion flow.
- Verify image drafts against physical devices. Factory screenshots use a browser simulation and suppress sample ad banners. Replace with native screenshots where necessary. Custom store-assets icons are preserved for iOS. Review the generated Android icon and banner before every new title.

## Google Play

Install JDK 21 and Android SDK 36. Run Prepare release. Leave the unsigned candidate untouched. The factory records a checksum and increments the Android build code. Set the marketing version in package.json. Keep the previous release and back up your upload key separately.

For a new app with no upload key yet, create one once outside the repository using an interactive terminal. Never overwrite an existing key or use a debug certificate. Enroll in Play App Signing.

~~~powershell
$env:GF_JDK='D:\Android\jdk-21'
$env:GF_UPLOAD_KEY='D:\private\glimflip-upload.p12'
# Create the private folder first. Run this line only for a brand-new upload key.
& "$env:GF_JDK\bin\keytool.exe" -genkeypair -keystore $env:GF_UPLOAD_KEY -alias upload -keyalg RSA -keysize 3072 -validity 10000 -storetype PKCS12
# Run from the factory root. Replace the path with the report directory.
npm run sign:android -- "D:\game-factory\data\releases\GAME\JOB" --internal
~~~

The signer checks the recorded assessment and SHA-256, then asks for the key password locally. Use internal.aab on an internal test track. The internal option skips only manual review. All other release settings and QA checks still apply. After real-device testing, complete review.md, mark reviewed.android true in store.json, rerun preparation, and sign without --internal. Submit the resulting play-release.aab through Play Console. Check tester eligibility and complete closed testing if required.

## iOS

If the Apple record has a different identifier from Android, set iosBundleId in store.json. The CI checkout applies it before generating the Xcode project. Set the iOS mapping in the backend game_apps Terraform variable (backend/aws/terraform) to the same identifier.

For a physical iPhone, select **iPhone sideload (unsigned IPA)** on main in Codemagic. Download App-unsigned.ipa and sign it for your phone locally. This workflow never uploads to Apple. The simulator ZIP is for macOS Simulator only. When diagnosing a failure, start with the first error in the xcode-device.log or xcode-simulator.log artifact.

- iOS, no Mac needed, through **Codemagic** (cloud Macs, 500 free min/month). One-time setup:
  **Automatic signing for new factory games on Windows**

  When configured, the dashboard shows the expected GitHub repository and iOS bundle ID. Connect that exact private repository through the Codemagic GitHub integration. The factory checks every two minutes while running and on iOS settings save. It verifies the team and repository, links the origin if missing, and fills missing secure variables in the app's ios_signing group. Existing values are preserved. Keep write access and builds restricted to trusted contributors and branches because workflow code can access the Apple team key. Create the matching App Store Connect record before requesting TestFlight. No build starts during setup.

  To configure another factory installation, run scripts/configure-testflight.ps1 in the factory under the Windows account running the server. Supply -AppleKey (AuthKey_KEYID.p8), -Issuer, -DistributionBackup (DPAPI CurrentUser encrypted RSA PEM), -Team (Codemagic team ID), -Owner (GitHub owner) and -BundlePrefix. Restart the factory after configuration. Rotating credentials for previously linked apps requires updating those apps separately.

  **Manual setup for other games**

  1. Push the game to a private GitHub/GitLab/Bitbucket repo and add that repo as an app in Codemagic (codemagic.io).
  2. Factory dashboard → game → **iOS · Codemagic**: paste your Codemagic API token once (Teams → Personal Account → Integrations → Codemagic API) and the repo URL.
  3. **iOS check** compiles the app for the simulator. No Apple account needed; this verifies the iOS build works.
  4. For TestFlight and the App Store: join the Apple Developer Program ($99/yr), then
     - create the app in App Store Connect with the matching iosBundleId (defaults to the Capacitor appId);
     - App Store Connect → Users and Access → Integrations → **App Store Connect API** → create a team key (Admin for automatic distribution certificate creation, or App Manager with signing assets prepared manually), and download the .p8;
     - Codemagic → App settings → Environment variables → create the app-specific group named ios_signing. Restrict access to trusted branches.
     - Set APP_STORE_CONNECT_PRIVATE_KEY (Secure) to the entire multiline .p8 contents including the header and footer. Set APP_STORE_CONNECT_ISSUER_ID to the team Issuer ID from Apple.
     - Set APP_STORE_CONNECT_KEY_IDENTIFIER to the Apple key ID unless the workflow already sets it under environment.vars. Update that ID when rotating the key.
     - Set CERTIFICATE_PRIVATE_KEY (Secure) to the separate RSA PEM key used for distribution signing. Reuse the matching key if you already have a certificate. For a new signing identity, generate it once outside the repo with openssl genrsa -out distribution.pem 2048 and back it up securely.
     - For manual setup, have the Account Holder or an Admin create an Apple Distribution certificate using a CSR from the same RSA key as CERTIFICATE_PRIVATE_KEY. Create an App Store Connect provisioning profile for the exact iOS bundle ID and that certificate. Codemagic can then fetch both. A Developer or App Manager key cannot create the distribution certificate.
     - Never commit private keys. These secrets are needed only by the TestFlight workflow.
  5. **Build → TestFlight** signs the app (creating missing signing assets only with sufficient permissions) and uploads it. Install it on your iPhone through the TestFlight app.
  - Before release, set `apiBase` in `www/src/accounts.config.js` to your deployed accounts backend, and real AdMob ids.


Use iOS check for an unsigned simulator build. The TestFlight workflow requires production configuration and passing automated tests. TestFlight is for testing and does not submit for public review. Complete review.md and mark reviewed.ios true after testing. Submit manually via App Store Connect. Keep private keys out of the repository.

## Going live

Complete the content rating, audience, ad, privacy, encryption, support and reviewer-access forms based on actual app behavior. Verify accounts and purchases on two devices and perform a long physical-device test. Store-side approvals and live policy verification remain manual.

## iOS export compliance

Codemagic writes the boolean iosUsesNonExemptEncryption from store.json into Info.plist as ITSAppUsesNonExemptEncryption before signing. The default false assumes only exempt encryption or none, including linked SDKs. Review this when adding dependencies or changing encryption. Set true for non-exempt encryption and follow Apple's documentation requirements. Set null to leave the generated plist unchanged and answer in App Store Connect.

[Apple guidance](https://developer.apple.com/documentation/bundleresources/information-property-list/itsappusesnonexemptencryption)
