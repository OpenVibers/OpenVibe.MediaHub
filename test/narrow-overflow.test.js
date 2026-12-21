'use strict';
/**
 * Narrow-page horizontal overflow (follow-up to #768): at 280px the home page's steps grid
 * (shared showcase.css: minmax(280px, 1fr) tracks inside the page's 16px padding) overflowed
 * the document by 16px. Boots the real server, loads / at 280/320/360/390, and asserts no
 * document overflow and no steps row past the viewport. Runs in the hosted chrome lane with
 * OV_REQUIRE_BROWSER=1 (ci.yml).
 */
const assert = require('assert');
const fs = require('fs');
const { boot } = require('./helpers/boot');

let playwright = null;
try { playwright = require('playwright'); } catch {
    try { playwright = require(process.env.PLAYWRIGHT_MODULE || '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright'); } catch { playwright = null; }
}
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !playwright || !fs.existsSync(CHROME)) {
    if (process.env.OV_REQUIRE_BROWSER === '1' || process.env.OV_REQUIRE_CHROME === '1') { console.error('narrow-overflow: Chrome required but unavailable — failing instead of skipping'); process.exit(1); }
    console.log('narrow-overflow: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

(async () => {
    const t = await boot({});
    const port = new URL(t.base).port;
    let browser;
    try {
        browser = await playwright.chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        for (const width of [280, 320, 360, 390]) {
            const ctx = await browser.newContext({ viewport: { width, height: 844 } });
            const page = await ctx.newPage();
            await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'commit', timeout: 20000 }).catch(() => {});
            await page.waitForTimeout(1500);
            const info = await page.evaluate(() => {
                const cw = document.documentElement.clientWidth;
                const steps = document.querySelector('.sc-steps');
                const li = steps ? steps.querySelector('li') : null;
                return {
                    overflow: document.documentElement.scrollWidth - cw,
                    liRight: li ? Math.round(li.getBoundingClientRect().right) : null,
                    cw,
                };
            });
            assert.ok(info.overflow <= 1, `${width}px: no document horizontal overflow (${info.overflow}px)`);
            if (info.liRight != null) assert.ok(info.liRight <= info.cw + 1, `${width}px: steps row inside the viewport (right=${info.liRight}, client=${info.cw})`);
            await ctx.close();
        }
        console.log('narrow-overflow: home page has no horizontal overflow at 280/320/360/390 (steps grid track capped at container): passed');
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close().catch(() => {});
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
