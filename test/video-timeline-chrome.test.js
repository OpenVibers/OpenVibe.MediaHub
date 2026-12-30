'use strict';
/**
 * The shared timeline in the watch player's controls in real Chrome, over a short local video:
 *   - there is one accessible Seek slider; both fallbacks stay usable if either script fails;
 *   - the sole slider seeks the video, and timeline actions stay reachable at 390px and 1280px;
 *   - hovering while paused paints the storyboard sheet tile at the resolved frame (Media thumbnails.vtt, 08:01);
 *   - hovering while playing paints the sheet tile, and the sheet loads once however often the same
 *     area is hovered (no request storm);
 *   - the contract is CROSS-ORIGIN (08:26): the page is Video's origin, the timelines JSON, VTT and
 *     sprite are Media's, the root-relative vtt_url resolves against Media, and sparse cues paint
 *     by their explicit sprite coordinates, not cue order;
 *   - Media's real completed-recording shape with no sprite (thumbnails: null): the hover shows
 *     the time on the quiet glyph and no storyboard is ever asked for.
 * Hovers, scrubs, clicks, taps and keys are real input events (test/helpers/chrome.js).
 *
 *   node test/video-timeline-chrome.test.js
 *   CHROME_BIN=/usr/bin/google-chrome node test/video-timeline-chrome.test.js
 *   OV_TIMELINE_PATH=/path/to/ov-timeline.js node test/video-timeline-chrome.test.js
 *
 * Skips (exit 0) without Chrome, unless OV_REQUIRE_BROWSER=1 (the ci chrome lane sets it, so that lane fails
 * rather than skipping). Timeline/player assets missing from the openvibe-shared pin are a failure.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { skipReason, start, tab, hold, eventually } = require('./helpers/chrome');

const root = path.join(__dirname, '..');

function findTimelineJs() {
    if (process.env.OV_TIMELINE_PATH && fs.existsSync(process.env.OV_TIMELINE_PATH)) return process.env.OV_TIMELINE_PATH;
    try {
        const p = require.resolve('openvibe-shared/ov-timeline.js');
        if (fs.existsSync(p)) return p;
    } catch { /* the pin's exports map may not name the subpath (v4.466.0) */ }
    // The pin ships the file on disk; the harness serves it byte-for-byte, so resolve
    // the asset path directly when the exports map does not expose the subpath.
    const onDisk = path.join(root, 'node_modules', 'openvibe-shared', 'ov-timeline.js');
    return fs.existsSync(onDisk) ? onDisk : null;
}
const timelineJs = findTimelineJs();
const timelineCss = timelineJs && path.join(path.dirname(timelineJs), 'ov-timeline.css');
const playerJs = timelineJs && path.join(path.dirname(timelineJs), 'player.js');
const playerCss = timelineJs && path.join(path.dirname(timelineJs), 'player.css');
const skip = skipReason('video-timeline-chrome');
if (skip) {
    console.log(`video-timeline-chrome: skipped (${skip})`);
    process.exit(0);
}
assert.ok(timelineJs && fs.existsSync(playerJs) && fs.existsSync(playerCss), 'the openvibe-shared pin ships ov-timeline.js, player.js and player.css');

const fixture = (name) => fs.readFileSync(path.join(root, 'test', 'fixtures', name));
// Like the watch and clip pages, the page links no ov-timeline.css: ov-timeline.js injects it at runtime,
// so the timeline must not replace the Shared scrubber before (or unless) that stylesheet applies.
// The markup is the pages' own (server/video/pages.js after #767): the timeline's data mount sits in a hidden
// fold after the player wrap, not inside it; mounted, it moves into the player's bar and the fold goes away.
const page0 = `<!doctype html><html__HTML__><meta charset="utf-8"><title>Timeline bar test</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/player.css"><link rel="stylesheet" href="/video.css">
<style>body{margin:0;background:#111;color:#eee;font:14px system-ui}.ovv-player-wrap{position:relative;width:min(720px,calc(100% - 40px));background:#000;margin:20px;border-radius:14px}
.ovv-player-wrap>video{display:block;width:100%}</style>
<div class="ovv-player-wrap"><video id="main" class="ovv-player"__AR__ data-ov-player src="/main.webm" controls preload="metadata" playsinline muted></video></div><div class="ovv-timeline-fold is-folded" hidden><button type="button" class="ovv-timeline-toggle" data-ovv-timeline-toggle aria-expanded="false" aria-label="Seek controls"><span class="ovv-timeline-toggle-t" aria-hidden="true">Seek</span></button><div class="ovv-timelinebar" hidden data-ovv-timeline data-ovv-frames-url="__MEDIA_BASE__/v1/timelines/med_test" data-ovv-chapters='[{"at_ms":1000,"title":"Opening"},{"at_ms":4500,"title":"Late chapter"}]'></div></div>
<script src="/ov-timeline.js" defer></script>
<script src="/player-prefs.js" defer></script>
<script src="/ov-captions.js" defer></script>
<script src="/ov-seek-preview.js" defer></script>
<script src="/ov-player-core.js" defer></script>
<script src="/player.js" defer></script>
<script src="/video-prefs.js" defer></script>
<script src="/video-timeline.js" defer></script>
<script>
// Where a pointer at a fraction of the bar goes (the test moves the real mouse there).
window.__trackPoint = (frac) => {
    const r = document.querySelector('.ovtl-track').getBoundingClientRect();
    return { x: r.left + r.width * frac, y: r.top + 10 };
};
window.__thumb = () => {
    const th = document.querySelector('.ovtl-thumb');
    return th ? { bg: th.style.backgroundImage, size: th.style.backgroundSize, w: th.clientWidth, posX: th.style.backgroundPositionX || '', posY: th.style.backgroundPositionY || '', empty: th.classList.contains('is-empty'), shown: document.querySelector('.ovtl-preview').classList.contains('is-show'), title: document.querySelector('.ovtl-preview-t b').textContent, behind: document.querySelector('.ovtl-behind').textContent, goLiveHidden: document.querySelector('.ovtl-btn.is-golive').style.display === 'none' } : null;
};
</script>`;

