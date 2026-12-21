'use strict';
/**
 * #767 FIX round 2 (12-20 review): the fold geometry proven on the REAL interaction paths, over
 * the real video.css + ov-timeline.css cascade with the real ov-timeline.js bar built by the real
 * video-timeline.js into the page-shaped fold markup:
 *   - hover (mouse) / touch drag on the seek track SHOWS the preview (ov-timeline's own
 *     pointermove path — nothing pre-shown in the fixture), folded and expanded, and the preview
 *     paints above the player wherever the two overlap;
 *   - real Tab key presses from the player walk to the fold toggle then the seek controls, each
 *     stop landing visible and not covered by the player (no direct focus() calls);
 *   - the fold itself stays unpinned (scrolls away with the page);
 * across VOD and Clip, tall/short phone, desktop and landscape, in the vibe and paper themes
 * (applied by the real theme-loader from the seeded ov_theme). Runs in the ci chrome lane with
 * OV_REQUIRE_BROWSER=1; skipped (exit 0) without Chrome.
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
const fixture = (route, theme) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>timeline fold fixture</title>
<script>try { localStorage.setItem('ov_theme', JSON.stringify({ id: '${theme}' })); } catch (e) { /* no storage */ }</script>
<script src="/shared/theme-loader.js"></script>
<link rel="stylesheet" href="/css/app.css">
<link rel="stylesheet" href="/css/video.css">
<link rel="stylesheet" href="/shared/ov-timeline.css">
<style>body{margin:0;background:#0a0f1c;color:#fff;font:14px system-ui}.ovv-page{padding:16px}.below{height:1400px}.ovv-navsim{height:64px}</style>
<div class="ovv-page"><!-- in-flow nav sim: the real page's sticky nav occupies flow height above the player --><div class="ovv-navsim"></div><div class="ovv-watch ovv-watch--${route}">
<div class="ovv-col ovv-col--main"><div class="ovv-stage">
<div class="ovv-player-wrap"><video class="ovv-player" data-ov-player src="/media.webm" controls muted playsinline preload="metadata"></video></div>
<div class="ovv-timeline-fold is-folded"><button type="button" class="ovv-timeline-toggle" data-ovv-timeline-toggle aria-expanded="false" aria-label="Seek controls"><span class="ovv-timeline-toggle-t" aria-hidden="true">Seek</span></button><div class="ovv-timelinebar" data-ovv-timeline></div></div>
<div class="below"></div>
</div></div>
</div></div>
<script src="/shared/ov-timeline.js"></script>
<script src="/js/video-timeline.js"></script>`;

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const serve = (type, body) => { res.writeHead(200, { 'Content-Type': type }); res.end(body); };
    if (url.pathname === '/css/video.css') return serve('text/css', read('public/css/video.css'));
    if (url.pathname === '/css/app.css') return serve('text/css', read('public/css/app.css'));
    if (url.pathname === '/shared/ov-timeline.css') return serve('text/css', read('node_modules/openvibe-shared/ov-timeline.css'));
    if (url.pathname === '/shared/ov-timeline.js') return serve('text/javascript', read('node_modules/openvibe-shared/ov-timeline.js'));
    if (url.pathname === '/shared/theme-loader.js') return serve('text/javascript', read('node_modules/openvibe-shared/theme-loader.js'));
    if (url.pathname === '/js/video-timeline.js') return serve('text/javascript', read('public/js/video-timeline.js'));
    if (url.pathname === '/media.webm') return serve('video/webm', fs.readFileSync(path.join(root, 'test/fixtures/vod-main.webm')));
    const route = url.pathname === '/clip' ? 'clip' : 'vod';
    const theme = url.searchParams.get('theme') === 'paper' ? 'paper' : 'vibe';
    return serve('text/html', fixture(route, theme));
});
const ev = (p, expr) => p.evaluate(expr);
const settle = (p, ms = 500) => ev(p, `new Promise((r) => setTimeout(r, ${ms}))`);

// Real input over CDP (the harness page exposes raw send): hover, touch drag, click, Tab.
const mouseMove = (p, x, y) => p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
const mouseClick = async (p, x, y) => {
    await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
};
const touchDrag = async (p, x1, y1, x2, y2) => {
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y: y1, id: 1 }] });
    await p.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: (x1 + x2) / 2, y: y1, id: 1 }] });
    await p.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x2, y: y1, id: 1 }] });
    await settle(p, 350); // preview shows mid-drag; hold before releasing
};
const pressTab = async (p) => {
    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
};
const centerOf = async (p, selector) => ev(p, `(() => { const r = document.querySelector('${selector}').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), top: Math.round(r.top) }; })()`);

const GEOMETRY = `(() => {
    const pv = document.querySelector('.ovtl-preview'), pl = document.querySelector('.ovv-player-wrap');
    if (!pv || !pl) return { present: false };
    const pr = pv.getBoundingClientRect(), wr = pl.getBoundingClientRect();
    const overlap = !(pr.bottom <= wr.top || pr.top >= wr.bottom || pr.right <= wr.left || pr.left >= wr.right);
    // .ovtl-preview is pointer-events:none by design (scrub-through), so paint order is measured
    // with hit-testing temporarily enabled for this probe only (then restored).
    const prevPE = pv.style.pointerEvents; pv.style.pointerEvents = 'auto';
    const hit = overlap ? document.elementFromPoint(pr.left + pr.width / 2, pr.top + pr.height / 2) : null;
    const stack = overlap ? document.elementsFromPoint(pr.left + pr.width / 2, pr.top + pr.height / 2).slice(0, 6).map((el) => String(el.className || el.tagName).split(' ')[0]).join(',') : null;
    pv.style.pointerEvents = prevPE;
    return { present: true, overlap, hitPreview: !!hit && (hit === pv || pv.contains(hit)), previewTop: Math.round(pr.top), playerBottom: Math.round(wr.bottom),
        playerTop: Math.round(wr.top), sticky: getComputedStyle(pl).position === 'sticky',
        previewZ: getComputedStyle(pv).zIndex, wrapZ: getComputedStyle(pl).zIndex,
        hitWhat: hit ? String(hit.className || hit.tagName).slice(0, 60) : null, stack,
        previewShown: pv.classList.contains('is-show'), previewOpacity: getComputedStyle(pv).opacity };
})()`;

// Show the preview the way a user does: hover the track (mouse widths) or drag on it (touch
// widths). ov-timeline's own pointermove handler shows it; the fixture never pre-shows it.
async function showPreview(p, touch) {
    const c = await centerOf(p, '.ovtl-track');
    assert.ok(c.y > 0 && c.y < 2000, `track is laid out before hovering: ${JSON.stringify(c)}`);
    if (touch) await touchDrag(p, c.x - 60, c.y, c.x + 40, c.y);
    else await mouseMove(p, c.x, c.y);
    let shown = null;
    for (let attempt = 0; attempt < 24 && !shown; attempt++) {
        await settle(p, 150);
        shown = await ev(p, `document.querySelector('.ovtl-preview')?.classList.contains('is-show')`);
    }
    assert.ok(shown, 'hover/touch on the track shows the seek preview (ov-timeline is-show)');
    await settle(p, 300); // opacity transition
    const g = await ev(p, GEOMETRY);
    assert.equal(g.previewOpacity, '1', `preview fully visible after hover/touch: ${JSON.stringify(g)}`);
    assert.ok(!g.overlap || g.hitPreview, `seek preview not covered by the player: ${JSON.stringify(g)}`);
    return g;
}

// The focused stop must be on screen and on top: its center hits itself (or a descendant), never
// the player painted over it. Poll until the focus-scroll rect is stable before judging.
// isMatchSrc is a JS expression over `a` (document.activeElement) identifying the stop — the
// seek stop may be the slider or any controls button, whichever Tab actually landed on.
async function assertParked(p, label, isMatchSrc) {
    let g = null;
    for (let attempt = 0; attempt < 24; attempt++) {
        await settle(p, 150);
        const cur = await ev(p, `(() => { const t = document.activeElement;
            if (!t || !(${isMatchSrc})) return { focused: false };
            const r = t.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return { focused: true, top: Math.round(r.top), bottom: Math.round(r.bottom),
                inView: r.bottom > 0 && r.top < innerHeight,
                covered: !hit || (hit !== t && !t.contains(hit) && !hit.contains(t)),
                hitWhat: hit ? String(hit.className || hit.tagName).split(' ')[0] : null }; })()`);
        if (cur.focused && g && cur.top === g.top && cur.bottom === g.bottom) { g = cur; break; }
        g = cur;
    }
    assert.ok(g && g.focused, `${label} received Tab focus`);
    assert.ok(g.inView, `${label} is in the viewport after Tab: ${JSON.stringify(g)}`);
    assert.ok(!g.covered, `${label} is not covered by the player after Tab: ${JSON.stringify(g)}`);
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
                for (const theme of ['vibe', 'paper']) {
                    const context = await browser.newContext();
                    const p = await h.openPage(browser, context, { width, height });
                    const touch = width < 700;
                    await gotoReady(p, `${base}/${route}?theme=${theme}`);
                    await settle(p, 400);
                    // theme-loader paints (a seasonal theme may override the seeded id — frost in
                    // December), so assert it painted a theme with variables, not the exact id.
                    const paintedTheme = await ev(p, `document.documentElement.getAttribute('data-theme')`);
                    assert.ok(paintedTheme, `${route} ${name} ${theme}: theme-loader applied a theme`);
                    assert.ok(await ev(p, `getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim() !== ''`), `${route} ${name} ${theme}: theme variables painted`);
                    // The real bar builds from the video metadata (fold starts collapsed, as served).
                    let built = false;
                    for (let attempt = 0; attempt < 40 && !built; attempt++) {
                        built = await ev(p, `!!document.querySelector('.ovtl-track')`);
                        if (!built) await settle(p, 250);
                    }
                    assert.ok(built, `${route} ${name} ${theme}: ov-timeline built the seek bar from the real video`);
                    await showPreview(p, touch);
                    // Expand with a real click on the toggle, then preview again in the open fold.
                    const tc = await centerOf(p, '.ovv-timeline-toggle');
                    await mouseClick(p, tc.x, tc.y);
                    await settle(p, 400);
                    assert.strictEqual(await ev(p, `document.querySelector('.ovv-timeline-fold').classList.contains('is-folded')`), false, `${route} ${name}: toggle expands`);
                    await showPreview(p, touch);
                    // Real Tab path: click the player (focus lands in its controls), then Tab
                    // through to the fold toggle and on to a seek control — each stop parked
                    // visible and uncovered. (Folded-state Tab reaches only the toggle; the
                    // seek stops exist in the open fold exercised here.)
                    const vc = await centerOf(p, '.ovv-player-wrap video');
                    await mouseClick(p, vc.x, vc.y);
                    await settle(p, 300);
                    const stops = [];
                    for (let i = 0; i < 12; i++) {
                        await pressTab(p);
                        await settle(p, 250);
                        stops.push(await ev(p, `(() => { const a = document.activeElement;
                            return a ? String(a.className || a.tagName).split(' ')[0] + '|' + (a.getAttribute && (a.getAttribute('role') || a.getAttribute('aria-label') || '')) : ''; })()`));
                        if (stops.some((s) => s.startsWith('ovtl-controls')) || stops.some((s) => s.includes('slider'))) break;
                    }
                    assert.ok(stops.some((s) => s.startsWith('ovv-timeline-toggle')), `${route} ${name} ${theme}: Tab path reaches the fold toggle: ${stops.join(' > ')}`);
                    assert.ok(stops.some((s) => s.startsWith('ovtl-controls') || s.includes('slider')), `${route} ${name} ${theme}: Tab path reaches a seek control: ${stops.join(' > ')}`);
                    // Re-walk to each stop and judge its parking at that moment.
                    await ev(p, `document.activeElement.blur()`);
                    await mouseClick(p, vc.x, vc.y);
                    await settle(p, 300);
                    let onToggle = false;
                    for (let i = 0; i < 12 && !onToggle; i++) {
                        await pressTab(p);
                        await settle(p, 250);
                        onToggle = await ev(p, `document.activeElement?.classList?.contains('ovv-timeline-toggle')`);
                    }
                    assert.ok(onToggle, `${route} ${name} ${theme}: Tab lands on the fold toggle`);
                    await assertParked(p, 'fold toggle', `t.classList.contains('ovv-timeline-toggle')`);
                    const seekMatch = `t.closest('.ovtl-controls') !== null || t.getAttribute('role') === 'slider'`;
                    let onSeek = false;
                    for (let i = 0; i < 12 && !onSeek; i++) {
                        await pressTab(p);
                        await settle(p, 250);
                        onSeek = await ev(p, `(() => { const t = document.activeElement;
                            return !!t && (${seekMatch}); })()`);
                    }
                    assert.ok(onSeek, `${route} ${name} ${theme}: Tab lands on a seek control`);
                    await assertParked(p, 'seek control', seekMatch);
                    // The panel is not pinned: scrolling away takes it off screen.
                    await ev(p, `window.scrollTo(0, 900)`);
                    await settle(p, 450);
                    const away = await ev(p, `document.querySelector('.ovv-timeline-fold').getBoundingClientRect().bottom < 0`);
                    assert.strictEqual(away, true, `${route} ${name} ${theme}: the fold scrolls away with the page (not pinned)`);
                    await p.close();
                    await context.dispose();
                    console.log(`ok ${route} ${name} ${theme} (${width}x${height})`);
                }
            }
        }
        console.log('watch-timeline-fold-chrome: hover/touch previews paint above the player and Tab parks on seek controls across routes, viewports and themes; fold never pinned — passed');
    } finally {
        if (browser) await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
