// Automated phone playtest: loads the game in headless Chrome as a 390x844
// touch device, plays it blindly, takes screenshots and checks the hard
// contracts from template/CLAUDE.md. Produces a report the QA agent reads.
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].filter(Boolean);

const PHONE = {
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
};

export async function playtest({ url, outDir, log = () => {} }) {
  mkdirSync(outDir, { recursive: true });
  const exe = CHROME_PATHS.find((p) => existsSync(p));
  const browser = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : { channel: 'chrome' }) });
  const checks = [];
  const errors = [];
  const shots = [];
  const check = (name, pass, detail = '', severity = 'fail') => {
    checks.push({ name, pass: !!pass, severity, detail });
    log(`${pass ? '✅' : severity === 'warn' ? '⚠️' : '❌'} ${name}${detail ? ': ' + detail : ''}`);
  };

  try {
    const ctx = await browser.newContext(PHONE);
    const page = await ctx.newPage();
    // 'Failed to load resource' carries no URL; the response/requestfailed handlers report those with the URL.
    page.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(`console.error: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
    page.on('requestfailed', (r) => { if (!r.url().includes('favicon')) errors.push(`request failed: ${r.url()}`); });
    page.on('response', (r) => { if (r.status() >= 400 && !r.url().includes('favicon') && !r.url().includes('/acct/')) errors.push(`HTTP ${r.status()}: ${r.url()}`); });

    const shot = async (name, caption) => {
      const file = `${String(shots.length + 1).padStart(2, '0')}-${name}.png`;
      await page.screenshot({ path: join(outDir, file) });
      shots.push({ file, caption });
    };
    const state = () => page.evaluate(() => { try { return window.__factory && window.__factory.getState(); } catch (e) { return { error: String(e) }; } });
    const tapCenter = (dy = 0) => page.touchscreen.tap(195, 422 + dy);
    const swipe = async (dx, dy) => {
      const c = await page.$('canvas');
      if (!c) return;
      await page.evaluate(([dx, dy]) => {
        const cv = document.querySelector('canvas');
        const fire = (type, x, y) => cv.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerType: 'touch', bubbles: true, isPrimary: true, pointerId: 1 }));
        fire('pointerdown', 195, 500); fire('pointermove', 195 + dx / 2, 500 + dy / 2);
        window.dispatchEvent(new PointerEvent('pointerup', { clientX: 195 + dx, clientY: 500 + dy, pointerType: 'touch', bubbles: true, pointerId: 1 }));
      }, [dx, dy]);
    };

    // ---------------------------------------------------------- load
    const t0 = Date.now();
    await page.goto(url, { waitUntil: 'load', timeout: 20000 });
    await page.waitForTimeout(1500);
    check('loads without errors', errors.length === 0, errors.slice(0, 5).join(' | '));
    check('loads in under 5s', Date.now() - t0 < 5000, `${Date.now() - t0}ms`, 'warn');

    const contract = await page.evaluate(() => ({
      monetization: !!window.Monetization,
      accounts: !!window.Accounts,
      factory: !!(window.__factory && typeof window.__factory.getState === 'function'),
      viewport: !!document.querySelector('meta[name=viewport]'),
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      play: !!document.querySelector('[data-play]'),
      removeAds: !!document.querySelector('[data-remove-ads]'),
      restore: !!document.querySelector('[data-restore-purchases]'),
      account: !!document.querySelector('[data-account]'),
    }));
    check('window.__factory.getState() exists', contract.factory);
    check('Monetization module loaded', contract.monetization);
    check('Accounts module loaded', contract.accounts);
    check('no horizontal overflow', !contract.overflowX);
    check('menu has [data-play] button', contract.play);
    check('menu has Remove Ads button', contract.removeAds);
    // Restore Purchases may live one tap away, in an info sheet opened by [data-info] (closed by [data-info-close]).
    if (!contract.restore && await page.$('[data-info]')) {
      await page.tap('[data-info]').catch(() => {});
      contract.restore = await page.waitForSelector('[data-restore-purchases]', { timeout: 3000 }).then(() => true, () => false);
      if (contract.restore) await shot('info', 'Info sheet');
      await page.tap('[data-info-close]').catch(() => {});
      await page.waitForTimeout(300);
    }
    check('menu has Restore Purchases button (or in its info sheet)', contract.restore);
    check('menu has account button', contract.account, '', 'warn');

    const s0 = await state();
    check('initial scene is menu', s0 && /menu|title|start/i.test(String(s0.scene)), JSON.stringify(s0), 'warn');
    const adsAtStart = await page.evaluate(() => window.Monetization && window.Monetization.adsEnabled());
    check('ads enabled for a new player', adsAtStart === true);
    await shot('menu', 'Main menu');

    // Tap targets on the menu
    const small = await page.evaluate(() => [...document.querySelectorAll('#ui button, #ui [role=button]')]
      .filter((b) => b.offsetParent).map((b) => { const r = b.getBoundingClientRect(); return { t: b.textContent.trim().slice(0, 20), h: Math.round(r.height), w: Math.round(r.width) }; })
      .filter((b) => b.h < 32 || b.w < 32));
    check('menu tap targets are thumb-sized', small.length === 0, JSON.stringify(small), 'warn');

    // ---------------------------------------------------------- play
    if (contract.play) await page.tap('[data-play]').catch(() => {});
    await page.waitForTimeout(600);
    const s1 = await state();
    check('[data-play] starts a run', s1 && !/menu/i.test(String(s1.scene)), JSON.stringify(s1));
    const bannerDuringPlay = await page.evaluate(() => { const b = document.getElementById('mz-banner'); return !!(b && b.style.display !== 'none'); });
    check('no banner during active gameplay', !bannerDuringPlay, '', 'warn');
    await shot('play-start', 'Run just started');

    // Blind play: mix of taps, holds and swipes for ~6s, sampling state.
    const samples = [JSON.stringify(s1)];
    const dirs = [[-140, 0], [140, 0], [0, -140], [0, 140]];
    for (let i = 0; i < 12; i++) {
      if (i % 3 === 0) await tapCenter(i % 2 ? 150 : -150);
      else if (i % 3 === 1) await swipe(...dirs[i % 4]);
      else { await page.touchscreen.tap(80 + (i * 37) % 230, 600); }
      await page.waitForTimeout(450);
      samples.push(JSON.stringify(await state()));
      if (i === 5) await shot('play-mid', 'Mid-run, after a few inputs');
    }
    check('game state changes while playing', new Set(samples).size > 2, `${new Set(samples).size} distinct states`);
    const s2 = await state();
    check('state has a numeric score', s2 && typeof s2.score === 'number', JSON.stringify(s2), 'warn');
    await shot('play-later', 'Later in the run');

    // Let the run end on its own (most games end when you stop playing well).
    let ended = /over|end|dead|result/i.test(String(s2 && s2.scene));
    for (let i = 0; i < 30 && !ended; i++) {
      await page.waitForTimeout(500);
      const s = await state();
      ended = /over|end|dead|result/i.test(String(s && s.scene));
    }
    check('a run can end (reaches game over within ~20s of idle)', ended, JSON.stringify(await state()), 'warn');
    if (ended) {
      await page.waitForTimeout(800);
      const go = await page.evaluate(() => ({
        removeAds: !!document.querySelector('[data-remove-ads]'),
        stats: window.Monetization && window.Monetization.stats,
      }));
      check('game over screen has Remove Ads button', go.removeAds);
      check('Monetization.onGameOver() was called', go.stats && go.stats.gameOvers >= 1, JSON.stringify(go.stats));
      await shot('game-over', 'Game over screen');
    }

    // ---------------------------------------------------------- Remove Ads flow
    // Reload with ?factory_test=1 so the simulated store auto-approves.
    const testUrl = url + (url.includes('?') ? '&' : '?') + 'factory_test=1';
    await page.goto(testUrl, { waitUntil: 'load' });
    await page.waitForTimeout(1200);
    const bought = await page.evaluate(async () => {
      if (window.Accounts && window.Accounts.ready) await window.Accounts.ready;
      const ok = await window.Monetization.purchaseRemoveAds();
      return { ok, adsEnabled: window.Monetization.adsEnabled() };
    }).catch((e) => ({ error: String(e) }));
    check('Remove Ads purchase succeeds', bought.ok === true && bought.adsEnabled === false, JSON.stringify(bought));

    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1200);
    const after = await page.evaluate(async () => {
      if (window.Accounts && window.Accounts.ready) await window.Accounts.ready;
      const forced = await window.Monetization.maybeShowInterstitial();
      const b = document.getElementById('mz-banner');
      return { adsEnabled: window.Monetization.adsEnabled(), forcedInterstitial: forced, bannerVisible: !!(b && b.style.display !== 'none') };
    });
    check('Remove Ads persists after restart', after.adsEnabled === false, JSON.stringify(after));
    check('no ads at all after purchase', !after.forcedInterstitial && !after.bannerVisible, JSON.stringify(after));
    await shot('menu-after-purchase', 'Menu after buying Remove Ads');

    const restored = await page.evaluate(() => window.Monetization.restorePurchases());
    check('Restore Purchases reports ownership', restored === true, String(restored));

    check('no runtime errors during the whole session', errors.length === 0, [...new Set(errors)].slice(0, 8).join(' | '));
    await ctx.close();
  } catch (e) {
    check('playtest ran to completion', false, e.message.split('\n')[0]);
  } finally {
    await browser.close();
  }

  const failed = checks.filter((c) => !c.pass && c.severity === 'fail');
  const warnings = checks.filter((c) => !c.pass && c.severity === 'warn');
  const report = { url, pass: failed.length === 0, failed: failed.length, warnings: warnings.length, checks, errors: [...new Set(errors)], screenshots: shots };
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  return report;
}
