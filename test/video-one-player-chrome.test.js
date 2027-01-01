'use strict';
// The watch and clip pages build their player with the one shared player (openvibe-shared ov-player-core.js,
// OVPlayer.create with preset recording or clip; plan-one-player §5 step 3), on the real app, in real Chrome:
//   - the handle names its preset and the parts it mounted;
//   - control parity at 390 and 1280 px, dark and light: the named controls of the pinned shared player, each one on
//     screen, inside the player and not covered, and no sideways scroll; at 390 px the timeline's actions are behind
//     More (the shared row, ov-player-core `narrow: 520`), which opens and offers each of them, reachable;
//   - the hover picture comes from Media's frames index through OVSeekPreview;
//   - no more bytes before the first press than before the move (the budget below is the number measured then), the
//     narrow row's own two files counted apart, and the clip held to it less the recording's own files.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { boot } = require('./helpers/boot');
const required = process.env.OV_REQUIRE_BROWSER === '1';
const chrome = process.env.CHROME_BIN || '/usr/bin/google-chrome';
let driver;
try { driver = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core'); } catch { /* report below */ }
if (process.env.OV_SKIP_BROWSER === '1' || !driver || !fs.existsSync(chrome)) {
    process.stdout.write(`video-one-player-chrome: ${required ? 'FAIL' : 'skipped'} (Chrome or driver unavailable)\n`);
    process.exit(required ? 1 : 0);
}
const media = 'https://openvibe.media';
const timelineId = 'med_01JAB2C3D4E5F6G7H8J9K0MNP8';
const indexPath = '/v1/timelines/' + timelineId;
const cases = [
    { kind: 'vod', preset: 'recording', route: '/v/111', title: 'One player recording' },
    { kind: 'clip', preset: 'clip', route: '/c/211', title: 'One player clip' },
];
// Every named control in the player, by width. At 1280 px the timeline's own actions sit in its options menu (Start,
// -10 s, moments, Share), as before the move (measured on main at c724fad). At 390 px the pinned shared player
// (openvibe-shared v4.590.0, ov-player-core.js: recording and clip take player { narrow: 520 }) lays one slim row:
// Play, the sound, Back 10 s, More and Full screen; the timeline's other actions, speed and picture in picture are in
// More, and the timeline's own menu, left empty, steps out.
const WIDE = ['Fullscreen (f)', 'Keep watching while you browse', 'Mute (m)', 'Play', 'Play (k)', 'Playback speed: 1×', 'Seek', 'Timeline options'];
const CONTROLS = { 390: ['Back 10 seconds', 'Fullscreen (f)', 'More', 'Mute (m)', 'Play', 'Play (k)', 'Seek'], 1280: WIDE };
// What More offers at 390 px: the timeline's actions (Back 10 s stays in the row) and the player's speed and PiP.
const MORE = ['Keep watching while you browse', 'Next moment', 'Playback speed: 1×', 'Previous moment', 'Share at this moment', 'Start from the beginning'];
const TIMELINE_ACTIONS = ['Back 10 seconds', 'Next moment', 'Previous moment', 'Share at this moment', 'Start from the beginning'];
// Bytes asked for before the first press (once nothing was asked for in 3 s; the video's own bytes left out), as the
// app serves them, measured on main at c724fad, the same at 390 and 1280 px, dark and light. After the move: recording
// 1592821 (the float engine waits for a PIP span, our scripts are minified), clip 1571010.
// Since then the site's shared parts both pages load (navbar, search, icons) grew by the same 90102 bytes on each
// (12-31 at 1280 px: recording 1682923, clip 1661112), past the clip's old number; the clip page loads what the recording
// does but vod-pip.js, vod-stage.js and the frames sheet. So the recording keeps its number and the clip, at each width
// and theme, gets that number less what only the recording loaded in the same run (22071 bytes on 12-31).
const BUDGET = { vod: 1701736 };
// The pinned player's phone row (ov-player-core: ov-player-row.css and .js only while the player is 520 px or less):
// counted apart, on phones only, 10636 bytes on 12-31.
const ROW = /\/ov-player-row\.(css|js)$/;
const ROW_BUDGET = 12000;
const bytes = fs.readFileSync(path.join(__dirname, 'fixtures/vod-main.webm'));
const objects = Object.fromEntries(cases.map(({ kind, route, title }) => [kind, {
    id: Number(route.slice(3)), title, description: 'One player fixture', username: 'kim', display_name: 'Kim',
    duration_seconds: 12, start_time: 0, end_time: 12, created_at: '2026-12-20T10:00:00.000Z', is_recording: false,
    visibility: 'public', file_url: media + route, playback_url: media + route, thumbnail_url: null, object_id: timelineId,
}]));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function fixtureFetch(url, opts) {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') return fetch(url, opts);
    if (u.hostname === 'live.test' || u.hostname === 'chat.test') {
        if (u.pathname === '/api/vods/111') return json({ vod: objects.vod, clips: [objects.clip] });
        if (u.pathname === '/api/clips/211') return json({ clip: objects.clip });
        if (u.pathname === '/api/vods') return json({ vods: [objects.vod], hasMore: false });
        if (u.pathname === '/api/clips') return json({ clips: [objects.clip], hasMore: false });
        if (u.pathname.endsWith('/memories')) return json({ memories: [] });
    }
    return json({ error: 'not in fixture' }, 404);
}
async function loopbackVideo(base) {
    const upstream = new URL(base);
    const server = http.createServer((req, res) => {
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
function fakeMedia(intercept) {
    const req = intercept.request(), h = req.headers();
    const range = /^bytes=(\d+)-(\d*)$/.exec(h.range || '');
    const first = range ? Number(range[1]) : 0;
    const last = range && range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
    const headers = { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'access-control-allow-origin': h.origin || '*', 'content-length': String(last - first + 1) };
    if (range) headers['content-range'] = `bytes ${first}-${last}/${bytes.length}`;
    return intercept.fulfill({ status: range ? 206 : 200, headers, body: req.method() === 'HEAD' ? '' : bytes.subarray(first, last + 1) });
}
// Media's frames index (frames-json-format-1217), the shape openvibe.media answers for finished recordings today.
const sheet = '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="90"><rect width="960" height="90" fill="#345"/><rect x="480" width="160" height="90" fill="#14b478"/></svg>';
const frames = { status: 'ready', max_distance_ms: 5000, sheets: [{ url: indexPath + '/sheets/s0.svg', from_ms: 0, to_ms: 12000, cols: 6, rows: 1, tile_w: 160, tile_h: 90,
    tiles: Array.from({ length: 6 }, (_, i) => ({ index: i, at_ms: 1000 + i * 2000 })) }], recent: [] };

// The named controls on screen in the player (`menu`: only those in the open More menu), each with its hit test.
async function controls(page, menu = false) {
    return page.evaluate((menu) => {
        const player = document.querySelector('.ovv-player-wrap .ov-player');
        const p = player.getBoundingClientRect();
        const named = (el) => el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent.trim();
        const out = [];
        const from = menu ? player.querySelector('.ov-player-more-menu:not([hidden])') : player;
        for (const el of from ? from.querySelectorAll('button, summary, [role="slider"], select') : []) {
            const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
            if (!r.width || !r.height || cs.visibility === 'hidden' || el.closest('[hidden]')) continue;
            if (!menu && el.closest('.ovtl-controls, .ov-player-capmenu')) continue;
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            out.push({ name: named(el), w: Math.round(r.width), h: Math.round(r.height),
                inside: r.left >= p.left - 1 && r.right <= p.right + 1 && r.top >= p.top - 1 && r.bottom <= p.bottom + 1,
                uncovered: !!hit && (hit === el || el.contains(hit) || hit.closest('.ov-player-big') === el) });
        }
        return { list: out, sideways: document.documentElement.scrollWidth > innerWidth + 1 };
    }, menu);
}
const names = (seen) => [...new Set(seen.list.map((c) => c.name))].sort();

(async () => {
    const app = await boot({ env: {
        MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: 'http://live.test', MEDIAHUB_CHAT_URL: 'http://chat.test',
        MEDIAHUB_SEARCH_URL: 'http://live.test', MEDIAHUB_VIDEO_SEARCH: 'off', MEDIAHUB_MEDIA_PUBLIC_URL: media,
    }, fetchImpl: fixtureFetch });
    let front, browser;
    const measured = {}, loaded = {};
    try {
        front = await loopbackVideo(app.base);
        browser = await driver.chromium.launch({ executablePath: chrome, headless: true, args: [
            '--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        ] });
        for (const { kind, preset, route } of cases) for (const width of [390, 1280]) for (const theme of ['vibe', 'paper']) {
            const label = `${kind} ${width} ${theme}`;
            const ctx = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: width < 600, serviceWorkers: 'block' });
            try {
                await ctx.addCookies([{ name: 'ov_theme_id', value: theme, url: front.base }]);
                await ctx.addInitScript((id) => {
                    localStorage.setItem('ov_theme', JSON.stringify({ id }));
                    localStorage.setItem('ov_display', JSON.stringify({ seasonal: 'off', scheme: 'manual', motion: 'off', at: Date.now() }));
                }, theme);
                let sent = 0, row = 0;
                const rowFiles = new Set(), files = new Map();
                const cors = (req) => ({ 'access-control-allow-origin': req.headers().origin || '*' });
                await ctx.route('**/*', (i) => {
                    const req = i.request(), u = new URL(req.url());
                    if (u.origin === front.base) return i.continue();
                    if (u.origin === media && u.pathname === route) return fakeMedia(i);
                    if (u.origin === media && u.pathname === indexPath) return i.fulfill({ status: 200, headers: cors(req), json: { frames, gaps: [] } });
                    if (u.origin === media && u.pathname === indexPath + '/sheets/s0.svg') return i.fulfill({ status: 200, headers: cors(req), contentType: 'image/svg+xml', body: sheet });
                    return i.abort('blockedbyclient');
                });
                const page = await ctx.newPage();
                page.setDefaultTimeout(10000);
                page.setDefaultNavigationTimeout(30000);
                page.on('requestfinished', async (r) => {
                    const at = new URL(r.url()).pathname;
                    if (at === route) return;   // the video's own bytes are the same either way
                    try {
                        const s = await r.sizes(), n = s.responseBodySize + s.responseHeadersSize;
                        sent += n;
                        files.set(at, (files.get(at) || 0) + n);
                        if (ROW.test(at)) { row += n; rowFiles.add(at.slice(at.lastIndexOf('/') + 1)); }
                    } catch { /* gone */ }
                });
                const errors = [];
                page.on('pageerror', (e) => errors.push(String(e)));
                assert.equal((await page.goto(front.base + route, { waitUntil: 'domcontentloaded' })).status(), 200, label);
                await page.waitForFunction(() => document.querySelector('video[data-ov-player]')?.readyState >= 1
                    && document.querySelector('.ovv-player-wrap .ov-player-bar .ovtl-track[role="slider"]'));
                // Quiet means nothing asked for in the last 3 s: the navbar's late parts are in both numbers.
                let last = Date.now(), pending = 0;
                page.on('request', () => { pending++; last = Date.now(); });
                page.on('requestfinished', () => { pending--; last = Date.now(); });
                page.on('requestfailed', () => { pending--; last = Date.now(); });
                await page.waitForLoadState('networkidle');
                while (Date.now() - last < 3000) await new Promise((r) => setTimeout(r, 250));
                const before = sent - row, rowBefore = row, rowSeen = [...rowFiles].sort();
                measured[`${kind} ${width} ${theme}`] = before;
                loaded[`${kind} ${width} ${theme}`] = new Map(files);
                const one = await page.evaluate(() => {
                    const h = document.querySelector('video[data-ov-player]').__ovvPlayer;
                    return h ? { preset: h.preset, parts: [...h.parts] } : null;
                });
                assert.deepEqual(one, { preset, parts: ['prefs', 'player', 'captions', 'timeline'] }, `${label}: OVPlayer.create(${preset}) mounted every part`);
                const seen = await controls(page);
                assert.deepEqual(names(seen), CONTROLS[width], `${label}: the controls of the pinned shared player at ${width} px`);
                for (const c of seen.list) assert.ok(c.inside && c.uncovered, `${label}: ${c.name} is in the player and not covered ${JSON.stringify(c)}`);
                assert.equal(seen.sideways, false, `${label}: no sideways scroll`);
                if (width < 600) {
                    // The narrow row: More opens, offers every timeline action Back 10 s does not keep in the row, each
                    // one on screen, in the player and not covered; Escape closes it and gives the focus back to More.
                    const more = page.locator('.ovv-player-wrap .ov-player-more');
                    assert.equal(await more.getAttribute('aria-expanded'), 'false', `${label}: More starts closed`);
                    await more.tap();
                    await page.waitForFunction(() => document.querySelector('.ovv-player-wrap .ov-player-more[aria-expanded="true"]')
                        && document.querySelector('.ovv-player-wrap .ov-player-more-menu:not([hidden])'));
                    const menu = await controls(page, true);
                    assert.deepEqual(names(menu), MORE, `${label}: More offers the timeline's actions, speed and picture in picture`);
                    for (const c of menu.list) assert.ok(c.inside && c.uncovered, `${label}: ${c.name} in More is in the player and not covered ${JSON.stringify(c)}`);
                    assert.equal(menu.sideways, false, `${label}: More open, no sideways scroll`);
                    const reachable = new Set([...names(seen), ...names(menu)]);
                    for (const name of TIMELINE_ACTIONS) assert.ok(reachable.has(name), `${label}: ${name} is reachable in the row or in More`);
                    await page.keyboard.press('Escape');
                    await page.waitForFunction(() => document.querySelector('.ovv-player-wrap .ov-player-more-menu')?.hidden
                        && document.activeElement === document.querySelector('.ovv-player-wrap .ov-player-more'));
                }
                // The hover picture: Media's frames index, read by OVSeekPreview, paints the sheet at the pointer.
                const track = await page.locator('.ovv-player-wrap .ovtl-track').boundingBox();
                await page.mouse.move(track.x + track.width * 0.75, track.y + track.height / 2);
                await page.waitForFunction(() => {
                    const th = document.querySelector('.ovtl-preview.is-show .ovtl-thumb');
                    return th && !th.classList.contains('is-empty') && /sheets\/s0\.svg/.test(th.style.backgroundImage);
                });
                assert.deepEqual(errors, [], `${label}: no page errors`);
                assert.deepEqual(rowSeen, width <= 520 ? ['ov-player-row.css', 'ov-player-row.js'] : [], `${label}: the phone row's files load on a phone only`);
                assert.ok(rowBefore <= ROW_BUDGET, `${label}: the phone row's files are ${rowBefore} bytes, at most ${ROW_BUDGET}`);
                const vod = loaded[`vod ${width} ${theme}`];
                assert.ok(kind === 'vod' || vod, `${label}: the recording was measured first`);
                const mine = loaded[`${kind} ${width} ${theme}`];   // this page, at the same moment as `before`
                const vodOnly = kind === 'vod' ? 0 : [...vod].reduce((sum, [at, n]) => sum + (mine.has(at) ? 0 : n), 0);
                const budget = BUDGET.vod - vodOnly;
                assert.ok(before <= budget, `${label}: ${before} bytes before the first press (the phone row's ${rowBefore} apart), at most ${budget}${vodOnly ? ` (${BUDGET.vod} less the recording's own ${vodOnly})` : ''}`);
                process.stdout.write(`ok ${label}: ${preset} preset, ${seen.list.length} controls, hover picture, ${before} + ${rowBefore} row bytes before the first press, budget ${budget}\n`);
            } finally { await ctx.close(); }
        }
        process.stdout.write(`video-one-player-chrome: bytes before the first press ${JSON.stringify(measured)}\n`);
    } finally {
        if (browser) await browser.close();
        if (front) await front.close();
        await app.close();
    }
})().catch((error) => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
