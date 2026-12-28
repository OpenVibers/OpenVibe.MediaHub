'use strict';
// This is the watch mount's own controller with inert synthetic metadata, not actual media: Video's timeline part,
// mounted the way OVPlayer.create mounts it, with the shared OVSeekPreview reading the snapshot.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const js = fs.readFileSync(path.join(__dirname, '../public/js/video-timeline.js'), 'utf8');
const seekPreview = fs.readFileSync(path.join(__dirname, '../node_modules/openvibe-shared/ov-seek-preview.js'), 'utf8');
const origin = 'https://media.fixture.invalid';
const index = origin + '/v1/timelines/fake';
const vtt = origin + '/fake.vtt';
const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));   // out of the vm's realm
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(setImmediate); };

// An inert DOM node: enough for the timeline to take the Shared scrubber's place in the player's bar.
function node(extra = {}) {
    return { style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, dataset: {},
        isConnected: true, setAttribute() {}, getAttribute: () => null, addEventListener() {}, append() {}, appendChild() {},
        prepend() {}, insertBefore() {}, replaceWith() {}, after() {}, focus() {}, querySelector: () => null,
        getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }), ...extra };
}

function rig({ labels = '', state, gate, owner, user, direct, hold, holdIndex, failFirst } = {}) {
    const attrs = new Map(Object.entries({ 'data-ov-labels': labels, 'data-ov-labels-state': state, 'data-ov-gate-state': gate, 'data-ov-labels-owner': owner }));
    if (gate) attrs.set('data-ov-gate', 'adult');
    // Shared's player around the video (#743): its bar's scrubber is the slot the timeline takes over.
    const scrub = node(), row = node();
    const player = node({ querySelector: (k) => k === '.ov-player-bar > .ov-player-scrub' ? scrub : k === '.ov-player-bar > .ov-player-row' ? row : null });
    row.closest = () => player;
    let wrap;
    const video = { duration: 12, readyState: 1, currentTime: 0, addEventListener() {}, closest: (k) => k === '.ov-player' ? player : k === '.ovv-player-wrap' ? wrap : null };
    const thumb = { style: { backgroundImage: '', removeProperty() { this.backgroundImage = ''; } }, classList: { add() {} } };
    const fold = { previousElementSibling: null, removed: false, contains: () => false, remove() { this.removed = true; },
        matches: (k) => k === '.ovv-timeline-fold', querySelector: (k) => k === '[data-ovv-timeline]' ? bar : null };
    wrap = { getAttribute: (k) => attrs.get(k) ?? null, hasAttribute: (k) => attrs.has(k), matches: () => true, nextElementSibling: fold,
        closest: () => null, querySelector: () => null };
    const parts = { '.ovtl-thumb': thumb, '.ovtl-track': node(), '.ovtl-controls': node(), '.ovtl-behind': node() };
    const bar = node({ isConnected: true, covered: false, classList: { toggle(k, v) { bar.covered = v; } },
        closest: (k) => k === '.ovv-timeline-fold' ? fold : null, querySelector: (k) => parts[k] || null,
        getAttribute: (k) => k === 'data-ovv-frames-url' ? index : null });
    const views = [], requests = [], waits = [], sprites = [], created = [], timers = [], indexWaits = [];
    let indexAsks = 0;
    let observe;
    // OVPlayer as the page has it: the preset's timeline part is the one video-timeline.js registers.
    const registered = new Map();
    const OVPlayer = { use(name, part) { registered.set(name, part); return OVPlayer; }, create(box, o) {
        created.push(o);
        const ctx = { box, media: video, data: o.data, player, preset: o.preset };
        const t = o.controls.timeline && registered.get('timeline').mount(ctx, { mode: 'vod' });
        return { preset: o.preset, ready: Promise.resolve(), part: (k) => (k === 'timeline' && t ? t.api : null) };
    } };
    const window = { OpenVibeNavbar: { session: { user } }, OpenVibePlayer: {}, OVPlayer, addEventListener() {},
        setTimeout: (f) => { timers.push(f); return timers.length; }, clearTimeout: (id) => { timers[id - 1] = null; }, OpenVibeTimeline: {
        create(_el, o) {
            views.push(o.timeline);
            return { setTimeline: (t) => views.push(t), bindVideo() {}, position: () => 0, setPosition() {}, chapters: () => [], destroy() {} };
        },
    } };
    const document = { readyState: 'complete', activeElement: null, createElement: () => node(), getElementById: () => null,
        querySelectorAll: (s) => s === '.ovv-player-wrap video[data-ov-player]' ? [video] : [], querySelector: () => null };
    const fetch = async (url, o) => {
        requests.push(url);
        if (url === index && failFirst && !indexAsks++) return { ok: false, status: 503 };
        if (url === index && holdIndex) await new Promise((resolve) => indexWaits.push(resolve));
        if (url === index) return { ok: true, json: async () => ({
            ranges: [{ from_ms: 0, to_ms: 12000 }],
            gaps: [{ from_ms: 5000, to_ms: 6000, reason: 'restart' }],
            markers: [{ at_ms: 5000, kind: 'restart' }],
            ...(direct ? { frames: { recent: [{ at_ms: 4000, url: '/still.svg' }] } }
                : { thumbnails: { vtt_url: '/fake.vtt' } }),
        }) };
        assert.equal(url, vtt);
        if (hold) await new Promise((resolve) => waits.push({ resolve, signal: o.signal }));
        return { ok: true, text: async () => 'WEBVTT\n\n00:00:00.000 --> 00:00:12.000\n/sprite.svg#xywh=0,0,160,90\n' };
    };
    class FakeImage {
        constructor() { this.naturalWidth = 160; this.naturalHeight = 90; }
        set src(url) { this.url = url; sprites.push(this); }
    }
    class FakeObserver {
        constructor(cb) { observe = cb; }
        observe(target, o) { assert.equal(target, wrap); assert.ok(o.attributeFilter.includes('data-ov-gate-state')); }
    }
    // The timeline's stylesheet has applied: its slider has a height, so the timeline replaces the scrubber.
    const context = vm.createContext({ window, document, location: new URL('https://video.fixture.invalid/'), getComputedStyle: () => ({ height: '28px' }),
        URL, AbortController, fetch, MutationObserver: FakeObserver, Image: FakeImage, setTimeout() {} });
    vm.runInContext(seekPreview, context);
    vm.runInContext(js, context);
    return { requests, waits, sprites, thumb, bar, fold, created, timers, indexWaits, frames: () => views.at(-1)?.frames, last: () => views.at(-1),
        state(label, age) {
            attrs.set('data-ov-labels-state', label);
            if (age) { attrs.set('data-ov-gate-state', age); attrs.set('data-ov-gate', 'adult'); }
            if (observe) observe();
        } };
}

