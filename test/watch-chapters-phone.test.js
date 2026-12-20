'use strict';
/**
 * Follow-up to #762 (the dot, 12-20): long chapter lists still clip on narrow phones on main.
 * The chapters list flows in the page at ≤1000px/coarse (overflow visible), but the tabs
 * companion kept `max-height: min(560px, 70svh)` + `overflow: hidden`, cutting every chapter
 * below the cap with no way to scroll to it. This renders the real app.css + video.css cascade
 * at 390px: the last of 60 chapters must be inside the companion box, reachable by page scroll,
 * and tappable. At 1280px the capped desktop scroller is unchanged.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

const ROOT = path.join(__dirname, '..');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') { console.error('watch-chapters-phone: OV_REQUIRE_BROWSER=1 but no Chrome — failing instead of skipping'); process.exit(1); }
    console.log('watch-chapters-phone: skipped (no Chrome)'); process.exit(0);
}

const chapters = Array.from({ length: 60 }, (_, i) =>
    `<li><a href="?t=${i * 10}"><span class="ovv-time">0:${String(i).padStart(2, '0')}</span><span class="ovv-chapter-title">Chapter ${i + 1}</span></a></li>`).join('');
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Watch chapters phone</title>
<link rel="stylesheet" href="/css/app.css"><link rel="stylesheet" href="/css/video.css">
<div class="ovv-watch"><div class="ovv-companion ovv-companion--tabs">
<div class="ovv-tabs" role="tablist"><button type="button" role="tab" aria-selected="true">Chapters</button></div>
<section class="ovv-tp" role="tabpanel"><ol class="ovv-tp-body ovv-chapter-list">${chapters}</ol></section>
</div></div>`;

const server = http.createServer((req, res) => {
    if (req.url.startsWith('/css/video.css')) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(ROOT, 'public/css/video.css'))); }
    if (req.url.startsWith('/css/app.css')) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(ROOT, 'public/css/app.css'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
const settle = (p, ms = 500) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chapters-phone-'));
    const browser = await h.launch({ tmpDir });
    try {
        const url = `http://127.0.0.1:${server.address().port}/`;

        // Phone: no clipping — every chapter is in the page flow and the last one is tappable.
        let p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(url, { maxMs: 8000 });
        await settle(p, 600);
        const phone = await p.evaluate(`(() => {
            const comp = document.querySelector('.ovv-companion');
            const links = document.querySelectorAll('.ovv-chapter-list a');
            const last = links[links.length - 1];
            const cr = comp.getBoundingClientRect(), lr = last.getBoundingClientRect();
            return { inside: lr.bottom <= cr.bottom + 1, compH: cr.height, lastBottom: lr.bottom,
                pageScrollH: document.documentElement.scrollHeight, innerH: innerHeight,
                listOverflow: getComputedStyle(document.querySelector('.ovv-chapter-list')).overflowY }; })()`);
        assert.strictEqual(phone.inside, true, `last chapter inside the companion box, not clipped (compH ${phone.compH}, lastBottom ${phone.lastBottom})`);
        assert.ok(phone.pageScrollH > phone.innerH, 'the page scrolls to the long list');
        assert.strictEqual(await p.evaluate(`(() => { const last = document.querySelectorAll('.ovv-chapter-list a');
            const l = last[last.length - 1]; const r = l.getBoundingClientRect();
            window.scrollTo(0, window.scrollY + r.top - 100); return true; })()`), true);
        await settle(p, 400);
        const hit = await p.evaluate(`(() => { const links = document.querySelectorAll('.ovv-chapter-list a'); const last = links[links.length - 1];
            const r = last.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return !!(hit && hit.closest && hit.closest('.ovv-chapter-list a') === last); })()`);
        assert.strictEqual(hit, true, 'a tap on the last chapter lands on its link');

        // Desktop: the capped panel with its own scroller is unchanged.
        p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
        await p.goto(url, { maxMs: 8000 });
        await settle(p, 600);
        const desk = await p.evaluate(`(() => { const el = document.querySelector('.ovv-chapter-list');
            const comp = document.querySelector('.ovv-companion'); const cr = comp.getBoundingClientRect();
            return { compH: cr.height, scrollable: el.scrollHeight > el.clientHeight, ov: getComputedStyle(el).overflowY }; })()`);
        assert.ok(desk.compH <= 680 && desk.scrollable, `desktop panel stays capped with an inner scroller (${JSON.stringify(desk)})`);

        console.log('watch-chapters-phone: 60 chapters unclipped and tappable at 390px, desktop cap unchanged at 1280px: passed');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
