'use strict';
/**
 * The Download menu open on a recording, a clip and an upload, in real headless Chrome at 390 px (a touch phone) and
 * 1280 px, dark and light (plan item 75, the screenshot pass of 12-22).
 *
 * On a phone the menu is a sheet from the bottom of the screen. It sat 8 px off the bottom, under the shared app bar
 * (Videos, Upload, Record, Yours, Playlists), so its last row (Everything, ZIP) was behind the bar and a tap reached the
 * bar instead. The Save, Clip and More sheets already stood on the bar. This proves, on each page and look:
 *   - 390 px: the sheet opens from More's Download row, its bottom is at or above the app bar's top, and every button
 *     in it (each format, Close) is a 44 px target that a tap at its centre reaches, the last one included;
 *   - both widths: nothing scrolls sideways, neither the page nor the menu, and the menu stays inside the window;
 *   - an upload's More has a Download row: on a phone its Download button leaves the row (as on a recording or a clip),
 *     and More had no row in its place, so a phone could not download an upload at all;
 *   - an upload with one transcript line says "1 line", not "1 lines".
 * Skips (exit 0) without Playwright or Chrome unless OV_REQUIRE_BROWSER=1 (the CI chrome lane sets it).
 *
 *   node test/video-download-sheet-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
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
        process.stderr.write(`video-download-sheet-chrome: FAIL (not skipped): ${why}\n`);
        process.exit(1);
    }
    process.stdout.write(`video-download-sheet-chrome: skipped (${why})\n`);
    process.exit(0);
}

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A request to the local server as openvibe.video (the Host header picks the product). */
function vreq(base, p, { method = 'GET', cookie, json, body } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + p);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        if (method !== 'GET') h['sec-fetch-site'] = 'same-origin';
        let data;
        if (json) { data = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; }
        else if (body) { data = body; h['content-type'] = 'application/octet-stream'; }
        if (data) h['content-length'] = data.length;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), text, json: () => JSON.parse(text) });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

/** A finger's tap at the centre of what the selector finds, wherever it is on screen (the sheets slide in). */
async function tapOn(page, selector) {
    const at = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        const b = el.getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    }, selector);
    await page.touchscreen.tap(at.x, at.y);
}