(async () => {
    for (const direct of [true, false]) for (const state of [undefined, 'blur', 'hide']) {
        const f = rig({ labels: 'spoilers', state, direct }); await flush();
        assert.equal(f.created[0].preset, 'recording', 'the player is OVPlayer.create with preset recording');
        assert.equal(f.bar.dataset.ovvTimelineState, 'on', 'the timeline took the scrubber\'s place in the paired player');
        assert.equal(f.fold.removed, true, 'its emptied fold went with it');
        assert.equal(f.bar.covered, true, 'unresolved/blur/hidden follows the real paired player');
        assert.equal(f.frames(), undefined);
        assert.deepEqual(f.requests, [index], 'time metadata may load without a storyboard fetch');
        assert.equal(f.sprites.length, 0);
        f.state('shown'); await flush();
        if (!direct) { assert.equal(f.frames(), undefined, 'decode first'); f.sprites[0].onload(); await flush(); }
        assert.ok(f.frames());
        f.thumb.style.backgroundImage = 'url(solid-green-fixture.svg)';
        f.state('blur');
        assert.equal(f.frames(), undefined);
        assert.equal(f.thumb.style.backgroundImage, '', 'an open preview clears immediately');
    }
    for (const state of ['show', 'shown']) {
        const f = rig({ labels: '18+,spoilers', state, direct: true }); await flush();
        assert.equal(f.frames(), undefined, 'even a Show decision waits for the age gate');
        f.state('blur', 'open');
        assert.equal(f.frames(), undefined, 'age confirmation does not override blur');
        f.state('shown', 'open');
        assert.ok(f.frames()?.recent.length);
        f.state('shown', 'locked');
        assert.equal(f.frames(), undefined);
    }
    for (const state of [{}, { labels: '18+', state: 'show', gate: 'open' },
        { labels: '18+', state: 'show', owner: '@Owner', user: { username: 'OWNER' } }]) {
        const f = rig({ ...state, direct: true }); await flush();
        assert.ok(f.frames()?.recent.length);
    }
    const late = rig({ labels: '18+', state: 'show', gate: 'open', hold: true }); await flush();
    late.state('show', 'locked');
    late.waits[0].resolve(); await flush();
    assert.equal(late.waits[0].signal.aborted, true);
    assert.equal(late.sprites.length, 0, 'late VTT cannot start decoding after cover');
    late.state('show', 'open'); await flush();
    late.waits[1].resolve(); await flush();
    assert.equal(late.sprites.length, 1);
    late.state('blur', 'open');
    late.sprites[0].onload(); late.sprites[0].onerror(); await flush();
    assert.equal(late.frames(), undefined, 'late decoder does not repaint');
    assert.equal(late.sprites.length, 1, 'late error cannot retry behind cover');
    late.state('shown', 'open'); await flush();
    late.waits[2].resolve(); await flush();
    late.sprites[1].onload(); await flush();
    assert.ok(late.frames()?.sheets[0]?.verified);
    // The snapshot's ranges, gaps and markers are time, not pictures: a gate that closes while Media is still answering,
    // or between a failed answer and its retry, still gets them onto the bar (only the pictures wait for the gate).
    const slow = rig({ labels: 'spoilers', state: 'shown', holdIndex: true }); await flush();
    slow.state('blur'); await flush();
    for (const resolve of slow.indexWaits.splice(0)) resolve();
    await flush();
    assert.deepEqual(plain(slow.last().gaps), [{ from: 5000, to: 6000, reason: 'restart' }], 'a slow snapshot still draws its gaps after the gate closed');
    assert.deepEqual(plain(slow.last().markers), [{ at_ms: 5000, kind: 'restart' }], 'and its markers');
    assert.equal(slow.frames(), undefined, 'but no pictures behind the cover');
    assert.equal(slow.requests.filter((u) => u === vtt).length, 0, 'and no storyboard was asked for behind it');
    const flaky = rig({ labels: 'spoilers', state: 'shown', failFirst: true }); await flush();
    assert.equal(flaky.last()?.gaps, undefined, 'the first answer failed');
    flaky.state('blur'); await flush();
    for (const f of flaky.timers.splice(0)) if (f) f();
    await flush();
    assert.deepEqual(plain(flaky.last().gaps), [{ from: 5000, to: 6000, reason: 'restart' }], 'the retry after a 503 still runs behind a closed gate');
    assert.equal(flaky.frames(), undefined);
    assert.equal(flaky.requests.filter((u) => u === vtt).length, 0);
    console.log('watch storyboard gates: cold, hide/blur/Show, 18+ combined, owner, plain, relock, delayed VTT/sprite, and time data behind a closed gate passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
