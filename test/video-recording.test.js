'use strict';
/**
 * A stream recorded in parts is one video on openvibe.video (owner, 2026-10-27: "instead of 'The stream was recorded in
 * 2 parts: Part 1 (this one) · Part 2' it should automatically just have them as a single vod … that seeks just fine").
 * Once Live answers a joined recording (OpenVibe.Media docs/recordings.md):
 * - a later part's page sends people to the whole video at the second it starts (301, ?t carried over);
 * - the whole video's page plays the joined playlist, says no "Part 1 · Part 2", shows the whole length;
 * - its chat replay is every part's, in the video's time (the gap between parts left out);
 * - its Download menu offers one file per recorded session, named by where it sits in the video;
 * - its clip form sends recording_time, so the clip is placed on the recording (across a join too).
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// The watch page's own timeline script, mounted on an inert player bar (by OVPlayer.create, with Video's timeline
// part): returns the shareUrl it hands ov-timeline, with the Copy link at time map taken from the served page exactly
// as the browser would find it.
const timelineJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'video-timeline.js'), 'utf8');
function timelineShareOf(pageHtml, href) {
    const map = (/<button[^>]*data-ovv-copy-time="[^"]*"[^>]*data-ovv-copy-time-map="([^"]+)"/.exec(pageHtml) || [])[1];
    const node = (extra = {}) => ({ style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} },
        dataset: {}, isConnected: true, setAttribute() {}, getAttribute: () => null, addEventListener() {}, append() {}, appendChild() {},
        prepend() {}, insertBefore() {}, replaceWith() {}, after() {}, focus() {}, querySelector: () => null, contains: () => true,
        getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }), ...extra });
    const scrub = node(), row = node();
    const player = node({ querySelector: (k) => (k === '.ov-player-bar > .ov-player-scrub' ? scrub : k === '.ov-player-bar > .ov-player-row' ? row : null) });
    row.closest = () => player;
    let wrap = null, bar = null;
    const video = node({ duration: 1899, readyState: 1, currentTime: 0, closest: (k) => (k === '.ov-player' ? player : k === '.ovv-player-wrap' ? wrap : null) });
    wrap = node({ matches: () => true, hasAttribute: () => false, closest: () => null, nextElementSibling: null,
        querySelector: (k) => (k === 'video[data-ov-player]' ? video : k === '[data-ovv-timeline]' ? bar : null) });
    const parts = { '.ovtl-track': node(), '.ovtl-controls': node(), '.ovtl-behind': node() };
    bar = node({ closest: (k) => (k === '.ovv-player-wrap' ? wrap : null), querySelector: (k) => parts[k] || null });
    const registered = new Map();
    const OVPlayer = { use(name, part) { registered.set(name, part); return OVPlayer; }, create(box, o) {
        if (o.controls.timeline) registered.get('timeline').mount({ box, media: video, data: o.data, player, preset: o.preset }, { mode: 'vod' });
        return { preset: o.preset, ready: Promise.resolve(), part: () => null };
    } };
    let opts = null;
    const u = new URL(href);
    vm.runInNewContext(timelineJs, {
        URL, Date, Number, String, JSON, Math, setTimeout() {}, getComputedStyle: () => ({ height: '28px' }), MutationObserver: class { observe() {} },
        location: { href, search: u.search, origin: u.origin },
        document: { readyState: 'complete', activeElement: null, createElement: () => node(), getElementById: () => null,
            querySelectorAll: (sel) => (sel === '.ovv-player-wrap video[data-ov-player]' ? [video] : []),
            querySelector: (sel) => (sel === '[data-ovv-copy-time-map]' && map ? { getAttribute: (k) => (k === 'data-ovv-copy-time-map' ? map : null) } : null) },
        window: { addEventListener() {}, OpenVibePlayer: {}, OVPlayer, OpenVibeTimeline: {
            create: (_el, o) => { opts = o; return { position: () => 0, setPosition() {}, setTimeline() {}, bindVideo() {}, seek() {}, chapters: () => [], destroy() {} }; },
        } },
    });
    assert.ok(opts && typeof opts.shareUrl === 'function', 'the timeline mounted with a Share link');
    return (atMs) => new URL(opts.shareUrl(atMs));
}

const usernameOf = (auth) => {
    const tok = String(auth || '').replace(/^Bearer /, '');
    try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8')).username || null; } catch { return null; }
};

function startLive() {
    const parts = [{ vod_id: 6025, start_sec: 0, duration_sec: 678, gap_before_sec: 0, stream_offset_sec: 28 },
        { vod_id: 6026, start_sec: 678, duration_sec: 1221, gap_before_sec: 3, stream_offset_sec: 709 }];
    const recording = { id: 'med_REC', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 0, parts };
    const vods = {
        6025: { id: 6025, stream_id: 2795, title: 'BIRD DRAMA', description: '', duration_seconds: 1899, part_duration_seconds: 678, created_at: '2026-10-26T20:54:07.000Z',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
            playback_url: 'https://openvibe.media/v/6025', file_url: 'https://openvibe.media/v/6025', file_path: 'vod_6025.mp4',
            hls_url: 'https://openvibe.media/o/med_REC/master.m3u8', visibility: 'public', username: 'Maticus', display_name: 'Maticus', recording },
        6026: { id: 6026, stream_id: 2795, title: 'BIRD DRAMA (Part 2)', duration_seconds: 1221, created_at: '2026-10-26T21:05:28.000Z', part: 2,
            playback_url: 'https://openvibe.media/v/6026', file_url: 'https://openvibe.media/v/6026', visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { ...recording, start_sec: 678 } },
        6027: { id: 6027, stream_id: 2795, title: 'BIRD DRAMA (broken join)', duration_seconds: 1899, created_at: '2026-10-26T20:54:07.000Z',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
            playback_url: 'https://openvibe.media/v/6027', file_url: 'https://openvibe.media/v/6027', file_path: 'vod_6027.mp4',
            visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC2', vod_id: 6027, joined: true, duration_seconds: 1899, start_sec: 0, parts: [
                { vod_id: 6027, start_sec: 0, duration_sec: 678, stream_offset_sec: 28 },
                { vod_id: 6028, start_sec: 678, duration_sec: 1221 },
            ] } },
        6029: { id: 6029, stream_id: 2795, title: 'BIRD DRAMA (no parts list)', duration_seconds: 1899, created_at: '2026-10-26T20:54:07.000Z',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
            playback_url: 'https://openvibe.media/v/6029', file_url: 'https://openvibe.media/v/6029', file_path: 'vod_6029.mp4',
            visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC3', vod_id: 6029, joined: true, duration_seconds: 1899, start_sec: 0 } },
        6042: { id: 6042, stream_id: 2795, title: 'BIRD DRAMA (parts not a list)', duration_seconds: 1899, created_at: '2026-10-26T20:54:07.000Z',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
            playback_url: 'https://openvibe.media/v/6042', file_url: 'https://openvibe.media/v/6042', file_path: 'vod_6042.mp4',
            visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC4', vod_id: 6042, joined: true, duration_seconds: 1899, start_sec: 0, parts: 'nope' } },
        6031: { id: 6031, stream_id: 2795, title: 'BIRD DRAMA (part with no offset)', duration_seconds: 1221, created_at: '2026-10-26T21:05:28.000Z',
            playback_url: 'https://openvibe.media/v/6031', file_url: 'https://openvibe.media/v/6031', visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC5', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 678, parts: [
                { vod_id: 6031, start_sec: 678, duration_sec: 1221 },
            ] } },
        6032: { id: 6032, stream_id: 2795, title: 'BIRD DRAMA (part with no duration)', created_at: '2026-10-26T21:05:28.000Z',
            playback_url: 'https://openvibe.media/v/6032', file_url: 'https://openvibe.media/v/6032', visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC6', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 678, parts: [
                { vod_id: 6032, start_sec: 678, stream_offset_sec: 709 },
            ] } },
        6033: { id: 6033, stream_id: 2795, title: 'BIRD DRAMA (part with blank offset)', duration_seconds: 1221, created_at: '2026-10-26T21:05:28.000Z',
            playback_url: 'https://openvibe.media/v/6033', file_url: 'https://openvibe.media/v/6033', visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC7', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 678, parts: [
                { vod_id: 6033, start_sec: 678, duration_sec: 1221, stream_offset_sec: '' },
            ] } },
        6034: { id: 6034, stream_id: 2795, title: 'BIRD DRAMA (part with negative offset)', duration_seconds: 1221, created_at: '2026-10-26T21:05:28.000Z',
            playback_url: 'https://openvibe.media/v/6034', file_url: 'https://openvibe.media/v/6034', visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC8', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 678, parts: [
                { vod_id: 6034, start_sec: 678, duration_sec: 1221, stream_offset_sec: -5 },
            ] } },
        6040: { id: 6040, stream_id: 2795, title: 'BIRD DRAMA (verified parts around a hole)', duration_seconds: 1278, created_at: '2026-10-26T20:54:07.000Z',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
            playback_url: 'https://openvibe.media/v/6040', file_url: 'https://openvibe.media/v/6040', file_path: 'vod_6040.mp4',
            visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC40', vod_id: 6040, joined: true, duration_seconds: 1278, start_sec: 0, parts: [
                { vod_id: 6040, start_sec: 0, duration_sec: 678, stream_offset_sec: 28 },
                { vod_id: 6041, start_sec: 678, duration_sec: 100, gap_before_sec: 3 },
                { vod_id: 6042, start_sec: 778, duration_sec: 500, stream_offset_sec: 810 },
            ] } },
        6028: { id: 6028, stream_id: 2795, title: 'BIRD DRAMA (one verified part)', duration_seconds: 1899, created_at: '2026-10-26T20:54:07.000Z',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
            playback_url: 'https://openvibe.media/v/6028', file_url: 'https://openvibe.media/v/6028', file_path: 'vod_6028.mp4',
            visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC9', vod_id: 6028, joined: true, duration_seconds: 1899, start_sec: 0, parts: [
                { vod_id: 6028, start_sec: 0, duration_sec: 678, stream_offset_sec: 28 },
                { vod_id: 6029, start_sec: 678, duration_sec: 1221 },
            ] } },
        6030: { id: 6030, stream_id: 2795, title: 'BIRD DRAMA (producer-confirmed restart)', duration_seconds: 1899, created_at: '2026-10-26T20:54:07.000Z',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
            playback_url: 'https://openvibe.media/v/6030', file_url: 'https://openvibe.media/v/6030', file_path: 'vod_6030.mp4',
            visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_RECR', vod_id: 6030, joined: true, duration_seconds: 1899, start_sec: 0, parts: [
                { vod_id: 6030, start_sec: 0, duration_sec: 678, stream_offset_sec: 28 },
                { vod_id: 6032, start_sec: 678, duration_sec: 1221, stream_offset_sec: 709, why: 'restart' },
            ] } },
        6036: { id: 6036, stream_id: 2795, title: 'BIRD DRAMA (blank and negative offsets)', duration_seconds: 1899, created_at: '2026-10-26T20:54:07.000Z',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
            playback_url: 'https://openvibe.media/v/6036', file_url: 'https://openvibe.media/v/6036', file_path: 'vod_6036.mp4',
            visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_RECB', vod_id: 6036, joined: true, duration_seconds: 1899, start_sec: 0, parts: [
                { vod_id: 6036, start_sec: 0, duration_sec: 678, stream_offset_sec: 28 },
                { vod_id: 6037, start_sec: 678, duration_sec: 1221, stream_offset_sec: '' },
                { vod_id: 6038, start_sec: 1899, duration_sec: 100, stream_offset_sec: -50 },
            ] } },
        6038: { id: 6038, stream_id: 2795, title: 'BIRD DRAMA (part with a watch id)', duration_seconds: 1221, created_at: '2026-10-26T21:05:28.000Z', watch_id: 'PartWatch38',
            playback_url: 'https://openvibe.media/v/6038', file_url: 'https://openvibe.media/v/6038', visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 678, parts: [
                { vod_id: 6038, start_sec: 678, duration_sec: 1221, stream_offset_sec: 709 },
            ] } },
        6037: { id: 6037, stream_id: 2795, title: 'BIRD DRAMA (two verified parts and a blank-offset third)', duration_seconds: 1899, created_at: '2026-10-26T20:54:07.000Z',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
            playback_url: 'https://openvibe.media/v/6037', file_url: 'https://openvibe.media/v/6037', file_path: 'vod_6037.mp4',
            visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC37', vod_id: 6037, joined: true, duration_seconds: 1899, start_sec: 0, parts: [
                { vod_id: 6037, start_sec: 0, duration_sec: 678, stream_offset_sec: 28 },
                { vod_id: 6038, start_sec: 678.5, duration_sec: 1221, stream_offset_sec: 709 },
                { vod_id: 6039, start_sec: 1899, duration_sec: 100, stream_offset_sec: '' },
            ] } },
        6041: { id: 6041, stream_id: 2795, title: 'BIRD DRAMA (joined, no verified parts)', duration_seconds: 1899, created_at: '2026-10-26T20:54:07.000Z',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
            playback_url: 'https://openvibe.media/v/6041', file_url: 'https://openvibe.media/v/6041', file_path: 'vod_6041.mp4',
            visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC41', vod_id: 6041, joined: true, duration_seconds: 1899, start_sec: 0, parts: [
                { vod_id: 6041, start_sec: 0, duration_sec: 678 },
                { vod_id: 6042, start_sec: 678, duration_sec: 1221, stream_offset_sec: '' },
            ] } },
        6043: { id: 6043, stream_id: 2795, title: 'BIRD DRAMA (split part page)', duration_seconds: 1221, created_at: '2026-10-26T21:05:28.000Z',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 709,
            playback_url: 'https://openvibe.media/v/6043', file_url: 'https://openvibe.media/v/6043', file_path: 'vod_6043.mp4',
            visibility: 'public', username: 'Maticus', display_name: 'Maticus',
            recording: { id: 'med_REC43', vod_id: 6043, joined: false, duration_seconds: 1221, start_sec: 0, parts: [] } },
    };
    const at = (sec) => new Date(Date.parse('2026-10-26T20:53:39Z') + sec * 1000).toISOString();
    const messages = [
        { message_type: 'chat', timestamp: at(100), username: 'a', display_name: 'A', message: 'in part one' },
        { message_type: 'chat', timestamp: at(707.5), username: 'b', display_name: 'B', message: 'in the gap' },
        { message_type: 'chat', timestamp: at(706.5), username: 'b2', display_name: 'B2', message: 'just inside the gap' },
        { message_type: 'chat', timestamp: at(720), username: 'c', display_name: 'C', message: 'in part two' },
    ];
    const calls = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            calls.push({ method: req.method, path: url.pathname + url.search, who: usernameOf(req.headers.authorization), body: raw ? JSON.parse(raw) : null });
            const v = /^\/api\/vods\/(\d+)$/.exec(url.pathname);
            if (v && req.method === 'GET') {
                const vod = vods[v[1]];
                if (!vod) return json(404, { error: 'not found' });
                // Live stamps its fresh authority read; chapter VTT deliberately refuses an unstamped detail.
                if (url.searchParams.get('fresh') === '1') res.setHeader('x-ov-fresh-read', '1');
                return json(200, { vod, clips: [] });
            }
            if (url.pathname === '/api/chat/2795/replay') return json(200, { messages });
            if (url.pathname === '/api/rundown/e/2795') return json(200, { episode: { chapters: [{ sec: 100, title: 'Part one topic' }, { sec: 707.5, title: 'In the gap' }, { sec: 800, title: 'Part two topic' }] } });
            if (url.pathname === '/api/chat/2795/events') return json(200, { events: [{ kind: 'device', device: 'phone', timestamp: at(900) }, { kind: 'device', device: 'tablet', timestamp: at(707.5) }] });
            const d = /^\/api\/vods\/(\d+)\/download-url$/.exec(url.pathname);
            if (d) return json(200, { url: `https://openvibe.media/v/${d[1]}?download=1&name=${encodeURIComponent(url.searchParams.get('name') || '')}` });
            if (req.method === 'POST' && url.pathname === '/api/vods/clips') return json(201, { clip: { id: 701, vod_id: 6025, status: 'ready' } });
            return json(404, { error: 'not found' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) })));
}

function vreq(base, path, { method = 'GET', cookie, form } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        if (method !== 'GET') h['sec-fetch-site'] = 'same-origin';
        let data;
        if (form) { data = Buffer.from(new URLSearchParams(form).toString()); h['content-type'] = 'application/x-www-form-urlencoded'; h['content-length'] = data.length; }
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    const sam = t.network.addUser('sam');
    const samCookie = t.signIn(sam);

    await check('a later part sends people to the whole video at its second', async () => {
        let r = await vreq(t.base, '/v/6026');
        assert.strictEqual(r.status, 301);
        assert.strictEqual(r.headers.location, '/v/6025?t=678');
        r = await vreq(t.base, '/v/6026?t=10&list=pl_1');
        assert.strictEqual(r.headers.location, '/v/6025?t=688&list=pl_1', '?t into the part is carried over');
        r = await vreq(t.base, '/v/6026?t=2026-10-26T21%3A06%3A59Z');
        assert.strictEqual(r.headers.location, '/v/6025?t=769', 'a wall-clock inside part 2 (stream second 800) lands at its whole-video second (M57)');
        r = await vreq(t.base, '/v/6026?t=2026-10-26T20%3A55%3A19Z');
        assert.strictEqual(r.headers.location, '/v/6025?t=678', 'a wall-clock before this part clamps to the part\'s first whole-video second');
        r = await vreq(t.base, '/v/6026?t=-5s&list=pl_1');
        assert.strictEqual(r.headers.location, '/v/6025?t=1894&list=pl_1', 'a relative seek counts from the whole video\'s end, list carried over');
        r = await vreq(t.base, '/v/6031?t=2026-10-26T21%3A06%3A59Z');
        assert.strictEqual(r.headers.location, '/v/6025?t=678', 'a part with no verified stream offset lands at its known start, never a guessed translation (re-check 17:06)');
        r = await vreq(t.base, '/v/6032?t=2026-10-26T21%3A06%3A59Z');
        assert.strictEqual(r.headers.location, '/v/6025?t=678', 'a part with unknown duration is likewise untranslated');
        r = await vreq(t.base, '/v/6033?t=2026-10-26T21%3A06%3A59Z');
        assert.strictEqual(r.headers.location, '/v/6025?t=678', 'a blank stream offset is unverified timing, not zero (re-check 17:19)');
        r = await vreq(t.base, '/v/6034?t=2026-10-26T21%3A06%3A59Z');
        assert.strictEqual(r.headers.location, '/v/6025?t=678', 'a negative stream offset is likewise unverified');
    });

    await check('the whole video plays the joined playlist, with no "Part 1 · Part 2"', async () => {
        const r = await vreq(t.base, '/v/6025');
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        assert.ok(r.text.includes('data-ovv-hls="https://openvibe.media/o/med_REC/master.m3u8"'), 'the recording\'s playlist');
        assert.ok(!/recorded in \d parts/.test(r.text), 'no parts line');
        assert.ok(r.text.includes('31:39'), 'the whole length');
    });

    await check('chat replay: every part, in the video\'s time, the gap left out', async () => {
        const r = await vreq(t.base, '/v/6025/download/chat.json');
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        const got = JSON.parse(r.text).messages.map((m) => [m.seconds, m.message]);
        assert.deepStrictEqual(got, [[72, 'in part one'], [689, 'in part two']], JSON.stringify(got));
    });

    await check('Download: one file per recorded session, named by where it sits', async () => {
        const page = (await vreq(t.base, '/v/6025')).text;
        assert.ok(page.includes('2 files, one per recorded session'));
        assert.ok(page.includes('href="/v/6025/download/video?part=6025"') && page.includes('href="/v/6025/download/video?part=6026"'));
        assert.ok(page.includes('>0:00–11:18<') && page.includes('>11:18–31:39<'), 'labelled by time');
        const r = await vreq(t.base, '/v/6025/download/video?part=6026');
        assert.strictEqual(r.status, 302);
        assert.ok(r.headers.location.startsWith('https://openvibe.media/v/6026?download=1&name=BIRD%20DRAMA') && r.headers.location.endsWith('%20-%20part%202'), r.headers.location);
        assert.strictEqual((await vreq(t.base, '/v/6025/download/video?part=999')).status, 404, 'only the recording\'s own parts');
    });

    await check('the clip form sends recording_time, so the clip is placed on the whole video', async () => {
        const page = (await vreq(t.base, '/v/6025', { cookie: samCookie })).text;
        assert.ok(page.includes('<input type="hidden" name="recording_time" value="1">'));
        const r = await vreq(t.base, '/v/6025/clip', { method: 'POST', cookie: samCookie, form: { start: '11:10', end: '11:30', recording_time: '1' } });
        assert.strictEqual(r.status, 303, r.text.slice(0, 200));
        const call = live.calls.filter((c) => c.method === 'POST' && c.path === '/api/vods/clips').pop();
        assert.deepStrictEqual(call.body, { vod_id: 6025, start_time: 670, end_time: 690, recording_time: 1 });
    });

    await check('chapters on the joined recording are placed through their part, and a boundary in the gap is dropped (M53)', async () => {
        const r = await vreq(t.base, '/v/6025/chapters.vtt');
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        // Part 1 runs stream seconds 28-706 as video 0-678; part 2 runs 709-1930 as video 678-1899.
        assert.ok(r.text.includes('00:01:12.000') && r.text.includes('Part one topic'), 'the part-one topic at its video moment (100 - 28)');
        assert.ok(r.text.includes('00:12:49.000') && r.text.includes('Part two topic'), 'the part-two topic remapped past the gap (678 + 800 - 709), not at stream-offset math');
        assert.ok(!r.text.includes('In the gap') && !r.text.includes('Switched to tablet'), 'boundaries inside the gap are dropped, never placed');
        assert.ok(r.text.includes('00:14:29.000') && r.text.includes('Switched to phone'), 'the part-two device event at its video moment (678 + 900 - 709)');
    });

    await check('a joined recording with one unverified part maps only the verified part (re-check 16:23)', async () => {
        const vtt = await vreq(t.base, '/v/6027/chapters.vtt');
        assert.strictEqual(vtt.status, 200, vtt.text.slice(0, 200));
        assert.ok(vtt.text.includes('00:01:12.000') && vtt.text.includes('Part one topic'), 'the verified part-one topic lands at its video moment');
        assert.ok(!vtt.text.includes('Part two topic') && !vtt.text.includes('Switched to phone'), 'boundaries in the unverified part are dropped, not placed by single-part math');
        const page = (await vreq(t.base, '/v/6027')).text;
        assert.ok(page.includes('in part one'), 'chat replay keeps the verified part');
        assert.ok(!page.includes('in part two'), 'and drops messages from the unverified part');
    });

    await check('a joined recording with missing or non-array parts maps nothing: zero verified parts (re-check 16:50)', async () => {
        for (const id of [6029, 6042]) {
            const vtt = await vreq(t.base, `/v/${id}/chapters.vtt`);
            assert.strictEqual(vtt.status, 404, `vod ${id}: no chapter is placed without verified parts`);
            const page = (await vreq(t.base, `/v/${id}`)).text;
            assert.ok(!page.includes('in part one') && !page.includes('in part two'), `vod ${id}: chat replay maps no message without verified parts`);
        }
    });

    await check('the clip form accepts wall-clock dates, and refuses them with recording time on a joined recording (M58)', async () => {
        const clipCalls = () => live.calls.filter((c) => c.method === 'POST' && c.path === '/api/vods/clips').length;
        const before = clipCalls();
        const r = await vreq(t.base, '/v/6025/clip', { method: 'POST', cookie: samCookie, form: { start: '2026-10-26T21:05:28Z', end: '2026-10-26T21:05:48Z' } });
        assert.strictEqual(r.status, 303, r.text.slice(0, 200));
        const call = live.calls.filter((c) => c.method === 'POST' && c.path === '/api/vods/clips').pop();
        assert.deepStrictEqual(call.body, { vod_id: 6025, start_time: 709, end_time: 729 }, 'dates convert to stream seconds (21:05:28 is 709 s after the 20:53:39 start)');
        const refused = await vreq(t.base, '/v/6025/clip', { method: 'POST', cookie: samCookie, form: { start: '2026-10-26T21:05:28Z', end: '2026-10-26T21:05:48Z', recording_time: '1' } });
        assert.ok(refused.text.includes('cannot be used with recording time'), 'ISO with recording time on a joined recording is refused, never guessed across gaps');
        assert.strictEqual(clipCalls(), before + 1, 'nothing was sent to Live for the refused dates');
        const mixed = await vreq(t.base, '/v/6025/clip', { method: 'POST', cookie: samCookie, form: { start: '2026-10-26T21:05:28Z', end: '11:30' } });
        assert.ok(mixed.text.includes('both times as dates'), 'mixed date and m:ss fields are refused');
        const before2 = await vreq(t.base, '/v/6025/clip', { method: 'POST', cookie: samCookie, form: { start: '2026-10-26T20:00:00Z', end: '2026-10-26T21:05:48Z' } });
        assert.ok(before2.text.includes('before the stream started'), 'a date before the stream start is refused');
        assert.strictEqual(clipCalls(), before + 1, 'and still nothing sent');
    });

    await check('the joined recording\'s facts name its parts and the gap left out, neutral unless the producer confirms a restart (M61)', async () => {
        const page = (await vreq(t.base, '/v/6025')).text;
        assert.ok(page.includes('Recorded in 2 parts'), 'a boundary with no producer reason stays neutral');
        assert.ok(!page.includes('Resumed'), 'a reconnect or manual join is not called a restart');
        assert.ok(page.includes('3 s gap'), 'the 3 s between parts (709 - (28 + 678)) is named');
        const restarted = (await vreq(t.base, '/v/6030')).text;
        assert.ok(restarted.includes('Resumed 1× after a restart'), 'a producer-confirmed restart is named as one');
        assert.ok(restarted.includes('3 s gap'), 'its gap is named too');
        const broken = (await vreq(t.base, '/v/6028')).text;
        assert.ok(!broken.includes('Resumed') && !broken.includes('Recorded in'), 'with only one verified part, nothing is claimed');
        const invalid = (await vreq(t.base, '/v/6036')).text;
        assert.ok(!invalid.includes('Resumed') && !invalid.includes('Recorded in'), 'blank and negative offsets never verify a part, so nothing is claimed');
    });

    await check('seek forms survive the watch-address chain into a part redirect (M66)', async () => {
        t.media.vods.set(6038, { id: 6038, watch_id: 'PartWatch38', title: 'VOD 6038', visibility: 'public', status: 'ready', bytes: Buffer.alloc(0), types: [] });
        const wall = await vreq(t.base, '/watch?v=PartWatch38&t=2026-10-26T21%3A06%3A59Z');
        assert.strictEqual(wall.status, 301);
        assert.strictEqual(wall.headers.location, '/v/6025?t=769', 'ISO through /watch?v= lands translated on the joined page (stream second 800, part start 678 at offset 709)');
        const rel = await vreq(t.base, '/watch?v=PartWatch38&t=-5s');
        assert.strictEqual(rel.status, 301);
        assert.strictEqual(rel.headers.location, '/v/6025?t=1894', 'relative counts from the whole video end (1899 - 5)');
    });

    await check('a joined recording lists its verified parts in About, linked by video time (M65)', async () => {
        const page = (await vreq(t.base, '/v/6025')).text;
        assert.ok(page.includes('ovv-about-parts'), 'the parts list renders for the joined recording');
        assert.ok(page.includes('Part 1') && page.includes('Part 2'), 'both verified parts are listed');
        assert.ok(page.includes('href="/v/6025?t=678"'), 'part 2 links to its video-time start');
        const copyMap = (/<button[^>]*data-ovv-copy-time="[^"]*"[^>]*data-ovv-copy-time-map="([^"]+)"/.exec(page) || [])[1];
        assert.strictEqual(copyMap, `0:678000:${Date.UTC(2026, 9, 26, 20, 53, 39) + 28000},678000:1899000:${Date.UTC(2026, 9, 26, 20, 53, 39) + 709000}`, 'the copy-time map segments through bounded verified part ranges, not a flat stream start (20:41/20:53)');
        const wall = await vreq(t.base, '/v/6025?t=2026-10-26T21%3A07%3A08.000Z');
        assert.strictEqual(wall.status, 302, 'a wall-clock link into part 2 redirects to its video offset');
        assert.strictEqual(wall.headers.location, '/v/6025?t=778', 'mapped through the verified parts: 100 s into part 2');
        const gapWall = await vreq(t.base, '/v/6025?t=2026-10-26T21%3A05%3A26.000Z');
        assert.strictEqual(gapWall.status, 200, 'a wall-clock time inside the gap has no video position: plain page');
        const onePart = (await vreq(t.base, '/v/6028')).text;
        const oneMap = (/<button[^>]*data-ovv-copy-time="[^"]*"[^>]*data-ovv-copy-time-map="([^"]+)"/.exec(onePart) || [])[1];
        assert.strictEqual(oneMap, `0:678000:${Date.UTC(2026, 9, 26, 20, 53, 39) + 28000}`, 'one verified part still maps through its known 28s offset, bounded to that part (20:53)');
        const oneWall = await vreq(t.base, '/v/6028?t=2026-10-26T20%3A55%3A47.000Z');
        assert.strictEqual(oneWall.status, 302, 'copying at 100s and reopening lands back at 100s');
        assert.strictEqual(oneWall.headers.location, '/v/6028?t=100', 'the known 28s offset is kept, not dropped by a flat clock');
        const uncovered = await vreq(t.base, '/v/6028?t=2026-10-26T21%3A06%3A39.000Z');
        assert.strictEqual(uncovered.status, 200, 'a wall time in the unverified part has no verified mapping: plain page');
        const noParts = (await vreq(t.base, '/v/6041')).text;
        assert.ok(!/data-ovv-copy-time-map=/.test(noParts), 'a joined recording with zero verified parts copies elapsed seconds only, never an invented wall clock (ring)');
        const noPartsWall = await vreq(t.base, '/v/6041?t=2026-10-26T21%3A07%3A08.000Z');
        assert.strictEqual(noPartsWall.status, 200, 'a wall-clock link on a joined recording with zero verified parts stays on the plain page, no flat conversion invented');
        const elapsedTrip = await vreq(t.base, '/v/6041?t=100');
        assert.strictEqual(elapsedTrip.status, 200, 'the elapsed-seconds copy link still opens the plain page at its offset (round trip)');
        // Ordinary split recording (re-check): a part page maps wall clock through its own
        // verified stream offset, bounded to the part -- copy and reopen agree.
        const splitPage = (await vreq(t.base, '/v/6043')).text;
        const splitMap = (/<button[^>]*data-ovv-copy-time="[^"]*"[^>]*data-ovv-copy-time-map="([^"]+)"/.exec(splitPage) || [])[1];
        assert.strictEqual(splitMap, `0:1221000:${Date.UTC(2026, 9, 26, 20, 53, 39) + 709000}`, 'a split part page copies through its verified 709s stream offset, bounded to the part');
        const splitWall = await vreq(t.base, '/v/6043?t=2026-10-26T21%3A07%3A08.000Z');
        assert.strictEqual(splitWall.status, 302, 'copying at part-local 100s and reopening the wall link lands back');
        assert.strictEqual(splitWall.headers.location, '/v/6043?t=100', 'the reopened offset is the copied one, not off by the part offset');
        const splitOutside = await vreq(t.base, '/v/6043?t=2026-10-26T21%3A26%3A39.000Z');
        assert.strictEqual(splitOutside.status, 200, 'a wall time past the part has no mapping: plain page');
        assert.ok(page.includes('ovv-about-part-gap') && page.includes('Gap · 3 seconds'), 'the 3-second stream gap between the parts is listed (M72)');
        assert.ok(!page.includes('Gap · 3 seconds · restart'), 'no reason is claimed without a producer reason');
        const restarted = (await vreq(t.base, '/v/6030')).text;
        assert.ok(restarted.includes('Gap · 3 seconds · restart'), 'a producer-confirmed restart reason rides its gap row');
        const holed = (await vreq(t.base, '/v/6040')).text;
        assert.ok(holed.includes('ovv-about-parts'), 'the holed joined recording still lists its verified parts');
        assert.ok(!holed.includes('ovv-about-part-gap'), 'a missing middle offset never becomes a false gap row (20:53)');
        const partial = (await vreq(t.base, '/v/6037')).text;
        assert.ok(partial.includes('Part 2') && !partial.includes('Part 3'), 'a blank-offset part is never listed');
        assert.ok(partial.includes('href="/v/6037?t=678.5"'), 'a fractional part start is linked exactly, never floored (re-check)');
        const notJoined = (await vreq(t.base, '/v/6026')).text;
        assert.ok(!notJoined.includes('ovv-about-parts'), 'a part page whose recording names another VOD lists no parts');
    });

    await check('the timeline bar\'s Share at this moment copies the page\'s wall-clock link, and reopening it lands on the same second (#751)', async () => {
        const reopen = async (link) => vreq(t.base, link.pathname + link.search);
        const joinedPage = (await vreq(t.base, '/v/6025')).text;
        assert.ok(joinedPage.includes('data-ovv-timeline'), 'the joined recording serves the timeline bar');
        const joined = timelineShareOf(joinedPage, 'https://openvibe.video/v/6025');
        const inPart2 = joined(778000);
        assert.strictEqual(inPart2.searchParams.get('t'), '2026-10-26T21:07:08.000Z', '100 s into part 2: its own verified offset (709 s), not a flat clock');
        assert.ok(inPart2.href.includes('t=2026-10-26T21:07:08.000Z'), 'the copied link keeps readable colons');
        let r = await reopen(inPart2);
        assert.strictEqual(r.status, 302);
        assert.strictEqual(r.headers.location, '/v/6025?t=778', 'reopening the shared link lands where Share was pressed');
        const inPart1 = joined(100000);
        assert.strictEqual(inPart1.searchParams.get('t'), '2026-10-26T20:55:47.000Z');
        r = await reopen(inPart1);
        assert.strictEqual(r.headers.location, '/v/6025?t=100');
        const listed = timelineShareOf(joinedPage, 'https://openvibe.video/v/6025?list=pl_1#chat')(778000);
        assert.strictEqual(listed.searchParams.get('list'), 'pl_1', 'the playlist rides along');
        assert.strictEqual(listed.hash, '');
        r = await reopen(listed);
        const back = new URL(r.headers.location, 'https://openvibe.video');
        assert.deepStrictEqual([back.pathname, back.searchParams.get('t'), back.searchParams.get('list')], ['/v/6025', '778', 'pl_1']);

        const splitPage = (await vreq(t.base, '/v/6043')).text;
        const split = timelineShareOf(splitPage, 'https://openvibe.video/v/6043')(100000);
        assert.strictEqual(split.searchParams.get('t'), '2026-10-26T21:07:08.000Z', 'a split part copies through its 709 s stream offset');
        r = await reopen(split);
        assert.strictEqual(r.headers.location, '/v/6043?t=100', 'and reopens on the part-local second');
        const pastPart = timelineShareOf(splitPage, 'https://openvibe.video/v/6043')(1221000);
        assert.strictEqual(pastPart.searchParams.get('t'), '1221', 'past the bounded part: elapsed seconds, never extrapolated');

        const unverifiedPage = (await vreq(t.base, '/v/6041')).text;
        assert.ok(!/data-ovv-copy-time-map=/.test(unverifiedPage));
        const unverified = timelineShareOf(unverifiedPage, 'https://openvibe.video/v/6041')(100000);
        assert.strictEqual(unverified.searchParams.get('t'), '100', 'no verified map: plain elapsed seconds, never an invented wall clock');
        r = await reopen(unverified);
        assert.strictEqual(r.status, 200, 'and that link opens the page at its offset');
    });

    await t.close();
    await live.close();
    done();
})();
