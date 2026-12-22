'use strict';
/**
 * Follow-up to #762, review round on #763: long chapter lists clipped on real phone watch
 * pages. The first fixture had no player, so the pinned-player rule (video.css:981 fixed
 * companion height) and the upload cap (video.css:1091) never applied and it passed for the
 * wrong reason. This renders the real markup shape — pinned `.ovv-player-wrap`, tabbed
 * companion (chat/chapters/transcript panels), `--upload` and `--one` variants — at 390x844,
 * a short phone, and 1280 mouse/touch: with chapters visible the companion grows with the
 * list and chapter 60 is tappable via page scroll; with chat visible the companion stays a
 * bounded box with its own scroller; desktop mouse keeps the capped panel. Runs in the
 * hosted chrome lane (.github/workflows/ci.yml) with OV_REQUIRE_BROWSER=1.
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

const rows = (cls, n, label) => Array.from({ length: n }, (_, i) =>
    `<div class="${cls}"><span>${label} ${i + 1}</span></div>`).join('');
const chapterItems = Array.from({ length: 60 }, (_, i) =>
    `<li><a href="?t=${i * 10}"><span class="ovv-time">0:${String(i).padStart(2, '0')}</span><span class="ovv-chapter-title">Chapter ${i + 1}</span></a></li>`).join('');
function pageFor({ upload = false, one = false, tab = 'chapters' } = {}) {
    const panel = (key, body) => `<section class="ovv-tp" role="tabpanel" data-ovv-tp="${key}"${!one && tab !== 'all' && tab !== key ? ' hidden' : ''}><header class="ovv-tp-head"><div class="ovv-tp-heading"><h2 class="ovv-tp-title">${key}</h2></div></header>${body}</section>`;
    const panels = one
        ? panel('chapters', `<ol class="ovv-tp-body ovv-chapter-list">${chapterItems}</ol>`)
        : panel('chat', `<div class="ovv-tp-body ovv-chat-body">${rows('ovv-chat-row', 60, 'chat line')}</div>`)
        + panel('chapters', `<ol class="ovv-tp-body ovv-chapter-list">${chapterItems}</ol>`)
        + panel('transcript', `<div class="ovv-tp-body ovv-transcript-body">${rows('ovv-line-row', 60, 'transcript line')}</div>`);
    return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Watch chapters phone</title>
<link rel="stylesheet" href="/css/app.css"><link rel="stylesheet" href="/css/video.css">
<div class="ovv-watch${upload ? ' ovv-watch--upload' : ''}">
<div class="ovv-player-wrap"><div style="aspect-ratio:16/9;width:100%"></div></div>
<section class="ovv-companion${one ? ' ovv-companion--one' : tab === 'all' ? '' : ' ovv-companion--tabs'}" data-ovv-tabs>
<div class="ovv-tabs" role="tablist"><button type="button" role="tab" aria-selected="true">Tabs</button></div>
${panels}
</section>
<div class="ovv-comments" style="padding:16px">Comments</div>
</div>`;
}

const server = http.createServer((req, res) => {
    if (req.url.startsWith('/css/video.css')) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(ROOT, 'public/css/video.css'))); }
    if (req.url.startsWith('/css/app.css')) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(ROOT, 'public/css/app.css'))); }
    const q = new URL(req.url, 'http://x').searchParams;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(pageFor({ upload: q.get('v') === 'upload', one: q.get('one') === '1', tab: q.get('tab') || 'chapters' }));
});
const settle = (p, ms = 500) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chapters-phone-'));
    const browser = await h.launch({ tmpDir });
    const base = `http://127.0.0.1:${server.address().port}/`;
    try {
        async function open(width, height, query, js = true) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height, js });
            await p.goto(base + query, { maxMs: 8000 });
            await settle(p, 600);
            return p;
        }
        // Chapters visible on a phone: companion grows with the list; chapter 60 tappable.
        for (const [label, query] of [['recording', '?tab=chapters'], ['upload', '?v=upload&tab=chapters'], ['single-panel', '?one=1']]) {
            const p = await open(390, 844, query);
            const info = await p.evaluate(`(() => {
                const comp = document.querySelector('.ovv-companion');
                const links = document.querySelectorAll('.ovv-chapter-list a');
                const last = links[links.length - 1];
                const cr = comp.getBoundingClientRect(), lr = last.getBoundingClientRect();
                return { inside: lr.bottom <= cr.bottom + 1 && lr.top >= cr.top - 1, compH: Math.round(cr.height),
                    listOverflow: getComputedStyle(document.querySelector('.ovv-chapter-list')).overflowY,
                    pageScrollH: document.documentElement.scrollHeight, innerH: innerHeight }; })()`);
            assert.strictEqual(info.inside, true, `${label}: chapter 60 inside the companion flow, not clipped (${JSON.stringify(info)})`);
            assert.ok(info.pageScrollH > info.innerH, `${label}: the page scrolls to the long list`);
            await p.evaluate(`(() => { const l = document.querySelectorAll('.ovv-chapter-list a')[59];
                window.scrollTo(0, window.scrollY + l.getBoundingClientRect().top - 120); return true; })()`);
            await settle(p, 400);
            const hit = await p.evaluate(`(() => { const last = document.querySelectorAll('.ovv-chapter-list a')[59];
                const r = last.getBoundingClientRect(); const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return !!(el && el.closest && el.closest('.ovv-chapter-list a') === last); })()`);
            assert.strictEqual(hit, true, `${label}: a tap on chapter 60 lands on its link`);
        }

        // Chat visible: the companion stays bounded and chat keeps its own scroller.
        {
            const p = await open(390, 844, '?tab=chat');
            const info = await p.evaluate(`(() => {
                const comp = document.querySelector('.ovv-companion');
                const chat = document.querySelector('.ovv-chat-body');
                return { compH: Math.round(comp.getBoundingClientRect().height), innerH: innerHeight,
                    chatScrollable: chat.scrollHeight > chat.clientHeight + 4,
                    chaptersHidden: document.querySelector('.ovv-chapter-list').closest('.ovv-tp').hidden }; })()`);
            assert.ok(info.compH <= info.innerH * 0.8, `chat: companion stays bounded (${JSON.stringify(info)})`);
            assert.strictEqual(info.chatScrollable, true, 'chat: the list scrolls inside its box');
            assert.strictEqual(info.chaptersHidden, true, 'chat: chapters panel hidden');
        }

        // Short phone: player unpinned, chapters still flow and reach the last link.
        {
            const p = await open(390, 568, '?tab=chapters');
            const inside = await p.evaluate(`(() => {
                const comp = document.querySelector('.ovv-companion');
                const last = document.querySelectorAll('.ovv-chapter-list a')[59];
                const cr = comp.getBoundingClientRect(), lr = last.getBoundingClientRect();
                return lr.bottom <= cr.bottom + 1 && document.documentElement.scrollHeight > innerHeight; })()`);
            assert.strictEqual(inside, true, 'short phone: chapter 60 flows in the page, unclipped');
        }

        // Desktop mouse: capped panel with inner scroller, unchanged.
        {
            const p = await open(1280, 800, '?tab=chapters');
            const info = await p.evaluate(`(() => {
                const comp = document.querySelector('.ovv-companion');
                const el = document.querySelector('.ovv-chapter-list');
                return { compH: Math.round(comp.getBoundingClientRect().height), scrollable: el.scrollHeight > el.clientHeight + 4,
                    coarse: matchMedia('(pointer: coarse)').matches }; })()`);
            assert.ok(info.compH <= 680 && info.scrollable, `1280 mouse: capped panel + inner scroller (${JSON.stringify(info)})`);
            // 1280 touch: enable touch emulation mid-session; chapters must flow, not clip.
            if (typeof p.send === 'function') {
                await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
                await settle(p, 400);
                const touch = await p.evaluate(`(() => {
                    const comp = document.querySelector('.ovv-companion');
                    const last = document.querySelectorAll('.ovv-chapter-list a')[59];
                    const cr = comp.getBoundingClientRect(), lr = last.getBoundingClientRect();
                    return { coarse: matchMedia('(pointer: coarse)').matches, inside: lr.bottom <= cr.bottom + 1 }; })()`);
                if (touch.coarse) assert.strictEqual(touch.inside, true, `1280 touch: chapter 60 unclipped (${JSON.stringify(touch)})`);
                else console.log('watch-chapters-phone: 1280 touch emulation did not flip pointer media; mouse case covered');
            }
        }

        // No JavaScript (review round on #763): the server renders every panel unhidden and
        // nothing hides the inactive ones — chapters must stack in flow (no overlap of the
        // transcript panel or the Comments below), in multi-panel and single-panel shapes.
        for (const [label, query] of [['no-js tabs', '?tab=all'], ['no-js upload', '?v=upload&tab=all'], ['no-js single', '?one=1']]) {
            const p = await open(390, 844, query, false);
            const info = await p.evaluate(`(() => {
                const comp = document.querySelector('.ovv-companion');
                const links = document.querySelectorAll('.ovv-chapter-list a');
                const last = links[links.length - 1];
                const cr = comp.getBoundingClientRect(), lr = last.getBoundingClientRect();
                const transcript = document.querySelector('[data-ovv-tp="transcript"]');
                const comments = document.querySelector('.ovv-comments');
                return { inside: lr.bottom <= cr.bottom + 1 && lr.top >= cr.top - 1,
                    transcriptClear: !transcript || transcript.getBoundingClientRect().top >= lr.bottom - 1,
                    commentsClear: comments.getBoundingClientRect().top >= cr.bottom - 1,
                    compH: Math.round(cr.height) }; })()`);
            assert.strictEqual(info.inside, true, `${label}: chapter 60 inside the companion, not escaped (${JSON.stringify(info)})`);
            assert.strictEqual(info.transcriptClear, true, `${label}: chapters do not overlap the transcript panel`);
            assert.strictEqual(info.commentsClear, true, `${label}: chapters do not spill past Comments`);
        }

        console.log('watch-chapters-phone: real player/upload/tabs markup — chapters flow and chapter 60 tappable at 390x844 + short phone, chat bounded, 1280 mouse cap unchanged, no-JS stacked panels flow without overlap: passed');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
