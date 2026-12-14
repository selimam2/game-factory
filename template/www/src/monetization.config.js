// Monetization settings for this game.
// The ad unit ids below are Google's public TEST ids. Replace them with your
// own AdMob ids before publishing (see docs/PUBLISHING.md).
window.MONETIZATION_CONFIG = {
  // Public pages linked from the info sheet (Monetization.mountInfoLinks). https only; set before publishing.
  privacyUrl: '',
  supportUrl: '',
  // One non-consumable in-app product. Create it in Google Play Console and
  // App Store Connect with this exact id and set its price to $0.99 there.
  removeAdsProductId: 'remove_ads',
  // Personalized ads: iOS shows Apple's tracking prompt (App Tracking Transparency) and personalizes only
  // when the player allows it; the iOS build then adds NSUserTrackingUsageDescription and SKAdNetwork ids.
  // Declare tracking in App Store Connect's App Privacy when this is on.
  personalizedAds: false,
  removeAdsPriceLabel: '$0.99', // fallback label; the real localized price comes from the store

  // Interstitial frequency cap: at most one every N game overs, and never
  // more often than every interstitialMinSeconds seconds.
  interstitialEveryNGameOvers: 3,
  interstitialMinSeconds: 60,

  admob: {
    android: {
      appId: 'ca-app-pub-3940256099942544~3347511713',
      banner: 'ca-app-pub-3940256099942544/6300978111',
      interstitial: 'ca-app-pub-3940256099942544/1033173712',
    },
    ios: {
      appId: 'ca-app-pub-3940256099942544~1458002511',
      banner: 'ca-app-pub-3940256099942544/2934735716',
      interstitial: 'ca-app-pub-3940256099942544/4411468910',
    },
  },
};
