'use strict';
/**
 * R1220-0803-1 (chat-overhaul §4 adoption): the watch companion lists (chat replay, transcript —
 * .ovv-tp-body in server/video/watch-ui.js's companion) adopt the shared overlays: video.js marks
 * them data-ov-scroll="overlay end" and scans them into OpenVibeScroll, so each long list gets the
 * floating thumb (native bar gone, native scrolling untouched) and a Jump-to-the-end button, and
 * reports ovscroll:end at the bottom. The scan call is guarded: on a page where ov-scroll.js has
 * not loaded yet (the kit loader is Shared #918, in flight) the attributes are set and the lists
 * keep their native bars with no error.
 * Real Chrome, the real pinned ov-scroll.js/css and the real public/js/video.js over companion
 * markup in the server's shape.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
// This repo has no chrome-ready helper (that is OpenVibe.Live's); the same loopback-fixture args and
// a minimal ready-wait, inlined.
const localChromeArgs = ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
async function gotoReady(p, url) {
    await p.goto(url, { quietMs: 50, maxMs: 8000, minMs: 50 });
    await h.eventually(async () => {
        assert.strictEqual(p.state.doc?.url, url, 'fixture document responded');
        assert.strictEqual(await p.evaluate(`document.readyState === 'complete'`), true, 'document complete');
    }, { timeout: 15000, every: 25 });
}

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') { console.error('watch-companion-scroll: OV_REQUIRE_BROWSER=1 but browser proof unavailable — failing instead of skipping'); process.exit(1); }
    console.log('watch-companion-scroll: skipped (no Chrome)'); process.exit(0);
}

const root = path.join(__dirname, '..');
const videoJs = fs.readFileSync(path.join(root, 'public/js/video.js'), 'utf8');
const scrollJs = fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/ov-scroll.js'), 'utf8');
const scrollCss = fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/ov-scroll.css'), 'utf8');

const rows = (n, label) => Array.from({ length: n }, (_, i) => `<div class="ovv-chat-row">${label} ${i + 1}</div>`).join('');
const lineRows = (n) => Array.from({ length: n }, (_, i) =>
    `<div class="ovv-line-row"><button type="button" class="ovv-line"><span class="ovv-time">0:${String(i).padStart(2, '0')}</span><span>${i === 0 ? 'unique needle ' : ''}transcript line ${i + 1}</span></button><button type="button" class="ovv-line-clip" aria-label="Clip">Clip</button></div>`).join('');
const chapters = (n) => Array.from({ length: n }, (_, i) => `<li><a href="?t=${i * 10}"><span class="ovv-time">0:${String(i).padStart(2, '0')}</span><span class="ovv-chapter-title">Chapter ${i + 1}</span></a></li>`).join('');
// The companion in watch-ui.js's shape. tp-body padding/overflow mirror video.css (0 14px 12px,
// chapters capped on desktop, visible on ≤1000px); app.css loads for real so the padding
// compensation rule rides the production cascade.
const page = (withScroll) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Watch companion scroll</title>
<link rel="stylesheet" href="/css/app.css">
<style>body{margin:0;background:#0a0f1c;color:#fff;font:14px system-ui}
.ovv-companion{width:340px;border:1px solid #333}
.ovv-tp-body{height:200px;overflow-y:auto;padding:0 14px 12px}
.ovv-chapter-list{list-style:none;margin:0;padding:0 8px 10px;max-height:520px}
@media (max-width:1000px){.ovv-chapter-list{max-height:none;overflow:visible}}
.ovv-chat-row{padding:6px 0;border-bottom:1px solid #222}
.ovv-line-row{display:flex;align-items:start;gap:6px}
.ovv-line-row[hidden]{display:none}
.ovv-line{flex:1 1 auto;min-width:0;height:44px}
.ovv-line-clip{flex:none;width:44px;height:44px}</style>
<div class="ovv-watch"><div class="ovv-companion ovv-companion--tabs" data-ovv-tabs>
<div class="ovv-tabs" role="tablist" hidden data-ovv-tablist>
<button type="button" role="tab" id="ovv-tab-chat" aria-selected="true" tabindex="0" data-ovv-tab="chat">Chat</button>
<button type="button" role="tab" id="ovv-tab-chapters" aria-selected="false" tabindex="-1" data-ovv-tab="chapters">Chapters</button>
<button type="button" role="tab" id="ovv-tab-transcript" aria-selected="false" tabindex="-1" data-ovv-tab="transcript">Transcript</button>
</div>
<section class="ovv-tp" data-ovv-tp="chat" role="tabpanel"><div class="ovv-tp-body ovv-chat-body">${rows(60, 'msg')}</div></section>
<section class="ovv-tp" data-ovv-tp="chapters" role="tabpanel" hidden><ol class="ovv-tp-body ovv-chapter-list">${chapters(30)}</ol></section>
<section class="ovv-tp" data-ovv-tp="transcript" role="tabpanel" hidden>
<label class="ovv-tp-search" hidden data-ovv-search-wrap><input type="search" placeholder="Search the transcript" aria-label="Search the transcript" data-ovv-search></label>
<div class="ovv-tp-body ovv-transcript-body" data-ovv-transcript>${lineRows(30)}<p class="ovv-tp-empty" hidden data-ovv-search-empty>No line has that.</p></div></section>
</div></div>
${withScroll ? '<script src="/shared/ov-scroll.js"></script>' : ''}
<script>${videoJs}</script>
<script>window.__ends = 0; document.querySelector('.ovv-chat-body').addEventListener('ovscroll:end', () => { window.__ends++; });</script>`;

const appCss = fs.readFileSync(path.join(root, 'public/css/app.css'), 'utf8');
const server = http.createServer((req, res) => {
    if (req.url.startsWith('/css/app.css')) { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end(appCss); return; }
    if (req.url.startsWith('/shared/ov-scroll.js')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(scrollJs); return; }
    if (req.url.startsWith('/shared/ov-scroll.css')) { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end(scrollCss); return; }
    if (req.url.startsWith('/plain')) { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page(false)); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page(true));
});
const ev = (p, expr) => p.evaluate(expr);
const settle = (p, ms = 800) => ev(p, `new Promise((r) => setTimeout(r, ${ms}))`);

async function flowOn(p, width) {
    await settle(p, 900);
    const s = await ev(p, `(() => { const el = document.querySelector('.ovv-chat-body');
        return { attr: el.getAttribute('data-ov-scroll'), thumb: !!el.querySelector('.ovs-thumb'),
            endBtn: !!el.querySelector('.ovs-end'), sh: el.scrollHeight, ch: el.clientHeight, st: el.scrollTop }; })()`);
    assert.strictEqual(s.attr, 'overlay end', 'the companion list is marked for the shared overlay + end button');
    assert.ok(s.thumb, 'the floating thumb is attached');
    assert.ok(s.endBtn, 'the Jump-to-the-end button is attached (list starts away from its end)');
    assert.ok(s.sh > s.ch, `the fixture list really overflows (${s.sh} > ${s.ch})`);
    // Jump to the end: one press lands at the bottom and the end event fires.
    await ev(p, `document.querySelector('.ovv-chat-body .ovs-end').click()`);
    await h.eventually(async () => {
        const st = await ev(p, `(() => { const el = document.querySelector('.ovv-chat-body'); return el.scrollTop; })()`);
        assert.ok(st >= s.sh - s.ch - 2, `jump reached the bottom (scrollTop ${st})`);
    }, { timeout: 6000, every: 50 });
    await h.eventually(async () => assert.ok(await ev(p, `window.__ends`) >= 1, 'ovscroll:end fired'), { timeout: 6000, every: 50 });
    // Native scrolling is untouched: the element itself still scrolls by assignment.
    await ev(p, `document.querySelector('.ovv-chat-body').scrollTop = 0`);
    assert.strictEqual(await ev(p, `document.querySelector('.ovv-chat-body').scrollTop`), 0, 'native scrollTop works');

    // Round 2: the overlay rail must not steal the transcript rows' Clip buttons (rect + hit test),
    // the Jump button must leave the tab order when hidden and follow filtering, and chapters on a
    // phone (their list is not the scroller there) get no Jump at all.
    await ev(p, `document.querySelector('[data-ovv-tab="transcript"]').click()`);
    await settle(p, 400);
    const clip = await ev(p, `(() => { const b = document.querySelector('.ovv-line-clip'); const t = document.querySelector('.ovv-transcript-body .ovs-track');
        const br = b.getBoundingClientRect(), tr = t ? t.getBoundingClientRect() : null;
        const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
        return { clipRight: br.right, trackLeft: tr ? tr.left : null, hitClip: !!(hit && (hit === b || b.contains(hit))),
            away: document.querySelector('.ovv-transcript-body').classList.contains('ovs-away'),
            jumpTab: document.querySelector('.ovv-transcript-body .ovs-end')?.tabIndex ?? null }; })()`);
    assert.ok(clip.trackLeft == null || clip.clipRight <= clip.trackLeft + 1, `Clip clear of the rail (clip right ${clip.clipRight}, track left ${clip.trackLeft})`);
    assert.strictEqual(clip.hitClip, true, 'a tap at the Clip centre lands on Clip');
    assert.strictEqual(clip.away, true, 'transcript starts away from its end');
    assert.strictEqual(clip.jumpTab, 0, 'the visible Jump is the tab stop');
    await ev(p, `(() => { const el = document.querySelector('.ovv-transcript-body'); el.scrollTop = el.scrollHeight; })()`);
    await settle(p, 400);
    assert.strictEqual(await ev(p, `document.querySelector('.ovv-transcript-body .ovs-end').tabIndex`), -1, 'hidden Jump leaves the tab order at the end');
    await ev(p, `(() => { const el = document.querySelector('.ovv-transcript-body'); el.scrollTop = 0;
        const inp = document.querySelector('[data-ovv-search]'); inp.value = 'unique needle'; inp.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await settle(p, 400);
    const filtered = await ev(p, `(() => { const el = document.querySelector('.ovv-transcript-body');
        return { away: el.classList.contains('ovs-away'), tab: el.querySelector('.ovs-end')?.tabIndex ?? null, sh: el.scrollHeight, ch: el.clientHeight, vis: document.querySelectorAll('.ovv-line-row:not([hidden])').length, wrapH: document.querySelector('[data-ovv-search-wrap]').hidden, q: document.querySelector('[data-ovv-search]').value }; })()`);
    assert.strictEqual(filtered.away, false, `filtered-to-fit list drops the away state (${JSON.stringify(filtered)})`);
    assert.strictEqual(filtered.tab, -1, 'and Jump leaves the tab order');
    await ev(p, `(() => { const inp = document.querySelector('[data-ovv-search]'); inp.value = ''; inp.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await settle(p, 400);
    assert.strictEqual(await ev(p, `document.querySelector('.ovv-transcript-body').classList.contains('ovs-away')`), true, 'clearing the filter brings Jump back');
    await ev(p, `document.querySelector('[data-ovv-tab="chapters"]').click()`);
    await settle(p, 400);
    const chap = await ev(p, `(() => { const el = document.querySelector('.ovv-chapter-list');
        return { attr: el.getAttribute('data-ov-scroll'), end: !!el.querySelector('.ovs-end'), ov: getComputedStyle(el).overflowY }; })()`);
    if (width <= 1000) assert.strictEqual(chap.end, false, `phone chapters get no Jump (their list is not the scroller, overflow ${chap.ov})`);
    else assert.strictEqual(chap.end, true, 'desktop chapters keep their Jump');

    // Round on 9144b3af: resizing across the breakpoint re-evaluates chapters live (1280→390 drops
    // the overlay, 390→1280 regains it), and keyboard activation parks focus on the scroller when
    // the Jump hides under it.
    if (width === 1280) {
        const list = "document.querySelector('.ovv-chapter-list')";
        const link = `${list}.querySelector('a')`;
        const jump = `${list}.querySelector('.ovs-end')`;
        await ev(p, `${link}.focus({ preventScroll: true })`);
        await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
        await h.eventually(async () => {
            const phone = await ev(p, `(() => { const el = ${list};
                return { end: !!el.querySelector('.ovs-end'), attr: el.getAttribute('data-ov-scroll'), handle: !!window.OpenVibeScroll.handleOf(el) }; })()`);
            assert.deepStrictEqual(phone, { end: false, attr: null, handle: false }, 'resizing to 390 drops the chapter overlay');
        });
        assert.strictEqual(await ev(p, `document.activeElement === ${link}`), true, 'resizing to 390 keeps the focused chapter link');
        await p.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
        await h.eventually(async () => assert.ok(await ev(p, `!!${jump}`), 'resizing back to 1280 regains the chapter Jump'));
        assert.strictEqual(await ev(p, `document.activeElement === ${link}`), true, 'resizing back keeps the focused chapter link');

        // Changing pointer type at the same width is the same enhancement boundary.
        const pointer = async (coarse) => {
            await p.send('Emulation.setTouchEmulationEnabled', { enabled: coarse, maxTouchPoints: 1 });
            await h.eventually(async () => {
                assert.strictEqual(await ev(p, "matchMedia('(pointer: coarse)').matches"), coarse);
                assert.strictEqual(await ev(p, `!!${jump}`), !coarse);
            });
        };
        await pointer(true);
        assert.strictEqual(await ev(p, `document.activeElement === ${link}`), true, 'coarse pointer keeps a surviving chapter link focused');
        await pointer(false);
        assert.strictEqual(await ev(p, `document.activeElement === ${link}`), true, 'fine pointer keeps the focused chapter link');
        await ev(p, `${jump}.focus({ preventScroll: true })`);
        assert.strictEqual(await ev(p, `document.activeElement === ${jump}`), true, 'chapter Jump starts focused');
        await pointer(true);
        assert.strictEqual(await ev(p, `document.activeElement === ${list}`), true, 'only the removed Jump hands focus to the chapter list');
        await pointer(false);
        await ev(p, `document.querySelector('[data-ovv-tab="transcript"]').click()`);
        await settle(p, 400);
        await ev(p, `(() => { const j = document.querySelector('.ovv-transcript-body .ovs-end'); j.focus(); j.click(); })()`);
        await settle(p, 1400);
        const foc = await ev(p, `(() => { const ae = document.activeElement; const body = document.querySelector('.ovv-transcript-body');
            return { onBody: ae === body, onJump: !!(ae && ae.classList && ae.classList.contains('ovs-end')) }; })()`);
        assert.strictEqual(foc.onJump, false, 'focus left the Jump it hid');
        assert.strictEqual(foc.onBody, true, `focus parked on the scroller (${JSON.stringify(foc)})`);
    }
}

async function flowOff(p) {
    await settle(p, 900);
    const s = await ev(p, `(() => { const el = document.querySelector('.ovv-chat-body');
        return { attr: el.getAttribute('data-ov-scroll'), thumb: !!el.querySelector('.ovs-thumb') }; })()`);
    assert.strictEqual(s.attr, 'overlay end', 'marked even before ov-scroll.js loads');
    assert.strictEqual(s.thumb, false, 'no thumb without the shared script (native bars stay)');
}

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-watch-scroll-'));
    let browser = null;
    try {
        browser = await h.launch({ tmpDir: tmp, args: localChromeArgs });
        for (const width of [1280, 390]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 800 });
            await gotoReady(p, base + '/', { timeout: 20000 });
            await flowOn(p, width);
            await p.close();
            const p2 = await h.openPage(browser, context, { width, height: 800 });
            await gotoReady(p2, base + '/plain', { timeout: 20000 });
            await flowOff(p2);
            await p2.close();
            await context.dispose();
            console.log(`ok ${width}px`);
        }
        console.log('watch-companion-scroll: companion lists marked overlay+end, shared thumb and jump-to-end work, end event fires, native scroll intact; guarded when ov-scroll is absent: passed at 1280 and 390');
    } finally {
        if (browser) await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
