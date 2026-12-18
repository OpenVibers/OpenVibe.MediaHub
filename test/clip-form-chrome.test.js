'use strict';
/** The clip form in real Chrome (re-check 17:19): its start/end inputs carry no pattern or numeric
 * keyboard that blocks the wall-clock dates the server accepts (M58) -- typing ISO dates, passing
 * constraint validation and submitting lands on the made clip, and Live receives the stream seconds.
 * Without a Playwright driver or Chrome it skips like its sibling chrome tests, unless
 * OV_REQUIRE_BROWSER=1 (the ci chrome lane sets it and installs playwright-core, so that lane
 * still fails rather than passing by skipping); OV_SKIP_BROWSER=1 opts out explicitly. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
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
if (process.env.OV_SKIP_BROWSER === '1') {
    process.stdout.write('clip-form-chrome: skipped (OV_SKIP_BROWSER=1)\n');
    process.exit(0);
}
if (!playwright || !fs.existsSync(CHROME)) {
    const why = !playwright ? 'no playwright/playwright-core driver' : `no Chrome at ${CHROME} (set CHROME_BIN)`;
    if (process.env.OV_REQUIRE_BROWSER === '1') {
        process.stderr.write(`clip-form-chrome: FAIL (not skipped): ${why} (the ci chrome lane installs playwright-core)\n`);
        process.exit(1);
    }
    process.stdout.write(`clip-form-chrome: skipped (${why})\n`);
    process.exit(0);
}

const vod = {
    id: 501, stream_id: 2001, title: 'Dates in the clip form', description: 'A recording', duration_seconds: 300,
    created_at: '2026-10-12T09:30:00.000Z', thumbnail_url: null, playback_url: 'https://openvibe.media/v/501',
    file_url: 'https://openvibe.media/v/501', visibility: 'public', username: 'streamer', display_name: 'Streamer',
    stream_started_at: '2026-10-12 09:30:00', stream_ended_at: '2026-10-12 09:35:00', view_count: 3, is_recording: false,
};
const madeClip = {
    id: 701, vod_id: 501, start_time: 100, end_time: 130, duration_seconds: 30, title: 'Made clip',
    created_at: '2026-10-12T10:00:00.000Z', thumbnail_url: null, playback_url: 'https://openvibe.media/v/501',
    file_url: 'https://openvibe.media/v/501', visibility: 'public', username: 'samclip', display_name: 'Sam',
};
const jsonResponse = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...extra } });

/** The page's own assets, fetched from the local test server by Host, carrying method/body/cookie (as in video-chapters-chrome, extended for posts). */
function localVideoAsset(port, url, method = 'GET', body = null, headers = {}) {
    const u = new URL(url);
    return new Promise((resolve, reject) => {
        const fwd = { Host: 'openvibe.video:' + port };
        for (const k of ['cookie', 'content-type', 'origin', 'referer', 'sec-fetch-site']) if (headers[k]) fwd[k] = headers[k];
        if (body) fwd['Content-Length'] = body.length;
        const q = http.request({ hostname: '127.0.0.1', port, path: u.pathname + u.search, method, headers: fwd }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        q.on('error', reject);
        if (body) q.write(body);
        q.end();
    });
}

(async () => {
    const captured = [];
    const realFetch = globalThis.fetch;
    const fetchImpl = async (url, opts) => {
        const u = new URL(String(url));
        if (u.hostname === 'live.test' || u.hostname === 'chat.test') {
            const p = u.pathname;
            // Real Live answers a fresh authority read with the proof header (00:58);
            // the wall-clock copy map gates on it, exactly as in production.
            const freshHdr = u.searchParams.get('fresh') === '1' ? { 'x-ov-fresh-read': '1' } : {};
            if (p === '/api/vods/501') return jsonResponse({ vod, clips: [] }, 200, freshHdr);
            if (p === '/api/clips/701') return jsonResponse({ clip: madeClip }, 200, freshHdr);
            if (p === '/api/vods/clips' && (opts.method || 'GET') === 'POST') {
                captured.push(JSON.parse(opts.body));
                return jsonResponse({ clip: madeClip });
            }
            if (p === '/api/chat/2001/replay') return jsonResponse({ messages: [] });
            if (p === '/api/vods' || p === '/api/clips') return jsonResponse({ vods: [], clips: [], total: 0, hasMore: false });
            return jsonResponse({ error: 'not found' }, 404);
        }
        return realFetch(url, opts);
    };
    const t = await boot({
        env: {
            // http (not the production https) so the form action is same-origin with the page the
            // browser loaded over the host-resolver mapping -- CSP form-action 'self' would block the
            // https action from an http page, as it must in production's favour.
            MEDIAHUB_VIDEO_URL: 'http://openvibe.video', MEDIAHUB_LIVE_URL: 'http://live.test',
            MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: 'http://chat.test',
            MEDIAHUB_SEARCH_URL: 'http://live.test', MEDIAHUB_VIDEO_SEARCH: 'off',
        },
        fetchImpl,
    });
    const port = new URL(t.base).port;
    const url = `http://openvibe.video:${port}/v/501`;
    const webm = fs.readFileSync(path.join(__dirname, 'fixtures', 'vod-main.webm'));
    let browser;
    try {
        browser = await playwright.chromium.launch({
            executablePath: CHROME, headless: true,
            args: ['--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP openvibe.video 127.0.0.1'],
        });
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const samclip = t.network.addUser('samclip');
        const cookieValue = t.signIn(samclip).split('=').slice(1).join('=');
        await ctx.addCookies([{ name: 'media-hub_at', value: cookieValue, domain: 'openvibe.video', path: '/' }]);
        const page = await ctx.newPage();
        await page.route('https://openvibe.media/**', (route) => route.fulfill({ status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes' }, body: webm }));
        await page.route(/^https?:\/\/openvibe\.video(?::\d+)?\//, async (route) => {
            const req = route.request();
            const res = await localVideoAsset(port, req.url(), req.method(), req.postDataBuffer(), req.headers());
            const headers = { ...res.headers };
            delete headers['content-encoding']; delete headers['content-length']; delete headers['transfer-encoding'];
            // The test page is http (host-resolver mapping) where production is https same-origin: the
            // app's upgrade-insecure-requests + form-action 'self' would block this http origin's post
            // (verified in Chrome's console). Relax only those two directives for the test page.
            if (headers['content-security-policy']) {
                headers['content-security-policy'] = headers['content-security-policy']
                    .replace(/;\s*upgrade-insecure-requests/, '')
                    .replace(/form-action[^;]*/, 'form-action *');
            }
            await route.fulfill({ status: res.status, headers, body: res.body });
        });
        await page.route(/^https:\/\/(?!openvibe\.(?:video|media)).*/, (route) => route.abort());
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
        await page.locator('details.ovv-clipper summary').click();
        const start = page.locator('input[name="start"]');
        const end = page.locator('input[name="end"]');
        await start.waitFor({ state: 'visible', timeout: 10000 });
        const attrs = await page.evaluate(() => {
            const s = document.querySelector('input[name="start"]');
            const e = document.querySelector('input[name="end"]');
            const note = document.getElementById(s.getAttribute('aria-describedby'));
            return {
                startPattern: s.getAttribute('pattern'), endPattern: e.getAttribute('pattern'),
                startMode: s.inputMode, endMode: e.inputMode,
                note: note ? note.textContent : '',
            };
        });
        assert.strictEqual(attrs.startPattern, null, 'the start input carries no pattern blocking dates');
        assert.strictEqual(attrs.endPattern, null, 'nor does the end input');
        assert.notStrictEqual(attrs.startMode, 'numeric', 'no numeric keyboard on start');
        assert.notStrictEqual(attrs.endMode, 'numeric', 'nor on end');
        assert.ok(attrs.note.includes('2026-10-26T21:05:28Z'), 'the hint names the date form');
        // Real keystrokes: ISO wall-clock dates, 100 s and 130 s after the 09:30:00 stream start.
        // (Opening the menu prefills both fields from the playhead, so select-all before typing.)
        await start.focus();
        await page.keyboard.press('Control+a');
        await page.keyboard.type('2026-10-12T09:31:40Z');
        await end.focus();
        await page.keyboard.press('Control+a');
        await page.keyboard.type('2026-10-12T09:32:10Z');
        const valid = await page.evaluate(() => document.querySelector('input[name="start"]').closest('form').checkValidity());
        assert.strictEqual(valid, true, 'Chrome constraint validation accepts the typed dates');
        await page.evaluate(() => {
            const f = document.querySelector('details.ovv-clipper form');
            f.requestSubmit(f.querySelector('button[type="submit"]'));
        });
        await page.waitForURL((u) => u.pathname === '/c/701' && u.searchParams.get('made') === '1', { timeout: 15000, waitUntil: 'commit' });
        assert.deepStrictEqual(captured, [{ vod_id: 501, start_time: 100, end_time: 130 }], 'Live received the converted stream seconds');
        // Copy link at time (M71): with a wall-clock base the copied link is ?t=<ISO> at the exact position.
        await page.waitForLoadState('domcontentloaded');
        await page.waitForSelector('.ovv-player');
        await page.waitForSelector('[data-ovv-copy-time]', { state: 'attached' });
        await page.evaluate(() => {
            const v = document.querySelector('.ovv-player');
            Object.defineProperty(v, 'currentTime', { configurable: true, get: () => 65.5 });
            window.__copiedLink = null;
            try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t) => { window.__copiedLink = t; return Promise.resolve(); } } }); }
            catch { navigator.clipboard.writeText = (t) => { window.__copiedLink = t; return Promise.resolve(); }; }
            document.querySelector('[data-ovv-copy-time]').click();
        });
        await page.waitForFunction(() => window.__copiedLink);
        assert.ok((await page.evaluate(() => window.__copiedLink || '')).includes('t=2026-10-12T09%3A32%3A45.500Z'), 'the copied link is wall-clock at the exact position');
        // No wall-clock map (an upload's button): elapsed seconds, never a 1970 timestamp (20:41).
        await page.evaluate(() => {
            const b = document.querySelector('[data-ovv-copy-time]');
            b.removeAttribute('data-ovv-copy-time-map');
            window.__copiedLink = null;
            b.click();
        });
        await page.waitForFunction(() => window.__copiedLink);
        const plainLink = await page.evaluate(() => window.__copiedLink || '');
        assert.ok(plainLink.includes('t=65') && !plainLink.includes('1970'), 'without a wall-clock map the copied link is elapsed seconds');
        // Bounded verified ranges (20:53): outside the range copies elapsed seconds; inside, wall-clock.
        await page.evaluate(() => {
            const b = document.querySelector('[data-ovv-copy-time]');
            window.__copiedLink = null;
            b.setAttribute('data-ovv-copy-time-map', `0:60000:${Date.UTC(2026, 9, 12, 9, 30, 0)}`);
            b.click();
        });
        await page.waitForFunction(() => window.__copiedLink);
        assert.ok((await page.evaluate(() => window.__copiedLink || '')).includes('t=65'), 'outside the bounded range the copied link is elapsed seconds');
        await page.evaluate(() => {
            const b = document.querySelector('[data-ovv-copy-time]');
            window.__copiedLink = null;
            b.setAttribute('data-ovv-copy-time-map', `0:120000:${Date.UTC(2026, 9, 12, 9, 30, 0)}`);
            b.click();
        });
        await page.waitForFunction(() => window.__copiedLink);
        assert.ok((await page.evaluate(() => window.__copiedLink || '')).includes('t=2026-10-12T09%3A31%3A05.500Z'), 'inside the bounded range the copied link is wall-clock');
        process.stdout.write('clip-form-chrome: typed ISO dates submit in Chrome and land on the made clip\n');
        await ctx.close();
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
    }
})().catch((e) => { process.stderr.write((e && e.stack || String(e)) + '\n'); process.exit(1); });
