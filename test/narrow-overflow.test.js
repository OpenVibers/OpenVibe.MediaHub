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
for (const name of ['playwright', 'playwright-core']) {
    try { playwright = require(name); break; } catch { /* try the next driver */ }
}
if (!playwright && process.env.PLAYWRIGHT_MODULE) {
    try { playwright = require(process.env.PLAYWRIGHT_MODULE); } catch { playwright = null; }
}
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1') {
    console.log('narrow-overflow: skipped (OV_SKIP_BROWSER=1)');
    process.exit(0);
}
if (!playwright || !fs.existsSync(CHROME)) {
    const why = !playwright ? 'no playwright/playwright-core driver' : `no Chrome at ${CHROME} (set CHROME_BIN)`;
    if (process.env.OV_REQUIRE_BROWSER === '1' || process.env.OV_REQUIRE_CHROME === '1') { console.error(`narrow-overflow: FAIL (not skipped): ${why} (the ci chrome lane installs playwright-core)`); process.exit(1); }
    console.log(`narrow-overflow: skipped (${why})`);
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
            await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'commit', timeout: 20000 });
            const rendered = await page.evaluate(() => new Promise((resolve) => {
                const deadline = Date.now() + 20000;
                const poll = () => {
                    const n = document.querySelectorAll('.sc-steps > li').length;
                    if (n === 4 || Date.now() > deadline) return resolve(n);
                    setTimeout(poll, 100);
                };
                poll();
            }));
            assert.strictEqual(rendered, 4, `${width}px: the steps grid rendered all four rows (got ${rendered})`);
            // 12-21 (red on main and on pin PRs: one sample read 28 px of overflow before the layout settled): measure once the
            // page has loaded and its fonts are in, and again each pair of frames until two readings agree. A real overflow
            // stays, so it is still caught when the 5 s settle ends.
            const info = await page.evaluate(() => new Promise((resolve) => {
                const measure = () => {
                    const cw = document.documentElement.clientWidth;
                    const rows = Array.from(document.querySelectorAll('.sc-steps > li'));
                    return {
                        overflow: document.documentElement.scrollWidth - cw,
                        rows: rows.length,
                        maxRight: rows.length ? Math.round(Math.max(...rows.map((li) => li.getBoundingClientRect().right))) : null,
                        cw,
                    };
                };
                const deadline = Date.now() + 5000;
                let last = null;
                const tick = () => requestAnimationFrame(() => requestAnimationFrame(() => {
                    const m = measure();
                    const same = last && last.overflow === m.overflow && last.maxRight === m.maxRight && last.cw === m.cw;
                    if (same || Date.now() > deadline) return resolve(m);
                    last = m;
                    setTimeout(tick, 100);
                }));
                const settle = () => Promise.resolve(document.fonts && document.fonts.ready).catch(() => {}).then(tick);
                if (document.readyState === 'complete') settle(); else addEventListener('load', settle, { once: true });
            }));
            assert.strictEqual(info.rows, 4, `${width}px: the steps grid rendered all four rows (got ${info.rows})`);
            assert.ok(info.overflow <= 1, `${width}px: no document horizontal overflow (${info.overflow}px)`);
            assert.ok(info.maxRight <= info.cw + 1, `${width}px: every steps row inside the viewport (right=${info.maxRight}, client=${info.cw})`);
            await ctx.close();
        }
        console.log('narrow-overflow: home page has no horizontal overflow at 280/320/360/390 (steps grid track capped at container): passed');
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close().catch(() => {});
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
