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
const labelCases = [{ kind: 'vod', route: '/v/102' }, { kind: 'clip', route: '/c/202' }];
const viewports = [[390, 844], [390, 600], [1280, 800], [844, 390]];
const palettes = { paper: '#faf8f5', vibe: '#0a0f1c' };
const bytes = fs.readFileSync(path.join(__dirname, 'fixtures/vod-main.webm'));
const objects = Object.fromEntries(cases.map(({ kind, route, title }) => [kind, {
    id: kind === 'vod' ? 101 : 201, title, description: 'Public timeline fold fixture', username: 'kim', display_name: 'Kim',
    duration_seconds: 12, start_time: 0, end_time: 12, created_at: '2026-12-20T10:00:00.000Z', is_recording: false,
    visibility: 'public', file_url: media + route, playback_url: media + route, thumbnail_url: null,
}]));
const timelineId = 'med_01JAB2C3D4E5F6G7H8J9K0MNP7';
const storyboardPath = '/v1/timelines/' + timelineId;
const labelledObjects = Object.fromEntries(labelCases.map(({ kind, route }) => [kind, {
    ...objects[kind], id: Number(route.slice(3)), file_url: media + route, playback_url: media + route,
    content_labels: { labels: ['18+', 'spoilers'] }, object_id: timelineId,
}]));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function fixtureFetch(url, opts) {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') return fetch(url, opts);
    if (u.hostname === 'live.test' || u.hostname === 'chat.test') {
        if (u.pathname === '/api/vods/101') return json({ vod: objects.vod, clips: [objects.clip] });
        if (u.pathname === '/api/clips/201') return json({ clip: objects.clip });
        if (u.pathname === '/api/vods/102') return json({ vod: labelledObjects.vod, clips: [] });
        if (u.pathname === '/api/clips/202') return json({ clip: labelledObjects.clip });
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
    for (const { route } of labelCases) {
        const res = await fetch(base + route, { redirect: 'manual' });
        const html = await res.text();
        assert.equal(res.status, 200, route + ': mounted labelled watch');
        const mark = html.match(/class="ovv-player-wrap" data-ov-labels="([^"]+)"[^>]*data-ov-labels-opened>/);
        assert.deepEqual(mark?.[1].split(',').sort(), ['18+', 'spoilers'], route + ': actual player labels');
        assert.ok(html.includes('data-ovv-frames-url="' + media + storyboardPath + '"'), route + ': the sibling is wired to the synthetic storyboard');
    }
    for (const asset of ['/shared/player.js', '/shared/theme-loader.js', '/shared/ov-labels.js', '/shared/ov-gate.js',
        '/shared/ov-timeline.js', '/js/video-timeline.js', '/css/video.css']) {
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
const thumbSel = previewSel + ' .ovtl-thumb';
const playerSel = '.ovv-player-wrap';
const harmlessFrame = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="#123456"/></svg>';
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
async function preview(page, cdp, touch, label, frame = null) {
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
        if (frame !== null) {
            const painted = await page.locator(thumbSel).evaluate((el) => getComputedStyle(el).backgroundImage);
            if (frame) assert.match(painted, /solid-fixture[.]svg/, label + ': allowed inert frame is painted');
            else assert.equal(painted, 'none', label + ': the preview only shows the timestamp');
        }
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
// Main unpins the Watch player (#768, app.css: phones scroll it away; wider screens never pinned it), so on a
// normal VOD/Clip the fold can never slide over Play/Fullscreen: verify that and the controls by real clicks.
// The old 31-layer overlap (the fold scrolling under a pinned player) is only checked where the player is pinned.
async function playerHits(page, width, label) {
    const play = playerSel + ' .ov-player-play', full = playerSel + ' .ov-player-full';
    const original = await page.evaluate(() => scrollY);
    try {
        const layout = await page.locator(playerSel).evaluate(async (player, foldSel) => {
            const position = getComputedStyle(player).position;
            const pinned = position === 'sticky' || position === 'fixed';
            const scroller = document.scrollingElement, start = scroller.scrollTop;
            const before = player.getBoundingClientRect().top;
            const range = scroller.scrollHeight - scroller.clientHeight;
            const to = range - start >= 40 ? start + 40 : Math.max(0, start - 40);
            window.scrollTo({ top: to, behavior: 'instant' });
            await new Promise(requestAnimationFrame);
            const moved = player.getBoundingClientRect().top - before, scrolled = scroller.scrollTop - start;
            window.scrollTo({ top: start, behavior: 'instant' });
            await new Promise(requestAnimationFrame);
            const p = player.getBoundingClientRect(), f = document.querySelector(foldSel).getBoundingClientRect();
            return { position, pinned, upright: player.classList.contains('is-upright'), range, moved, scrolled,
                playerBottom: p.bottom, foldTop: f.top };
        }, foldSel);
        if (width <= 600 && !layout.upright) {
            assert.equal(layout.pinned, false, label + ': main keeps the phone player unpinned ' + JSON.stringify(layout));
        }
        if (!layout.pinned) {
            assert.ok(layout.foldTop >= layout.playerBottom - 1, label + ': the fold sits below the player ' + JSON.stringify(layout));
            if (Math.abs(layout.scrolled) >= 32) assert.ok(Math.abs(layout.scrolled + layout.moved) <= 2,
                label + ': the player scrolls away with the page ' + JSON.stringify(layout));
        }
        for (const sel of [play, full]) {
            await page.locator(sel).scrollIntoViewIfNeeded();
            const point = await page.locator(sel).evaluate(async (button, [foldSel, pinned]) => {
                const bounds = () => button.getBoundingClientRect();
                if (!pinned) {
                    const b = bounds();
                    return { x: b.left + b.width / 2, y: b.top + b.height / 2, aligned: true, overlap: false };
                }
                const fold = document.querySelector(foldSel);
                const settle = () => new Promise((r) => setTimeout(r, 380));
                for (let i = 0; i < 4; i++) {
                    const b = bounds(), f = fold.getBoundingClientRect();
                    const y = b.top + b.height / 2;
                    const lo = Math.max(b.left, f.left), hi = Math.min(b.right, f.right);
                    const crosses = hi - lo > 2;
                    const x = crosses ? (lo + hi) / 2 : b.left + b.width / 2;
                    if (y > f.top + 1 && y < f.bottom - 1 && y > 0 && y < innerHeight) return { x, y, aligned: true, overlap: crosses };
                    const margin = Math.min(f.height / 2, 10 + i * 7);
                    window.scrollBy({ top: f.top - y + margin, behavior: 'instant' });
                    await settle();
                }
                return { overlap: false };
            }, [foldSel, layout.pinned]);
            assert.equal(point.aligned, true, label + ' reaches ' + sel + ': ' + JSON.stringify(point));
            if (layout.pinned && sel === play) assert.equal(point.overlap, true, label + ': pinned Play must be exercised through actual overlap');
            await page.mouse.move(point.x, point.y);
            assert.ok(await page.locator(sel).evaluate((button, p) => {
                const hit = document.elementFromPoint(p.x, p.y);
                return button === hit || button.contains(hit);
            }, point), label + ' control receives the pointer: ' + sel);
            if (sel === play) {
                // The actual Shared Play button, by a real click: it plays, then pauses again.
                await page.mouse.click(point.x, point.y);
                await page.waitForFunction(() => !document.querySelector('video[data-ov-player]').paused);
                await page.mouse.click(point.x, point.y);
                await page.waitForFunction(() => document.querySelector('video[data-ov-player]').paused);
            } else {
                await page.mouse.click(point.x, point.y);
                await page.waitForFunction((s) => document.fullscreenElement?.contains(document.querySelector(s)), sel);
                await page.evaluate(() => document.exitFullscreen());
                await page.waitForFunction(() => !document.fullscreenElement);
            }
        }
    } finally {
        await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), original);
    }
}

async function labelMatrix(page, cdp, label, hits) {
    const fold = page.locator(foldSel);
    const wrap = page.locator(playerSel);
    const dialog = page.locator('.ov-gate-layer .ov-gate-pop[role="dialog"]');
    const locked = () => page.waitForFunction((s) => document.querySelector(s)?.getAttribute('data-ov-gate-state') === 'locked', playerSel);
    const noStoryboard = async (phase) => {
        assert.equal(hits.storyboard, 0, label + ' ' + phase + ': no storyboard fetched');
        assert.equal(hits.sprite, 0, label + ' ' + phase + ': no sprite fetched');
        const g = await page.evaluate(([bar, preview, thumb]) => {
            const t = document.querySelector(thumb);
            return { covered: document.querySelector(bar).classList.contains('is-storyboard-covered'),
                shown: !!document.querySelector(preview + '.is-show'), painted: t ? getComputedStyle(t).backgroundImage : 'none' };
        }, ['.ovv-timelinebar', previewSel, thumbSel]);
        assert.deepEqual(g, { covered: true, shown: false, painted: 'none' }, label + ' ' + phase + ': no storyboard frame');
    };
    // Shared asks for the age at once on the player's own page. While that modal is open nothing is hovered or
    // dragged behind it: check that it covers the seek track and that no storyboard is loaded or painted.
    const asking = async (phase) => {
        await dialog.waitFor({ state: 'visible' });
        assert.ok(await page.locator(trackSel).evaluate((track) => {
            const r = track.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return !!hit?.closest('.ov-gate-layer');
        }), label + ' ' + phase + ': the age dialog covers the seek track');
        await noStoryboard(phase + ' (age dialog open)');
    };
    const answer = async (name) => {
        await dialog.getByRole('button', { name, exact: typeof name === 'string' }).click();
        await page.waitForFunction(() => !document.querySelector('.ov-gate-layer'));
    };
    const bothFolds = async (phase, frame) => {
        assert.equal(await dialog.count(), 0, label + ' ' + phase + ': input is only tried with the age dialog closed');
        for (const folded of [true, false]) {
            await page.locator(toggleSel).evaluate((btn, want) => {
                if ((btn.getAttribute('aria-expanded') === 'false') !== want) { btn.focus(); btn.click(); }
            }, folded);
            assert.equal(await fold.evaluate((el) => el.classList.contains('is-folded')), folded);
            await page.locator(trackSel).focus();
            await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center', behavior: 'instant' }), trackSel);
            for (const touch of [false, true]) await preview(page, cdp, touch, label + ' ' + phase + ' ' + folded, frame);
        }
    };
    await locked();
    // The real Shared scripts consume this inert session event and read an intercepted fixture.
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('openvibe-navbar-auth', {
        detail: { token: 'fixture-label-session', user: { username: 'guestfixture', subject_id: 'usr_fixture_guest' } },
    })));
    await page.waitForFunction(() => window.OVLabels?.prefs()?.spoilers === 'blur');
    await asking('opened page');
    await answer('Not now');
    await locked();
    await noStoryboard('age declined');
    await bothFolds('age not confirmed', false);
    await noStoryboard('age not confirmed');
    await wrap.locator('.ov-gate-cover').click();
    await asking('cover tapped');
    await answer('Not now');
    await locked();
    await noStoryboard('age declined again');
    await wrap.locator('.ov-gate-cover').click();
    await asking('cover tapped again');
    await answer(/Yes, I.m 18 or older/);
    await page.waitForFunction((s) => {
        const el = document.querySelector(s);
        return el?.getAttribute('data-ov-gate-state') === 'open' && el.getAttribute('data-ov-labels-state') === 'blur';
    }, playerSel);
    await bothFolds('age confirmed but label not shown', false);
    await noStoryboard('age confirmed but label not shown');
    await wrap.locator('.ov-labels-gate').click();
    await page.waitForFunction((s) => document.querySelector(s)?.getAttribute('data-ov-labels-state') === 'shown', playerSel);
    await page.waitForFunction((url) => performance.getEntriesByType('resource').some((e) => e.name.endsWith(url)), '/solid-fixture.svg');
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.ok(hits.storyboard >= 1 && hits.sprite >= 1, label + ': synthetic storyboard fetched after consent');
    await bothFolds('age confirmed and label shown', true);
    await page.evaluate(() => window.OVGate.forget('adult'));
    await locked();
    assert.equal(await page.locator('.ovv-timelinebar').evaluate((el) => el.classList.contains('is-storyboard-covered')), true,
        label + ': relocking covers the storyboard again');
    await bothFolds('age confirmation cleared', false);
    process.stdout.write('ok ' + label + ': age dialog dismissed first, then both input modes in both fold states match the age and label gate\n');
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
                        await playerHits(page, width, state);
                        for (const touch of [false, true]) await preview(page, cdp, touch, state);
                        if (folded) await page.locator(toggleSel).press('Enter');
                    }
                    process.stdout.write(`ok ${label}: actual hover/touch and Fullscreen→Seek in both states\n`);
                } finally { await ctx.close(); }
            }
        }
        // Separate synthetic IDs keep the real Live detail cache from sharing labelled and plain fixtures.
        for (const { kind, route } of labelCases) for (const width of [390, 1280]) {
            for (const [theme, color] of Object.entries(palettes)) {
                const label = kind + ' labelled ' + width + ' ' + theme;
                const hits = { storyboard: 0, sprite: 0 };
                const ctx = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, serviceWorkers: 'block' });
                try {
                    await ctx.addCookies([{ name: 'ov_theme_id', value: theme, url: front.base }]);
                    await ctx.addInitScript((id) => {
                        localStorage.setItem('ov_theme', JSON.stringify({ id }));
                        localStorage.setItem('ov_display', JSON.stringify({ seasonal: 'off', scheme: 'manual', motion: 'off', at: Date.now() }));
                        // Keep these account responses in the fixture, even before a synthetic session has a base URL.
                        const real = window.fetch.bind(window);
                        window.fetch = (input, options) => {
                            const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
                            if (path === '/api/v1/me/label-prefs' || path.startsWith('/api/v1/me/confirmations')) {
                                return Promise.resolve(new Response(JSON.stringify({ prefs: { spoilers: 'blur' }, confirmations: {} })));
                            }
                            return real(input, options);
                        };
                    }, theme);
                    await ctx.route('**/*', (i) => {
                        const req = i.request(), u = new URL(req.url());
                        const cors = { 'access-control-allow-origin': req.headers().origin || '*',
                            'access-control-allow-headers': 'Authorization, Content-Type', 'access-control-allow-methods': 'GET, PUT, DELETE, OPTIONS' };
                        if (u.origin === front.base) return i.continue();
                        if (u.origin === media && labelCases.some((item) => item.route === u.pathname)) return fakeMedia(i);
                        if (u.origin === media && u.pathname === storyboardPath) return i.fulfill({
                            status: 200, headers: cors, json: { ranges: [{ from_ms: 0, to_ms: 12000 }], thumbnails: { vtt_url: storyboardPath + '/fixture.vtt' } },
                        });
                        if (u.origin === media && u.pathname === storyboardPath + '/fixture.vtt') {
                            hits.storyboard++;
                            return i.fulfill({ status: 200, headers: cors, contentType: 'text/vtt',
                                body: 'WEBVTT\n\n00:00:00.000 --> 00:00:12.000\n' + storyboardPath + '/solid-fixture.svg#xywh=0,0,160,90\n' });
                        }
                        if (u.origin === media && u.pathname === storyboardPath + '/solid-fixture.svg') {
                            hits.sprite++;
                            return i.fulfill({ status: 200, headers: cors, contentType: 'image/svg+xml', body: harmlessFrame });
                        }
                        return i.abort('blockedbyclient');
                    });
                    const page = await ctx.newPage();
                    page.setDefaultTimeout(8000);
                    const cdp = await ctx.newCDPSession(page);
                    assert.equal((await page.goto(front.base + route, { waitUntil: 'domcontentloaded' })).status(), 200, label);
                    await page.waitForFunction(([id, bg]) => document.documentElement.getAttribute('data-theme') === id
                        && getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim().toLowerCase() === bg, [theme, color]);
                    await page.waitForSelector(trackSel);
                    await labelMatrix(page, cdp, label, hits);
                } finally { await ctx.close(); }
            }
        }
    } finally {
        if (browser) await browser.close();
        if (front) await front.close();
        await app.close();
    }
})().catch((error) => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
