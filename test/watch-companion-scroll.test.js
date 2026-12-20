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

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('watch-companion-scroll: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const videoJs = fs.readFileSync(path.join(root, 'public/js/video.js'), 'utf8');
const scrollJs = fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/ov-scroll.js'), 'utf8');
const scrollCss = fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/ov-scroll.css'), 'utf8');

const rows = (n, label) => Array.from({ length: n }, (_, i) => `<div class="ovv-chat-row">${label} ${i + 1}</div>`).join('');
const page = (withScroll) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Watch companion scroll</title>
<style>body{margin:0;background:#0a0f1c;color:#fff;font:14px system-ui}
.ovv-companion{width:340px;border:1px solid #333}
.ovv-tp-body{height:200px;overflow-y:auto;padding:0 14px}
.ovv-chat-row{padding:6px 0;border-bottom:1px solid #222}</style>
<div class="ovv-watch"><div class="ovv-companion" data-ovv-tabs>
<div class="ovv-tabs" data-ovv-tablist role="tablist">
<button type="button" role="tab" data-ovv-tab="chat" aria-selected="true">Chat</button>
<button type="button" role="tab" data-ovv-tab="transcript" aria-selected="false" tabindex="-1">Transcript</button>
</div>
<section class="ovv-tp" data-ovv-tp="chat" role="tabpanel"><div class="ovv-tp-body ovv-chat-body">${rows(60, 'msg')}</div></section>
<section class="ovv-tp" data-ovv-tp="transcript" role="tabpanel" hidden><div class="ovv-tp-body ovv-transcript-body">${rows(60, 'line')}</div></section>
</div></div>
${withScroll ? '<script src="/shared/ov-scroll.js"></script>' : ''}
<script>${videoJs}</script>
<script>window.__ends = 0; document.querySelector('.ovv-chat-body').addEventListener('ovscroll:end', () => { window.__ends++; });</script>`;

const server = http.createServer((req, res) => {
    if (req.url.startsWith('/shared/ov-scroll.js')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(scrollJs); return; }
    if (req.url.startsWith('/shared/ov-scroll.css')) { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end(scrollCss); return; }
    if (req.url.startsWith('/plain')) { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page(false)); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page(true));
});
const ev = (p, expr) => p.evaluate(expr);
const settle = (p, ms = 800) => ev(p, `new Promise((r) => setTimeout(r, ${ms}))`);

async function flowOn(p) {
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
            await flowOn(p);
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
