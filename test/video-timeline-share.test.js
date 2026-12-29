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

    // The real mount (#743's Shared player bar around the video, built by OVPlayer.create with Video's timeline part):
    // ov-timeline receives a shareUrl that reads the page's map when Share is pressed.
    const node = (extra = {}) => ({ style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} },
        dataset: {}, isConnected: true, setAttribute() {}, getAttribute: () => null, addEventListener() {}, append() {}, appendChild() {},
        prepend() {}, insertBefore() {}, replaceWith() {}, after() {}, focus() {}, querySelector: () => null, contains: () => true,
        getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }), ...extra });
    function mountWith(mapQuery) {
        let opts = null;
        const scrub = node(), row = node();
        const player = node({ querySelector: (k) => (k === '.ov-player-bar > .ov-player-scrub' ? scrub : k === '.ov-player-bar > .ov-player-row' ? row : null) });
        row.closest = () => player;
        let wrap = null, bar = null;
        const video = node({ duration: 10, readyState: 1, currentTime: 0, paused: true, closest: (k) => (k === '.ov-player' ? player : k === '.ovv-player-wrap' ? wrap : null) });
        wrap = node({ matches: () => true, hasAttribute: () => false, closest: () => null, nextElementSibling: null,
            querySelector: (k) => (k === 'video[data-ov-player]' ? video : k === '[data-ovv-timeline]' ? bar : null) });
        const parts = { '.ovtl-track': node(), '.ovtl-controls': node(), '.ovtl-behind': node() };
        bar = node({ closest: (k) => (k === '.ovv-player-wrap' ? wrap : null), querySelector: (k) => parts[k] || null });
        const registered = new Map();
        const OVPlayer = { use(name, part) { registered.set(name, part); return OVPlayer; }, create(box, o) {
            const ctx = { box, media: video, data: o.data, player, preset: o.preset };
            if (o.controls.timeline) registered.get('timeline').mount(ctx, { mode: 'vod' });
            return { preset: o.preset, ready: Promise.resolve(), part: () => null };
        } };
        load({
            document: { readyState: 'complete', activeElement: null, createElement: () => node(), getElementById: () => null,
                querySelectorAll: (sel) => (sel === '.ovv-player-wrap video[data-ov-player]' ? [video] : []), querySelector: mapQuery },
            location: { href: 'https://openvibe.video/v/5', search: '' },
            getComputedStyle: () => ({ height: '28px' }), setTimeout() {}, MutationObserver: class { observe() {} },
            window: { addEventListener() {}, OpenVibePlayer: {}, OVPlayer, OpenVibeTimeline: {
                create: (el, o) => { opts = o; return { position: () => 0, setPosition() {}, setTimeline() {}, bindVideo() {}, seek() {}, chapters: () => [], destroy() {} }; },
            } },
        });
        return { opts, bar };
    }
    let mapAttr = MAP;
    const withMap = mountWith((sel) => (sel === '[data-ovv-copy-time-map]' ? { getAttribute: () => mapAttr } : null));
    assert.ok(withMap.opts && typeof withMap.opts.shareUrl === 'function', 'mount passes shareUrl to ov-timeline');
    assert.strictEqual(new URL(withMap.opts.shareUrl(4000)).searchParams.get('t'), '2026-12-17T10:00:04.000Z');
    mapAttr = `0:-1:${WALL + 60000}`;
    assert.strictEqual(new URL(withMap.opts.shareUrl(4000)).searchParams.get('t'), '2026-12-17T10:01:04.000Z', 'the map is read when Share is pressed');

    // An upload page has no Copy link at time map: the existing elapsed-seconds share link.
    const upload = mountWith(() => null);
    assert.ok(upload.opts);
    assert.strictEqual(new URL(upload.opts.shareUrl(4000)).searchParams.get('t'), '4');

    // CI on b2765cd3 (watch-storyboard-gates): a lookup that answers something without getAttribute threw inside
    // mount, so the timeline and its storyboard gates never mounted. It now means "no map", and the bar still mounts.
    const odd = mountWith(() => ({ duration: 12 }));
    assert.strictEqual(odd.bar.dataset.ovvTimelineMounted, '1', 'the bar still mounts');
    assert.ok(odd.opts, 'the timeline is still created');
    assert.strictEqual(new URL(odd.opts.shareUrl(4000)).searchParams.get('t'), '4', 'no usable map: elapsed seconds');
    const throwing = mountWith((sel) => { if (sel === '[data-ovv-copy-time-map]') throw new Error('detached'); return null; });
    assert.strictEqual(new URL(throwing.opts.shareUrl(4000)).searchParams.get('t'), '4', 'a failing lookup is no map either');

    console.log('video timeline share: wall-clock map ISO links and elapsed fallback');
})().catch((err) => { console.error(err); process.exit(1); });