const framesIx = {
    // Media's timeline snapshot (server/timelines/service.js): identity + revision, the D17
    // fields (M27: watchable ranges split by a restart gap, the gap with its reason, the
    // restart marker at the gap's end), and the preview shape -- a root-relative WebVTT
    // storyboard URL on MEDIA's origin, not a frames index (08:26).
    object_id: 'med_test', revision: 1, snapshot_at: '2026-12-18T00:00:00.000Z',
    ranges: [{ from_ms: 0, to_ms: 2000 }, { from_ms: 3000, to_ms: 6000 }],
    gaps: [{ from_ms: 2000, to_ms: 3000, reason: 'restart' }],
    markers: [{ id: 'restart_e1', at_ms: 3000, kind: 'restart' }],
    hls: null,
    thumbnails: { vtt_url: '/v1/timelines/med_test/storyboard.vtt', interval_seconds: 6 },
};
const hits = {};
let mediaBase = '';
let holdSprite = false;
const parkedSprites = [];
let spriteFailuresLeft = 0;
let rejectBareSprite = false;
let signedSprite = false;
const signedQuery = '?exp=fixture&sig=fixture-only';
const spriteRequests = [];
const mediaServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    hits[p] = (hits[p] || 0) + 1;
    res.setHeader('access-control-allow-origin', '*');
    if (p === '/v1/timelines/med_test') {
        const body = { ...framesIx };
        if (globalThis.__emptyRanges) { body.ranges = []; body.gaps = []; body.markers = []; }
        if (globalThis.__noThumbs) body.thumbnails = null;
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(body));
    }
    if (p === '/v1/timelines/med_test/storyboard.vtt') {
        // Sparse on purpose (08:26): the x=320 tile is missing, so the x=480 cue must paint
        // by its explicit coordinates (three tile-widths), never by cue order (two).
        const cue = (a, b, x) => `${a} --> ${b}\n/v1/timelines/med_test/sprite.jpg${signedSprite ? signedQuery : ''}#xywh=${x},0,160,90`;
        const cues = [cue('00:00:00.000', '00:00:02.000', 0), cue('00:00:02.000', '00:00:04.000', 160), cue('00:00:04.000', '00:00:06.000', 480), cue('00:00:06.000', '00:00:08.000', 640)].join('\n\n');
        res.writeHead(200, { 'content-type': 'text/vtt', 'cache-control': 'no-store' });
        return res.end(`WEBVTT\n\n${cues}\n`);
    }
    if (p === '/v1/timelines/med_test/sprite.jpg') {
        spriteRequests.push(url.search);
        if ((rejectBareSprite && !url.search) || (signedSprite && url.search !== signedQuery)) {
            res.writeHead(rejectBareSprite ? 503 : 403, { 'cache-control': 'no-store' });
            res.end('fixture refusal');
            return;
        }
        // The fixture sheet: a 1920x90 SVG (12 tiles across) under the sprite route's name.
        // Distinct pixels in the x=480 cell prove the correct asset and crop actually paint.
        const sendSprite = () => {
            res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
            res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="90"><rect width="1920" height="90" fill="#345"/><rect x="480" width="160" height="90" fill="#14b478"/></svg>');
        };
        if (spriteFailuresLeft > 0) { spriteFailuresLeft--; res.writeHead(503, { 'cache-control': 'no-store' }); res.end('transient'); return; }
        if (holdSprite) { parkedSprites.push(sendSprite); return; }
        sendSprite();
        return;
    }
    res.writeHead(404); res.end();
});
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    hits[p] = (hits[p] || 0) + 1;
    if (p === '/main.webm') {
        const data = fixture('vod-main.webm');
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (range) {
            const start = range[1] ? Number(range[1]) : 0;
            const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
            res.writeHead(206, { 'content-type': 'video/webm', 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 });
            res.end(data.subarray(start, end + 1));
            return;
        }
        res.writeHead(200, { 'content-type': 'video/webm', 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'content-length': data.length });
        res.end(data);
        return;
    }
    if (p === '/ov-timeline.js' || p === '/player.js' || p === '/video-timeline.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(fs.readFileSync(p === '/ov-timeline.js' ? timelineJs : p === '/player.js' ? playerJs : path.join(root, 'public', 'js', 'video-timeline.js')));
        return;
    }
    // The rest of the watch page's player (pages.js): the one shared player's core, its prefs, captions and hover
    // pictures, and Video's prefs/captions part.
    if (['/player-prefs.js', '/ov-captions.js', '/ov-captions.css', '/ov-seek-preview.js', '/ov-player-core.js', '/video-prefs.js'].includes(p)) {
        res.writeHead(200, { 'content-type': p.endsWith('.css') ? 'text/css' : 'application/javascript' });
        res.end(fs.readFileSync(p === '/video-prefs.js' ? path.join(root, 'public', 'js', 'video-prefs.js') : path.join(path.dirname(timelineJs), p)));
        return;
    }
    if (p === '/ov-timeline.css' || p === '/player.css' || p === '/video.css') {
        res.writeHead(200, { 'content-type': 'text/css' });
        res.end(fs.readFileSync(p === '/ov-timeline.css' ? timelineCss : p === '/player.css' ? playerCss : path.join(root, 'public', 'css', 'video.css')));
        return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    // ?ar=3.2 is the widest shape the watch page supports (video.js clamps --ovv-ar to 0.4..3.2);
    // ?theme=light is the network's light theme variables on <html>.
    const ar = Number(url.searchParams.get('ar')) || 0;
    const light = url.searchParams.get('theme') === 'light';
    res.end(page0.replace('__MEDIA_BASE__', mediaBase)
        .replace('__AR__', ar ? ` style="--ovv-ar: ${ar}"` : '')
        .replace('__HTML__', light ? ' data-theme-mode="light" style="--bg-card:#fff;--bg-primary:#f6f8fb;--text-primary:#0f172a;--text-secondary:#334155;--text-muted:#64748b;--border:#cbd5e1;--accent:#2563eb"' : ' data-theme-mode="dark"'));
});


