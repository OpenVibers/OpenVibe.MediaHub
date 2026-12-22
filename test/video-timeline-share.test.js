'use strict';
// Plan-dvr §1/§4: the shared timeline bar's Share at this moment copies a wall-clock ?t=<ISO> link using the
// page's verified copy-time map (M71), and falls back to plain elapsed seconds without a map / outside ranges.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'video-timeline.js'), 'utf8');
const WALL = Date.UTC(2026, 11, 17, 10, 0, 0);
const MAP = `0:7000:${WALL},7000:12000:${WALL + 10000}`;

function load(extra = {}) {
    const ctx = {
        URL, Date, Number, String, JSON, Array, Map, Set, Math, RegExp, Error, Promise,
        window: {}, document: { querySelectorAll: () => [], querySelector: () => null },
        location: { href: 'https://openvibe.video/watch?v=5', search: '' },
        ...extra,
    };
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    return ctx;
}

(async () => {
    const ctx = load();
    const api = ctx.window.OpenVibeVideoTimeline;
    assert.ok(api, 'the page share helpers are exposed');
    const plain = (v) => JSON.parse(JSON.stringify(v));
    assert.deepStrictEqual(plain(api.parseTimeMap(MAP)), [[0, 7000, WALL], [7000, 12000, WALL + 10000]]);
    assert.deepStrictEqual(plain(api.parseTimeMap('0:10:NaN,bad,1:2:3')), [[1, 2, 3]]);
    assert.deepStrictEqual(plain(api.parseTimeMap('')), []);
    assert.strictEqual(api.wallClockAt(MAP, 4000), '2026-12-17T10:00:04.000Z');
    assert.strictEqual(api.wallClockAt(MAP, 7000), '2026-12-17T10:00:10.000Z', 'second part maps from its own wall base');
    assert.strictEqual(api.wallClockAt(MAP, 8000), '2026-12-17T10:00:11.000Z');
    assert.strictEqual(api.wallClockAt(MAP, 12000), null, 'outside a bounded target falls back, never extrapolating');
    assert.strictEqual(api.wallClockAt(MAP, -1), null);
    assert.strictEqual(api.wallClockAt('0:-1:' + WALL, 5000), '2026-12-17T10:00:05.000Z', 'unbounded flat map');
    assert.strictEqual(api.wallClockAt('0:10:bad', 5), null);

    const href = 'https://openvibe.video/watch?v=5&list=abc&t=12#chat';
    const isoUrl = new URL(api.shareMomentUrl(href, 4000, MAP));
    assert.strictEqual(isoUrl.searchParams.get('t'), '2026-12-17T10:00:04.000Z');
    assert.strictEqual(isoUrl.searchParams.get('v'), '5');
    assert.strictEqual(isoUrl.searchParams.get('list'), 'abc');
    assert.strictEqual(isoUrl.hash, '');
    assert.ok(isoUrl.href.includes('t=2026-12-17T10:00:04.000Z'), 'colons stay readable in the copied link');
    const elapsedUrl = new URL(api.shareMomentUrl(href, 4000, ''));
    assert.strictEqual(elapsedUrl.searchParams.get('t'), '4', 'no map: plain elapsed seconds');
    const outsideUrl = new URL(api.shareMomentUrl(href, 12000, MAP));
    assert.strictEqual(outsideUrl.searchParams.get('t'), '12', 'outside map: plain elapsed seconds');

    // Mounted on a page with the copy-time map: ov-timeline receives shareUrl using wall-clock.
    let captured = null;
    const video = { duration: 10, readyState: 1, currentTime: 0, paused: true, addEventListener() {} };
    const wrap = { querySelector: () => video, getAttribute: () => null, hasAttribute: () => false };
    const bar = {
        dataset: {}, getAttribute: () => '', classList: { toggle() {} },
        closest: () => wrap,
    };
    load({
        document: {
            querySelectorAll: (sel) => (sel === '[data-ovv-timeline]' ? [bar] : []),
            querySelector: (sel) => (sel === '[data-ovv-copy-time-map]' ? { getAttribute: () => MAP } : null),
        },
        location: { href: 'https://openvibe.video/watch?v=5', search: '' },
        window: {
            OpenVibeTimeline: {
                create: (el, opts) => { captured = opts; return { position: () => 0, setTimeline() {}, bindVideo() {}, seek() {} }; },
            },
        },
    });
    assert.ok(captured && typeof captured.shareUrl === 'function', 'mount passes shareUrl to ov-timeline');
    assert.strictEqual(new URL(captured.shareUrl(4000)).searchParams.get('t'), '2026-12-17T10:00:04.000Z');

    // An upload page without the map keeps the existing elapsed-seconds share link.
    let uploadCaptured = null;
    const uploadVideo = { duration: 10, readyState: 1, currentTime: 0, paused: true, addEventListener() {} };
    const uploadWrap = { querySelector: () => uploadVideo, getAttribute: () => null, hasAttribute: () => false };
    const uploadBar = {
        dataset: {}, getAttribute: () => '', classList: { toggle() {} },
        closest: () => uploadWrap,
    };
    load({
        document: { querySelectorAll: (sel) => (sel === '[data-ovv-timeline]' ? [uploadBar] : []), querySelector: () => null },
        window: {
            OpenVibeTimeline: {
                create: (el, opts) => { uploadCaptured = opts; return { position: () => 0, setTimeline() {}, bindVideo() {}, seek() {} }; },
            },
        },
    });
    assert.ok(uploadCaptured);
    assert.strictEqual(new URL(uploadCaptured.shareUrl(4000)).searchParams.get('t'), '4');

    console.log('video timeline share: wall-clock map ISO links and elapsed fallback');
})().catch((err) => { console.error(err); process.exit(1); });
