'use strict';
// The watch page's pinned player on a phone (Codex's UI note #111, 12-08): at 320x480 the player took half the screen
// and the chapters slid under it as the page scrolled. Real Chrome, the real video.css: a short phone lets the player
// scroll away (not sticky) and the chapters are never under it; a tall phone keeps the pinned player. Skipped without
// Chrome.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    // The CI chrome lane sets OV_REQUIRE_BROWSER=1: there a missing Chrome is a failure, never a pass.
    if (process.env.OV_REQUIRE_BROWSER === '1') { console.log('watch-player-short-phone-chrome: FAIL (required Chrome missing)'); process.exit(1); }
    console.log('watch-player-short-phone-chrome: skipped (no Chrome)'); process.exit(0);
}

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
const chapters = Array.from({ length: 30 }, (_, i) => `<li>${i}:00 A chapter about part ${i}</li>`).join('');
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title>
<style>${css}</style><style>:root{--ovnav-real-h:52px;--ovnav-appbar-h:58px}body{margin:0}.ovv-player-wrap{aspect-ratio:16/9;background:#000}</style></head>
<body><div class="ovv-page"><div class="ovv-watch"><div class="ovv-stage"><div class="ovv-player-wrap" id="player"></div></div>
<div class="ovv-head"><h1>A video</h1></div><div class="ovv-companion--tabs" id="tabs"><ol>${chapters}</ol></div></div></div></body></html>`;

(async () => {
    const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-player-'));
    const browser = await h.launch({ tmpDir });
    const url = `http://127.0.0.1:${server.address().port}/`;
    try {
        const short = await h.openPage(browser, await browser.newContext(), { width: 320, height: 480 });
        await short.goto(url, { maxMs: 6000 });
        assert.strictEqual(await short.evaluate("getComputedStyle(document.getElementById('player')).position"), 'relative', '320x480: the player scrolls away');
        await short.evaluate('window.scrollTo(0, 400)');
        const overlap = await short.evaluate("(() => { const p = document.getElementById('player').getBoundingClientRect(); const t = document.getElementById('tabs').getBoundingClientRect(); return p.bottom > t.top && p.top < t.bottom && p.bottom > 0; })()");
        assert.strictEqual(overlap, false, '320x480: the chapters are never under the player');
        const tall = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await tall.goto(url, { maxMs: 6000 });
        assert.strictEqual(await tall.evaluate("getComputedStyle(document.getElementById('player')).position"), 'sticky', '390x844: the player stays pinned');
        console.log('watch-player-short-phone-chrome: a short phone lets the player scroll away; a tall phone keeps it pinned');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
