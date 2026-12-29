'use strict';
/**
 * Player preferences on the watch player (M25) in real headless Chrome, over a short local video
 * with a captions track: the stored volume/speed apply on mount, the track's cues render through
 * ov-captions, a native mute writes back to prefs, and captions-off hides the lines.
 *
 *   node test/video-prefs-chrome.test.js
 *   OV_PLAYER_PREFS_JS=/path/player-prefs.js OV_CAPTIONS_JS=/path/ov-captions.js node test/video-prefs-chrome.test.js
 *
 * Skips (exit 0) when Playwright, Chrome or the shared files are unavailable (pre-4.464.0 pin).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function findPlaywright() {
    for (const where of [process.env.PLAYWRIGHT_PATH, 'playwright', '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright']) {
        if (!where) continue;
        try { return require(where); } catch { /* next */ }
    }
    return null;
}
const playwright = findPlaywright();
const chrome = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const root = path.join(__dirname, '..');
function findShared(envName, pkg) {
    if (process.env[envName] && fs.existsSync(process.env[envName])) return process.env[envName];
    try {
        const p = require.resolve(pkg);
        if (fs.existsSync(p)) return p;
    } catch { /* the pin's exports map may not name the subpath */ }
    const onDisk = path.join(root, 'node_modules', pkg);
    return fs.existsSync(onDisk) ? onDisk : null;
}
const prefsJs = findShared('OV_PLAYER_PREFS_JS', 'openvibe-shared/player-prefs.js');
const captionsJs = findShared('OV_CAPTIONS_JS', 'openvibe-shared/ov-captions.js');
if (!playwright || !fs.existsSync(chrome) || !prefsJs || !captionsJs) {
    console.log(`video-prefs-chrome: skipped (${!playwright ? 'no Playwright' : !fs.existsSync(chrome) ? 'no Chrome' : 'no shared prefs/captions in the pin yet'})`);
    process.exit(0);
}

const fixture = (name) => fs.readFileSync(path.join(root, 'test', 'fixtures', name));
const page0 = `<!doctype html><meta charset="utf-8"><title>Prefs test</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;background:#111;color:#eee;font:14px system-ui}.ovv-player-wrap{position:relative;width:720px;background:#000;margin:20px;border-radius:14px}
.ovv-player-wrap>video{display:block;width:100%}</style>
<script>localStorage.setItem('ov_player_prefs', JSON.stringify({ v: { volume: 0.4, rate: 1.5 }, at: { volume: 1000, rate: 1000 } }));</script>
<div class="ovv-player-wrap"><video id="main" data-ov-player src="/main.webm" controls preload="metadata" playsinline muted><track kind="captions" src="/caps.vtt" srclang="en" label="English" default></video></div>
<link rel="stylesheet" href="/player.css">
<script src="/player-prefs.js"></script>
<script src="/ov-captions.js"></script>
<script src="/player.js"></script>
<script src="/ov-player-core.js"></script>
<script src="/video-prefs.js"></script>
<script src="/video-timeline.js"></script>`;

