// Privacy policy + support pages for a game, as Next.js routes in the publisher's site
// (same structure as the reviewed Glimflip pages: app/<key>/{layout,privacy/page,support/page}.tsx).
// Paragraphs follow what the game actually ships: leaderboards, daily challenge, personalized ads.
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {join} from 'node:path';

const esc=s=>String(s??'').replace(/[{}<>]/g,c=>({'{':'&#123;','}':'&#125;','<':'&lt;','>':'&gt;'}[c])).replace(/'/g,'’');

export function gameFeatures(game){
  const src=n=>existsSync(join(game,'www/src',n))?readFileSync(join(game,'www/src',n),'utf8'):'';
  const code=src('game.js');
  return {
    leaderboard:/Accounts\.(leaderboard|submitScore|top|around)|leaderboard/i.test(code),
    daily:/daily/i.test(code),
    personalizedAds:/personalizedAds:\s*true/.test(src('monetization.config.js')),
  };
}

export function sitePages({name,key,store,features,date=new Date()}){
  const when=date.toLocaleDateString('en-US',{year:'numeric',month:'long',day:'numeric',timeZone:'UTC'});
  const N=esc(name), mail=esc(store.email), who=esc(store.publisher);
  const meta=(title,description,path)=>`const title = "${N} ${title}";
const description = "${description}";
const url = "/${key}/${path}";
export const metadata = { title, description, alternates: { canonical: url }, openGraph: { title, description, url } };
`;
  const layout=`import Link from "next/link";

export default function GameLayout({children}: {children: React.ReactNode}) {
  return <main className="mx-auto max-w-2xl px-6 py-12 sm:py-20">
    <header className="mb-10 flex items-center gap-3 border-b border-zinc-300 pb-5 dark:border-zinc-700">
      <span aria-hidden className="size-5 rotate-12 rounded bg-violet-600 shadow-[4px_4px_0_#22d3ee]" />
      <strong className="text-xl tracking-tight">${N}</strong>
      <span className="ml-auto text-sm">${who}</span>
    </header>
    <article className="leading-7 [&_h1]:text-4xl [&_h1]:font-bold [&_h1]:tracking-tight [&_h2]:mt-8 [&_h2]:text-xl [&_h2]:font-semibold [&_p]:mt-3 [&_a]:underline [&_a]:underline-offset-4">
      {children}
    </article>
    <footer className="mt-12 flex flex-wrap gap-5 border-t border-zinc-300 pt-6 text-sm underline underline-offset-4 dark:border-zinc-700">
      <Link href="/${key}/privacy">Privacy policy</Link>
      <Link href="/${key}/support">Game support</Link>
      <a href="mailto:${mail}">${mail}</a>
    </footer>
  </main>;
}
`;
  const f=features;
  const boards=f.daily?'Daily Challenge leaderboards':'leaderboards';
  const privacy=meta('Privacy Policy',`How ${N} handles game progress, ${f.leaderboard?'leaderboards, ':''}ads, purchases and support requests.`,'privacy')+`
export default function Privacy() {
  return <>
    <h1>Privacy policy</h1>
    <p>Effective ${when}</p>
    <p>This policy covers ${N} for iPhone. I’m ${who}, the developer. You can play without signing up.</p>
    <h2>What stays on your phone</h2>
    <p>The game saves your progress, best scores, settings and whether you removed ads on your phone. Deleting the app and its data removes them. Offloading the app can keep that data.</p>
    <h2>${f.leaderboard?'Leaderboards and accounts':'Accounts'}</h2>
    <p>To run the ${boards}, the game creates a guest account the first time it goes online. A guest shows${f.leaderboard?' on leaderboards':''} under a random name such as guest_1a2b3c4d. For this, my server stores a secret device token, your phone’s platform and model description, when it was last seen${f.leaderboard?', and the scores you post with the time each was set':''}.</p>
    <p>Signing up is optional. It adds a username, which is shown publicly${f.leaderboard?' on leaderboards':''}, an email address and a password, which is stored only as a secure hash. Your email is used to sign in and to answer requests about your account; it is never shown to other players or shared with advertisers.</p>
    ${f.daily?'<p>Each finished daily leaderboard is archived with the names, scores and times shown on it. </p>\n    ':''}<p>Accounts${f.leaderboard?' and leaderboards':''} are hosted by Amazon Web Services in Canada.</p>
    <h2>Advertising${f.personalizedAds?' and tracking':''}</h2>
    <p>${N} shows ads from Google AdMob and uses Google’s consent tools. Depending on your settings, region and permissions, Google and its advertising partners may process your IP address, approximate location, device identifiers, ad impressions and interactions, consent choices, crash reports and performance data. They use this information to deliver and measure ads${f.personalizedAds?', personalize them where allowed':''}, prevent fraud and diagnose problems.</p>
    ${f.personalizedAds
      ?`<p>On iPhone, the game asks for permission to track before any ad loads. If you tap <strong>Allow</strong>, ads may be personalized using your device’s advertising identifier, combined with information from other companies’ apps and websites. If you don’t allow tracking, you still see ads, but they are not personalized. You can change this at any time in iPhone Settings under Privacy &amp; Security, then Tracking.`
      :`<p>${N} does not track you across other companies’ apps and websites and does not request personalized ads.`} In the European Economic Area, the UK and Switzerland, and in US states with privacy laws, Google’s consent form lets you choose how your data is used for ads; open <strong>Ad privacy</strong> in the game’s info card to change or withdraw that choice.</p>
    <p>See <a href="https://policies.google.com/technologies/partner-sites">how Google uses information from apps</a> and <a href="https://policies.google.com/technologies/retention">how Google retains data</a>.</p>
    <h2>Purchases</h2>
    <p>Apple handles App Store payments. Remove Ads is checked with the App Store on your phone, and Restore Purchases asks the App Store again; my server does not store your purchases. I do not receive your payment card details. Apple maintains purchase records under its <a href="https://www.apple.com/legal/privacy/">privacy policy</a>.</p>
    <h2>Deleting your data</h2>
    <p>In the game, open the account sheet and choose <strong>Delete account</strong> (or <strong>Delete guest account</strong>). This deletes your account, its phones${f.leaderboard?' and your scores from live leaderboards':''}, and frees your username and email.${f.daily?' Archived daily leaderboards keep the name shown at the time.':''} Deleting the app removes what is stored on your phone.</p>
    <h2>Support and requests</h2>
    <p>If you email me, I use your email address, message and any files you send to respond and troubleshoot. ${esc(store.retention||'I keep that correspondence only as long as needed to resolve the issue or meet legal obligations.')} Email <a href="mailto:${mail}">${mail}</a> to ask about, access, correct or delete information I hold. Include the name ${N} so I can identify the game.</p>
    <p>Apple, Google and Amazon Web Services operate their own services and manage their records under their own policies. Contact Apple or Google directly for requests about their records. If this policy changes, I’ll update this page and its effective date.</p>
  </>;
}
`;
  const support=meta('Support',`Get help with ${N} controls, game launches and purchase restoration.`,'support')+`
export default function Support() {
  return <>
    <h1>Game support</h1>
    <p>Need help with ${N}? Email <a href="mailto:${mail}?subject=${encodeURIComponent(name)}%20support">${mail}</a>. Include your iPhone model, iOS version, game version and what happened. Please leave out passwords and payment details.</p>
    <h2>How do I play?</h2>
    <p>${esc(store.help||store.short)}</p>${f.daily?`
    <h2>Why can’t I retry today’s challenge?</h2>
    <p>The Daily Challenge gives you one attempt per day. You can keep playing between challenges.</p>`:''}
    <h2>How do I restore Remove Ads?</h2>
    <p>Sign in with the Apple Account used for the purchase. Connect to the internet and tap Restore Purchases in the game. If the purchase is missing, contact support before buying again.</p>
    <h2>What if the game closes on launch?</h2>
    <p>Check for an update, restart your phone and try again. Contact support if it still closes. Deleting the game can erase your local scores and progress.</p>
  </>;
}
`;
  return {[`app/${key}/layout.tsx`]:layout,[`app/${key}/privacy/page.tsx`]:privacy,[`app/${key}/support/page.tsx`]:support};
}

export function writeSitePages(site,files){
  for(const [rel,text] of Object.entries(files)){
    mkdirSync(join(site,rel,'..'),{recursive:true});
    writeFileSync(join(site,rel),text);
  }
  return Object.keys(files);
}
