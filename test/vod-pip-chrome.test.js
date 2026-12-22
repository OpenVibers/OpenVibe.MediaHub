'use strict';
/**
 * The VOD picture-in-picture in real headless Chrome, with two short local videos, mounted on a real watch-page
 * shell with the real app.css + video.css, OVFloat, OVFloatUI and the Paper/Vibe palettes at 390 and 1280 px:
 *   - the PIP follows seeks, pause, speed, drift and the end of its span;
 *   - the shared chrome names the PIP, its REPLAY chip, the 44 px Close, sound, Open and Swap controls;
 *   - Swap works with a pointer/touch and by keyboard (Enter on its named button), and both Open destinations work
 *     (the PIP's own page normally, the current recording page while swapped);
 *   - Close while swapped restores the host source, time, poster, captions, playback intent and resumes buffered play;
 *   - a dismissed camera stays dismissed across later spans while another camera remains available;
 *   - a span whose VOD is missing says so once, quietly, and draws no PIP;
 *   - a 9:16 camera over a 390 px phone's 16:9 player keeps a card wide enough for Open (a desktop keeps its shape);
 *   - with video.js's own loader on native HLS, closing a swapped camera restores a file-only host served from an
 *     origin without CORS headers (the camera's playlist fallback and CORS mode do not stay behind);
 *   - closing a swapped camera while the host is slower than the 4 s metadata wait still opens it at the mapped second.
 *
 *   node test/vod-pip-chrome.test.js
 *   PLAYWRIGHT_PATH=/path/to/playwright CHROME_BIN=/usr/bin/google-chrome node test/vod-pip-chrome.test.js
 *
 * Skips (exit 0) without Playwright/Chrome unless OV_REQUIRE_BROWSER=1 (the CI chrome lane sets it and installs
 * playwright-core).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

function findPlaywright() {
    for (const where of [process.env.PLAYWRIGHT_PATH, process.env.PLAYWRIGHT_MODULE, 'playwright', 'playwright-core', '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright']) {
        if (!where) continue;
        try { return require(where); } catch { /* next */ }
    }
    return null;
}
const playwright = findPlaywright();
const chrome = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !playwright || !fs.existsSync(chrome)) {
    const why = process.env.OV_SKIP_BROWSER === '1' ? 'OV_SKIP_BROWSER=1' : !playwright ? 'no Playwright/playwright-core driver' : `no Chrome at ${chrome}`;
    if (process.env.OV_REQUIRE_BROWSER === '1') {
        process.stderr.write(`vod-pip-chrome: FAIL (not skipped): ${why}\n`);
        process.exit(1);
    }
    console.log(`vod-pip-chrome: skipped (${why}; set PLAYWRIGHT_PATH / CHROME_BIN)`);
    process.exit(0);
}

const root = path.join(__dirname, '..');
const sharedRoot = path.dirname(require.resolve('openvibe-shared/files'));
const fixture = (name) => fs.readFileSync(path.join(root, 'test', 'fixtures', name));
const themeOf = (id) => ({ scheme: id === 'paper' ? 'light' : 'dark', vars: BUILTIN_THEMES.find((t) => t.id === id).variables });
const PIP = {
    vod_id: 801, file: '/pip.webm', hls: null, from: 1, to: 5, offset: 0.5,
    x: 0.66, y: 0.14, w: 0.3, muted: true, title: 'Robot camera', href: '/v/801',
};
const MISSING = { vod_id: 899, missing: true, file: null, hls: null, from: 4.5, to: 5.5, offset: 0, x: 0.1, y: 0.1, w: 0.2, muted: true, title: 'Gone camera', href: '/v/899' };
const REPEAT = [
    { ...PIP, from: 0.5, to: 3.0, offset: 0.1, title: 'Robot camera' },
    { vod_id: 802, file: '/pip.webm', hls: null, from: 3.2, to: 4.6, offset: 0.2, x: 0.2, y: 0.2, w: 0.3, muted: false, title: 'Second camera', href: '/v/802' },
    { ...PIP, from: 5.0, to: 5.9, offset: 0.8, title: 'Robot camera' },
];
const PORTRAIT = { ...PIP, vod_id: 804, file: '/pip-portrait.webm', title: 'Portrait camera', href: '/v/804' };
// A camera with a playlist: the test browser is told it plays HLS natively, and the "playlist" is the camera's WebM
// at another address, so video.js's native branch (CORS mode + fallback to the file) runs for real.
const HLS_CAMERA = { ...PIP, vod_id: 803, hls: '/pip.webm?playlist=1', title: 'HLS camera', href: '/v/803' };
const mapped = (main) => PIP.offset + (main - PIP.from);

// video.js's own source loader (attachSource with its seek/loadScript helpers), as the watch page runs it.
const videoJs = fs.readFileSync(path.join(root, 'public', 'js', 'video.js'), 'utf8');
const fnOf = (name) => {
    const m = new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n {4}\\}\\n`).exec(videoJs);
    assert.ok(m, name + '() is in video.js');
    return m[0];
};
const realLoader = `(function () { const can = HTMLMediaElement.prototype.canPlayType; HTMLMediaElement.prototype.canPlayType = function (t) { return /mpegurl/i.test(t) ? 'maybe' : can.call(this, t); }; })();
${fnOf('seek')}${fnOf('loadScript')}${fnOf('attachSource')}
window.attachCalls = 0;
attachSource(document.getElementById('main')).then(function () {
    window.api = VodPip.attach(document.getElementById('main'), { attachSource: function (v) { window.attachCalls += 1; return attachSource(v); } });
});`;
const stubLoader = `window.attachCalls = 0;
function attachSource(video) { window.attachCalls += 1; if (window.loaderHook) window.loaderHook(video); return Promise.resolve('file'); }
window.api = VodPip.attach(document.getElementById('main'), { attachSource: attachSource });`;
let crossBase = '';   // the same files from another origin, which sends no CORS headers (a file edge)

const pageHtml = (pips, o = {}) => `<!doctype html><html lang="en" data-theme-mode="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VOD PiP test</title>
<link rel="stylesheet" href="/css/app.css"><link rel="stylesheet" href="/css/video.css"><link rel="stylesheet" href="/ov-float.css"><link rel="stylesheet" href="/ov-float-ui.css">
<style>body{margin:0;background:var(--bg-primary,#111);color:var(--text-primary,#eee)}.ovv-player-wrap{width:100%;max-width:1100px;margin:0 auto}</style></head>
<body><div class="ovv-watch ovv-watch--vod"><div class="ovv-col ovv-col--main"><div class="ovv-stage"><div class="ovv-player-wrap"><video id="main" class="ovv-player" data-ov-player data-ovv-video poster="/poster.svg" playsinline preload="metadata" src="${o.mainSrc || '/main.webm'}"><track kind="captions" label="Transcript" src="/captions.vtt" default></video><script type="application/json" data-ovv-pips>${JSON.stringify(pips).replace(/</g, '\\u003c')}</script><div class="ovv-timelinebar"></div></div></div><div class="ovv-head"><h1>Host recording</h1></div></div></div>
<script src="/ov-float.js"></script><script src="/ov-float-ui.js"></script><script src="/vod-pip.js"></script>
<script>
${o.loader || stubLoader}
</script></body></html>`;

let watchHits = 0;
let destinationHits = 0;
// A slow host: while on, requests for the host recording's ?slow address wait until release() (a connection slower
// than 4 s; a fresh address, so Chrome's media cache cannot answer it from the floating view's copy).
let holdMain = false;
const held = [];
const release = () => { holdMain = false; held.splice(0).forEach((go) => go()); };
const VIDEOS = { '/main.webm': 'vod-main.webm', '/pip.webm': 'vod-pip.webm', '/pip-portrait.webm': 'vod-pip-portrait.webm' };
const handler = (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (holdMain && url.pathname === '/main.webm' && url.searchParams.has('slow')) { held.push(() => handler(req, res)); return; }
    if (VIDEOS[url.pathname]) {
        const data = fixture(VIDEOS[url.pathname]);
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (range) {
            const start = range[1] ? Number(range[1]) : 0;
            const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
            res.writeHead(206, {
                'content-type': 'video/webm', 'cache-control': 'no-store', 'accept-ranges': 'bytes',
                'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1,
            });
            res.end(data.subarray(start, end + 1));
            return;
        }
        res.writeHead(200, { 'content-type': 'video/webm', 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'content-length': data.length });
        res.end(data);
        return;
    }
    if (url.pathname === '/poster.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="#111"/></svg>');
    }
    if (url.pathname === '/captions.vtt') {
        res.writeHead(200, { 'content-type': 'text/vtt' });
        return res.end('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nHost transcript\n');
    }
    if (url.pathname === '/ov-float.js' || url.pathname === '/ov-float-ui.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(fs.readFileSync(path.join(sharedRoot, url.pathname.slice(1))));
        return;
    }
    if (url.pathname === '/ov-float.css' || url.pathname === '/ov-float-ui.css') {
        res.writeHead(200, { 'content-type': 'text/css' });
        res.end(fs.readFileSync(path.join(sharedRoot, url.pathname.slice(1))));
        return;
    }
    if (url.pathname === '/css/app.css' || url.pathname === '/css/video.css') {
        res.writeHead(200, { 'content-type': 'text/css' });
        res.end(fs.readFileSync(path.join(root, 'public', url.pathname.slice(1))));
        return;
    }
    if (url.pathname === '/vod-pip.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(fs.readFileSync(path.join(root, 'public', 'js', 'vod-pip.js')));
        return;
    }
    if (url.pathname === '/watch') {
        watchHits += 1;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        const which = url.searchParams.get('case');
        if (which === 'portrait') res.end(pageHtml([PORTRAIT]));
        else if (which === 'hls') res.end(pageHtml([HLS_CAMERA], { mainSrc: crossBase + '/main.webm', loader: realLoader }));
        else res.end(pageHtml(which === 'repeat' ? REPEAT : [PIP, MISSING]));
        return;
    }
    if (url.pathname.startsWith('/v/')) {
        destinationHits += 1;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>PIP source page</title><h1>PIP source page</h1>');
        return;
    }
    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    watchHits += 1;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(pageHtml([PIP, MISSING]));
};
const server = http.createServer(handler);
const crossServer = http.createServer(handler);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sample = (page) => page.evaluate(() => {
    const main = document.getElementById('main');
    const box = document.querySelector('.ovv-pip');
    const pip = box && box.querySelector('video');
    return {
        main: main.currentTime, mainPaused: main.paused, mainRate: main.playbackRate, mainSrc: main.getAttribute('src') || '',
        boxHidden: !box || box.hidden, pip: pip ? pip.currentTime : null, pipPaused: pip ? pip.paused : null,
        pipRate: pip ? pip.playbackRate : null, pipSrc: pip ? (pip.getAttribute('src') || '') : '',
        note: (document.querySelector('.ovv-pip-note') || {}).textContent || '',
    };
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    await new Promise((ok) => crossServer.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    crossBase = `http://127.0.0.1:${crossServer.address().port}`;
    const browser = await playwright.chromium.launch({
        executablePath: chrome,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
    });
    const errors = [];
    const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch { /* navigating */ } await wait(50); } return false; };
    try {
        const browserPage = async (width, height, opts = {}) => {
            const ctx = await browser.newContext({ viewport: { width, height }, ...opts });
            const page = await ctx.newPage();
            page.on('pageerror', (e) => errors.push(String(e)));
            page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
            return { ctx, page };
        };
        const applyTheme = async (page, theme) => {
            const t = themeOf(theme);
            await page.evaluate(({ vars, mode }) => {
                for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(k, v);
                document.documentElement.setAttribute('data-theme-mode', mode);
            }, t);
            const current = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim());
            assert.equal(current.toLowerCase(), t.vars['--bg-primary'].toLowerCase(), `${theme}: palette applied`);
        };
        const gotoWatch = async (page, theme, query = '?v=42') => {
            await page.goto(base + '/watch' + query, { waitUntil: 'load' });
            await applyTheme(page, theme);
            await page.waitForFunction(() => document.getElementById('main').readyState >= 1);
        };
        const waitBox = (page) => page.waitForFunction(() => {
            return [...document.querySelectorAll('.ovv-pip')].some((box) => {
                const v = box.querySelector('video');
                return !box.hidden && v && v.readyState >= 2;
            });
        }, null, { timeout: 12000 });
        const playAt = async (page, t) => {
            await page.evaluate((at) => { const m = document.getElementById('main'); m.pause(); m.muted = true; m.currentTime = at; }, t);
            await wait(160);
            await page.evaluate(() => document.getElementById('main').play());
        };
        const pressControl = async (page, selector) => {
            await page.locator(selector).first().focus();
            await page.keyboard.press('Enter');
        };
        const reveal = async (page) => {
            const pt = await page.evaluate(() => { const box = [...document.querySelectorAll('.ovv-pip')].find((b) => !b.hidden && b.getClientRects().length); const r = box.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
            await page.mouse.move(pt.x, pt.y);
            await page.waitForFunction(() => { const box = [...document.querySelectorAll('.ovv-pip')].find((b) => !b.hidden && b.getClientRects().length); return !!box && getComputedStyle(box.querySelector('.ovfu')).opacity === '1'; }, null, { timeout: 4000 });
            await wait(450);
        };

        // ── the core sync/playback scenario on a desktop-sized page, with the real watch CSS and shared chrome ──
        {
            const { ctx, page } = await browserPage(900, 620);
            await gotoWatch(page, 'vibe', '?v=42');
            await playAt(page, 2);
            await waitBox(page);
            await wait(600);
            let s = await sample(page);
            assert.ok(!s.boxHidden, 'the PIP shows inside its span');
            assert.ok(Math.abs(s.pip - mapped(s.main)) < 0.35, `at the mapped second (main ${s.main.toFixed(2)}, PIP ${s.pip.toFixed(2)}, want ${mapped(s.main).toFixed(2)})`);
            assert.ok(s.pipRate >= 0.95 && s.pipRate <= 1.05, `at the main's speed (${s.pipRate})`);

            // The mounted chrome is the shared one: REPLAY chip, title, and 44 px Close / sound / Open / named Swap.
            await page.evaluate(() => document.getElementById('main').pause());
            await page.waitForFunction(() => !!document.querySelector('.ovv-pip .ovfu .ovfu-chip'), null, { timeout: 4000 });
            const chrome = await page.evaluate(() => {
                const box = document.querySelector('.ovv-pip');
                const btns = [...box.querySelectorAll('.ovfu-btn')].map((b) => { const r = b.getBoundingClientRect(); return [b.dataset.ovfu || b.className, b.getAttribute('aria-label'), Math.round(r.width), Math.round(r.height)]; });
                return {
                    title: box.querySelector('.ovfu-title').textContent, chip: box.querySelector('.ovfu-chip').textContent,
                    state: box.querySelector('.ovfu-chip').dataset.state, btns, boxLabel: box.getAttribute('aria-label'),
                    compact: box.querySelector('.ovfu').dataset.size || '',
                };
            });
            assert.equal(chrome.title, 'Robot camera', 'the chrome names the PiP');
            assert.equal(chrome.chip, 'REPLAY', 'a recorded PiP never says LIVE');
            assert.equal(chrome.state, 'replay');
            assert.ok(chrome.btns.every(([key, label, w, h]) => w === 44 && h === 44 && label), 'the shared controls are named 44 px targets: ' + JSON.stringify(chrome.btns));
            assert.deepEqual(chrome.btns.map((b) => b[1]).slice(0, 3), ['Close', 'Turn the sound on', 'Open the full page'], 'the shared chrome order');
            assert.ok(chrome.btns.some((b) => b[1] === 'Swap with the main video'), 'a named swap control');
            assert.match(chrome.boxLabel, /swap/i, 'the group also names its swap action');
            // Show the controls with a move over the box, then toggle the sound through the shared button.
            const firstRect = await page.evaluate(() => { const r = document.querySelector('.ovv-pip').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
            await page.mouse.move(firstRect.x, firstRect.y);
            await page.waitForFunction(() => getComputedStyle(document.querySelector('.ovv-pip .ovfu')).opacity === '1', null, { timeout: 4000 });
            await wait(450);
            await page.evaluate(() => { document.getElementById('main').muted = false; });
            await page.click('.ovv-pip [data-ovfu="sound"]');
            await page.waitForFunction(() => document.querySelector('.ovv-pip video').muted === false && document.querySelector('.ovv-pip [data-ovfu="sound"]').getAttribute('aria-label') === 'Mute', null, { timeout: 4000 });

            // A seek on the main seeks the PIP.
            for (const at of [3.5, 2.25, 4.2]) {
                await page.evaluate((t) => { document.getElementById('main').currentTime = t; }, at);
                await wait(450);
                s = await sample(page);
                assert.ok(!s.boxHidden, `the PIP is still shown after seeking to ${at}`);
                assert.ok(Math.abs(s.pip - mapped(s.main)) < 0.35, `a seek to ${at} moves the PIP (main ${s.main.toFixed(2)}, PIP ${s.pip.toFixed(2)}, want ${mapped(s.main).toFixed(2)})`);
            }
            await page.evaluate(() => document.getElementById('main').pause());
            await wait(350);
            s = await sample(page);
            assert.ok(s.pipPaused, 'pausing the main pauses the PIP');
            const frozen = s.pip;
            await wait(400);
            s = await sample(page);
            assert.equal(s.pip, frozen, 'and it stays put');
            await page.evaluate(() => { const m = document.getElementById('main'); m.playbackRate = 1.4; return m.play(); });
            await wait(700);
            s = await sample(page);
            assert.ok(s.pipRate >= 1.4 * 0.95 - 0.01 && s.pipRate <= 1.4 * 1.05 + 0.01, `the PIP plays at the main's 1.4× (${s.pipRate})`);
            await page.evaluate(() => { const m = document.getElementById('main'); m.currentTime = 1.2; m.playbackRate = 1.4; return m.play(); });
            await wait(220);
            await page.evaluate(() => { const v = document.querySelector('.ovv-pip video'); v.currentTime = Math.max(0, v.currentTime - 0.7); });
            await wait(120);
            const drift = await page.evaluate(() => { window.api.sync(false); window.api.sync(false); const m = document.getElementById('main'), v = document.querySelector('.ovv-pip video'); return { main: m.currentTime, pip: v.currentTime, rate: v.playbackRate, mainPaused: m.paused, pipPaused: v.paused }; });
            const nudged = await sample(page);
            assert.ok(nudged.pipRate > 1.4, `behind the main it speeds up (${nudged.pipRate}) ${JSON.stringify(drift)}`);

            // The end of the span hides it; the missing PIP's span says which one is gone, once.
            await page.evaluate(() => document.getElementById('main').pause());
            await wait(300);
            await page.evaluate(() => { document.getElementById('main').currentTime = 5.4; });
            await wait(400);
            s = await sample(page);
            assert.ok(s.boxHidden, 'outside [from, to) the PIP hides');
            assert.ok(s.pipPaused, 'and stops playing');
            await page.evaluate(() => { document.getElementById('main').currentTime = 4.7; });
            await wait(400);
            s = await sample(page);
            assert.match(s.note, /Gone camera/, 'a span whose VOD is missing says which one');
            assert.ok(!s.boxHidden, 'the other PIP still shows');

            // Back inside; a tap on the box swaps it, a second tap swaps back.
            await page.evaluate(() => { const m = document.getElementById('main'); m.currentTime = 2.2; return m.play(); });
            await wait(500);
            const rect = await page.evaluate(() => { const r = document.querySelector('.ovv-pip').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
            await page.mouse.click(rect.x, rect.y);
            await page.waitForFunction(() => (document.getElementById('main').getAttribute('src') || '').endsWith('/pip.webm')
                && document.querySelector('.ovv-pip').classList.contains('is-swapped'), null, { timeout: 8000 });
            s = await sample(page);
            assert.equal(s.mainSrc, '/pip.webm', 'the main view plays the PIP recording after a tap');
            assert.match(s.pipSrc, /main\.webm$/, 'and the floating view plays the main recording');
            assert.ok(!s.boxHidden, 'the swapped view stays visible');
            const rect2 = await page.evaluate(() => { const r = document.querySelector('.ovv-pip').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
            await page.mouse.click(rect2.x, rect2.y);
            await page.waitForFunction(() => (document.getElementById('main').getAttribute('src') || '').endsWith('/main.webm')
                && !document.querySelector('.ovv-pip').classList.contains('is-swapped'), null, { timeout: 8000 });
            s = await sample(page);
            assert.equal(s.mainSrc, '/main.webm', 'the second tap brings the main recording back');
            assert.match(s.pipSrc, /pip\.webm$/, 'and the PIP returns to the box');
            // Close (shared chrome) dismisses the PiP until the page is reloaded.
            await page.evaluate(() => { const m = document.getElementById('main'); m.pause(); m.currentTime = 2.4; });
            await wait(350);
            await waitBox(page);
            const boxAt = await page.evaluate(() => { const r = document.querySelector('.ovv-pip').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
            await page.mouse.move(boxAt.x, boxAt.y);
            await page.waitForFunction(() => getComputedStyle(document.querySelector('.ovv-pip .ovfu')).opacity === '1', null, { timeout: 4000 });
            await wait(450);
            await page.click('.ovv-pip [data-ovfu="close"]');
            await page.waitForFunction(() => document.querySelector('.ovv-pip').hidden && document.querySelector('.ovv-pip video').paused, null, { timeout: 4000 });
            await ctx.close();
        }

        // ── a 9:16 camera on a 390 px phone keeps Open: the card stays wide enough for the compact chrome (the
        //    camera is letterboxed in it); a desktop keeps the camera's own shape ──────────────────────────────
        for (const width of [390, 1280]) {
            const { ctx, page } = await browserPage(width, width <= 390 ? 844 : 900, { hasTouch: width <= 390 });
            try {
                await gotoWatch(page, 'paper', '?v=42&case=portrait');
                await playAt(page, 1.5);
                await waitBox(page);
                await page.evaluate(() => document.getElementById('main').pause());
                await page.waitForFunction(() => { const v = document.querySelector('.ovv-pip video'); return v.videoWidth === 90 && v.videoHeight === 160 && document.getElementById('main').paused; }, null, { timeout: 4000 });
                const f = await page.evaluate(() => {
                    const box = document.querySelector('.ovv-pip');
                    const r = box.getBoundingClientRect();
                    const fr = document.getElementById('main').parentNode.getBoundingClientRect();
                    const open = box.querySelector('[data-ovfu="open"]');
                    const o = open.getBoundingClientRect();
                    return {
                        frame: { w: Math.round(fr.width), h: Math.round(fr.height) }, box: { w: r.width, h: r.height, top: r.top - fr.top, bottom: r.bottom - fr.top },
                        open: { visible: !!o.width && getComputedStyle(open).display !== 'none' && !open.classList.contains('is-dropped'), w: Math.round(o.width), inBox: o.left >= r.left - 1 && o.right <= r.right + 1 && o.top >= r.top - 1 && o.bottom <= r.bottom + 1 },
                        fit: getComputedStyle(box.querySelector('video')).objectFit, overflow: Math.max(document.documentElement.scrollWidth - innerWidth, 0),
                    };
                });
                const key = `portrait ${width}: ` + JSON.stringify(f);
                assert.equal(f.fit, 'contain', key + ' the camera is shown whole');
                assert.equal(f.overflow, 0, key);
                if (width <= 390) {
                    assert.ok(f.box.w >= 247.5, 'a portrait camera keeps a card wide enough for the compact chrome on a phone: ' + key);
                    assert.ok(f.box.top >= -1 && f.box.bottom <= f.frame.h + 1, 'and the card stays inside the player: ' + key);
                    assert.ok(f.open.visible && f.open.w === 44 && f.open.inBox, 'Open (the camera\u2019s source link) stays on a phone: ' + key);
                } else {
                    assert.ok(Math.abs(f.box.w / f.box.h - 9 / 16) < 0.03, 'a desktop card keeps the camera\u2019s own 9:16 shape: ' + key);
                }
            } finally {
                await ctx.close();
            }
        }

        // ── native HLS with video.js's own loader: closing a swapped camera brings back a file-only host whose edge
        //    sends no CORS headers (the camera's CORS mode and its fallback to the camera file do not stay behind) ──
        {
            const { ctx, page } = await browserPage(900, 620);
            try {
                const hostSrc = crossBase + '/main.webm';
                await gotoWatch(page, 'vibe', '?v=42&case=hls');
                await page.waitForFunction(() => !!window.api, null, { timeout: 4000 });
                await playAt(page, 1.5);
                await waitBox(page);
                assert.equal(await page.evaluate(() => document.querySelector('.ovv-pip video').getAttribute('src')), '/pip.webm?playlist=1', 'the camera plays its playlist (native HLS branch)');
                await pressControl(page, '.ovv-pip-swap');
                await page.waitForFunction(() => (document.getElementById('main').getAttribute('src') || '').endsWith('/pip.webm?playlist=1') && document.querySelector('.ovv-pip').classList.contains('is-swapped'), null, { timeout: 8000 });
                await page.waitForFunction((src) => { const v = document.querySelector('.ovv-pip video'); return v.getAttribute('src') !== '/pip.webm?playlist=1' && (v.readyState >= 1 || !!v.error || v.getAttribute('src') !== src); }, hostSrc, { timeout: 8000 });
                const boxed = await page.evaluate(() => { const v = document.querySelector('.ovv-pip video'); return { src: v.getAttribute('src'), crossorigin: v.getAttribute('crossorigin'), error: v.error && v.error.code, ready: v.readyState }; });
                assert.deepEqual({ src: boxed.src, crossorigin: boxed.crossorigin, error: boxed.error }, { src: hostSrc, crossorigin: null, error: null }, 'swapped: the floating view plays the file-only host without CORS mode ' + JSON.stringify(boxed));
                await pressControl(page, '.ovv-pip [data-ovfu="close"]');
                await page.waitForFunction(() => document.querySelector('.ovv-pip').hidden && window.api.items[0].open.href === '/v/803', null, { timeout: 8000 });
                await page.waitForFunction(() => { const m = document.getElementById('main'); return m.readyState >= 1 || !!m.error; }, null, { timeout: 8000 });
                const restored = await page.evaluate(() => { const m = document.getElementById('main'); return { src: m.getAttribute('src'), crossorigin: m.getAttribute('crossorigin'), error: m.error && m.error.code, ready: m.readyState >= 1 }; });
                assert.deepEqual(restored, { src: hostSrc, crossorigin: null, error: null, ready: true }, 'closing the swapped HLS camera restores the file-only host, never the dismissed camera');
                assert.equal(await page.evaluate(() => [...document.querySelectorAll('.ovv-pip')].every((b) => b.hidden)), true, 'and the camera stays dismissed');
            } finally {
                await ctx.close();
            }
        }

        // ── a host slower than the 4 s metadata wait: closing the swapped camera still opens it at the mapped second ──
        {
            const { ctx, page } = await browserPage(900, 620);
            try {
                await gotoWatch(page, 'vibe', '?v=42');
                await playAt(page, 3.4);
                await waitBox(page);
                await pressControl(page, '.ovv-pip-swap');
                await page.waitForFunction(() => (document.getElementById('main').getAttribute('src') || '').endsWith('/pip.webm') && document.querySelector('.ovv-pip').classList.contains('is-swapped') && document.getElementById('main').readyState >= 1, null, { timeout: 8000 });
                await page.evaluate(() => document.getElementById('main').pause());
                await page.waitForFunction(() => document.getElementById('main').paused, null, { timeout: 4000 });
                const cameraAt = await page.evaluate(() => document.getElementById('main').currentTime);
                const hostAt = cameraAt - PIP.offset + PIP.from;
                assert.ok(hostAt > 2, 'swapped well into the recording (' + hostAt + ')');
                holdMain = true;
                // The host's loader goes to the slow address, and the 4 s metadata wait passes at once (the slow
                // connection outlasts it).
                await page.evaluate(() => { window.loaderHook = (v) => { if (v.id === 'main' && v.getAttribute('src') === '/main.webm') v.setAttribute('src', '/main.webm?slow=1'); }; const real = window.setTimeout; window.__realTimeout = real; window.setTimeout = function (fn, ms, ...args) { return real(fn, ms === 4000 ? 30 : ms, ...args); }; });
                await pressControl(page, '.ovv-pip [data-ovfu="close"]');
                await page.waitForFunction(() => document.querySelector('.ovv-pip').hidden && window.api.items[0].open.href === '/v/801', null, { timeout: 8000 });
                await page.evaluate(() => { window.setTimeout = window.__realTimeout; });
                const waiting = await page.evaluate(() => { const m = document.getElementById('main'); return { src: m.getAttribute('src'), ready: m.readyState }; });
                assert.deepEqual(waiting, { src: '/main.webm?slow=1', ready: 0 }, 'the restore gave up waiting while the host was still loading');
                assert.ok(held.length > 0, 'the host request is the one being held');
                release();
                const landed = await until(() => page.evaluate((want) => { const m = document.getElementById('main'); return m.readyState >= 1 && Math.abs(m.currentTime - want) < 0.3; }, hostAt), 8000);
                const at = await page.evaluate(() => ({ t: document.getElementById('main').currentTime, paused: document.getElementById('main').paused }));
                assert.ok(landed, `the late host opens at the mapped second (${at.t} vs ${hostAt}), not at zero`);
                assert.equal(at.paused, true, 'and keeps the paused intent');
            } finally {
                release();
                await ctx.close();
            }
        }

        // ── mounted matrix: 390/1280 x Paper/Vibe, both Open destinations, swap, close while swapped/buffering,
        //    pauses and repeated spans ──────────────────────────────────────────────────────────────────────
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            const key = `${width} ${theme}`;
            const { ctx, page } = await browserPage(width, width <= 390 ? 844 : 900, { hasTouch: width <= 390 });
            try {
                // 1) mounted layout + named keyboard swap + both Open destinations (normal page navigates to /v/801)
                await gotoWatch(page, theme, '?v=42');
                await playAt(page, 1.4);
                await waitBox(page);
                await page.evaluate(() => { const m = document.getElementById('main'); m.pause(); m.currentTime = 2.4; });
                await wait(300);
                await waitBox(page);
                const facts = await page.evaluate(() => {
                    const box = document.querySelector('.ovv-pip');
                    const r = box.getBoundingClientRect();
                    const chrome = box.querySelector('.ovfu');
                    const btn = (sel) => { const b = box.querySelector(sel); if (!b) return null; const br = b.getBoundingClientRect(); return { label: b.getAttribute('aria-label'), w: Math.round(br.width), h: Math.round(br.height), visible: !!br.width && getComputedStyle(b).display !== 'none' && !b.classList.contains('is-dropped'), inBox: br.left >= r.left - 1 && br.right <= r.right + 1 && br.top >= r.top - 1 && br.bottom <= r.bottom + 1 }; };
                    return {
                        width: innerWidth, box: { left: r.left, right: r.right, width: r.width }, compact: chrome.dataset.size || '',
                        controls: { close: btn('[data-ovfu="close"]'), sound: btn('[data-ovfu="sound"]'), open: btn('[data-ovfu="open"]'), swap: btn('.ovv-pip-swap') },
                        overflow: Math.max(document.documentElement.scrollWidth - innerWidth, 0),
                        openHref: window.api.items[0].open.href, title: box.querySelector('.ovfu-title').textContent, chip: box.querySelector('.ovfu-chip').textContent,
                    };
                });
                assert.equal(facts.width, width, key + ': mounted viewport');
                assert.equal(facts.title, 'Robot camera', key + ': title');
                assert.equal(facts.chip, 'REPLAY', key + ': REPLAY chip');
                assert.equal(facts.overflow, 0, key + ': no sideways overflow while the PiP is mounted');
                assert.ok(facts.box.left >= -1 && facts.box.right <= width + 1, key + ': PiP within the viewport: ' + JSON.stringify(facts.box));
                for (const [name, c] of Object.entries(facts.controls)) {
                    assert.ok(c && c.visible && c.w === 44 && c.h === 44 && c.inBox, key + ': ' + name + ' is a visible named 44 px control inside the PiP: ' + JSON.stringify(c) + ' compact=' + facts.compact);
                }
                assert.equal(facts.controls.swap.label, 'Swap with the main video', key + ': swap label');
                assert.equal(facts.openHref, '/v/801', key + ': Open normally points to the PiP’s page');
                // Named keyboard swap forward and back.
                await page.locator('.ovv-pip-swap').focus();
                await page.keyboard.press('Enter');
                await page.waitForFunction(() => (document.getElementById('main').getAttribute('src') || '').endsWith('/pip.webm') && document.querySelector('.ovv-pip').classList.contains('is-swapped'), null, { timeout: 8000 });
                let info = await page.evaluate(() => ({ label: document.querySelector('.ovv-pip-swap').getAttribute('aria-label'), href: window.api.items[0].open.href, title: document.querySelector('.ovv-pip .ovfu-title').textContent }));
                assert.equal(info.label, 'Swap back with the main video', key + ': swapped label');
                assert.equal(info.href, '/watch?v=42', key + ': swapped Open points to the current recording page');
                assert.equal(info.title, 'Host recording', key + ': swapped title');
                await page.locator('.ovv-pip-swap').focus();
                await page.keyboard.press('Enter');
                await page.waitForFunction(() => (document.getElementById('main').getAttribute('src') || '').endsWith('/main.webm') && !document.querySelector('.ovv-pip').classList.contains('is-swapped'), null, { timeout: 8000 });
                info = await page.evaluate(() => ({ label: document.querySelector('.ovv-pip-swap').getAttribute('aria-label'), href: window.api.items[0].open.href }));
                assert.deepEqual(info, { label: 'Swap with the main video', href: '/v/801' }, key + ': swap back restores label and Open destination');
                // Normal Open click really goes to /v/801.
                await reveal(page);
                const destBefore = destinationHits;
                await page.click('.ovv-pip [data-ovfu="open"]');
                assert.ok(await until(() => destinationHits > destBefore && new URL(page.url()).pathname === '/v/801', 8000), key + ': Open navigates to the PiP source page');
                assert.equal(new URL(page.url()).pathname, '/v/801', key + ': normal Open destination path');
                // 2) Swapped Open destination: clicking Open while swapped reloads the current recording address.
                await gotoWatch(page, theme, '?v=42');
                await playAt(page, 1.4);
                await waitBox(page);
                await page.evaluate(() => { const m = document.getElementById('main'); m.pause(); m.currentTime = 2.4; });
                await wait(300);
                await waitBox(page);
                await reveal(page);
                if (width <= 390) await page.locator('.ovv-pip-swap').tap(); else await page.locator('.ovv-pip-swap').click();
                await page.waitForFunction(() => (document.getElementById('main').getAttribute('src') || '').endsWith('/pip.webm') && document.querySelector('.ovv-pip').classList.contains('is-swapped'), null, { timeout: 8000 });
                await reveal(page);
                const hitsBefore = watchHits;
                await page.evaluate(() => { window.__swapMarker = 'alive'; });
                await page.click('.ovv-pip [data-ovfu="open"]');
                assert.ok(await until(() => watchHits > hitsBefore, 8000), key + ': swapped Open navigates to the current recording address');
                await page.waitForLoadState('load');
                assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, '/watch?v=42', key + ': swapped Open destination');
                assert.equal(await page.evaluate(() => typeof window.__swapMarker), 'undefined', key + ': swapped Open reloaded the recording page');
                // 3) Close while swapped restores host source, time, poster, captions and playing intent.
                await gotoWatch(page, theme, '?v=42');
                await playAt(page, 1.5);
                await waitBox(page);
                await pressControl(page, '.ovv-pip-swap');
                await page.waitForFunction(() => (document.getElementById('main').getAttribute('src') || '').endsWith('/pip.webm') && document.querySelector('.ovv-pip').classList.contains('is-swapped'), null, { timeout: 8000 });
                await wait(200);
                assert.equal(await page.evaluate(() => document.getElementById('main').paused), false, key + ': swapped main is playing');
                const cameraAt = await page.evaluate(() => document.getElementById('main').currentTime);
                const hostAt = cameraAt - PIP.offset + PIP.from;
                await pressControl(page, '.ovv-pip [data-ovfu="close"]');
                await page.waitForFunction(() => (document.getElementById('main').getAttribute('src') || '').endsWith('/main.webm') && document.querySelector('.ovv-pip').hidden, null, { timeout: 8000 });
                await page.waitForFunction(() => document.getElementById('main').readyState >= 1, null, { timeout: 4000 });
                let restored = await page.evaluate(() => {
                    const m = document.getElementById('main');
                    return { src: m.getAttribute('src'), t: m.currentTime, paused: m.paused, poster: m.getAttribute('poster'),
                        tracks: [...m.querySelectorAll('track')].map((tr) => ({ kind: tr.kind, src: tr.getAttribute('src') })) };
                });
                assert.match(restored.src, /\/main\.webm$/, key + ': host source restored');
                assert.ok(Math.abs(restored.t - hostAt) < 1.5, key + `: host time restored (${restored.t} vs ${hostAt})`);
                assert.equal(restored.poster, '/poster.svg', key + ': host poster restored');
                assert.deepEqual(restored.tracks, [{ kind: 'captions', src: '/captions.vtt' }], key + ': host captions restored');
                await page.waitForFunction(() => !document.getElementById('main').paused, null, { timeout: 4000 }).catch(() => {});
                restored = await page.evaluate(() => ({ paused: document.getElementById('main').paused }));
                assert.equal(restored.paused, false, key + ': close while swapped restores playing intent');
                // 4) Close while paused while swapped restores paused intent (with no host source/track loss).
                await gotoWatch(page, theme, '?v=42');
                await playAt(page, 1.5);
                await waitBox(page);
                await pressControl(page, '.ovv-pip-swap');
                await page.waitForFunction(() => (document.getElementById('main').getAttribute('src') || '').endsWith('/pip.webm') && document.querySelector('.ovv-pip').classList.contains('is-swapped'), null, { timeout: 8000 });
                await page.evaluate(() => document.getElementById('main').pause());
                await wait(250);
                assert.equal(await page.evaluate(() => document.getElementById('main').paused), true, key + ': paused while swapped');
                await pressControl(page, '.ovv-pip [data-ovfu="close"]');
                await page.waitForFunction(() => (document.getElementById('main').getAttribute('src') || '').endsWith('/main.webm') && document.querySelector('.ovv-pip').hidden, null, { timeout: 8000 });
                assert.equal(await page.evaluate(() => document.getElementById('main').paused), true, key + ': close while swapped and paused restores paused intent');
                // 5) Close during buffering resumes playback.
                await gotoWatch(page, theme, '?v=42');
                await playAt(page, 1.1);
                await waitBox(page);
                await page.evaluate(() => {
                    const real = window.setTimeout;
                    window.setTimeout = function (fn, ms, ...args) { return real(fn, ms <= 500 ? 20 : ms, ...args); };
                    document.querySelector('.ovv-pip video').dispatchEvent(new Event('waiting'));
                    window.setTimeout = real;
                });
                assert.ok(await until(() => page.evaluate(() => document.getElementById('main').paused), 2500), key + ': waiting PIP holds the main paused');
                await pressControl(page, '.ovv-pip [data-ovfu="close"]');
                await page.waitForFunction(() => document.querySelector('.ovv-pip').hidden, null, { timeout: 4000 });
                assert.ok(await until(() => page.evaluate(() => !document.getElementById('main').paused), 5000), key + ': closing a buffering PIP resumes the main');
                const t0 = await page.evaluate(() => document.getElementById('main').currentTime);
                await wait(300);
                const t1 = await page.evaluate(() => document.getElementById('main').currentTime);
                assert.ok(t1 > t0, key + ': resumed main keeps playing');
                // 6) Repeated spans: dismissing one camera keeps the other camera available and does not return in a later span.
                await gotoWatch(page, theme, '?v=42&case=repeat');
                await playAt(page, 1.3);
                await waitBox(page);
                assert.equal(await page.evaluate(() => [...document.querySelectorAll('.ovv-pip')].find((b) => !b.hidden).querySelector('.ovfu-title').textContent), 'Robot camera', key + ': first span camera');
                await pressControl(page, '.ovv-pip:not([hidden]) [data-ovfu="close"]');
                await page.waitForFunction(() => [...document.querySelectorAll('.ovv-pip')].every((b) => b.hidden), null, { timeout: 4000 });
                await page.evaluate(() => { const m = document.getElementById('main'); m.pause(); m.currentTime = 3.8; });
                await wait(300);
                await waitBox(page);
                const cameraFacts = await page.evaluate(() => ({ main: document.getElementById('main').currentTime, boxes: [...document.querySelectorAll('.ovv-pip')].map((b) => ({ hidden: b.hidden, title: b.querySelector('.ovfu-title').textContent, src: b.querySelector('video').getAttribute('src') })) }));
                assert.equal(cameraFacts.boxes.find((b) => !b.hidden).title, 'Second camera', key + ': another camera stays available ' + JSON.stringify(cameraFacts));
                await page.evaluate(() => { const m = document.getElementById('main'); m.pause(); m.currentTime = 5.3; });
                await wait(400);
                assert.equal(await page.evaluate(() => [...document.querySelectorAll('.ovv-pip')].every((b) => b.hidden)), true, key + ': a dismissed camera does not return in a later span');
            } finally {
                await ctx.close();
            }
        }
        assert.deepEqual(errors, [], 'no page errors');
        console.log('vod-pip-chrome: mounted 390/1280 Paper/Vibe PiP chrome, named swap, both Open destinations, close while swapped/buffering, seek and repeated spans passed');
    } finally {
        await browser.close();
        await new Promise((r) => server.close(r));
        await new Promise((r) => crossServer.close(r));
    }
})().catch((err) => { console.error(err); release(); crossServer.close(); server.close(() => process.exit(1)); });
