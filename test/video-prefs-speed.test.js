'use strict';
// The watch player's speed (public/js/video-prefs.js) with the real openvibe-shared player-prefs.js and
// ov-player-core.js in a vm: a stand-in <video> whose ratechange comes a task later, as a browser's does, and a
// held answer from the account's copy of the prefs (Network /api/themes/me/player).
//
// 1. Opening a page applies the saved speed without storing it again as a new choice: a newer speed chosen on
//    another device (the account's copy) still wins when it arrives, and is not overwritten there.
// 2. A speed the person picks is stored; the catch-up speed (1.1) is not.
// 3. Without ov-player-core.js (it failed to load) the saved speed and the captions still apply, as before it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const shared = (f) => fs.readFileSync(path.join(__dirname, '../node_modules/openvibe-shared', f), 'utf8');
const prefsJs = shared('player-prefs.js');
const coreJs = shared('ov-player-core.js');
const videoPrefsJs = fs.readFileSync(path.join(__dirname, '../public/js/video-prefs.js'), 'utf8');
const tick = async () => { for (let i = 0; i < 6; i++) await new Promise(setImmediate); };

function rig({ saved, account, core = true, tracks = [] }) {
    const timers = [], puts = [], gets = [], attached = [];
    const listeners = new Map();
    let rate = 1;
    const video = {
        volume: 1, muted: false, isConnected: true, textTracks: tracks,
        get playbackRate() { return rate; },
        // A browser queues ratechange as a task: listeners added right after the write still hear it.
        set playbackRate(v) { if (v !== rate) { rate = v; setImmediate(() => (listeners.get('ratechange') || []).forEach((f) => f({ type: 'ratechange' }))); } },
        addEventListener(t, f) { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(f); },
        removeEventListener(t, f) { listeners.set(t, (listeners.get(t) || []).filter((g) => g !== f)); },
        matches: (k) => k === 'video, audio',
        closest: (k) => (k === '.ovv-player-wrap' ? wrap : null),
        querySelectorAll: () => [],
        hasAttribute: () => false,
    };
    const wrap = { parentNode: null, classList: { toggle() {} }, isConnected: true, matches: () => false, querySelector: () => video };
    video.parentElement = wrap;
    const store = { ov_player_prefs: JSON.stringify(saved) };
    const context = {
        localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } },
        OpenVibeNavbar: { token: () => 'fixture-token' },
        fetch(url, o = {}) {
            if (o.method === 'PUT') { puts.push(JSON.parse(o.body)); return Promise.resolve({ ok: true }); }
            return new Promise((resolve) => gets.push(() => resolve({ ok: true, json: async () => ({ player: account }) })));
        },
        setTimeout: (f) => { timers.push(f); return timers.length; },
        clearTimeout: (id) => { timers[id - 1] = null; },
        setInterval: () => 0, clearInterval() {},
        addEventListener() {}, dispatchEvent() {}, CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
        OVCaptions: { attach: (el, o) => { attached.push({ el, o }); return { element: { querySelector: () => null }, setTracks() {}, destroy() {} }; } },
        console,
        document: { readyState: 'complete', cookie: '', currentScript: null, querySelectorAll: (k) => (k === 'video[data-ov-player]' ? [video] : []) },
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(prefsJs, context);
    if (core) vm.runInContext(coreJs, context);
    vm.runInContext(videoPrefsJs, context);
    return {
        video, puts, gets, attached, context,
        prefs: () => JSON.parse(JSON.stringify(context.OVPlayerPrefs._state())),
        // As video-timeline.js builds it, with only the speed part in play (the bar, captions and timeline stay out).
        create: () => context.OVPlayer.create(wrap, { preset: 'recording', controls: { player: false, captions: false, timeline: false } }).ready,
        answer: () => gets.splice(0).forEach((f) => f()),
        flushPush: () => timers.splice(0).forEach((f) => f && f()),
    };
}

(async () => {
    const now = Date.now();

    // 1. Saved here 1.5x (older); chosen 2x on another device since (the account's copy is newer).
    {
        const r = rig({ saved: { v: { rate: 1.5 }, at: { rate: now - 20000 } }, account: { v: { rate: 2 }, at: { rate: now - 10000 } } });
        const handle = await r.create();
        assert.deepEqual([...handle.parts], ['prefs'], 'the speed is the player\'s prefs part');
        assert.equal(r.video.playbackRate, 1.5, 'the saved speed applies at the start');
        await tick();   // the ratechange of that start
        assert.equal(r.prefs().at.rate, now - 20000, 'applying the saved speed does not stamp it as a new choice');
        r.answer();
        await tick();
        assert.equal(r.prefs().v.rate, 2, 'the newer speed from the account wins');
        assert.equal(r.video.playbackRate, 2, 'and the player takes it');
        await tick();
        r.flushPush();
        await tick();
        for (const body of r.puts) assert.notEqual(body.v.rate, 1.5, 'the account is never sent the older speed as the newest');
    }

    // 2. A speed the person picks is stored with a new stamp; the catch-up speed is not.
    {
        const r = rig({ saved: { v: { rate: 1.5 }, at: { rate: now - 20000 } }, account: { v: {}, at: {} } });
        await r.create();
        await tick();
        r.video.playbackRate = 1.75;
        await tick();
        assert.equal(r.prefs().v.rate, 1.75, 'a picked speed is stored');
        assert.ok(r.prefs().at.rate >= now, 'with a new stamp');
        r.video.playbackRate = 1.1;
        await tick();
        assert.equal(r.prefs().v.rate, 1.75, 'catch-up (1.1) is not a choice');
    }

    // 3. ov-player-core.js did not load: the saved speed, a picked speed and the captions still work on the video.
    {
        const track = { kind: 'captions', language: 'en', label: 'English', mode: 'disabled', cues: [{ startTime: 1, endTime: 2, text: 'Hello' }], addEventListener() {} };
        const r = rig({ saved: { v: { rate: 1.5 }, at: { rate: now - 20000 } }, account: { v: {}, at: {} }, core: false, tracks: [track] });
        assert.equal(r.context.OVPlayer, undefined);
        assert.equal(r.video.playbackRate, 1.5, 'the saved speed applies without the one player');
        await tick();
        assert.equal(r.prefs().at.rate, now - 20000, 'and is not stamped again');
        r.video.playbackRate = 2;
        await tick();
        assert.equal(r.prefs().v.rate, 2, 'a picked speed is stored without the one player');
        assert.equal(r.attached.length, 1, 'the captions attach without the one player');
        assert.equal(r.attached[0].o.tracks[0].cues[0].text, 'Hello');
    }

    console.log('video-prefs-speed: saved speed is not restamped, a newer account speed wins, picks are stored, no core still works');
})().catch((e) => { console.error(e); process.exit(1); });
