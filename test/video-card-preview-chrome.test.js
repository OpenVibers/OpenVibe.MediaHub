'use strict';
/**
 * The one shared card preview on openvibe.video's real pages, in Chrome (openvibe-shared ov-card-preview.js; the owner,
 * ask 57). The real Video host with invented Live rows; the previews are test/fixtures/vod-main.webm, served by the
 * browser's own routing, and nothing leaves the machine.
 *   - 1280 px, mouse, light and dark: resting on a card plays its preview inside the picture; another card takes over,
 *     one at a time; leaving stops it; a card without a preview stays a picture; no sideways scroll. The played
 *     seconds count as a preview view through ov:card-preview (public/js/video-cards.js), with its stop.
 *   - Motion Off: a live card plays nothing by itself and hls.js is never asked for; a hovered recording is a still
 *     and counts nothing. Motion on: the live card plays its DVR playlist by itself, through the vendored hls.js where
 *     the browser has no HLS of its own.
 *   - 390 px, touch: holding the picture plays it, letting go stops it and opens nothing; no sideways scroll.
 * SHOTS=<dir> keeps screenshots of the four looks.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { boot, check, done } = require('./helpers/boot');
let driver;
for (const p of [process.env.PLAYWRIGHT_PATH, process.env.PLAYWRIGHT_MODULE, 'playwright-core', 'playwright']) {
    try { if (p) { driver = require(p); break; } } catch { /* optional driver */ }
}
const chrome = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !driver || !fs.existsSync(chrome)) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('video-card-preview-chrome: required Chrome/driver missing');
    console.log('video-card-preview-chrome: skipped (no browser)'); process.exit(0);
}

const CLIP = fs.readFileSync(path.join(__dirname, 'fixtures', 'vod-main.webm'));
const P = 'https://openvibe.media/p';
const vods = [
    { id: 1, title: 'Preview one', preview_url: `${P}/1.mp4`, preview_webm_url: `${P}/1.webm` },
    { id: 2, title: 'Preview two', preview_url: `${P}/2.mp4`, thumbnail_url: 'https://openvibe.media/t/2' },
    { id: 3, title: 'Just a picture' },
].map((v, i) => ({ visibility: 'public', username: 'fixture', display_name: 'Fixture', duration_seconds: 60, view_count: 1, thumbnail_url: null,
    created_at: new Date(Date.UTC(2026, 11, 28, 12) - i * 3600000).toISOString(), ...v }));
const streams = [{ username: 'onair', title: 'On air now', viewer_count: 2, category: 'gaming', preview_url: 'https://openvibe.media/v/77/dvr.m3u8' }];
const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const realFetch = globalThis.fetch;
async function fetchImpl(url, o) {
    const u = new URL(String(url)), p = u.pathname;
    if (u.hostname === '127.0.0.1') return realFetch(url, o);
    if (u.hostname === 'live.test') {
        if (p === '/api/vods') return json({ vods, total: vods.length });
        if (p === '/api/clips') return json({ clips: [], total: 0 });
        if (p === '/api/streams') return json({ streams });
        if (p === '/api/content/feed') return json({ items: [], next: null });
        return json({}, 404);
    }
    if (u.hostname === 'search.test') return json({ results: [], facets: { category: [], channel: [] } });
    throw Error(`unexpected request in fixture: ${u.hostname}`);
}
async function frontOf(base) {
    const u = new URL(base);
    const server = http.createServer((req, res) => {
        const q = http.request({ hostname: u.hostname, port: u.port, path: req.url, method: req.method, headers: { ...req.headers, host: 'openvibe.video', connection: 'close' } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
        q.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
        req.pipe(q);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

// A stand-in for openvibe-shared's ov-views.js: it records what video-cards.js asks for (the navbar sees it there and
// does not load the real one, which would post to Media).
function viewsStub() {
    const log = window.__views = [];
    const noop = () => {};
    Object.defineProperty(window, 'OpenVibeViews', { configurable: false, writable: false, value: {
        preview(ref, of) { const e = { ref, of, seconds: 0, stopped: false }; log.push(e); return { tick(s) { e.seconds += s; }, stop() { e.stopped = true; } }; },
        track: noop, open: () => noop, chat: noop, player: noop, counts: async () => ({}), countEl: noop,
    } });
}

async function pageWith(browser, { width, touch = false, scheme = 'light', motionOff = false, nativeHls = true }) {
    const context = await browser.newContext({ viewport: { width, height: touch ? 844 : 900 }, hasTouch: touch, isMobile: touch, colorScheme: scheme, deviceScaleFactor: 1 });
    const asked = { hls: 0, m3u8: 0 };
    await context.addInitScript(viewsStub);
    if (!nativeHls) {
        await context.addInitScript(() => {
            const can = HTMLMediaElement.prototype.canPlayType;
            HTMLMediaElement.prototype.canPlayType = function (type) { return /mpegurl/i.test(String(type)) ? '' : can.call(this, type); };
        });
    }
    // The person's own choices, as the shared theme loader reads them: the light or dark theme, and Motion.
    await context.addInitScript(([mode, off]) => {
        try {
            localStorage.setItem('ov_theme', JSON.stringify({ id: mode === 'light' ? 'paper' : 'vibe' }));
            if (off) localStorage.setItem('ov_display', JSON.stringify({ motion: 'off' }));
        } catch { /* storage */ }
    }, [scheme, motionOff]);
    await context.route('https://openvibe.media/**', (route) => {
        const u = new URL(route.request().url());
        if (/^\/p\/\d+\.(mp4|webm)$/.test(u.pathname)) return route.fulfill({ status: 200, contentType: 'video/webm', body: CLIP });
        if (u.pathname === '/t/2') return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="#777"/></svg>' });
        if (u.pathname.endsWith('.m3u8')) asked.m3u8++;
        return route.fulfill({ status: 404, body: '' });
    });
    await context.route('**/vendor/hls.light.min.js*', (route) => { asked.hls++; return route.continue(); });
    const page = await context.newPage();
    return { context, page, asked };
}
const ready = (page, mode) => page.waitForFunction((m) => window.OVCardPreview && window.OVCardPreview.stop && document.getElementById('ov-card-preview-css')?.sheet
    && (!m || document.documentElement.getAttribute('data-theme-mode') === m), mode, { timeout: 15000 });
const cardSel = (title) => `article.ovv-card:has(.ovv-card-title a:text-is("${title}"))`;
async function pointAt(page, title) {
    await page.locator(`${cardSel(title)} .ovv-card-media`).scrollIntoViewIfNeeded();
    const box = await page.locator(`${cardSel(title)} .ovv-card-media`).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
    return box;
}
const playing = (page, title) => page.waitForFunction((t) => {
    const card = [...document.querySelectorAll('article.ovv-card')].find((c) => c.querySelector('.ovv-card-title a')?.textContent.trim() === t);
    const v = card && card.querySelector('.ovv-card-media > video.ovcp-media');
    return !!(card && card.classList.contains('ovcp-playing') && v && v.classList.contains('is-on') && !v.paused && v.currentTime > 0.3);
}, title, { timeout: 8000 });
/** The playing preview is what shows in the middle of the picture (over a thumbnail or the face placeholder), and the
 *  length badge stays over it. pointer-events: none keeps it out of hit tests, so it is let in for the look. */
const onTop = (page, title) => page.evaluate((t) => {
    const card = [...document.querySelectorAll('article.ovv-card')].find((c) => c.querySelector('.ovv-card-title a')?.textContent.trim() === t);
    const v = card.querySelector('.ovv-card-media > video.ovcp-media'), dur = card.querySelector('.ovv-card-media > .ovv-dur');
    const mid = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
    v.style.pointerEvents = 'auto';
    const shown = document.elementFromPoint(...mid(v)) === v, badge = dur ? dur.contains(document.elementFromPoint(...mid(dur))) : true;
    v.style.pointerEvents = '';
    return { shown, badge };
}, title);
const state = (page) => page.evaluate(() => ({
    media: document.querySelectorAll('.ovcp-media').length,
    playing: [...document.querySelectorAll('.ovcp-playing .ovv-card-title a')].map((a) => a.textContent.trim()),
    views: window.__views.map((e) => ({ id: `${e.ref.service}:${e.ref.kind}:${e.ref.id}`, seconds: e.seconds, stopped: e.stopped })),
    sideways: document.documentElement.scrollWidth > window.innerWidth,
}));

(async () => {
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: 'http://live.test', MEDIAHUB_SEARCH_URL: 'http://search.test', MEDIAHUB_VIDEO_SEARCH: 'off' }, fetchImpl });
    const front = await frontOf(t.base);
    const browser = await driver.chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-background-networking', '--disable-extensions', '--autoplay-policy=no-user-gesture-required'] });
    const shots = process.env.SHOTS;
    try {
        for (const scheme of ['light', 'dark']) {
            await check(`1280 px, ${scheme}: hover plays, one at a time, leaving stops, a card without a preview stays a picture, counted`, async () => {
                const { context, page } = await pageWith(browser, { width: 1280, scheme });
                try {
                    await page.goto(`${front.base}/?feed=streams`);
                    await ready(page, scheme);
                    await pointAt(page, 'Preview one');
                    await playing(page, 'Preview one');
                    assert.deepEqual(await onTop(page, 'Preview one'), { shown: true, badge: true }, 'over the face placeholder, under the length');
                    if (shots) await page.screenshot({ path: path.join(shots, `cards-1280-${scheme}.png`) });
                    await page.waitForTimeout(1200);
                    let s = await state(page);
                    assert.deepEqual([s.media, s.playing], [1, ['Preview one']]);
                    assert.equal(s.sideways, false, 'no sideways scroll');
                    await pointAt(page, 'Preview two');
                    await playing(page, 'Preview two');
                    assert.deepEqual(await onTop(page, 'Preview two'), { shown: true, badge: true }, 'over the thumbnail, under the length');
                    s = await state(page);
                    assert.deepEqual([s.media, s.playing], [1, ['Preview two']], 'one at a time');
                    assert.equal(s.views.length, 2, 'the first card\'s preview view ended, the second began');
                    await pointAt(page, 'Just a picture');
                    await page.waitForTimeout(700);
                    s = await state(page);
                    assert.deepEqual([s.media, s.playing], [0, []], 'leaving stops it, and a card without a preview plays nothing');
                    assert.equal(await page.locator(`${cardSel('Just a picture')} .ovv-card-media video`).count(), 0);
                    assert.deepEqual(s.views.map((v) => [v.id, v.stopped]), [['media:vod:1', true], ['media:vod:2', true]], JSON.stringify(s.views));
                    assert.ok(s.views.every((v) => v.seconds > 0 && v.seconds < 8), `played seconds counted: ${JSON.stringify(s)}`);
                } finally { await context.close(); }
            });
        }

        await check('Motion Off: a live card plays nothing by itself, a hovered recording is a still and counts nothing', async () => {
            const { context, page, asked } = await pageWith(browser, { width: 1280, motionOff: true });
            try {
                await page.goto(`${front.base}/?feed=live`);
                await ready(page);
                assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-ov-motion')), 'off');
                await page.locator(cardSel('On air now')).scrollIntoViewIfNeeded();
                await page.waitForTimeout(1500);
                let s = await state(page);
                assert.deepEqual([s.media, s.playing, asked.hls, asked.m3u8], [0, [], 0, 0], 'nothing plays by itself');
                await page.goto(`${front.base}/?feed=streams`);
                await ready(page);
                await pointAt(page, 'Preview one');
                await page.waitForFunction(() => document.querySelector('.ovcp-media.is-on'), null, { timeout: 8000 });
                await page.waitForTimeout(800);
                const paused = await page.evaluate(() => document.querySelector('video.ovcp-media').paused);
                s = await state(page);
                assert.equal(paused, true, 'a still, not motion');
                assert.deepEqual(s.views, [], 'a still is not a preview view');
            } finally { await context.close(); }
        });

        for (const native of [true, false]) {
            await check(`Motion on: the live card plays its DVR playlist by itself (${native ? 'Chrome\'s own HLS' : 'no native HLS: the vendored hls.js'})`, async () => {
                const { context, page, asked } = await pageWith(browser, { width: 1280, nativeHls: native });
                try {
                    await page.goto(`${front.base}/?feed=live`);
                    await ready(page);
                    await page.locator(cardSel('On air now')).scrollIntoViewIfNeeded();
                    assert.match(await page.evaluate(() => window.OVCardPreview.hlsSrc), /^\/vendor\/hls\.light\.min\.js\?v=/);
                    const until = Date.now() + 8000;
                    while (Date.now() < until && !(asked.m3u8 && (native || asked.hls))) await page.waitForTimeout(100);
                    assert.ok(asked.m3u8 >= 1, `the DVR playlist was asked for: ${JSON.stringify(asked)}`);
                    if (!native) assert.ok(asked.hls >= 1, `hls.js came from /vendor: ${JSON.stringify(asked)}`);
                    // Its playlist answers 404 here: the card keeps its picture.
                    await page.waitForFunction(() => !document.querySelector('.ovcp-media'), null, { timeout: 8000 });
                } finally { await context.close(); }
            });
        }

        for (const scheme of ['light', 'dark']) {
            await check(`390 px, touch, ${scheme}: holding the picture plays it, letting go stops it and opens nothing`, async () => {
                const { context, page } = await pageWith(browser, { width: 390, touch: true, scheme });
                try {
                    await page.goto(`${front.base}/?feed=streams`);
                    await ready(page, scheme);
                    const at = page.url();
                    await page.locator(`${cardSel('Preview one')} .ovv-card-media`).scrollIntoViewIfNeeded();
                    const box = await page.locator(`${cardSel('Preview one')} .ovv-card-media`).boundingBox();
                    const cdp = await context.newCDPSession(page);
                    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
                    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
                    await playing(page, 'Preview one');
                    await page.waitForTimeout(300);
                    assert.deepEqual(await onTop(page, 'Preview one'), { shown: true, badge: true });
                    if (shots) await page.screenshot({ path: path.join(shots, `cards-390-${scheme}.png`) });
                    let s = await state(page);
                    assert.deepEqual([s.media, s.playing, s.sideways], [1, ['Preview one'], false]);
                    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                    await page.waitForTimeout(600);
                    s = await state(page);
                    assert.deepEqual([s.media, s.playing], [0, []], 'letting go stops it');
                    assert.equal(page.url(), at, 'and opens nothing');
                    assert.deepEqual(s.views.map((v) => [v.id, v.stopped]), [['media:vod:1', true]]);
                } finally { await context.close(); }
            });
        }
    } finally {
        await browser.close();
        await front.close();
    }
    await done(t);
})();
