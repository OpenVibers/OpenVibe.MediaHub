'use strict';
// Real mounted VOD + Clip, their shipped player/assets, and native input in the mandatory CI lane.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { boot } = require('./helpers/boot');
const required = process.env.OV_REQUIRE_BROWSER === '1';
const mountOnly = process.env.OV_FOLD_MOUNT_ONLY === '1' && !required;
const chrome = process.env.CHROME_BIN || '/usr/bin/google-chrome';
let driver;
try { driver = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core'); } catch { /* report below */ }
if (!mountOnly && (process.env.OV_SKIP_BROWSER === '1' || !driver || !fs.existsSync(chrome))) {
    process.stdout.write(`watch-timeline-fold-chrome: ${required ? 'FAIL' : 'skipped'} (Chrome or driver unavailable)\n`);
    process.exit(required ? 1 : 0);
}
const media = 'https://openvibe.media';
const cases = [
    { kind: 'vod', route: '/v/101', title: 'Fold recording fixture' },
    { kind: 'clip', route: '/c/201', title: 'Fold clip fixture' },
];
const viewports = [[390, 844], [390, 600], [1280, 800], [844, 390]];
const palettes = { paper: '#faf8f5', vibe: '#0a0f1c' };
const bytes = fs.readFileSync(path.join(__dirname, 'fixtures/vod-main.webm'));
const objects = Object.fromEntries(cases.map(({ kind, route, title }) => [kind, {
    id: kind === 'vod' ? 101 : 201, title, description: 'Public timeline fold fixture', username: 'kim', display_name: 'Kim',
    duration_seconds: 12, start_time: 0, end_time: 12, created_at: '2026-12-20T10:00:00.000Z', is_recording: false,
    visibility: 'public', file_url: media + route, playback_url: media + route, thumbnail_url: null,
}]));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function fixtureFetch(url, opts) {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') return fetch(url, opts);
    if (u.hostname === 'live.test' || u.hostname === 'chat.test') {
        if (u.pathname === '/api/vods/101') return json({ vod: objects.vod, clips: [objects.clip] });
        if (u.pathname === '/api/clips/201') return json({ clip: objects.clip });
        if (u.pathname === '/api/vods') return json({ vods: [objects.vod], hasMore: false });
        if (u.pathname === '/api/clips') return json({ clips: [objects.clip], hasMore: false });
        if (u.pathname.endsWith('/memories')) return json({ memories: [] });
    }
    return json({ error: 'not in fixture' }, 404);
}
async function loopbackVideo(base) {
    const upstream = new URL(base);
    const server = http.createServer((req, res) => {
        // Forward to the actual app's OpenVibe.Video virtual host. Do not synthesize or strip HTML.
        const live = http.request({ hostname: upstream.hostname, port: upstream.port, path: req.url, method: req.method,
            headers: { ...req.headers, host: 'openvibe.video', connection: 'close' } }, (reply) => {
            res.writeHead(reply.statusCode, reply.headers);
            reply.pipe(res);
        });
        live.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
        res.on('close', () => { if (!res.writableFinished) live.destroy(); });
        req.pipe(live);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}
async function preflight(base) {
    for (const { kind, route, title } of cases) {
        const res = await fetch(base + route, { redirect: 'manual' });
        const html = await res.text();
        assert.equal(res.status, 200, `${route} real app response: ${html.slice(0, 120)}`);
        assert.ok(html.includes(`ovv-watch--${kind}`) && html.includes(title) && html.includes(media + route), route);
        assert.match(html, /<\/div><div class="ovv-timeline-fold is-folded"><button[^>]*data-ovv-timeline-toggle[^>]*aria-expanded="false"/,
            `${route} serves the real collapsed fold after its player`);
    }
    for (const asset of ['/shared/player.js', '/shared/theme-loader.js', '/shared/ov-timeline.js', '/js/video-timeline.js', '/css/video.css']) {
        const res = await fetch(base + asset);
        assert.equal(res.status, 200, asset);
        assert.ok((await res.text()).length > 100, `${asset} is served`);
    }
}
function fakeMedia(intercept) {
    const req = intercept.request(), h = req.headers();
    const range = /^bytes=(\d+)-(\d*)$/.exec(h.range || '');
    const first = range ? Number(range[1]) : 0;
    const last = range && range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
    const headers = { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'access-control-allow-origin': h.origin || '*' };
    if (last < first) return intercept.fulfill({ status: 416, headers: { ...headers, 'content-range': `bytes */${bytes.length}` }, body: '' });
    headers['content-length'] = String(last - first + 1);
    if (range) headers['content-range'] = `bytes ${first}-${last}/${bytes.length}`;
    return intercept.fulfill({ status: range ? 206 : 200, headers,
        body: req.method() === 'HEAD' ? '' : bytes.subarray(first, last + 1) });
}
const foldSel = '.ovv-timeline-fold';
const toggleSel = '.ovv-timeline-toggle';
const trackSel = '.ovv-timelinebar .ovtl-track[role="slider"]';
const previewSel = '.ovv-timelinebar .ovtl-preview';
async function usable(locator, label) {
    const g = await locator.evaluate((el) => {
        const r = el.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { focus: document.activeElement === el, visible: r.top >= 0 && r.bottom <= innerHeight && (hit === el || el.contains(hit)),
            width: r.width, height: r.height, top: r.top, bottom: r.bottom };
    });
    assert.ok(g.focus && g.visible, `${label}: focused and uncovered ${JSON.stringify(g)}`);
    return g;
}
async function keyboard(page, folded, label) {
    const start = page.locator('.ovv-player-wrap .ov-player-full');
    const toggle = page.locator(toggleSel);
    await start.focus(); // Only the start is selected; the destinations must receive real Tab input.
    assert.ok(await start.evaluate((el) => document.activeElement === el), `${label}: actual Shared Fullscreen is the starting control`);
    await page.keyboard.press('Tab');
    await page.waitForFunction((s) => document.activeElement?.matches(s), toggleSel);
    const size = await usable(toggle, label + ' toggle');
    assert.ok(size.width >= 44 && size.height >= 44, `${label}: 44px Seek toggle`);
    assert.equal(await toggle.getAttribute('aria-expanded'), String(!folded), label);
    await page.keyboard.press('Tab');
    await page.waitForFunction((s) => document.activeElement?.matches(s), trackSel);
    await usable(page.locator(trackSel), label + ' seek');
    assert.equal(await page.locator('.ovv-timelinebar .ovtl-controls').isVisible(), !folded, label);
}
async function preview(page, cdp, touch, label) {
    const track = page.locator(trackSel);
    await track.scrollIntoViewIfNeeded();
    const box = await track.boundingBox();
    assert.ok(box && box.width > 70 && box.height > 0, label);
    const x = (f) => Math.round(box.x + f * box.width), y = Math.round(box.y + box.height / 2);
    const send = (type, point) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point == null ? [] : [{ x: point, y, id: 1 }] });
    try {
        if (touch) {
            await send('touchStart', x(0.40));
            await send('touchMove', x(0.55));
            await send('touchMove', x(0.70));
        } else await page.mouse.move(x(0.65), y);
        await page.waitForFunction((s) => {
            const el = document.querySelector(s + '.is-show');
            return el && Number(getComputedStyle(el).opacity) >= 0.99;
        }, previewSel);
        assert.ok(await page.locator(previewSel).evaluate((el) => {
            const r = el.getBoundingClientRect(), p = document.querySelector('.ovv-player-wrap').getBoundingClientRect();
            const left = Math.max(r.left, p.left, 0), right = Math.min(r.right, p.right, innerWidth);
            const top = Math.max(r.top, p.top, 0), bottom = Math.min(r.bottom, p.bottom, innerHeight);
            const overlap = left < right && top < bottom;
            const before = el.style.pointerEvents;
            try {
                // Probe the paint order within the visible intersection, without opening the preview artificially.
                el.style.pointerEvents = 'auto';
                const hit = document.elementFromPoint(overlap ? (left + right) / 2 : r.left + r.width / 2,
                    overlap ? (top + bottom) / 2 : r.top + r.height / 2);
                return r.width > 0 && r.height > 0 && (hit === el || el.contains(hit));
            } finally { el.style.pointerEvents = before; }
        }), `${label}: ${touch ? 'touch' : 'hover'} preview is visible and not under the player`);
    } finally {
        if (touch) await send('touchEnd').catch(() => {});
        else await page.mouse.move(1, 1);
    }
    await page.waitForFunction((s) => !document.querySelector(s + '.is-show'), previewSel);
}
async function inFlow(fold, label) {
    const g = await fold.evaluate(async (el) => {
        const scroller = document.scrollingElement, start = scroller.scrollTop, top = el.getBoundingClientRect().top;
        const range = scroller.scrollHeight - scroller.clientHeight;
        const down = Math.min(range, start + 120);
        window.scrollTo({ top: down - start >= 32 ? down : Math.max(0, start - 120), behavior: 'instant' });
        await new Promise(requestAnimationFrame);
        const result = { range, scroll: scroller.scrollTop - start, moved: el.getBoundingClientRect().top - top,
            sibling: el.previousElementSibling?.matches('.ovv-player-wrap'), position: getComputedStyle(el).position };
        window.scrollTo({ top: start, behavior: 'instant' });
        return result;
    });
    assert.ok(g.sibling && !['sticky', 'fixed'].includes(g.position), label);
    if (g.range >= 32) assert.ok(Math.abs(g.scroll) >= 32 && Math.abs(g.scroll + g.moved) <= 2,
        `${label}: fold scrolls with the actual page: ${JSON.stringify(g)}`);
}
(async () => {
    const app = await boot({ env: {
        MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: 'http://live.test',
        MEDIAHUB_CHAT_URL: 'http://chat.test', MEDIAHUB_SEARCH_URL: 'http://live.test', MEDIAHUB_VIDEO_SEARCH: 'off',
    }, fetchImpl: fixtureFetch });
    let front, browser;
    try {
        front = await loopbackVideo(app.base);
        await preflight(front.base);
        process.stdout.write('watch-timeline-fold-chrome: mounted actual VOD and Clip and verified served assets\n');
        if (mountOnly) return;
        browser = await driver.chromium.launch({ executablePath: chrome, headless: true, args: [
            '--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        ] });
        for (const { kind, route } of cases) for (const [width, height] of viewports) {
            for (const [theme, color] of Object.entries(palettes)) {
                const label = `${kind} ${width}×${height} ${theme}`;
                const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, serviceWorkers: 'block' });
                try {
                    await ctx.addCookies([{ name: 'ov_theme_id', value: theme, url: front.base }]);
                    await ctx.addInitScript((id) => {
                        localStorage.setItem('ov_theme', JSON.stringify({ id }));
                        localStorage.setItem('ov_display', JSON.stringify({ seasonal: 'off', scheme: 'manual', at: Date.now() }));
                    }, theme);
                    await ctx.route('**/*', (i) => {
                        const u = new URL(i.request().url());
                        if (u.origin === front.base) return i.continue();
                        if (u.origin === media && cases.some((item) => item.route === u.pathname)) return fakeMedia(i);
                        return i.abort('blockedbyclient');
                    });
                    const page = await ctx.newPage();
                    page.setDefaultTimeout(8000);
                    const cdp = await ctx.newCDPSession(page);
                    const response = await page.goto(front.base + route, { waitUntil: 'domcontentloaded' });
                    assert.equal(response.status(), 200, label);
                    await page.waitForFunction(([id, bg]) => {
                        const el = document.documentElement;
                        return el.getAttribute('data-theme') === id && !el.hasAttribute('data-ov-season')
                            && getComputedStyle(el).getPropertyValue('--bg-primary').trim().toLowerCase() === bg;
                    }, [theme, color]);
                    await page.waitForFunction((s) => document.querySelector('video[data-ov-player]')?.readyState >= 1 && document.querySelector(s), trackSel);
                    const fold = page.locator(foldSel);
                    await inFlow(fold, label);
                    for (const folded of [true, false]) {
                        const state = `${label} ${folded ? 'folded' : 'expanded'}`;
                        assert.equal(await fold.evaluate((el) => el.classList.contains('is-folded')), folded, state);
                        await keyboard(page, folded, state);
                        for (const touch of [false, true]) await preview(page, cdp, touch, state);
                        if (folded) await page.locator(toggleSel).press('Enter');
                    }
                    process.stdout.write(`ok ${label}: actual hover/touch and Fullscreen→Seek in both states\n`);
                } finally { await ctx.close(); }
            }
        }
    } finally {
        if (browser) await browser.close();
        if (front) await front.close();
        await app.close();
    }
})().catch((error) => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
