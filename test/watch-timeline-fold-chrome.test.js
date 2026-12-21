'use strict';
/**
 * #767 FIX round (12-20 review): at phone widths the sticky player must not cover the seek
 * panel's previews, and tabbing to the fold toggle / seek controls after scrolling must land
 * them visible below the pinned player — while the panel itself still scrolls away (not pinned).
 * Both watch routes (VOD, Clip — the fold markup differs only in the wrap around it), both fold
 * states, tall phone / short phone / desktop / landscape. Real Chrome, the real video.css +
 * ov-timeline.css cascade and the real fold toggle handler over fixture markup in the pages'
 * shape; the preview element is the one ov-timeline places (shown), so paint order is the real one.
 *
 *   node test/watch-timeline-fold-chrome.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const localChromeArgs = ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
async function gotoReady(p, url) {
    await p.goto(url, { quietMs: 50, maxMs: 8000, minMs: 50 });
    await h.eventually(async () => {
        assert.strictEqual(p.state.doc?.url, url, 'fixture document responded');
        assert.strictEqual(await p.evaluate(`document.readyState === 'complete'`), true, 'document complete');
    }, { timeout: 15000, every: 25 });
}

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') { console.error('watch-timeline-fold-chrome: OV_REQUIRE_BROWSER=1 but browser proof unavailable'); process.exit(1); }
    console.log('watch-timeline-fold-chrome: skipped (no Chrome)');
    process.exit(0);
}

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const fixture = (route) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>timeline fold fixture</title>
<link rel="stylesheet" href="/css/app.css">
<link rel="stylesheet" href="/css/video.css">
<link rel="stylesheet" href="/shared/ov-timeline.css">
<style>body{margin:0;background:#0a0f1c;color:#fff;font:14px system-ui}.ovv-page{padding:16px}.below{height:1400px}.ovv-navsim{height:64px}</style>
<div class="ovv-page"><!-- in-flow nav sim: the real page's sticky nav occupies flow height above the player, which is what makes the fold's scroll-margin satisfiable --><div class="ovv-navsim"></div><div class="ovv-watch ovv-watch--${route}">
<div class="ovv-col ovv-col--main"><div class="ovv-stage">
<div class="ovv-player-wrap"><video class="ovv-player" controls preload="metadata"></video></div>
<div class="ovv-timeline-fold is-folded"><button type="button" class="ovv-timeline-toggle" data-ovv-timeline-toggle aria-expanded="false" aria-label="Seek controls"><span class="ovv-timeline-toggle-t" aria-hidden="true">Seek</span></button><div class="ovv-timelinebar" data-ovv-timeline>
<div class="ovtl-times">0:00 / 1:00</div>
<div class="ovtl-trackwrap"><div class="ovtl-track"></div><div class="ovtl-preview is-show"><div class="ovtl-preview-t"><b>0:30</b><span>Preview chapter</span></div></div></div>
<div class="ovtl-controls"><button type="button">-10s</button><button type="button">+10s</button></div>
</div></div>
<div class="below"></div>
</div></div>
</div></div>
<script src="/js/video-timeline.js"></script>`;

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const serve = (type, body) => { res.writeHead(200, { 'Content-Type': type }); res.end(body); };
    if (url.pathname === '/css/video.css') return serve('text/css', read('public/css/video.css'));
    if (url.pathname === '/css/app.css') return serve('text/css', read('public/css/app.css'));
    if (url.pathname === '/shared/ov-timeline.css') return serve('text/css', read('node_modules/openvibe-shared/ov-timeline.css'));
    if (url.pathname === '/js/video-timeline.js') return serve('text/javascript', read('public/js/video-timeline.js'));
    if (url.pathname === '/clip') return serve('text/html', fixture('clip'));
    return serve('text/html', fixture('vod'));
});
const ev = (p, expr) => p.evaluate(expr);
const settle = (p, ms = 500) => ev(p, `new Promise((r) => setTimeout(r, ${ms}))`);

const GEOMETRY = `(() => {
    const pv = document.querySelector('.ovtl-preview'), pl = document.querySelector('.ovv-player-wrap');
    const pr = pv.getBoundingClientRect(), wr = pl.getBoundingClientRect();
    const overlap = !(pr.bottom <= wr.top || pr.top >= wr.bottom || pr.right <= wr.left || pr.left >= wr.right);
    // .ovtl-preview is pointer-events:none by design (scrub-through hover preview), so a raw
    // hit test skips it entirely. Paint order is the requirement — enable hit-testing just for
    // this measurement (then restore) so elementsFromPoint reports the stacking order.
    const prevPE = pv.style.pointerEvents; pv.style.pointerEvents = 'auto';
    const hit = overlap ? document.elementFromPoint(pr.left + pr.width / 2, pr.top + pr.height / 2) : null;
    const stack = overlap ? document.elementsFromPoint(pr.left + pr.width / 2, pr.top + pr.height / 2).slice(0, 6).map((el) => String(el.className || el.tagName).split(' ')[0]).join(',') : null;
    pv.style.pointerEvents = prevPE;
    return { overlap, hitPreview: !!hit && (hit === pv || pv.contains(hit)), previewTop: Math.round(pr.top), playerBottom: Math.round(wr.bottom),
        playerTop: Math.round(wr.top), sticky: getComputedStyle(pl).position === 'sticky',
        previewZ: getComputedStyle(pv).zIndex, wrapZ: getComputedStyle(pl).zIndex,
        hitWhat: hit ? String(hit.className || hit.tagName).slice(0, 60) : null,
        stack,
        chain: (() => { const out = []; let el = pv; while (el && out.length < 9) { const c = getComputedStyle(el);
            out.push(el.tagName.toLowerCase() + '.' + String(el.className).split(' ')[0] + '|pos:' + c.position + '|z:' + c.zIndex + '|tf:' + (c.transform !== 'none') + '|op:' + c.opacity + '|cont:' + c.contain + '|iso:' + c.isolation + '|disp:' + c.display);
            el = el.parentElement; } return out.join(' <- '); })() };
})()`;

async function focusVisible(p, selector, sticky) {
    await ev(p, `window.scrollTo(0, document.querySelector('.ovv-timeline-fold').getBoundingClientRect().top + window.scrollY - 4)`);
    await settle(p, 450);
    // Blur first: the toggle was clicked (and thus focused) earlier, and focusing an already-
    // focused element never scrolls — tabbing in from elsewhere is the case under test.
    await ev(p, `if (document.activeElement) document.activeElement.blur()`);
    await ev(p, `document.querySelector('${selector}').focus()`);
    // Focus scrolling may animate (smooth scroll-behavior): poll until the rect is stable.
    let g = null;
    for (let attempt = 0; attempt < 24; attempt++) {
        await settle(p, 150);
        const cur = await ev(p, `(() => { const t = document.querySelector('${selector}').getBoundingClientRect();
            const w = document.querySelector('.ovv-player-wrap').getBoundingClientRect();
            return { top: Math.round(t.top), bottom: Math.round(t.bottom), playerBottom: Math.round(w.bottom), playerTop: Math.round(w.top), marginTop: getComputedStyle(document.querySelector('${selector}')).scrollMarginTop, inView: t.bottom > 0 && t.top < innerHeight }; })()`);
        if (g && cur.top === g.top && cur.bottom === g.bottom) { g = cur; break; }
        g = cur;
    }
    assert.ok(g.inView, `${selector} is in the viewport after focus scroll: ${JSON.stringify(g)}`);
    if (sticky) assert.ok(g.top >= g.playerBottom - 1, `${selector} parks below the pinned player, not behind it: ${JSON.stringify(g)}`);
    return g;
}

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-fold-'));
    let browser = null;
    try {
        browser = await h.launch({ tmpDir: tmp, args: localChromeArgs });
        for (const route of ['vod', 'clip']) {
            for (const [name, width, height] of [['tall phone', 390, 844], ['short phone', 390, 600], ['desktop', 1280, 800], ['landscape', 844, 390]]) {
                const context = await browser.newContext();
                const p = await h.openPage(browser, context, { width, height });
                await gotoReady(p, `${base}/${route === 'clip' ? 'clip' : 'vod'}`);
                await settle(p, 400);
                const sticky = width <= 600 && height > 640;
                const folded = await ev(p, GEOMETRY);
                assert.ok(!folded.overlap || folded.hitPreview, `${route} ${name} folded: seek preview not covered by the player ${JSON.stringify(folded)}`);
                await ev(p, `document.querySelector('[data-ovv-timeline-toggle]').click()`);
                await settle(p, 400);
                assert.strictEqual(await ev(p, `document.querySelector('.ovv-timeline-fold').classList.contains('is-folded')`), false, `${route} ${name}: toggle expands`);
                const expanded = await ev(p, GEOMETRY);
                assert.ok(!expanded.overlap || expanded.hitPreview, `${route} ${name} expanded: seek preview not covered by the player ${JSON.stringify(expanded)}`);
                if (sticky) await focusVisible(p, '.ovv-timeline-toggle', true);
                if (sticky) await focusVisible(p, '.ovtl-controls button', true);
                else await focusVisible(p, '.ovv-timeline-toggle', false);
                // The panel is not pinned: scrolling away takes it off screen (player may stick, fold does not).
                await ev(p, `window.scrollTo(0, 900)`);
                await settle(p, 450);
                const away = await ev(p, `document.querySelector('.ovv-timeline-fold').getBoundingClientRect().bottom < 0`);
                assert.strictEqual(away, true, `${route} ${name}: the fold scrolls away with the page (not pinned)`);
                await p.close();
                await context.dispose();
                console.log(`ok ${route} ${name} (${width}x${height})`);
            }
        }
        console.log('watch-timeline-fold-chrome: previews visible and focused controls park below the pinned player; fold never pinned — passed');
    } finally {
        if (browser) await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
