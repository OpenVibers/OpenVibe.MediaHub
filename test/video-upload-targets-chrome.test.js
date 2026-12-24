'use strict';
/**
 * Plan 75 (12-23): on /upload at 390 px the "Home" breadcrumb was 19 px tall and the "Record from your camera or screen
 * instead" and "Your videos" links under the form were 22 px. On a phone and on touch they are 44 px targets now; /record
 * has the same breadcrumb and the same links under its form ("Upload a file instead", "Your videos").
 *
 * Real headless Chrome on the real server (signed in, openvibe.video through X-Forwarded-Host), the real app.css and
 * video.css, at 390 px (a touch phone) and 1280 px (a mouse), dark and light:
 *   - 390: every breadcrumb link and every link under the form is at least 44x44 px, and a tap at its centre reaches it;
 *   - 1280 with a mouse: the same links are visible, one line each, and the breadcrumb row stays compact;
 *   - both: no sideways scroll.
 * Skips (exit 0) without Playwright or Chrome, unless OV_REQUIRE_BROWSER=1 (the ci chrome lane sets it).
 *
 *   node test/video-upload-targets-chrome.test.js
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
if (process.env.OV_SKIP_BROWSER === '1' || !playwright || !fs.existsSync(CHROME)) {
    const why = process.env.OV_SKIP_BROWSER === '1' ? 'OV_SKIP_BROWSER=1' : !playwright ? 'no playwright/playwright-core driver' : `no Chrome at ${CHROME}`;
    if (process.env.OV_REQUIRE_BROWSER === '1') {
        process.stderr.write(`video-upload-targets-chrome: FAIL (not skipped): ${why}\n`);
        process.exit(1);
    }
    process.stdout.write(`video-upload-targets-chrome: skipped (${why})\n`);
    process.exit(0);
}

const PAGES = [
    { path: '/upload', crumbs: ['Home'], below: '.ovv-upload-also', links: ['Record from your camera or screen instead', 'Your videos'] },
    { path: '/record', crumbs: ['Home'], below: '.ovv-rec-also', links: ['Upload a file instead', 'Your videos'] },
];

(async () => {
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_VIDEO_SEARCH: 'off' } });
    const alex = t.network.addUser('alex');
    const token = t.signIn(alex).split('=').slice(1).join('=');
    const origin = t.base;
    let browser;
    let cases = 0;
    try {
        browser = await playwright.chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        for (const theme of ['dark', 'light']) {
            for (const width of [390, 1280]) {
                const phone = width === 390;
                const ctx = await browser.newContext({
                    viewport: { width, height: phone ? 844 : 900 },
                    colorScheme: theme, hasTouch: phone, isMobile: phone,
                    extraHTTPHeaders: { 'X-Forwarded-Host': 'openvibe.video' },
                });
                await ctx.addCookies([{ name: 'media-hub_at', value: token, url: origin }]);
                const page = await ctx.newPage();
                await page.addInitScript((theme) => {
                    try { localStorage.setItem('ov_theme', JSON.stringify({ id: theme === 'light' ? 'paper' : 'vibe' })); } catch { /* storage */ }
                }, theme);
                // Nothing leaves the machine: Network, Media and the Cam kit answer 404.
                await page.route((url) => url.origin !== origin, (route) => route.fulfill({ status: 404, body: '' }));
                for (const spec of PAGES) {
                    const label = `${spec.path} ${width}px ${theme}`;
                    // A busy runner can be slow: the HTML first, then every stylesheet and script.
                    const res = await page.goto(origin + spec.path, { waitUntil: 'domcontentloaded', timeout: 45000 });
                    assert.strictEqual(res.status(), 200, `${label}: the signed-in page loads`);
                    await page.waitForLoadState('load', { timeout: 45000 });
                    await page.waitForFunction((mode) => document.documentElement.getAttribute('data-theme-mode') === mode, theme, { timeout: 20000 })
                        .catch(() => { throw new Error(`${label}: the ${theme} theme never applied`); });
                    await page.evaluate(async () => {
                        if (document.fonts && document.fonts.ready) await document.fonts.ready;
                        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                    });
                    const m = await page.evaluate(({ crumbs, below, links }) => {
                        const box = (a) => {
                            const b = a.getBoundingClientRect();
                            const x = b.left + b.width / 2;
                            const y = b.top + b.height / 2;
                            a.scrollIntoView({ block: 'center' });
                            const c = a.getBoundingClientRect();
                            const hit = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
                            return { text: a.textContent.trim(), width: b.width, height: b.height, x, y, rects: a.getClientRects().length, hit: Boolean(hit && (hit === a || a.contains(hit))) };
                        };
                        const nav = document.querySelector('main nav.crumbs');
                        const crumbLinks = nav ? Array.from(nav.querySelectorAll('a')).map(box) : [];
                        const p = document.querySelector(`main ${below}`);
                        const belowLinks = p ? Array.from(p.querySelectorAll('a')).map(box) : [];
                        window.scrollTo(0, 0);
                        const cw = document.documentElement.clientWidth;
                        return {
                            crumbs: crumbLinks, below: belowLinks, navHeight: nav ? nav.getBoundingClientRect().height : 0,
                            overflow: document.documentElement.scrollWidth - cw,
                        };
                    }, spec);
                    assert.deepStrictEqual(m.crumbs.map((a) => a.text), spec.crumbs, `${label}: the breadcrumb links`);
                    assert.deepStrictEqual(m.below.map((a) => a.text), spec.links, `${label}: the links under the form`);
                    assert.ok(m.overflow <= 1, `${label}: no sideways scroll (${m.overflow}px)`);
                    for (const a of [...m.crumbs, ...m.below]) {
                        const size = `${Math.round(a.width)}x${Math.round(a.height)}`;
                        if (phone) {
                            assert.ok(a.width >= 44 && a.height >= 44, `${label}: "${a.text}" is a 44 px target (${size})`);
                            assert.ok(a.hit, `${label}: a tap at the centre of "${a.text}" reaches it`);
                        } else {
                            assert.ok(a.height > 0 && a.width > 0, `${label}: "${a.text}" is visible (${size})`);
                        }
                        assert.strictEqual(a.rects, 1, `${label}: "${a.text}" is one box, not split over lines`);
                    }
                    if (!phone) assert.ok(m.navHeight < 44, `${label}: with a mouse the breadcrumb row stays compact (${m.navHeight}px)`);
                    cases++;
                }
                await ctx.close();
            }
        }
    } finally {
        if (browser) await browser.close();
        await t.close();
    }
    assert.strictEqual(cases, 8, 'two pages x two widths x two themes');
    process.stdout.write(`video-upload-targets-chrome: ok (${cases} cases)\n`);
    process.exit(0);
})().catch((err) => {
    process.stderr.write(`video-upload-targets-chrome: FAIL ${err && err.stack || err}\n`);
    process.exit(1);
});