(async () => {
    const vod = {
        id: 101, title: 'A recording with chapters', description: 'A recording of the stream', duration_seconds: 300,
        created_at: '2026-12-20T10:00:00.000Z', thumbnail_url: null,
        playback_url: 'https://openvibe.media/v/101', file_url: 'https://openvibe.media/v/101',
        visibility: 'public', username: 'alex', display_name: 'Alex', follower_count: 3,
        stream_id: 2001, stream_started_at: '2026-12-20 09:30:00', stream_ended_at: '2026-12-20 09:35:00',
        view_count: 3, is_recording: false, ai_overview: '',
        ai_transcript_json: [{ start: 1, end: 4, text: 'Hello and welcome' }, { start: 170, end: 175, text: 'The demo' }],
    };
    const clip = {
        id: 201, vod_id: 101, title: 'A clip with chapters', duration_seconds: 60, start_time: 150, end_time: 210,
        created_at: '2026-12-20T10:00:00.000Z', thumbnail_url: null,
        playback_url: 'https://openvibe.media/c/201', file_url: 'https://openvibe.media/c/201',
        visibility: 'public', username: 'alex', display_name: 'Alex',
        source_streamer_username: 'alex', source_streamer_display_name: 'Alex',
        follower_count: 3, view_count: 3, ai_overview: '', ai_transcript_json: [{ start: 1, end: 4, text: 'The demo' }],
    };
    const realFetch = globalThis.fetch;
    const fetchImpl = async (url, opts) => {
        const u = new URL(String(url));
        if (u.hostname === 'live.test' || u.hostname === 'chat.test') {
            const p = u.pathname;
            if (p === '/api/vods/101') return jsonResponse({ vod, clips: [] });
            if (p === '/api/clips/201') return jsonResponse({ clip });
            if (p === '/api/vods/101/memories') return jsonResponse({ memories: [
                { offset_seconds: 20, description: 'Opening' }, { offset_seconds: 160, description: 'The demo' }, { offset_seconds: 190, description: 'Questions' },
            ] });
            if (p === '/api/chat/2001/replay') return jsonResponse({ messages: [{ id: 1, username: 'sam', message: 'hi', created_at: '2026-12-20T09:30:30Z' }] });
            if (p === '/api/chat/2001/events') return jsonResponse({ stream_id: 2001, events: [] });
            if (p === '/api/vods' || p === '/api/clips') return jsonResponse({ vods: [], clips: [], total: 0, hasMore: false });
            return jsonResponse({ error: 'not found' }, 404);
        }
        return realFetch(url, opts);
    };
    const t = await boot({
        env: {
            MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: 'http://live.test',
            MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: 'http://chat.test',
            MEDIAHUB_SEARCH_URL: 'http://live.test', MEDIAHUB_VIDEO_SEARCH: 'off',
        },
        fetchImpl,
    });

    // An upload with AI chapters and one transcript line.
    const kim = t.network.addUser('kim');
    const cookie = t.signIn(kim);
    const started = await vreq(t.base, '/api/v1/videos', { method: 'POST', cookie, json: { title: 'Morning routine', size: 10, content_type: 'video/mp4', name: 'v.mp4', visibility: 'public' } });
    const uploadId = started.json().upload.id;
    await vreq(t.base, `/api/v1/videos/${uploadId}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie });
    await vreq(t.base, `/api/v1/videos/${uploadId}/complete`, { method: 'POST', cookie });
    const db = t.ctx.s.db;
    for (let i = 0; i < 60; i++) {
        const n = await db.maybe("SELECT count(*)::int AS n FROM video_uploads WHERE status <> 'ready'");
        if (!n || !n.n) break;
        await new Promise((r) => setTimeout(r, 50));
    }
    await db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at)
                    VALUES ($1, 'done', 1, 'A morning routine.', $2, $3, '[]', 'en', $4)
                    ON CONFLICT (upload_id) DO UPDATE SET status = 'done', attempts = 1, overview = $5, chapters = $2, segments = $3, updated_at = $4`,
    [uploadId, JSON.stringify([{ start: 0, title: 'Start' }, { start: 30, title: 'Middle' }]), JSON.stringify([{ start: 0, end: 60, text: 'Hello' }]), '2026-12-20T10:00:00.000Z', 'A morning routine.']);
    const watchId = (await db.maybe('SELECT watch_id FROM video_uploads WHERE id = $1', [uploadId])).watch_id;

    const pages = [['recording', '/v/101', 'Download this recording'], ['clip', '/c/201', 'Download this clip'], ['upload', `/watch?v=${watchId}`, null]];
    for (const [key, p] of pages) {
        const r = await vreq(t.base, p);
        assert.strictEqual(r.status, 200, `the ${key} page renders (${r.text.slice(0, 120)})`);
        assert.ok(r.text.includes('id="download"') && r.text.includes('all.zip'), `the ${key} page has the Download menu with Everything`);
        // On a phone Download's own button leaves the row, so More must carry it (an upload's More had no Download row).
        assert.ok(r.text.includes('data-ovv-more-dl'), `the ${key} page's More has a Download row`);
    }
    const uploadPage = await vreq(t.base, pages[2][1]);
    assert.ok(uploadPage.text.includes('1 line, written by AI'), 'one transcript line is "1 line"');
    assert.ok(!uploadPage.text.includes('1 lines'), 'never "1 lines"');

    const port = new URL(t.base).port;
    const origin = `http://openvibe.video:${port}`;
    let browser;
    let cases = 0;
    try {
        browser = await playwright.chromium.launch({
            executablePath: CHROME, headless: true,
            args: ['--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP openvibe.video 127.0.0.1'],
        });
        for (const theme of ['dark', 'light']) {
            for (const width of [390, 1280]) {
                const phone = width === 390;
                const ctx = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, colorScheme: theme, hasTouch: phone, isMobile: phone });
                const page = await ctx.newPage();
                await page.addInitScript((mode) => {
                    try { localStorage.setItem('ov_theme', JSON.stringify({ id: mode === 'light' ? 'paper' : 'vibe' })); } catch { /* storage */ }
                }, theme);
                // The page's own https://openvibe.video assets come from the local server; nothing else leaves the machine.
                await page.route(/^https:\/\/openvibe\.video(?::\d+)?\//, async (route) => {
                    const u = new URL(route.request().url());
                    const res = await vreq(t.base, u.pathname + u.search);
                    const headers = { ...res.headers };
                    delete headers['content-encoding']; delete headers['content-length']; delete headers['transfer-encoding'];
                    await route.fulfill({ status: res.status, headers, body: res.body });
                });
                await page.route(/^https?:\/\/(?!openvibe\.video[:/])/, (route) => route.fulfill({ status: 404, body: '' }));

                for (const [key, p, head] of pages) {
                    const where = `${key} ${width}px ${theme}`;
                    await page.goto(origin + p, { waitUntil: 'load', timeout: 20000 });
                    await page.waitForFunction((mode) => document.documentElement.getAttribute('data-theme-mode') === mode, theme, { timeout: 5000 });
                    await page.waitForSelector('#download.ovv-dl--js', { state: 'attached', timeout: 10000 });
                    if (phone) {
                        // On a phone Download's own button leaves the row: the sheet opens from More.
                        await page.waitForSelector('html.ov-has-appbar .ovnav-appbar', { timeout: 10000 });
                        await tapOn(page, '.ovv-more-menu > summary');
                        await page.waitForFunction(() => document.querySelector('.ovv-more-menu').open, null, { timeout: 5000 });
                        await page.waitForTimeout(300);
                        await tapOn(page, '.ovv-more-menu [data-ovv-more-dl]');
                    } else {
                        await page.locator('#download > summary').click();
                    }
                    await page.waitForFunction(() => document.getElementById('download').open, null, { timeout: 5000 });
                    await page.waitForTimeout(250);
                    const seen = await page.evaluate(() => {
                        const menu = document.querySelector('#download .ovv-dl-menu');
                        const r = menu.getBoundingClientRect();
                        const bar = document.querySelector('.ovnav-appbar');
                        const barBox = bar && getComputedStyle(bar).display !== 'none' ? bar.getBoundingClientRect() : null;
                        return {
                            head: menu.querySelector('.ovv-dl-head span').textContent.trim(),
                            page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                            menuSideways: menu.scrollWidth - menu.clientWidth,
                            box: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
                            vw: document.documentElement.clientWidth,
                            vh: window.innerHeight,
                            barTop: barBox ? barBox.top : null,
                            targets: menu.querySelectorAll('a.ovv-dl-format, button.ovv-dl-close').length,
                        };
                    });
                    if (head) assert.strictEqual(seen.head, head, `${where}: the menu's heading`);
                    assert.ok(seen.page <= 1, `${where}: the page does not scroll sideways with the menu open (${seen.page}px)`);
                    assert.ok(seen.menuSideways <= 1, `${where}: the menu does not scroll sideways (${seen.menuSideways}px)`);
                    assert.ok(seen.box.left >= 0 && seen.box.right <= seen.vw + 1, `${where}: the menu is inside the window (${Math.round(seen.box.left)}–${Math.round(seen.box.right)} of ${seen.vw})`);
                    assert.ok(seen.targets >= 5, `${where}: the menu has its formats (${seen.targets})`);
                    if (phone) {
                        assert.ok(seen.barTop !== null, `${where}: the app bar is on screen`);
                        assert.ok(seen.box.bottom <= seen.barTop + 1, `${where}: the sheet stands on the app bar, not under it (sheet bottom ${Math.round(seen.box.bottom)}, bar top ${Math.round(seen.barTop)})`);
                        assert.ok(seen.box.top >= 0, `${where}: the sheet's top is on screen (${Math.round(seen.box.top)})`);
                        // Every button in the sheet: 44 px, and a tap at its centre (scrolled into the sheet) reaches it.
                        const count = seen.targets;
                        for (let i = 0; i < count; i++) {
                            const hit = await page.evaluate((n) => {
                                const el = document.querySelectorAll('#download .ovv-dl-menu a.ovv-dl-format, #download .ovv-dl-menu button.ovv-dl-close')[n];
                                el.scrollIntoView({ block: 'nearest' });
                                const b = el.getBoundingClientRect();
                                const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
                                return { name: el.getAttribute('aria-label') || el.textContent.trim(), w: b.width, h: b.height, reached: !!at && (at === el || el.contains(at)), on: at ? `${at.tagName.toLowerCase()}.${String(at.className).split(' ')[0]}` : 'nothing' };
                            }, i);
                            assert.ok(hit.w >= 44 - 0.5 && hit.h >= 44 - 0.5, `${where}: "${hit.name}" is a 44px target (${Math.round(hit.w)}×${Math.round(hit.h)})`);
                            assert.ok(hit.reached, `${where}: a tap on "${hit.name}" reaches it, not ${hit.on}`);
                        }
                    }
                    await page.keyboard.press('Escape');
                    cases += 1;
                }
                await ctx.close();
            }
        }
        assert.strictEqual(cases, 12, 'three pages at two widths in two looks');
        process.stdout.write(`video-download-sheet-chrome: ${cases}/12 — the Download menu fits, nothing scrolls sideways, and on a phone every format is a 44px target above the app bar\n`);
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
    }
    process.exit(0);
})().catch((e) => { process.stderr.write((e && e.stack || String(e)) + '\n'); process.exit(1); });
