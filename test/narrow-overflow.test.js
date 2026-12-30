'use strict';
/**
 * Narrow-page horizontal overflow (follow-up to #768): at 280px the home page's steps grid
 * (shared showcase.css: minmax(280px, 1fr) tracks inside the page's 16px padding) overflowed
 * the document by 16px. Boots the real server, loads / at 280/320/360/390, and asserts no
 * document overflow and no steps row past the viewport. Runs in the hosted chrome lane with
 * OV_REQUIRE_BROWSER=1 (ci.yml).
 */
const assert = require('assert');
const c = require('./helpers/chrome');
const { boot } = require('./helpers/boot');

// Retain the old strict-mode spelling too. Explicit skip remains intentional.
if (process.env.OV_REQUIRE_CHROME === '1') process.env.OV_REQUIRE_BROWSER = '1';
const skip = c.skipReason('narrow-overflow');
if (skip) {
    console.log(`narrow-overflow: skipped (${skip})`);
    process.exit(0);
}

(async () => {
    const t = await boot({});
    const port = new URL(t.base).port;
    let browser;
    try {
        browser = await c.start();
        for (const width of [280, 320, 360, 390]) {
            const page = await c.tab(browser, { width, height: 844 });
            try {
                await page.goto(`http://127.0.0.1:${port}/`, { timeout: 20000 });
                const rendered = await page.waitFor(() => {
                    const n = document.querySelectorAll('.sc-steps > li').length;
                    return n === 4 ? n : false;
                }, undefined, { timeout: 20000, message: `${width}px: the steps grid did not render all four rows` });
                assert.strictEqual(rendered, 4, `${width}px: the steps grid rendered all four rows (got ${rendered})`);
                // Measure after fonts are ready, as before. Two frame-paired samples must agree; a real
                // overflow remains a failure, not a signal to retry until a lucky sample.
                await page.evaluate(() => Promise.resolve(document.fonts && document.fonts.ready).catch(() => {}));
                let last;
                const info = await c.eventually(async () => {
                    const m = await page.evaluate(() => new Promise(resolve => {
                        requestAnimationFrame(() => requestAnimationFrame(() => {
                            const cw = document.documentElement.clientWidth;
                            const rows = Array.from(document.querySelectorAll('.sc-steps > li'));
                            resolve({
                                overflow: document.documentElement.scrollWidth - cw,
                                rows: rows.length,
                                maxRight: rows.length ? Math.round(Math.max(...rows.map(li => li.getBoundingClientRect().right))) : null,
                                cw,
                            });
                        }));
                    }));
                    const same = last && last.overflow === m.overflow && last.maxRight === m.maxRight && last.cw === m.cw;
                    last = m;
                    if (!same) throw new Error(`${width}px: steps grid geometry is still settling`);
                    return m;
                }, { timeout: 5000, every: 100 });
                assert.strictEqual(info.rows, 4, `${width}px: the steps grid rendered all four rows (got ${info.rows})`);
                assert.ok(info.overflow <= 1, `${width}px: no document horizontal overflow (${info.overflow}px)`);
                assert.ok(info.maxRight <= info.cw + 1, `${width}px: every steps row inside the viewport (right=${info.maxRight}, client=${info.cw})`);
            } finally { await page.close(); }
        }
        console.log('narrow-overflow: home page has no horizontal overflow at 280/320/360/390 (steps grid track capped at container): passed');
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close().catch(() => {});
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
