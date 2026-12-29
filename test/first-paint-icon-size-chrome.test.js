'use strict';
// The first paint prints every page icon as an SVG (Shared frame.inlineIcons) and ov-glyphs.js keeps that drawing.
// Each printed icon must take the same box the browser-drawn glyph takes in the same place, before and after scripts:
// a printed 24x24 SVG in a 13px badge widened the watch page's owner bar and pushed it under a short title.
// Real Video layout and the real app.css/video.css in headless Chrome; invented display markup, no accounts or media.
//   node test/first-paint-icon-size-chrome.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { renderPage, html } = require('../server/video/layout');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    const why = process.env.OV_SKIP_BROWSER === '1' ? 'OV_SKIP_BROWSER=1' : 'no Chrome';
    if (process.env.OV_REQUIRE_BROWSER === '1') { console.error(`first-paint-icon-size-chrome: FAIL (not skipped): ${why}`); process.exit(1); }
    console.log(`first-paint-icon-size-chrome: skipped (${why})`); process.exit(0);
}

const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const PUB = path.resolve(__dirname, '..', 'public');
const sharedFiles = require('openvibe-shared/serve').handler();

// One icon per place the watch page puts one; each place twice: as the server prints it, and as the browser draws it.
const PLACES = {
    badge: (i) => html`<div class="ovv-watch"><div class="ovv-title-line"><div class="ovv-ownerbar"><a class="ovv-vis-link" href="#v"><span class="ovv-vis-badge">${i('globe')} Public</span></a></div></div></div>`,
    button: (i) => html`<div class="ovv-watch"><div class="ovv-ownerbar"><a class="ovv-btn ovv-btn--edit" href="#e">${i('pencil')} Edit</a></div></div>`,
    summary: (i) => html`<details class="ovv-pop"><summary class="ovv-btn" title="Add to a playlist">${i('list')} Playlist</summary></details>`,
    heading: (i) => html`<details class="ovv-panel ovv-owner" open><summary><h2>${i('pencil')} Edit this video</h2></summary></details>`,
    text: (i) => html`<p>${i('play')} Public fixture</p>`,
};
const icon = (twin, pair) => (name) => html`<i class="ovg-fill" data-ov-icon="${name}" aria-hidden="true" data-twin="${twin}" data-pair="${pair}"></i>`;
function page() {
    const body = Object.entries(PLACES).map(([pair, place]) => html`${place(icon('server', pair))}${place(icon('browser', pair))}`);
    let out = renderPage({ baseUrl: 'https://openvibe.video', path: '/fixture', title: 'Icon fixture', index: false,
        body: html`<div id="fixture">${body}</div>` });
    // The browser twins go out undrawn, as a page without the first paint sends them; ov-glyphs.js draws them.
    out = out.replace(/<i\s+([^>]*\bdata-twin="browser"[^>]*?)\s+data-ov-drawn="[^"]*">[\s\S]*?<\/svg><\/i>/g, '<i $1></i>');
    // Only the drawing under test runs: no bar, footer or runtime script, so nothing else moves the page.
    return out.replace(/<script\b[\s\S]*?<\/script>/g, '').replace('</body>', '<script src="/shared/ov-glyphs.js"></script></body>');
}

const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://localhost').pathname;
    const local = /^\/(css)\/([a-zA-Z0-9_./-]+\.css)$/.exec(p);
    if (local) {
        const dir = path.join(PUB, local[1]), file = path.resolve(dir, local[2]);
        if (file.startsWith(dir + path.sep) && fs.existsSync(file)) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(file)); }
    }
    if (p.startsWith('/shared/')) {
        const file = path.resolve(SHARED, p.slice('/shared/'.length));
        if (file.startsWith(SHARED + path.sep) && /\.(?:css|js|woff2)$/.test(file) && fs.existsSync(file)) {
            res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'application/javascript' : 'font/woff2' });
            return res.end(fs.readFileSync(file));
        }
        req.path = p.slice('/shared'.length);
        return sharedFiles(req, res, () => { res.writeHead(404); res.end(); });
    }
    if (p !== '/fixture') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; script-src 'self'; connect-src 'none'" });
    res.end(page());
});

const measure = `(() => {
    const out = {};
    for (const el of document.querySelectorAll('#fixture i[data-twin]')) {
        const r = el.getBoundingClientRect(), s = el.querySelector('svg')?.getBoundingClientRect();
        out[el.dataset.pair + ':' + el.dataset.twin] = { w: r.width, h: r.height, svgW: s ? s.width : 0, svgH: s ? s.height : 0,
            drawn: el.getAttribute('data-ov-drawn'), ovg: el.classList.contains('ovg') };
    }
    return out;
})()`;
// ov-glyphs.js has drawn every browser twin and its stylesheet has applied: a mutation or the sheet's load, no timer.
const settled = `new Promise((ok) => {
    const ready = () => [...document.querySelectorAll('#fixture i[data-twin=browser]')].every((i) => i.classList.contains('ovg') && i.querySelector('svg'))
        && !!document.getElementById('ov-glyphs-css')?.sheet;
    const check = () => { if (ready()) { obs.disconnect(); ok(true); } };
    const obs = new MutationObserver(check);
    obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    document.addEventListener('load', check, true);
    check();
})`;

(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-icon-size-')); let browser;
    try {
        await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
        const base = 'http://127.0.0.1:' + server.address().port;
        browser = await h.launch({ tmpDir, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server'] });
        let cases = 0;
        for (const width of [390, 1280]) {
            // After scripts: ov-glyphs.js has kept the printed drawings and drawn the twins.
            let context = await browser.newContext();
            let p = await h.openPage(browser, context, { width, height: 844, js: true });
            await p.goto(base + '/fixture', { maxMs: 7000 });
            await p.evaluate(settled, 7000);
            const after = await p.evaluate(measure);
            await context.dispose();
            // First paint: no script runs, the printed drawings alone.
            context = await browser.newContext();
            p = await h.openPage(browser, context, { width, height: 844, js: false });
            await p.goto(base + '/fixture', { maxMs: 7000 });
            const first = await p.evaluate(measure);
            await context.dispose();
            for (const pair of Object.keys(PLACES)) {
                const want = after[pair + ':browser'], kept = after[pair + ':server'], printed = first[pair + ':server'];
                const label = `${width} ${pair}: ${JSON.stringify({ want, kept, printed })}`;
                assert.ok(want && want.ovg && want.w > 0 && want.h > 0, `the browser drew its twin: ${label}`);
                assert.ok(kept && /^icon:/.test(kept.drawn) && printed && /^icon:/.test(printed.drawn), `the server printed the icon and ov-glyphs.js kept it: ${label}`);
                for (const [when, got] of [['after scripts', kept], ['at first paint', printed]]) {
                    for (const k of ['w', 'h', 'svgW', 'svgH']) {
                        assert.ok(Math.abs(got[k] - want[k]) <= 0.5, `${when}, the printed icon's ${k} is the browser glyph's (${got[k]} vs ${want[k]}): ${label}`);
                    }
                }
                cases++;
            }
        }
        console.log(`first-paint-icon-size-chrome: ${cases} places (owner-bar badge, button, summary, heading, text x 390/1280), printed icons match the browser glyph before and after scripts`);
    } finally {
        if (browser) await browser.close();
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });
