// Studio-wide accounts backend (shared by all your games).
//  apiBase: 'auto' → in the browser preview, use the Game Factory's local dev backend (/acct/v1).
//           For native builds set your deployed URL, e.g.
//           'https://<id>.lambda-url.<region>.on.aws/v1' (terraform output api_base)
//           null → no backend: Remove Ads is stored on the phone only.
//  gameId:  this game's id in claims. Keep it stable forever once published.
window.ACCOUNTS_CONFIG = {
  apiBase: 'auto',
  gameId: '__GAME_ID__',
};