const ready = (page) => page.waitFor(() => document.getElementById('main').readyState >= 1, undefined, { timeout: 12000 });
const barReady = (page) => page.waitFor(() => !!document.querySelector('.ov-player-bar .ovtl-track'), undefined, { timeout: 12000 });
const seekSliders = (page) => page.role('slider', 'Seek');
/** The real mouse over the bar at `frac` of its width. */
const hoverAt = async (page, frac) => page.move(await page.evaluate((f) => window.__trackPoint(f), frac));
/** The hover preview once it shows and has stopped changing (two equal readings in a row). */
const settledThumb = (page) => {
    let last = '';
    return eventually(async () => {
        const t = await page.evaluate(() => window.__thumb());
        const now = JSON.stringify(t);
        const same = now === last;
        last = now;
        if (!t || !t.shown || !same) throw new Error(`the hover preview did not settle (${now})`);
        return t;
    }, { timeout: 5000, every: 80 });
};
const hitsGrow = (key, before) => eventually(() => { if (!((hits[key] || 0) > before)) throw new Error(`${key} was not asked for`); });

(async () => {
    await new Promise((ok) => mediaServer.listen(0, '127.0.0.1', ok));
    mediaBase = `http://127.0.0.1:${mediaServer.address().port}`;
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const browser = await start({ args: ['--autoplay-policy=no-user-gesture-required', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        const page = await tab(browser, { width: 900, height: 620 });
        await page.goto(base);
        await ready(page);
        await barReady(page);
        const duration = await page.evaluate(() => document.getElementById('main').duration);
        assert.ok(Number.isFinite(duration) && duration > 1, `the fixture has a duration (${duration})`);
        assert.equal((await seekSliders(page)).length, 1);
        assert.equal(await page.count('.ov-player-bar .ovtl-track'), 1);
        assert.equal(await page.count('.ov-player-scrub'), 0);
        assert.equal(await page.$eval('#main', (v) => v.controls), false);
        // The served fold (after the wrap) gave its timeline to the player: no fold, no Seek toggle, no second bar.
        assert.equal(await page.count('.ovv-timeline-fold, [data-ovv-timeline-toggle]'), 0, 'the emptied fold is removed');
        assert.equal(await page.$eval('[data-ovv-timeline]', (host) => host.dataset.ovvTimelineState), 'on');
        assert.ok(await page.$eval('[data-ovv-timeline]', (host) => !!host.closest('.ovv-player-wrap .ov-player-bar')), 'the timeline sits in this player');

        // M27: snapshot markers and the page's chapters draw on the bar; the playhead in the gap
        // raises the reconnecting chip over the frame.
        await page.waitFor(() => document.querySelectorAll('.ovtl-marker').length >= 3, undefined, { timeout: 5000 }).catch(() => {});
        const m27 = await page.evaluate(() => ({
            ticks: [...document.querySelectorAll('.ovtl-marker')].map((d) => d.dataset.kind || ''),
        }));
        assert.ok(m27.ticks.includes('restart') && m27.ticks.filter((k) => k === 'chapter').length === 2, `restart + chapter ticks drawn (${m27.ticks.join(',')})`);
        if (duration >= 3.5) {
            await page.evaluate(() => { const v = document.getElementById('main'); v.currentTime = 2.5; v.dispatchEvent(new Event('timeupdate')); });
            await page.waitFor(() => { const o = document.querySelector('.ovv-reconnecting'); return o && !o.hidden; }, undefined, { timeout: 4000 }).catch(() => {});
            const ov = await page.evaluate(() => { const o = document.querySelector('.ovv-reconnecting'); return o ? { hidden: o.hidden, text: o.textContent } : null; });
            assert.ok(ov && !ov.hidden && ov.text.includes('Reconnecting') && ov.text.includes('Stream restarted'), `the reconnecting chip names the gap (${JSON.stringify(ov)})`);
            await page.evaluate(() => { const v = document.getElementById('main'); v.currentTime = 1; v.dispatchEvent(new Event('timeupdate')); });
            await page.waitFor(() => (document.querySelector('.ovv-reconnecting') || {}).hidden !== false, undefined, { timeout: 4000, message: 'leaving the gap hides the chip' });
        }

        // Until the sprite decodes the hover stays on its placeholder (08:49): no guessed
        // crop reaches the first hover. The sprite response is held here on purpose.
        holdSprite = true;
        await page.reload({ until: 'domcontentloaded' });
        await ready(page);
        await barReady(page);
        await eventually(() => { if (!hits['/v1/timelines/med_test/storyboard.vtt'] || !parkedSprites.length) throw new Error('no sprite request in flight'); }, { timeout: 8000 }).catch(() => {});
        assert.ok(parkedSprites.length === 1, 'the sprite decode is held in flight');
        await hoverAt(page, 0.5);
        const held = await settledThumb(page);
        assert.ok(held && held.empty, `before decode the hover shows the placeholder, not a guessed crop (bg=${held && held.bg})`);
        holdSprite = false;
        parkedSprites.splice(0).forEach((f) => f());
        await hoverAt(page, 0.1);   // pointer moves on, as a hand would
        await page.evaluate(() => { const v = document.getElementById('main'); v.currentTime = 0; v.dispatchEvent(new Event('timeupdate')); });

        // Paused from the start: the hover paints the storyboard sheet tile at a real frame time.
        await hoverAt(page, 0.5);
        await page.waitFor(() => { const t = window.__thumb(); return t && t.shown && !t.empty; }, undefined, { timeout: 5000 }).catch(() => {});
        let t = await settledThumb(page);
        assert.ok(t && t.shown && !t.empty, 'the paused hover shows a frame');
        assert.ok(t.bg.includes(mediaBase + '/v1/timelines/med_test/sprite.jpg'), `the paused still comes from the storyboard sheet on Media's origin (${t.bg}; media=${mediaBase})`);
        assert.ok(/^\d+:\d{2}$/.test(t.title), `the preview title is elapsed time in vod mode, not a wall clock (${t.title})`);
        assert.ok(t.goLiveHidden && !/live/i.test(t.behind), `vod mode hides Go live and the Live label (behind="${t.behind}")`);
        assert.ok(/left$/.test(t.behind), `at the start the bar says how much is left, position 0 included (behind="${t.behind}")`);
        // Sparse cues keep explicit coordinates (08:26): the x=480 tile (x=320 missing) paints
        // three tile-widths from the left edge, where cue order would paint two. Same element,
        // same scale both hovers, so the offsets stand in exact ratio.
        // A real pointer's position arrives as a 32-bit float: 2 s is the last moment of the first range (the restart
        // gap follows), and rounding up would land in the gap. The pointer stands 0.01 px (~0.1 ms) before each mark.
        const posAt = async (ms) => {
            const p = await page.evaluate((f) => window.__trackPoint(f), ms / (duration * 1000));
            await page.move({ x: p.x - 0.01, y: p.y });
            return settledThumb(page);
        };
        const at2 = await posAt(2000); const at4 = await posAt(4000);
        const x2 = parseFloat(at2 && at2.posX), x4 = parseFloat(at4 && at4.posX);
        assert.ok(x2 < 0 && x4 < 0, `both hovers paint a sheet tile (${at2 && at2.posX}, ${at4 && at4.posX})`);
        assert.ok(Math.abs(x4 / x2 - 3) < 0.05, `the x=480 tile paints at three tile-widths, not cue-order two (${x2} -> ${x4})`);
        // The sheet paints at its TRUE width (08:35): the 1920px sprite is 12 tiles across,
        // not the 5 occupied columns a cue-only guess gives -- a guessed grid scales the
        // image down and shows pixels from the wrong column (x=1152 for the x=480 cue).
        const paintedW = parseFloat((at4.size || '').split(' ')[0]);
        assert.ok(at4.w > 0 && Math.abs(paintedW - 12 * at4.w) <= 1, `the sheet paints 12 tiles wide (${paintedW}px at ${at4.w}px a tile)`);

        // Playing: the sheet tile paints, and the sheet loads once across repeated hovers.
        await page.evaluate(() => document.getElementById('main').play());
        await page.waitFor(() => !document.getElementById('main').paused, undefined, { timeout: 8000 });
        const sheetBefore = hits['/v1/timelines/med_test/sprite.jpg'] || 0;
        for (const frac of [0.25, 0.3, 0.25]) {
            await hoverAt(page, frac);
            t = await settledThumb(page);
        }
        assert.ok(t.bg.includes(mediaBase + '/v1/timelines/med_test/sprite.jpg'), `the playing hover paints the sheet tile (${t.bg})`);
        assert.ok((hits['/v1/timelines/med_test/sprite.jpg'] || 0) <= sheetBefore + 2, `the sheet loads once per area (${sheetBefore} -> ${hits['/v1/timelines/med_test/sprite.jpg']})`);

        // A scrub on the bar seeks the video (bindVideo both ways): the real mouse goes down, moves and comes up
        // across frames, the way a hand produces them (the paint is rAF-throttled).
        await hoverAt(page, 0.75);
        await page.evaluate(() => document.getElementById('main').pause());
        const ctBefore = await page.evaluate(() => document.getElementById('main').currentTime);
        const p75 = await page.evaluate(() => window.__trackPoint(0.75));
        await page.down(p75);
        await hold(300);   // a window in which nothing may seek
        const ctDown = await page.evaluate(() => document.getElementById('main').currentTime);
        assert.ok(Math.abs(ctDown - ctBefore) < 0.1, `pointerdown alone does not seek, only the completed scrub does (${ctDown}s)`);
        await page.move(p75);
        await page.up(p75);
        await page.waitFor((want) => { const v = document.getElementById('main'); return !v.seeking && Math.abs(v.currentTime - want) < 0.1; }, duration * 0.75, { timeout: 4000 }).catch(() => {});
        const ct = await page.evaluate(() => document.getElementById('main').currentTime);
        assert.ok(Math.abs(ct - duration * 0.75) < 0.1, `the bar scrub seeks the video to the clicked fraction (${ct.toFixed(2)}s of ${duration.toFixed(2)}s; a ~0.33s-off seek must fail)`);

        assert.deepStrictEqual(page.errors('exception'), [], 'no page errors');
        // Batch 7: a snapshot that confirms no ranges is authoritative — the bar draws nothing
        // seekable and a scrub click does not move the video (never a full-duration invention).
        globalThis.__emptyRanges = true;
        let snapshots = hits['/v1/timelines/med_test'] || 0;
        await page.reload();
        await barReady(page);
        await hitsGrow('/v1/timelines/med_test', snapshots);
        await hold(700);   // the empty snapshot lands; nothing seekable may appear in this window
        const emptyState = await page.evaluate(() => ({
            ct: document.getElementById('main').currentTime,
            seekableSpans: document.querySelectorAll('.ovtl-seg.is-range').length,
        }));
        const bar2 = await page.$eval('.ovtl-track', (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y + r.height / 2 }; });
        await page.click({ x: bar2.x + 40, y: bar2.y });
        await hold(400);   // a window in which nothing may seek
        const ctAfter = await page.evaluate(() => document.getElementById('main').currentTime);
        assert.strictEqual(emptyState.seekableSpans, 0, 'no seekable span is drawn for a confirmed-empty snapshot');
        assert.ok(Math.abs(ctAfter) < 1, `a scrub on an empty snapshot does not seek (${ctAfter}s)`);
        globalThis.__emptyRanges = false;

        // Hovering until a frame shows that passes `ok` (the pointer leaves and comes back each round).
        const hoverUntil = (ok, what) => eventually(async () => {
            const d = await page.evaluate(() => document.getElementById('main').duration);
            await hoverAt(page, 3 / d);
            await hoverAt(page, 4 / d);
            const frame = await page.evaluate(() => window.__thumb());
            if (!ok(frame)) throw new Error(`${what} (${JSON.stringify(frame)})`);
            return frame;
        }, { timeout: 10000, every: 100 });

        // The unversioned reference keeps returning 503 even after recovery. Only the successfully
        // decoded retry is paintable; an assertion on background-size/URL alone would miss blank pixels.
        rejectBareSprite = true;
        const retriesStart = spriteRequests.length;
        await page.reload({ until: 'domcontentloaded' });
        await ready(page);
        await barReady(page);
        await page.evaluate(() => { const v = document.getElementById('main'); v.currentTime = 0; v.dispatchEvent(new Event('timeupdate')); });
        await hoverUntil((frame) => frame && !frame.empty && frame.bg.includes('?mv=1'), 'the decoded retry paints');
        const retried = await settledThumb(page);
        const retriedW = parseFloat(((retried && retried.size) || '').split(' ')[0]);
        assert.ok(retried && !retried.empty && retried.w > 0 && Math.abs(retriedW - 12 * retried.w) <= 1,
            `the retry verifies the true twelve-wide sheet (painted=${retriedW} at ${retried && retried.w}px)`);
        assert.deepStrictEqual(spriteRequests.slice(retriesStart, retriesStart + 2), ['', '?mv=1']);
        const centre = async () => {
            const png = await page.screenshot({ selector: '.ovtl-thumb' });
            return page.evaluate(async (b64) => {
                const im = new Image(); im.src = 'data:image/png;base64,' + b64; await im.decode();
                const canvas = document.createElement('canvas');
                canvas.width = im.naturalWidth; canvas.height = im.naturalHeight;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(im, 0, 0);
                return [...ctx.getImageData(canvas.width >>> 1, canvas.height >>> 1, 1, 1).data].slice(0, 3);
            }, png.toString('base64'));
        };
        // The preview may still be fading in: its centre pixel must come to be exactly the tile's colour.
        let rgb = null;
        await eventually(async () => { rgb = await centre(); assert.deepStrictEqual(rgb, [20, 180, 120]); }, { timeout: 3000 }).catch(() => {});
        assert.deepStrictEqual(rgb, [20, 180, 120], 'the decoded retry actually paints the distinct x=480 tile');
        process.stdout.write('video-timeline-chrome: persistent original 503; decoded retry paints the 12-column x=480 tile\n');
        rejectBareSprite = false;

        // With a signed or otherwise parameterized reference, retry the exact authorized URL.
        const signedStart = spriteRequests.length;
        signedSprite = true;
        spriteFailuresLeft = 1;
        await page.reload({ until: 'domcontentloaded' });
        await barReady(page);
        await ready(page);
        await hoverUntil((frame) => frame && !frame.empty && frame.bg.includes('?exp=fixture&sig=fixture-only'), 'the signed retry paints');
        const signedAttempts = spriteRequests.slice(signedStart);
        assert.ok(signedAttempts.length >= 2 && signedAttempts.every(q => q === signedQuery), 'the signed URL is never mutated across retries or paint');
        process.stdout.write('video-timeline-chrome: signed retry and render keep the exact URL\n');
        signedSprite = false;

        // A sprite that never decodes keeps the placeholder: unverified sheets never publish.
        spriteFailuresLeft = 99;
        await page.reload();
        await ready(page);
        await barReady(page);
        await page.evaluate(() => { const v = document.getElementById('main'); v.currentTime = 0; v.dispatchEvent(new Event('timeupdate')); });
        await hold(800);   // the sprite fails and is retried; no crop may be published in this window
        await hoverAt(page, 0.5);
        const never = await settledThumb(page);
        assert.ok(never && never.empty, 'an undecodable sprite leaves the hover on its placeholder, no guessed crop');
        spriteFailuresLeft = 0;

        // Media's real completed-recording shape with no sprite served (thumbnails: null):
        // the bar still draws, the hover shows the time on the quiet glyph, and no
        // storyboard is ever asked for (08:26).
        globalThis.__noThumbs = true;
        const vttBefore = hits['/v1/timelines/med_test/storyboard.vtt'] || 0;
        snapshots = hits['/v1/timelines/med_test'] || 0;
        await page.reload();
        await barReady(page);
        await hitsGrow('/v1/timelines/med_test', snapshots);
        await hold(700);   // the snapshot lands; no storyboard may be asked for in this window
        await hoverAt(page, 0.5);
        const nt = await settledThumb(page);
        assert.ok(nt && nt.empty, 'with thumbnails null the hover is the quiet glyph, no invented frame');
        assert.ok(/^\d+:\d{2}$/.test(nt.title), `the preview title still shows the time (${nt.title})`);
        assert.strictEqual(hits['/v1/timelines/med_test/storyboard.vtt'] || 0, vttBefore, 'no storyboard is asked for when Media sends none');
        globalThis.__noThumbs = false;
        await page.close();

        const currentAt = (pg, target, timeout = 10000) => pg.waitFor((want) => Math.abs(document.getElementById('main').currentTime - want) < 0.2, target, { timeout });
        const group = async (pg) => (await pg.role('group', 'Timeline actions'))[0];
        const button = async (pg, name) => {
            const sel = (await pg.role('button', name, { within: await group(pg) }))[0];
            assert.ok(sel, `a "${name}" button in Timeline actions`);
            return sel;
        };
        for (const width of [390, 1280]) {
            const sized = await tab(browser, { width, height: 850, init: [`Object.defineProperty(navigator, 'clipboard', {
                configurable: true, value: { writeText: async (value) => { window.__copied = value; } },
            })`] });
            try {
                await sized.goto(base + '?t=0');
                await barReady(sized);
                await sized.waitFor(() => !!document.querySelector('.ovtl-marker[data-kind="restart"]'));
                const seek = await seekSliders(sized);
                assert.equal(seek.length, 1, `${width}px: exactly one accessible seek slider`);
                assert.equal(await sized.count('.ov-player-scrub'), 0);
                await sized.focus(seek[0]);
                await sized.press('Home');
                const summary = '.ovv-timeline-menu summary';
                await sized.focus(summary);
                await sized.press('Space');
                await sized.waitFor(() => document.querySelector('.ovv-timeline-menu').open, undefined, { timeout: 3000, message: `${width}px: Space opens timeline options` });
                assert.ok(await group(sized), `${width}px: the open options are the Timeline actions group`);
                await sized.click(await button(sized, 'Next moment'));
                await currentAt(sized, 1);
                await sized.waitFor(() => document.querySelector('.ovv-timeline-chapter').textContent === 'Chapter: Opening');
                assert.match(await sized.$eval('.ovv-timeline-status .ovtl-behind', (n) => n.textContent), /left$/);
                await sized.click(await button(sized, 'Next moment'));
                await currentAt(sized, 3);
                await sized.click(await button(sized, 'Previous moment'));
                await currentAt(sized, 1);
                await sized.click(await button(sized, 'Share at this moment'));
                await sized.waitFor(() => typeof window.__copied === 'string');
                const shared = new URL(await sized.evaluate(() => window.__copied));
                assert.equal(shared.searchParams.get('t'), '1');
                const back = await button(sized, 'Back 10 seconds');
                await sized.click(back);
                await currentAt(sized, 0);
                await sized.focus(back);
                await sized.press('Escape');
                await sized.waitFor(() => !document.querySelector('.ovv-timeline-menu').open, undefined, { timeout: 3000 }).catch(() => {});
                assert.ok(await sized.$eval(summary, (node) => !node.parentElement.open && node === document.activeElement),
                    `${width}px: Escape closes options and restores keyboard focus`);
                // Closed, the group is still in the page but no longer offered (the accessibility tree has no such group).
                assert.equal(await sized.count('.ovv-timeline-menu [role="group"][aria-label="Timeline actions"]'), 1);
                assert.equal(await group(sized), undefined);
                const bs = await sized.box((await seekSliders(sized))[0]);
                assert.ok(bs && bs.width > 200 && bs.x >= 0 && bs.x + bs.width <= width, `${width}px: the sole seek surface fits`);
            } finally { await sized.close(); }
        }

        // Fresh paused recording on a 390px touch screen: the big Play overlay (z-index 4) must not sit above
        // the open Timeline options or intercept a tap on Next moment before the first playback.
        {
            const touch = await tab(browser, { width: 390, height: 850, touch: true, mobile: true });
            try {
                await touch.goto(base + '?t=0');
                await barReady(touch);
                await touch.waitFor(() => !!document.querySelector('.ov-player-big'));
                assert.ok(await touch.$eval('.ov-player', (n) => n.classList.contains('is-start')), 'fresh recording starts with the Play overlay');
                await touch.tap('.ovv-timeline-menu summary');
                await touch.waitFor(() => document.querySelector('.ovv-timeline-menu').open, undefined, { timeout: 3000, message: 'touch opens timeline options' });
                const tb = await touch.box(await button(touch, 'Next moment'));
                assert.ok(tb && tb.width > 0 && tb.height > 0, 'Next moment has a tappable box');
                const cx = tb.x + tb.width / 2, cy = tb.y + tb.height / 2;
                const hit = await touch.evaluate(({ x, y }) => {
                    const el = document.elementFromPoint(x, y);
                    return { btn: !!(el && el.closest('.ovtl-btn')), cls: el ? (el.className || el.tagName) : 'none', start: document.querySelector('.ov-player').classList.contains('is-start') };
                }, { x: cx, y: cy });
                assert.equal(hit.start, true, 'tap happens before first playback');
                assert.ok(hit.btn, `open Timeline options sit above the fresh Play overlay at 390px (hit ${hit.cls})`);
                await touch.tap({ x: cx, y: cy });
                await currentAt(touch, 1);
            } finally { await touch.close(); }
        }

        // Every enabled timeline action stays reachable inside the player's own clipping box: the normal shape and the
        // widest supported one (3.2:1, video.js's clamp), before playback (Play overlay) and after it (replay overlay),
        // at 390 px (touch) and 1280 px, in the dark and light themes. A short player scrolls the options; it never
        // clips Start and Back 10 seconds above the player's top edge with nothing to scroll.
        const reach = (b) => {
            const r = b.getBoundingClientRect();
            const pr = b.closest('.ov-player').getBoundingClientRect();
            const box = b.parentElement;
            const cs = getComputedStyle(box);
            const x = r.left + r.width / 2, y = r.top + r.height / 2;
            const hit = document.elementFromPoint(x, y);
            return {
                x, y,
                inside: r.height > 0 && r.top >= pr.top - 0.5 && r.bottom <= pr.bottom + 0.5 && r.left >= pr.left - 0.5 && r.right <= pr.right + 0.5
                    && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth,
                hit: !!hit && hit.closest('.ovtl-btn') === b,
                hitWhat: hit ? String(hit.className || hit.tagName) : 'none',
                scrollPath: box.scrollHeight <= box.clientHeight + 1 || /auto|scroll/.test(cs.overflowY),
                boxTop: box.getBoundingClientRect().top - pr.top,
            };
        };
        const intoList = (el) => { const c = el.parentElement; c.scrollTop = el.offsetTop - (c.clientHeight - el.offsetHeight) / 2; };
        const luminance = (rgb) => {
            const [r, g, b] = rgb.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        for (const width of [390, 1280]) {
            for (const ar of [0, 3.2]) {
                for (const theme of ['dark', 'light']) {
                    const touch = width === 390;
                    const label = `${width}px ${ar ? 'ultrawide 3.2:1' : 'normal'} ${theme}`;
                    const pg = await tab(browser, { width, height: 850, touch, mobile: touch });
                    try {
                        await pg.goto(`${base}?t=0${ar ? `&ar=${ar}` : ''}&theme=${theme}`);
                        await barReady(pg);
                        await pg.waitFor(() => !!document.querySelector('.ovtl-marker[data-kind="restart"]'));
                        const seek = await seekSliders(pg);
                        assert.equal(seek.length, 1, `${label}: one seek slider`);
                        const sb = await pg.box(seek[0]);
                        assert.ok(sb && sb.height >= 20 && sb.width > 200, `${label}: the seek slider is a usable size (${JSON.stringify(sb)})`);
                        if (ar) {
                            const shape = await pg.$eval('.ov-player', (n) => n.getBoundingClientRect().width / n.getBoundingClientRect().height);
                            assert.ok(Math.abs(shape - ar) < 0.1, `${label}: the player has the ultrawide shape (${shape.toFixed(2)})`);
                        }
                        const summary = '.ovv-timeline-menu summary';
                        const act = async (target) => { if (touch) await pg.tap(target); else await pg.click(target); };
                        const at = (target, where) => currentAt(pg, target, 8000)
                            .catch(async (e) => { throw new Error(`${where}: the video did not reach ${target}s (at ${await pg.evaluate(() => document.getElementById('main').currentTime)}s): ${e.message}`); });
                        for (const phase of ['before playback', 'after playback']) {
                            if (phase === 'after playback') {
                                await pg.evaluate(async () => {
                                    const v = document.getElementById('main');
                                    v.currentTime = Math.max(0, v.duration - 0.3);
                                    await v.play();
                                });
                                await pg.waitFor(() => document.getElementById('main').ended && document.querySelector('.ov-player').classList.contains('is-ended'), undefined, { timeout: 8000 });
                            } else {
                                assert.ok(await pg.$eval('.ov-player', (n) => n.classList.contains('is-start')), `${label}: the Play overlay is up before playback`);
                            }
                            const where = `${label}, ${phase}`;
                            await act(summary);
                            await pg.waitFor(() => document.querySelector('.ovv-timeline-menu').open, undefined, { timeout: 3000, message: `${where}: options open` });
                            const tapOn = async (name) => {
                                const b = await button(pg, name);
                                await pg.$eval(b, intoList);
                                const r = await pg.$eval(b, reach);
                                await act({ x: r.x, y: r.y });
                            };
                            // Away from the start, so Start and Back 10 seconds are enabled too.
                            if (phase === 'before playback') {
                                await tapOn('Next moment');
                                await at(1, `${where}: Next moment`);
                            }
                            const names = [];
                            for (const b of await pg.role('button', undefined, { within: await group(pg) })) {
                                if (!(await pg.visible(b)) || await pg.$eval(b, (el) => el.disabled)) continue;
                                const name = await pg.$eval(b, (el) => el.getAttribute('aria-label'));
                                names.push(name);
                                // A person scrolls the options list itself; nothing else may move.
                                await pg.$eval(b, intoList);
                                const r = await pg.$eval(b, reach);
                                assert.ok(r.scrollPath, `${where}: the options list scrolls when it is taller than its room`);
                                assert.ok(r.inside && r.hit, `${where}: "${name}" is reachable inside the player (inside=${r.inside}, hit ${r.hitWhat}, list top ${r.boxTop.toFixed(1)}px)`);
                            }
                            for (const need of ['Start from the beginning', 'Back 10 seconds', phase === 'before playback' ? 'Next moment' : 'Previous moment', 'Share at this moment']) {
                                assert.ok(names.includes(need), `${where}: "${need}" is offered (${names.join(', ')})`);
                            }
                            if (phase === 'before playback') {
                                await tapOn('Start from the beginning');
                                await at(0, `${where}: Start`);
                            } else {
                                await tapOn('Back 10 seconds');
                                await at(0, `${where}: Back 10 seconds`);
                            }
                            // The list reads in both themes: its text against its own ground.
                            const ink = await pg.$eval('.ovv-timeline-menu .ovtl-btn', (b) => ({ fg: getComputedStyle(b).color, bg: getComputedStyle(b.parentElement).backgroundColor }));
                            const [hi, lo] = [luminance(ink.fg), luminance(ink.bg)].sort((a, b) => b - a);
                            assert.ok((hi + 0.05) / (lo + 0.05) >= 4.5, `${where}: options text contrast (${ink.fg} on ${ink.bg})`);
                            await pg.$eval('.ovv-timeline-menu', (n) => { n.open = false; });
                            const sb2 = await pg.box((await seekSliders(pg))[0]);
                            assert.ok(sb2 && sb2.height >= 20, `${where}: the seek slider stays usable`);
                        }
                    } finally { await pg.close(); }
                }
            }
        }
        process.stdout.write('video-timeline-chrome: every timeline action reachable, normal and 3.2:1, before and after playback, 390/1280, both themes\n');

        // Delivery failure keeps exactly one usable seek control: the Shared basic slider (timeline script or its
        // stylesheet missing; ov-timeline.js injects that stylesheet itself), native controls (player script
        // missing), or the timeline itself (MediaHub's video.css missing). A missing stylesheet never leaves a
        // 0 px replacement where the basic slider was.
        const usableSeek = async (pg, what) => {
            const seek = await seekSliders(pg);
            assert.equal(seek.length, 1, `${what}: exactly one seek slider`);
            const b = await pg.box(seek[0]);
            assert.ok(b && b.height >= 10 && b.width > 200, `${what}: the seek slider has a usable size (${JSON.stringify(b)})`);
        };
        for (const blocked of ['ov-timeline.js', 'player.js', 'ov-timeline.css', 'video.css']) {
            const fallback = await tab(browser, { routes: [{ url: (u) => new URL(u).pathname === '/' + blocked, respond: () => 'abort' }] });
            try {
                await fallback.goto(base);
                await ready(fallback);
                // The served fold never shows beside the native or basic scrubber: no Seek toggle, no second bar.
                assert.equal(await fallback.visible('.ovv-timeline-fold'), false, `${blocked} missing: the served fold stays hidden`);
                if (blocked === 'player.js') {
                    assert.equal((await seekSliders(fallback)).length, 0);
                    assert.equal(await fallback.$eval('#main', (v) => v.controls), true);
                    assert.ok(await fallback.$eval('[data-ovv-timeline]', (host) => host.hidden));
                    continue;
                }
                assert.equal(await fallback.$eval('#main', (v) => v.controls), false);
                if (blocked === 'ov-timeline.css') {
                    await fallback.waitFor(() => document.querySelector('[data-ovv-timeline]').dataset.ovvTimelineState === 'basic', undefined, { timeout: 8000 });
                }
                if (blocked === 'video.css') await barReady(fallback);
                await usableSeek(fallback, `${blocked} missing`);
                if (blocked !== 'video.css') {
                    assert.equal(await fallback.count('.ov-player-scrub'), 1, `${blocked} missing: the Shared basic slider stays`);
                    assert.ok(await fallback.$eval('[data-ovv-timeline]', (host) => host.hidden), `${blocked} missing: no timeline host shows`);
                }
            } finally { await fallback.close(); }
        }

        // A slow timeline stylesheet: the basic slider serves until it applies, then the timeline takes its place.
        {
            let release = null;
            const held = new Promise((ok) => { release = ok; });
            let got = null;
            const parked = new Promise((ok) => { got = ok; });
            const slow = await tab(browser, { routes: [{ url: (u) => new URL(u).pathname === '/ov-timeline.css', respond: async () => { got(); await held; } }] });
            try {
                await slow.goto(base, { until: 'domcontentloaded' });
                await parked;
                await ready(slow);
                await slow.waitFor(() => !!document.querySelector('[data-ovv-timeline] .ovtl-track'));
                await usableSeek(slow, 'timeline stylesheet in flight');
                assert.equal(await slow.count('.ov-player-scrub'), 1, 'the basic slider serves while the timeline stylesheet loads');
                release();
                await slow.waitFor(() => !!document.querySelector('.ov-player-bar .ovtl-track'), undefined, { timeout: 8000 });
                assert.equal(await slow.count('.ov-player-scrub'), 0);
                await usableSeek(slow, 'timeline stylesheet applied');
            } finally { release(); await slow.close(); }
        }
        process.stdout.write('video-timeline-chrome: one seek slider, reachable timeline actions at 390/1280, native/basic/stylesheet fallback, sprite and gap behavior\n');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        mediaServer.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