const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello from VTT.\n\n00:00:03.000 --> 00:00:05.000\nSecond line here.\n';
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/main.webm') {
        const data = fixture('vod-main.webm');
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (range) {
            const a = range[1] ? Number(range[1]) : 0;
            const b = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
            res.writeHead(206, { 'content-type': 'video/webm', 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${b}/${data.length}`, 'content-length': b - a + 1 });
            return res.end(data.subarray(a, b + 1));
        }
        res.writeHead(200, { 'content-type': 'video/webm', 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'content-length': data.length });
        return res.end(data);
    }
    if (p === '/caps.vtt') { res.writeHead(200, { 'content-type': 'text/vtt' }); return res.end(VTT); }
    // As on the watch page: the one shared player (OVPlayer.create in video-timeline.js) with Video's captions part.
    const local = { '/video-prefs.js': 'public/js/video-prefs.js', '/video-timeline.js': 'public/js/video-timeline.js' }[p];
    const shared = ['/player-prefs.js', '/ov-captions.js', '/ov-captions.css', '/player.js', '/player.css', '/ov-player-core.js'].includes(p) && path.join(path.dirname(prefsJs), p);
    if (local || shared) {
        res.writeHead(200, { 'content-type': p.endsWith('.css') ? 'text/css' : 'application/javascript' });
        return res.end(fs.readFileSync(local ? path.join(root, local) : shared));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page0);
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const browser = await playwright.chromium.launch({
        executablePath: chrome,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
    });
    try {
        const page = await browser.newPage({ viewport: { width: 900, height: 620 } });
        const errors = [];
        page.on('pageerror', (e) => errors.push(String(e)));
        await page.goto(base, { waitUntil: 'load' });
        await page.waitForFunction(() => document.getElementById('main').readyState >= 1, null, { timeout: 12000 });
        await wait(500);
        const applied = await page.evaluate(() => ({ volume: document.getElementById('main').volume, rate: document.getElementById('main').playbackRate }));
        assert.ok(Math.abs(applied.volume - 0.4) < 0.01, `the stored volume applies (${applied.volume})`);
        assert.ok(Math.abs(applied.rate - 1.5) < 0.01, `the stored speed applies (${applied.rate})`);

        // The captions track renders through ov-captions at its cue.
        await page.evaluate(() => { const v = document.getElementById('main'); v.currentTime = 1.5; });
        await page.waitForFunction(() => {
            const c = document.querySelector('.ovc-card.is-cur');
            return c && c.textContent.includes('Hello from VTT');
        }, null, { timeout: 10000 });
        assert.ok(true, 'the VTT cue renders through ov-captions');

        // A native mute writes back to prefs.
        await page.evaluate(() => { const v = document.getElementById('main'); v.muted = true; v.dispatchEvent(new Event('volumechange')); });
        await wait(700);
        const mute = await page.evaluate(() => window.OVPlayerPrefs.get('mute'));
        assert.strictEqual(mute, true, 'the native mute persisted to prefs');

        // Captions off hides the lines.
        await page.evaluate(() => window.OVPlayerPrefs.set('captions', false));
        await wait(400);
        const off = await page.evaluate(() => document.querySelector('.ovc-lines').classList.contains('is-off'));
        assert.ok(off, 'captions off hides the lines');

        // Quality (M25 review): the saved height caps the ladder whatever the manifest order — a
        // <secret:10> one keeps the 720 level, not level 0 (1080) — and a replacement HLS instance on the
        // same <video> (a PIP swap) picks the saved quality up again instead of the watcher having stopped.
        await page.evaluate(() => window.OVPlayerPrefs.set('quality', 720));
        await page.evaluate(() => { document.getElementById('main')._ovvHls = { levels: [{ height: 1080, bitrate: 4000 }, { height: 720, bitrate: 2000 }, { height: 360, bitrate: 800 }], currentLevel: -99, on() {} }; });
        await wait(900);
        let level = await page.evaluate(() => document.getElementById('main')._ovvHls.currentLevel);
        assert.strictEqual(level, 1, `a descending manifest picks the saved 720, not level 0 (${level})`);
        await page.evaluate(() => { document.getElementById('main')._ovvHls = { levels: [{ height: 360, bitrate: 800 }, { height: 1080, bitrate: 4000 }, { height: 720, bitrate: 2000 }], currentLevel: -99, on() {} }; });
        await wait(900);
        level = await page.evaluate(() => document.getElementById('main')._ovvHls.currentLevel);
        assert.strictEqual(level, 2, `a replacement instance re-applies the saved quality (${level})`);
        await page.evaluate(() => window.OVPlayerPrefs.set('quality', 240));
        await wait(300);
        level = await page.evaluate(() => document.getElementById('main')._ovvHls.currentLevel);
        assert.strictEqual(level, -1, `no level under the cap stays on auto, never forced to level 0 (${level})`);

        assert.deepStrictEqual(errors, [], `no page errors (${errors.join('; ')})`);
        console.log('video-prefs-chrome: volume/rate apply, VTT cues render, mute writes back, captions off, quality cap + replacement instance');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
