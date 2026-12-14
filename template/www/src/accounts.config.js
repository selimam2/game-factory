// Studio-wide accounts backend (shared by all your games).
//  apiBase:       'auto' → phones use nativeApiBase; the browser preview uses the Game Factory's local
//                 dev backend (/acct/v1), so previews and playtests never touch production.
//                 A URL → every platform uses it. null → no backend: Remove Ads is stored on the phone only.
//  nativeApiBase: the deployed backend for phones, e.g.
//                 'https://<id>.lambda-url.<region>.on.aws/v1' (terraform output api_base)
//  gameId:  this game's id on leaderboards. Keep it stable forever once published.
window.ACCOUNTS_CONFIG = {
  apiBase: 'auto',
  nativeApiBase: null,
  gameId: '__GAME_ID__',
};
