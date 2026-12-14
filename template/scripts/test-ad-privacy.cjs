// Drive the real menu in Chrome with a simulated native AdMob plugin, never Google's SDK.
// Checks the "Ad privacy" button is hidden unless Google requires it, and that a
// privacy form that fails to open never leaves ads paused.
// Usage: node scripts/test-ad-privacy.cjs   (needs playwright-core and Chrome)
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const assert = require('node:assert/strict');
const {chromium} = require(require.resolve('playwright-core', {paths: [process.cwd(), path.resolve(__dirname, '../..')]}));

function stub(requirement, formFails) {
  return `(() => {
    const log = window.__adLog = [];
    const AdMob = {
      requestConsentInfo: async () => { log.push('info'); return {status: 'OBTAINED', isConsentFormAvailable: true,
        canRequestAds: true, privacyOptionsRequirementStatus: ${JSON.stringify(requirement)}}; },
      showConsentForm: async () => { log.push('consentForm'); return {}; },
      showPrivacyOptionsForm: async () => { log.push('privacyForm'); if (${formFails}) throw new Error('no form'); },
      initialize: async () => { log.push('init'); },
      showBanner: async () => { log.push('showBanner'); },
      hideBanner: async () => { log.push('hideBanner'); },
      removeBanner: async () => { log.push('removeBanner'); },
      prepareInterstitial: async () => {}, showInterstitial: async () => {},
      addListener: () => ({remove() {}}),
    };
    window.Capacitor = {isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: {AdMob}};
  })();`;
}

async function scenario(browser, url, requirement, formFails) {
  const page = await browser.newPage({viewport: {width: 402, height: 874}});
  await page.addInitScript(stub(requirement, formFails));
  await page.goto(url);
  const button = page.getByRole('button', {name: 'Ad privacy'});
  await page.waitForFunction(() => (window.__adLog || []).includes('init'), null, {timeout: 8000});
  await page.waitForTimeout(300);
  const visible = await button.isVisible();
  if (requirement !== 'REQUIRED') {
    assert.equal(visible, false, 'Ad privacy must be hidden when Google does not require it');
  } else {
    assert.equal(visible, true, 'Ad privacy must show when Google requires it');
    await page.evaluate(() => { window.__adLog.length = 0; window.Monetization.showBanner(); });
    await page.waitForTimeout(100);
    await page.evaluate(() => { window.__adLog.length = 0; });
    await button.click();
    await page.waitForFunction(() => window.__adLog.includes('showBanner'), null, {timeout: 5000});
    const log = await page.evaluate(() => window.__adLog.slice());
    assert.deepEqual(log.slice(0, 3), ['removeBanner', 'privacyForm', 'info'], 'tap must open the form, then refresh consent: ' + log);
    assert.ok(log.includes('showBanner'), 'ads must resume after the privacy form' + (formFails ? ' fails' : ' closes'));
  }
  await page.close();
  console.log('ok', requirement, formFails ? '(form fails)' : '');
}

(async () => {
  const url = pathToFileURL(path.resolve(process.cwd(), 'www/index.html')).href;
  const browser = await chromium.launch({channel: 'chrome'});
  try {
    await scenario(browser, url, 'NOT_REQUIRED', false);
    await scenario(browser, url, 'REQUIRED', false);
    await scenario(browser, url, 'REQUIRED', true);
    console.log('Ad privacy simulations passed');
  } finally { await browser.close(); }
})().catch(e => { console.error(e.message); process.exit(1); });
