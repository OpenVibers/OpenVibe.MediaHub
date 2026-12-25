'use strict';
/**
 * The Download menu's formats (the chapter downloads among them) in real headless Chrome, on a recording and a clip,
 * at 390 and 1280 px, dark and light, for three kinds of device:
 *   - touch-only (a phone or tablet: pointer and any-pointer coarse): every format is a 44 px target;
 *   - hybrid (a touch laptop: the trackpad is the primary pointer, so pointer: fine, but any-pointer: coarse): every
 *     format is a 44 px target at 1280 px too (review of #791: `(pointer: coarse)` alone left them at 30 px);
 *   - mouse only (pointer and any-pointer fine): a compact menu at 1280 px that still meets WCAG 2.5.8 (24 px), and
 *     the phone-width sheet's 44 px formats in a 390 px window.
 *
 * Chrome emulates touch as touch-only (every pointer coarse) and has no hybrid switch, so each device is modelled by
 * resolving video.css's pointer/hover media features to what that device reports, then letting Chrome lay the real
 * page out; touch-only is also run with Chrome's own touch emulation and the unmodified stylesheet as a check of the
 * model. Skips (exit 0) without Playwright or Chrome unless OV_REQUIRE_BROWSER=1 (the CI chrome lane sets it).
 *
 *   node test/video-download-targets-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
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
        process.stderr.write(`video-download-targets-chrome: FAIL (not skipped): ${why}\n`);
        process.exit(1);
    }
    process.stdout.write(`video-download-targets-chrome: skipped (${why})\n`);
    process.exit(0);
}

const root = path.join(__dirname, '..');
const CSS = fs.readFileSync(path.join(root, 'public', 'css', 'video.css'), 'utf8');

/** What each device reports for the interaction media features (Media Queries 4: any-* match when any input does). */
const DEVICES = {
    touch: { pointer: ['coarse'], 'any-pointer': ['coarse'], hover: ['none'], 'any-hover': ['none'] },
    hybrid: { pointer: ['fine'], 'any-pointer': ['fine', 'coarse'], hover: ['hover'], 'any-hover': ['hover'] },
    mouse: { pointer: ['fine'], 'any-pointer': ['fine'], hover: ['hover'], 'any-hover': ['hover'] },
};
const FEATURE = /\(\s*(any-pointer|pointer|any-hover|hover)\s*:\s*(coarse|fine|none|hover)\s*\)/g;

/** video.css as this device sees it: each interaction feature becomes an always-true or never-true condition. */
function deviceCss(device) {
    const reports = DEVICES[device];
    let resolved = 0;
    const css = CSS.replace(FEATURE, (_, feature, value) => {
        resolved += 1;
        return reports[feature].includes(value) ? '(min-width: 0px)' : '(max-width: 0.01px)';
    });
    assert.ok(resolved > 0, 'video.css has interaction media features to resolve');
    return css;
}

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function vreq(base, p) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + p);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Host: 'openvibe.video' } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

const MIME = { '.css': 'text/css', '.js': 'application/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.json': 'application/json' };

