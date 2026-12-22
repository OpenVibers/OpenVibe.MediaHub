'use strict';
/**
 * Polish V2 (owner): the player/scrubber panel under the player stays stuck on screen when
 * scrolling down on phones — it must scroll away. video.css pins `.ovv-player-wrap` sticky at
 * ≤600px (with a short-screen exception); this renders the real app.css + video.css cascade at
 * 390px and requires the wrap to leave the viewport on scroll at every phone height, while the
 * desktop layout (no pinning) is untouched.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

const ROOT = path.join(__dirname, '..');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') { console.error('watch-player-unpin-phone: OV_REQUIRE_BROWSER=1 but no Chrome — failing instead of skipping'); process.exit(1); }
    console.log('watch-player-unpin-phone: skipped (no Chrome)'); process.exit(0);
}

const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Watch player unpin</title>
<link rel="stylesheet" href="/css/app.css"><link rel="stylesheet" href="/css/video.css">
<div class="ovv-watch"><div class="ovv-stage">
<div class="ovv-player-wrap"><div style="aspect-ratio:16/9;background:#123"></div></div>
<aside class="ovv-companion ovv-companion--tabs"><div class="ovv-tabs" role="tablist"><button type="button" role="tab">Chat</button></div>
<section class="ovv-tp" role="tabpanel"><div class="ovv-tp-body">${'<p>line</p>'.repeat(80)}</div></section></aside>
</div></div><div style="height:1800px;background:#222"></div>`;

const server = http.createServer((req, res) => {
    if (req.url.startsWith('/css/video.css')) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(ROOT, 'public/css/video.css'))); }
    if (req.url.startsWith('/css/app.css')) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(ROOT, 'public/css/app.css'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
const settle = (ms = 500) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-player-unpin-'));
    const browser = await h.launch({ tmpDir });
    try {
        const url = `http://127.0.0.1:${server.address().port}/`;
        for (const height of [844, 640]) {
            const p = await h.openPage(browser, await browser.newContext(), { width: 390, height });
            await p.goto(url, { maxMs: 8000 });
            await settle(600);
            const before = await p.evaluate(`(() => { const w = document.querySelector('.ovv-player-wrap');
                return { pos: getComputedStyle(w).position, top: w.getBoundingClientRect().top }; })()`);
            assert.strictEqual(before.pos, 'relative', `390x${height}: player wrap is not pinned (position ${before.pos})`);
            await p.evaluate(`window.scrollTo(0, 900)`);
            await settle(500);
            const after = await p.evaluate(`(() => { const w = document.querySelector('.ovv-player-wrap');
                const r = w.getBoundingClientRect();
                return { bottom: r.bottom, scrollY: window.scrollY }; })()`);
            assert.ok(after.scrollY > 300, `page actually scrolled (${after.scrollY}px)`);
            assert.ok(after.bottom < 60, `player scrolled away above the viewport at 390x${height} (bottom ${after.bottom})`);
        }
        // Desktop: no pinning exists there either — the wrap simply sits in flow.
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
        await p.goto(url, { maxMs: 8000 });
        await settle(600);
        const desk = await p.evaluate(`getComputedStyle(document.querySelector('.ovv-player-wrap')).position`);
        assert.notStrictEqual(desk, 'sticky', `desktop wrap was never pinned (position ${desk})`);
        console.log('watch-player-unpin-phone: player scrolls away on phones (tall and short), desktop untouched: passed');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