/** The real server-rendered page with only the theme loader, glyphs and video.js run; navbar/footer markup removed. */
function renderStatic(raw) {
    let html = raw.replace(/<script[\s\S]*?<\/script>/g, '');
    html = html.replace(/<nav class="openvibe-navbar[\s\S]*?<\/nav>/g, '').replace(/<div id="navbar-mount"><\/div>/g, '').replace(/<footer[\s\S]*?<\/footer>/g, '');
    return html.replace('</head>', '<script src="/shared/theme-loader.js"></script><script src="/shared/ov-glyphs.js" defer></script><script src="/js/video.js" defer></script></head>');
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
            const proof = u.searchParams.get('fresh') === '1';
            const send = (body) => {
                const r = jsonResponse(body);
                if (proof) r.headers.set('x-ov-fresh-read', '1');
                return r;
            };
            if (p === '/api/vods/101') return send({ vod, clips: [] });
            if (p === '/api/clips/201') return send({ clip });
            if (p === '/api/vods/101/memories') return send({ memories: [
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

    const pages = new Map();
    for (const [key, p] of [['vod', '/v/101'], ['clip', '/c/201']]) {
        const r = await vreq(t.base, p);
        assert.strictEqual(r.status, 200, `server-rendered ${key} page (${r.text.slice(0, 120)})`);
        for (const ext of ['txt', 'vtt', 'json']) assert.ok(r.text.includes(`/download/chapters.${ext}"`), `${key} page offers chapters.${ext}`);
        pages.set(key, renderStatic(r.text));
    }
    const styles = new Map(Object.keys(DEVICES).map((d) => [d, deviceCss(d)]));

    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        const [key, device] = u.pathname.replace(/^\//, '').split('/');
        if (pages.has(key)) {
            // Each page names its device in the path; its stylesheet link points at that device's video.css.
            const html = device === 'real' ? pages.get(key) : pages.get(key).replace(/href="\/css\/video\.css\?v=[^"]*"/, `href="/device-css/${device}.css"`);
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            return res.end(html);
        }
        const deviceCssMatch = /^\/device-css\/(\w+)\.css$/.exec(u.pathname);
        if (deviceCssMatch && styles.has(deviceCssMatch[1])) {
            res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' });
            return res.end(styles.get(deviceCssMatch[1]));
        }
        let file = null;
        if (u.pathname.startsWith('/shared/')) file = path.join(root, 'node_modules/openvibe-shared', u.pathname.slice('/shared/'.length));
        else if (u.pathname.startsWith('/css/')) file = path.join(root, 'public', 'css', u.pathname.slice('/css/'.length));
        else if (u.pathname.startsWith('/js/')) file = path.join(root, 'public', 'js', u.pathname.slice('/js/'.length));
        const inside = file && (file.startsWith(path.join(root, 'public') + path.sep) || file.startsWith(path.join(root, 'node_modules', 'openvibe-shared') + path.sep));
        if (inside && fs.existsSync(file) && fs.statSync(file).isFile()) {
            res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
            return res.end(fs.readFileSync(file));
        }
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    let browser;
    let cases = 0;
    try {
        browser = await playwright.chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        // [device, use Chrome's own touch emulation and the unmodified stylesheet]
        const runs = [['touch', false], ['hybrid', false], ['mouse', false], ['touch', true]];
        for (const theme of ['dark', 'light']) {
            for (const width of [390, 1280]) {
                for (const [device, real] of runs) {
                    const ctx = await browser.newContext({
                        viewport: { width, height: width === 390 ? 844 : 900 }, colorScheme: theme,
                        hasTouch: real, isMobile: real && width === 390,
                    });
                    const page = await ctx.newPage();
                    await page.addInitScript((th) => {
                        try { localStorage.setItem('ov_theme', JSON.stringify({ id: th === 'light' ? 'paper' : 'vibe' })); } catch { /* storage */ }
                    }, theme);
                    const port = new URL(origin).port;
                    await page.route(new RegExp(`^https?://(?!127\\.0\\.0\\.1:${port}/)`), (route) => route.fulfill({ status: 404, body: '' }));
                    if (real) {
                        await page.goto(`${origin}/vod/real`, { waitUntil: 'domcontentloaded' });
                        assert.deepStrictEqual(await page.evaluate(() => [matchMedia('(pointer: coarse)').matches, matchMedia('(any-pointer: coarse)').matches]),
                            [true, true], 'Chrome touch emulation is a touch-only device, as the model says');
                    }
                    for (const kind of ['vod', 'clip']) {
                        const label = `${kind} ${device}${real ? ' (Chrome touch emulation)' : ''} ${width}px ${theme}`;
                        await page.goto(`${origin}/${kind}/${real ? 'real' : device}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                        await page.waitForFunction((mode) => document.documentElement.getAttribute('data-theme-mode') === mode, theme, { timeout: 5000 });
                        await page.evaluate(() => { const d = document.querySelector('details.ovv-dl'); d.open = true; });
                        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
                        const formats = await page.evaluate(() => [...document.querySelectorAll('details.ovv-dl .ovv-dl-format')].map((a) => {
                            const b = a.getBoundingClientRect();
                            return { href: a.getAttribute('href'), width: Math.round(b.width * 10) / 10, height: Math.round(b.height * 10) / 10 };
                        }));
                        assert.ok(formats.length >= 6, `${label}: the menu lists its formats (${formats.length})`);
                        assert.strictEqual(formats.filter((f) => /\/download\/chapters\.(txt|vtt|json)$/.test(f.href)).length, 3, `${label}: the chapter downloads are measured`);
                        const shown = formats.filter((f) => f.width > 0 && f.height > 0);
                        assert.strictEqual(shown.length, formats.length, `${label}: every format is laid out`);
                        // A finger reaches the menu on a touch-only or hybrid device at any width, and in a phone-width window.
                        const touchable = device !== 'mouse' || width === 390;
                        const floor = touchable ? 44 : 24;
                        const small = shown.filter((f) => f.height < floor || f.width < floor);
                        assert.deepStrictEqual(small, [], `${label}: every format is at least ${floor}px`);
                        cases += 1;
                    }
                    await ctx.close();
                }
            }
        }
    } finally {
        if (browser) await browser.close();
        server.close();
        await t.close();
    }
    assert.strictEqual(cases, 32, 'two pages × four device runs × two widths × two themes');
    // process.stdout/stderr: test/helpers/boot captures console.* unless VERBOSE is set.
    process.stdout.write(`video-download-targets-chrome: ${cases} cases; download formats are 44px on touch-only and hybrid devices at 390 and 1280 px, dark and light\n`);
})().catch((e) => { process.stderr.write(`video-download-targets-chrome: FAIL ${e && e.stack || e}\n`); process.exit(1); });
