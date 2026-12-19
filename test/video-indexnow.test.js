'use strict';
/**
 * openvibe.video's IndexNow (server/video/indexnow.js): the first sweep only remembers Live's feed; a later sweep
 * pings each new watch page with its channel page and the sitemap, once; a feed Live cannot serve pings and
 * remembers nothing; without a key nothing is read. The key file answers on the video host only, and only with a key.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { createVideoIndexNow } = require('../server/video/indexnow');
const { createLiveClient } = require('../server/video/live-client');
const CLIP_REV = 'c'.repeat(64);
const SOURCE_REV = 'a'.repeat(64);

const config = { video: { url: 'https://openvibe.video' } };
const item = (kind, id, username) => ({ kind, id, title: `${kind} ${id}`, channel: { username } });

function fakeLive(feeds) {
    const live = { calls: 0, down: false, privateIds: new Set() };
    live.feed = async ({ type }) => {
        live.calls++;
        if (live.down) throw new Error('Live did not answer');
        return { items: feeds[type].slice(), next: null };
    };
    live.currentVod = async (id) => ({ vod: { id, visibility: live.privateIds.has(`v${id}`) ? 'private' : 'public' } });
    live.currentClip = async (id) => ({ clip: { id, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: live.privateIds.has(`c${id}`) ? 'private' : 'public' } });
    // Fresh fake details model the producer proof on each response, not a global
    // trust bit. Individual tests can override a proof, stamp, or object identity.
    for (const [method, key, revision] of [['currentClip', 'clip', CLIP_REV], ['currentVod', 'vod', SOURCE_REV]]) {
        let reader = live[method];
        const read = async (...args) => {
            const result = await reader(...args);
            return result && { _freshProof: true, ...result,
                ...(result[key] ? { [key]: { source_revision: revision, ...result[key] } } : {}) };
        };
        Object.defineProperty(live, method, { enumerable: true, get: () => read, set: (fn) => { reader = fn; } });
    }
    return live;
}
function fakeIndexNow(enabled = true) {
    const pinged = [];
    return { enabled, pinged, pingSoon: (urls) => { pinged.push(...urls); return urls.length; }, ping: async (urls) => { pinged.push(...urls); return urls.length; } };
}
const quiet = { warn() {}, log() {} };

function request(base, path, host) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'GET', headers: { Host: host } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

(async () => {
    await check('the first sweep remembers what is there; a later one pings each new page, its channel and the sitemap, once', async () => {
        const feeds = { vods: [item('vod', 101, 'streamer')], clips: [item('clip', 201, 'clipper')] };
        const live = fakeLive(feeds);
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 });
        assert.deepStrictEqual(indexnow.pinged, [], 'what was already there is not announced');

        feeds.vods.unshift(item('vod', 102, 'streamer'));
        feeds.clips.unshift(item('clip', 202, 'bad name!'));
        assert.deepStrictEqual(await v.sweep(), { pinged: 2 });
        assert.deepStrictEqual(indexnow.pinged, [
            'https://openvibe.video/v/102', 'https://openvibe.video/@streamer',
            'https://openvibe.video/c/202',
            'https://openvibe.video/sitemap.xml',
        ], 'a channel name that is not a username is left out');

        indexnow.pinged.length = 0;
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 });
        assert.deepStrictEqual(indexnow.pinged, [], 'a page is announced once');
    });

    await check('a recording revoked since the feed was cached announces nothing until it is public again (20:53)', async () => {
        const feeds = { vods: [item('vod', 101, 'streamer')], clips: [] };
        const live = fakeLive(feeds);
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift(item('vod', 103, 'streamer'));
        live.privateIds.add('v103');
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'the fresh read says private: no watch, channel or moment URL');
        assert.deepStrictEqual(indexnow.pinged, [], 'nothing pinged for the revoked recording');
        live.privateIds.delete('v103');
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'not remembered while private: re-publication still announces');
        assert.deepStrictEqual(indexnow.pinged, ['https://openvibe.video/v/103', 'https://openvibe.video/@streamer', 'https://openvibe.video/sitemap.xml']);
    });

    await check('a feed Live cannot serve pings nothing and primes nothing', async () => {
        const feeds = { vods: [item('vod', 101, 'streamer')], clips: [] };
        const live = fakeLive(feeds);
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        live.down = true;
        assert.deepStrictEqual(await v.sweep(), { pinged: 0, skipped: 'feed' });
        live.down = false;
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'the first good read only remembers');
        assert.deepStrictEqual(indexnow.pinged, []);
    });

    await check('a new clip also announces its rebased chapter moments from fresh details; revocation stops them (M48)', async () => {
        // Live's real clip feed shape: no vod_id, no window bounds — details must be resolved fresh.
        const feeds = { vods: [], clips: [{ kind: 'clip', id: 201, watch_id: 'w201', title: 'clip 201', channel: { username: 'clipper' } }] };
        const live = fakeLive(feeds);
        const clipDetails = {
            202: { id: 202, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' },
            203: { id: 203, vod_id: 999, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' },
            204: { id: 204, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' },
        };
        const vodDetails = { 101: { id: 101, duration_seconds: 45, visibility: 'public' } };
        live.currentClip = async (id) => ({ clip: clipDetails[Number(id)] || null });
        live.currentVod = async (id) => ({ vod: vodDetails[Number(id)] || null });
        live.vodMemories = async (id) => {
            if (Number(id) === 101) return { memories: [{ offset_seconds: 0, description: 'Cold open' }, { offset_seconds: 10, description: 'Intro setup' }, { offset_seconds: 30, description: 'Later' }] };
            throw new Error('memories down');
        };
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'priming announces nothing, moments included');
        feeds.clips.unshift(
            { kind: 'clip', id: 203, watch_id: 'w203', title: 'clip 203', channel: { username: 'clipper' } },
            { kind: 'clip', id: 202, watch_id: 'w202', title: 'clip 202', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 });
        assert.deepStrictEqual(indexnow.pinged, [
            'https://openvibe.video/watch?v=w202', 'https://openvibe.video/watch?v=w202&t=0', 'https://openvibe.video/watch?v=w202&t=5', 'https://openvibe.video/@clipper',
            'https://openvibe.video/sitemap.xml',
        ], 'moments resolve from fresh details and rebase beside their watch page (covering chapter at 0, in-window at 5, later excluded); a missing source announces nothing at all (20:53)');
        // Warmed-cache revocation: the source was public for the reads above; once Live says private, a
        // fresh clip from it announces no moments, however warm the earlier reads were.
        indexnow.pinged.length = 0;
        vodDetails[101].visibility = 'private';
        feeds.clips.unshift({ kind: 'clip', id: 204, watch_id: 'w204', title: 'clip 204', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 });
        assert.deepStrictEqual(indexnow.pinged, [], 'nothing announced from a source that is no longer public, watch page included (20:53)');
    });

    await check('a chapter-source outage still announces the bare clip URL, unremembered until moments resolve (02:05)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        live.currentClip = async (id) => ({ clip: { id: 206, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } });
        live.currentVod = async (id) => ({ vod: { id: 101, duration_seconds: 600, visibility: 'public' } });
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 10, description: 'Inside' }] });
        let freshDown = true;
        live.vodMemoriesFresh = async () => (freshDown ? null : { memories: [{ offset_seconds: 10, description: 'Inside' }] });
        live.agentSteps = async () => null;
        live.agentStepsFresh = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 206, watch_id: 'w206', title: 'clip 206', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 });
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w206'), 'the confirmed-public bare URL is announced despite the chapter-source outage');
        assert.ok(!indexnow.pinged.some((x) => x.includes('&t=')), 'no moment URLs from an empty outage list');
        indexnow.pinged.length = 0;
        // (03:48) The second source answering EMPTY does not complete the lookup either:
        // memories still down -> bare again, still unremembered.
        live.agentStepsFresh = async () => ({ steps: [] });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'memories down + agent empty stays retryable');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w206'), 'bare URL announced again while incomplete');
        assert.ok(!indexnow.pinged.some((x) => x.includes('&t=')), 'still no moments');
        indexnow.pinged.length = 0;
        live.agentStepsFresh = async () => null;   // no agent steps for this vod: memories are its source
        freshDown = false;
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'not remembered while incomplete: the next sweep retries');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w206&t=5'), 'moments announce once the source recovers');
    });

    await check('announcements use stored chapter overrides; a fresh-private clip enqueues nothing (20:53)', async () => {
        const feeds = { vods: [], clips: [{ kind: 'clip', id: 201, watch_id: 'w201', title: 'clip 201', channel: { username: 'clipper' } }] };
        const live = fakeLive(feeds);
        const clipDetails = { 202: { id: 202, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } };
        const vodDetails = { 101: { id: 101, duration_seconds: 600, visibility: 'public' } };
        live.currentClip = async (id) => ({ clip: clipDetails[Number(id)] || null });
        live.currentVod = async (id) => ({ vod: vodDetails[Number(id)] || null });
        live.vodMemories = async () => ({ memories: [] });
        const s = { db: { maybe: async () => ({ chapters: JSON.stringify([{ offset_seconds: 12, description: 'Stored moment' }]) }) } };
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, s, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 202, watch_id: 'w202', title: 'clip 202', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 });
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w202&t=7'), 'the stored override chapter announces at its rebased offset');
        clipDetails[205] = { id: 205, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'private' };
        indexnow.pinged.length = 0;
        feeds.clips.unshift({ kind: 'clip', id: 205, watch_id: 'w205', title: 'clip 205', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'a fresh-private clip announces nothing');
        assert.deepStrictEqual(indexnow.pinged, [], 'no watch, channel or moment URL enqueued');
        clipDetails[205].visibility = 'public';
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'not remembered while private: re-publication announces');
    });

    await check('a new recording also announces its chapter moments; a memories failure still announces the page (M46)', async () => {
        const feeds = { vods: [item('vod', 101, 'streamer')], clips: [] };
        const live = fakeLive(feeds);
        live.vodMemories = async (id) => {
            if (id === 102) return { memories: [{ offset_seconds: 0 }, { offset_seconds: 31 }, { offset_seconds: 95 }] };
            throw new Error('memories down');
        };
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'priming announces nothing, moments included');
        feeds.vods.unshift(item('vod', 103, 'streamer'), item('vod', 102, 'streamer'));
        assert.deepStrictEqual(await v.sweep(), { pinged: 2 });
        assert.deepStrictEqual(indexnow.pinged, [
            'https://openvibe.video/v/103', 'https://openvibe.video/@streamer',
            'https://openvibe.video/v/102', 'https://openvibe.video/v/102?t=0', 'https://openvibe.video/v/102?t=31', 'https://openvibe.video/v/102?t=95', 'https://openvibe.video/@streamer',
            'https://openvibe.video/sitemap.xml',
        ], 'moments ride beside their watch page; a failed memories read loses only the moments');
    });

    await check('a recording made private during the memories read announces nothing and is not remembered (21:39)', async () => {
        const feeds = { vods: [item('vod', 101, 'streamer')], clips: [] };
        const live = fakeLive(feeds);
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift(item('vod', 104, 'streamer'));
        live.vodMemories = async () => { live.privateIds.add('v104'); return { memories: [{ offset_seconds: 10, description: 'Moment' }] }; };
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'revoked during enrichment: nothing dispatched');
        assert.deepStrictEqual(indexnow.pinged, [], 'no watch, moment or channel URL for the revoked recording');
        live.privateIds.delete('v104');
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 10, description: 'Moment' }] });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'not marked seen: re-publication announces');
        assert.deepStrictEqual(indexnow.pinged, [
            'https://openvibe.video/v/104', 'https://openvibe.video/v/104?t=10', 'https://openvibe.video/@streamer', 'https://openvibe.video/sitemap.xml',
        ]);
    });

    await check('a source revoked inside Live\'s ten-second shared cache is not submitted; the authoritative re-read decides (21:38)', async () => {
        const feeds = { vods: [], clips: [{ kind: 'clip', id: 301, watch_id: 'w301', title: 'clip 301', channel: { username: 'clipper' } }] };
        const live = fakeLive(feeds);
        const backing = { clip: { id: 302, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' }, vod: { id: 101, duration_seconds: 600, visibility: 'public' } };
        // Live's shared read cache: one answer per item for ten seconds, whoever asks.
        const cache = new Map();
        const cached = (key, load) => {
            const hit = cache.get(key);
            if (hit && Date.now() - hit.at < 10_000) return hit.value;
            const value = load();
            cache.set(key, { at: Date.now(), value });
            return value;
        };
        live.currentClip = async (id) => ({ clip: cached(`c:${id}`, () => ({ ...backing.clip })) });
        live.currentVod = async (id) => ({ vod: cached(`v:${id}`, () => (Number(id) === 101 ? { ...backing.vod } : null)) });
        live.vodMemories = async () => ({ memories: [] });
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 600 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 302, watch_id: 'w302', title: 'clip 302', channel: { username: 'clipper' } });
        await live.currentVod(101);
        cache.get('v:101').at = Date.now() - 9_400;
        backing.vod.visibility = 'private';
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'the eligibility read still sees the cached public source; the authoritative re-read, past the cache window, submits nothing');
        assert.deepStrictEqual(indexnow.pinged, []);
        backing.vod.visibility = 'public';
        cache.get('v:101').at = Date.now() - 10_500;
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'not remembered while revoked: re-publication announces');
    });

    await check('a clip re-pointed or window-broken during the wait is not submitted (23:21)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        const backing = { clip: { id: 401, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } };
        live.currentClip = async (id) => ({ clip: { ...backing.clip } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 600, visibility: 'public' } });
        let flipped = false;
        live.vodMemories = async () => {
            if (!flipped) { flipped = true; backing.clip = { ...backing.clip, vod_id: 999 }; }
            return { memories: [] };
        };
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 50 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 401, watch_id: 'w401', title: 'clip 401', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 're-pointed at another public recording during the wait: the send-time binding refuses');
        assert.deepStrictEqual(indexnow.pinged, []);
        backing.clip = { id: 401, vod_id: 101, start_time: 15, end_time: 15, duration_seconds: 0, visibility: 'public' };
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'window no longer resolves at send time: refused');
        backing.clip = { id: 401, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' };
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'restored clip and source: announces');
    });

    await check('a clip trimmed during the wait submits offsets from the FINAL window (23:42)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        const backing = { clip: { id: 501, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } };
        live.currentClip = async (id) => ({ clip: { ...backing.clip } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 45, visibility: 'public' } });
        let trimmed = false;
        live.vodMemories = async () => {
            // Eligibility resolves chapters through the memories read; the trim lands then,
            // after the eligibility clip read already captured the old window.
            if (!trimmed) { trimmed = true; backing.clip = { ...backing.clip, start_time: 8, end_time: 18 }; }
            return { memories: [{ offset_seconds: 0, description: 'Cold open' }, { offset_seconds: 10, description: 'Intro setup' }, { offset_seconds: 30, description: 'Later' }] };
        };
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 50 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 501, watch_id: 'w501', title: 'clip 501', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'the trimmed clip still announces');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w501&t=2'), 'the in-window chapter rides at its FINAL-window offset (10-8), not the eligibility one (10-5)');
        assert.ok(!indexnow.pinged.includes('https://openvibe.video/watch?v=w501&t=5'), 'no stale eligibility-window offset is submitted');
    });

    await check('chapters AND window both moving during the wait submit current offsets (00:23)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        const backing = { clip: { id: 601, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } };
        let clipReads = 0;
        live.currentClip = async (id) => {
            clipReads++;
            // The send-time read (the second) sees the trim; eligibility saw the old window.
            if (clipReads === 2) backing.clip = { ...backing.clip, start_time: 10, end_time: 20 };
            return { clip: { ...backing.clip } };
        };
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 45, visibility: 'public' } });
        let memCalls = 0;
        live.vodMemories = async () => {
            memCalls++;
            // Eligibility resolves the OLD chapters (10s); the send-time re-resolve must
            // read the CURRENT list (13s), not reuse the eligibility copy.
            return { memories: memCalls === 1
                ? [{ offset_seconds: 0, description: 'Cold open' }, { offset_seconds: 10, description: 'Intro setup' }, { offset_seconds: 30, description: 'Later' }]
                : [{ offset_seconds: 0, description: 'Cold open' }, { offset_seconds: 13, description: 'Intro setup' }, { offset_seconds: 30, description: 'Later' }] };
        };
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 50 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 601, watch_id: 'w601', title: 'clip 601', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'the moved clip still announces');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w601&t=3'), 'current chapters through the final window: 13-10=3');
        assert.ok(!indexnow.pinged.includes('https://openvibe.video/watch?v=w601&t=5'), 'not the eligibility offsets (10-5)');
        assert.ok(!indexnow.pinged.includes('https://openvibe.video/watch?v=w601&t=8'), 'not a mix of new chapters with the old window (13-5)');
    });

    await check('a trim during the chapter lookup revalidates and submits the final offset (00:59)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        const backing = { clip: { id: 801, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } };
        live.currentClip = async (id) => ({ clip: { ...backing.clip } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 45, visibility: 'public', updated_at: '2026-10-26T10:00:00.000Z' } });
        let memCalls = 0;
        live.vodMemories = async () => {
            memCalls++;
            // The send-time lookup itself trims the clip (5 -> 8) mid-read.
            if (memCalls === 2) backing.clip = { ...backing.clip, start_time: 8, end_time: 18 };
            return { memories: [{ offset_seconds: 0, description: 'Cold open' }, { offset_seconds: 10, description: 'Intro setup' }, { offset_seconds: 30, description: 'Later' }] };
        };
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 801, watch_id: 'w801', title: 'clip 801', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'the trimmed clip announces once the pair settles');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w801&t=2'), 'the offset comes from the FINAL window (10-8), refreshed after the lookup');
        assert.ok(!indexnow.pinged.includes('https://openvibe.video/watch?v=w801&t=5'), 'never the pre-trim offset the lookup started with (10-5)');
    });

    await check('a revocation between entries is caught before the later entry sends (00:49)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        const backing = { private702: false };
        live.currentClip = async (id) => ({ clip: { id: Number(id), vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 45, visibility: Number(id) === 101 && backing.private702 ? 'private' : 'public' } });
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 0, description: 'Cold open' }, { offset_seconds: 10, description: 'Intro setup' }] });
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const pinged = [];
        let pings = 0;
        const indexnow = { enabled: true, pinged,
            ping: async (urls) => { pinged.push(...urls); pings++; if (pings === 1) backing.private702 = true; return urls.length; },
            pingSoon: (urls) => { pinged.push(...urls); return urls.length; } };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 701, watch_id: 'w701', title: 'clip 701', channel: { username: 'clipper' } });
        feeds.clips.unshift({ kind: 'clip', id: 702, watch_id: 'w702', title: 'clip 702', channel: { username: 'clipper' } });
        const r = await v.sweep();
        assert.strictEqual(r.pinged, 1, 'only the first entry announces; its send revokes the second source');
        assert.ok(pinged.includes('https://openvibe.video/watch?v=w702'), 'the first entry sent');
        assert.ok(!pinged.includes('https://openvibe.video/watch?v=w701'), 'the second entry is rechecked at its send and refused');
    });

    await check('creator chapters edited during send validation bind the send to the NEW revision (01:10)', async () => {
        const feeds = { vods: [], clips: [{ kind: 'clip', id: 700, watch_id: 'w700', title: 'clip 700', channel: { username: 'clipper' } }] };
        const live = fakeLive(feeds);
        live.currentClip = async (id) => ({ clip: { id: Number(id), vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 600, visibility: 'public' } });
        live.vodMemories = async () => ({ memories: [] });
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        // Stored creator chapters: the eligibility resolve and the send-time first resolve see
        // the old row (chapter at 12s); the revision re-resolve and everything after see the
        // editor's new row (14s). The VOD timestamp never moves -- only the chapter revision
        // binding can refuse the stale t=7 and submit the current t=9.
        let storedReads = 0;
        const s = { db: { maybe: async () => {
            storedReads++;
            const off = storedReads <= 2 ? 12 : 14;
            return { chapters: JSON.stringify([{ offset_seconds: off, description: 'Saved moment' }]) };
        } } };
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, s, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 701, watch_id: 'w701', title: 'clip 701', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'the settled new revision announces');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w701&t=9'), 'the offset comes from the current chapter revision (14-5)');
        assert.ok(!indexnow.pinged.includes('https://openvibe.video/watch?v=w701&t=7'), 'never the pre-edit offset (12-5) the first resolve started with');
    });

    await check('a failed chunk retries only behind a recheck, and an uncompleted item is not remembered (01:10)', async () => {
        const feeds = { vods: [], clips: [{ kind: 'clip', id: 700, watch_id: 'w700', title: 'clip 700', channel: { username: 'clipper' } }] };
        const live = fakeLive(feeds);
        let sourcePrivate = false;
        live.currentClip = async (id) => ({ clip: { id: Number(id), vod_id: 101, start_time: 0, end_time: 600, duration_seconds: 600, visibility: 'public' } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 600, visibility: sourcePrivate ? 'private' : 'public' } });
        live.vodMemories = async () => ({ memories: Array.from({ length: 200 }, (_, i) => ({ offset_seconds: i * 3, description: `m${i}` })) });
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const pinged = [];
        const postSizes = [];
        let posts = 0;
        let failFirst = true;
        const indexnow = { enabled: true, pinged,
            ping: async (urls) => {
                posts++; postSizes.push(urls.length);
                if (failFirst && posts === 1) { failFirst = false; sourcePrivate = true; return { sent: 0, status: 500 }; }
                pinged.push(...urls); return { sent: urls.length, status: 200 };
            },
            pingSoon: (urls) => { pinged.push(...urls); return urls.length; } };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 701, watch_id: 'w701', title: 'clip 701', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'the retry recheck sees the revocation: nothing is announced');
        assert.strictEqual(posts, 1, 'exactly one transport attempt happened -- the retry never left without its recheck');
        assert.deepStrictEqual(pinged, [], 'no chunk was accepted');
        sourcePrivate = false;
        postSizes.length = 0;
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'not remembered while uncompleted: the next sweep announces whole');
        assert.ok(postSizes.length >= 2 && postSizes.every((n) => n <= 100), 'every actual POST carries at most one transport chunk');
        assert.ok(pinged.includes('https://openvibe.video/watch?v=w701&t=0'), 'the moments ride beside the watch page');
        assert.ok(pinged.includes('https://openvibe.video/sitemap.xml'), 'the sitemap rides its own final ping');
    });

    await check('a revocation between batches is rechecked before the later batch sends (00:49)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        live.vodMemories = async () => ({ memories: Array.from({ length: 200 }, (_, i) => ({ offset_seconds: i, description: `m${i}` })) });
        const pinged = [];
        const postSizes = [];
        let pings = 0;
        const indexnow = { enabled: true, pinged,
            ping: async (urls) => { pinged.push(...urls); postSizes.push(urls.length); pings++; if (pings === 1) live.privateIds.add('v901'); return urls.length; },
            pingSoon: (urls) => { pinged.push(...urls); return urls.length; } };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        for (const id of [901, 902, 903]) feeds.vods.unshift({ kind: 'vod', id, watch_id: `w${id}`, title: `vod ${id}`, channel: { username: `user${id}` } });
        const r = await v.sweep();
        assert.strictEqual(r.pinged, 2, 'only the first batch announces; the last recording was revoked before its batch');
        assert.ok(pinged.includes('https://openvibe.video/watch?v=w903'), 'first-batch pages sent');
        assert.ok(!pinged.includes('https://openvibe.video/watch?v=w901'), 'the revoked-later recording never sends');
        assert.ok(pinged.includes('https://openvibe.video/sitemap.xml'), 'the sitemap still rides the last surviving batch');
        assert.ok(postSizes.length > 2 && postSizes.every((n) => n <= 100), 'every actual POST carries at most 100 URLs (one transport chunk)');
    });

    await check('a failed POST retries only behind a recheck, and an uncompleted item is not remembered (01:10)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        live.vodMemories = async () => ({ memories: Array.from({ length: 200 }, (_, i) => ({ offset_seconds: i, description: `m${i}` })) });
        const pinged = [];
        const postSizes = [];
        let posts = 0;
        let failFirst = true;
        const indexnow = { enabled: true, pinged,
            ping: async (urls) => {
                posts++; postSizes.push(urls.length);
                if (failFirst && posts === 1) { failFirst = false; live.privateIds.add('v901'); return { sent: 0, status: 500 }; }
                pinged.push(...urls); return { sent: urls.length, status: 200 };
            },
            pingSoon: (urls) => { pinged.push(...urls); return urls.length; } };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift({ kind: 'vod', id: 901, watch_id: 'w901', title: 'vod 901', channel: { username: 'user901' } });
        const r1 = await v.sweep();
        assert.strictEqual(r1.pinged, 0, 'the retry recheck sees the revocation: nothing is announced');
        assert.strictEqual(posts, 1, 'exactly one transport attempt -- the retry never left without its recheck');
        assert.deepStrictEqual(pinged, [], 'no chunk was accepted');
        live.privateIds.delete('v901');
        postSizes.length = 0;
        const r2 = await v.sweep();
        assert.strictEqual(r2.pinged, 1, 'not remembered while uncompleted: the next sweep announces whole');
        assert.deepStrictEqual(postSizes, [100, 100, 2, 1], 'chunks of at most 100, sitemap last on its own');
        assert.ok(pinged.includes('https://openvibe.video/watch?v=w901&t=199'), 'the tail moment rides the last chunk');
        assert.ok(pinged.includes('https://openvibe.video/sitemap.xml'), 'the sitemap rides the surviving send');
    });

    await check('a trim during the LAST chapter lookup cannot ship offsets from the replaced window (01:20)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        const backing = { clip: { id: 901, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } };
        live.currentClip = async (id) => ({ clip: { ...backing.clip } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 45, visibility: 'public', updated_at: '2026-10-26T10:00:00.000Z' } });
        let memCalls = 0;
        live.vodMemories = async () => {
            memCalls++;
            // Call 1 = eligibility resolve; call 2 = the approval's first validated
            // resolve -- the trim lands DURING that lookup, after its clip read. The
            // second validated resolve then reads the 8-18 window, the proofs disagree,
            // and the retry settles on the final window: t=5 (pre-trim) never ships.
            if (memCalls === 2) backing.clip = { ...backing.clip, start_time: 8, end_time: 18 };
            return { memories: [{ offset_seconds: 0, description: 'Cold open' }, { offset_seconds: 10, description: 'Intro setup' }, { offset_seconds: 30, description: 'Later' }] };
        };
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 901, watch_id: 'w901', title: 'clip 901', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'the trimmed clip announces once the pair settles');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w901&t=2'), 'the offset comes from the FINAL window (10-8)');
        assert.ok(!indexnow.pinged.includes('https://openvibe.video/watch?v=w901&t=5'), 'never the pre-trim offset the last lookup started with (10-5)');
    });

    await check('the verified clip watch URL wins over the feed path (01:31)', async () => {
        const feeds = { vods: [], clips: [{ kind: 'clip', id: 950, watch_id: 'w950old', title: 'clip 950', channel: { username: 'clipper' } }] };
        const live = fakeLive(feeds);
        const backing = { clip: { id: 950, vod_id: 101, watch_id: 'w950old', start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } };
        let clipReads = 0;
        live.currentClip = async (id) => {
            clipReads++;
            if (clipReads === 2) backing.clip = { ...backing.clip, watch_id: `w${backing.clip.id}new` };
            return { clip: { ...backing.clip } };
        };
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 45, visibility: 'public' } });
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 0, description: 'Cold open' }, { offset_seconds: 10, description: 'Intro setup' }] });
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 951, watch_id: 'w951old', title: 'clip 951', channel: { username: 'clipper' } });
        backing.clip = { id: 951, vod_id: 101, watch_id: 'w951old', start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' };
        clipReads = 0;
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 });
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w951new&t=5'), 'moments ride the verified clip watch URL');
        assert.ok(!indexnow.pinged.some((u) => u.includes('w951old')), 'never the stale feed watch URL');
    });

    await check('a recording whose memories stay unavailable still announces its bare watch URL (01:31)', async () => {
        const feeds = { vods: [{ kind: 'vod', id: 959, watch_id: 'w959', title: 'vod 959', channel: { username: 'user959' } }], clips: [] };
        const live = fakeLive(feeds);
        live.vodMemories = async () => { throw new Error('memories down'); };
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift({ kind: 'vod', id: 960, watch_id: 'w960', title: 'vod 960', channel: { username: 'user960' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'the bare page announcement stands without moments');
        assert.deepStrictEqual(indexnow.pinged, ['https://openvibe.video/watch?v=w960', 'https://openvibe.video/@user960', 'https://openvibe.video/sitemap.xml'], 'watch page and channel, no moment URLs');
    });

    await check('a chunk that keeps failing leaves the item unremembered for the next sweep (01:10)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        live.vodMemories = async () => ({ memories: Array.from({ length: 200 }, (_, i) => ({ offset_seconds: i, description: `m${i}` })) });
        const pinged = [];
        let midAttempts = 0;
        let failMid = true;
        const indexnow = { enabled: true, pinged,
            ping: async (urls) => {
                // The second chunk (its first URL is the t=99 moment) is refused while failMid holds.
                if (failMid && urls.length === 100 && urls[0].endsWith('&t=99')) { midAttempts++; return { sent: 0, status: 500 }; }
                pinged.push(...urls); return { sent: urls.length, status: 200 };
            },
            pingSoon: (urls) => { pinged.push(...urls); return urls.length; } };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift({ kind: 'vod', id: 902, watch_id: 'w902', title: 'vod 902', channel: { username: 'user902' } });
        const r1 = await v.sweep();
        assert.strictEqual(r1.pinged, 0, 'the item is not fully announced while a chunk keeps failing');
        assert.strictEqual(midAttempts, 3, 'the failing chunk was attempted three times, rechecked before each');
        assert.ok(pinged.includes('https://openvibe.video/watch?v=w902&t=98'), 'the first chunk did go out');
        assert.ok(!pinged.includes('https://openvibe.video/watch?v=w902&t=199'), 'the tail never sent');
        failMid = false;
        pinged.length = 0;
        const r2 = await v.sweep();
        assert.strictEqual(r2.pinged, 1, 'unremembered: the next sweep announces the item whole');
        assert.ok(pinged.includes('https://openvibe.video/watch?v=w902&t=199'), 'the tail moment announces now');
    });

    await check('a chapter moved before sending announces at its CURRENT offset, never the enriched one (01:31)', async () => {
        const feeds = { vods: [{ kind: 'vod', id: 950, title: 'vod 950', channel: { username: 'user950' } }], clips: [] };
        const live = fakeLive(feeds);
        let memCalls = 0;
        live.vodMemories = async () => {
            memCalls++;
            // The enrichment read (call 1) sees the chapter at 10s; every later read sees
            // the editor's move to 23s. Only a send-time refresh can submit the current one.
            return { memories: [{ offset_seconds: memCalls === 1 ? 10 : 23, description: 'Moment' }] };
        };
        const pinged = [];
        const indexnow = { enabled: true, pinged,
            ping: async (urls) => { pinged.push(...urls); return { sent: urls.length, status: 200 }; },
            pingSoon: (urls) => { pinged.push(...urls); return urls.length; } };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift({ kind: 'vod', id: 951, watch_id: 'w951', title: 'vod 951', channel: { username: 'user951' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 });
        assert.ok(pinged.includes('https://openvibe.video/watch?v=w951&t=23'), 'the current offset is announced');
        assert.ok(!pinged.includes('https://openvibe.video/watch?v=w951&t=10'), 'never the stale enriched offset');
    });

    await check('a permanent 400 is not retried (01:31)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        live.currentClip = async (id) => ({ clip: { id: Number(id), vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 600, visibility: 'public' } });
        live.vodMemories = async () => ({ memories: [] });
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const pinged = [];
        let posts = 0;
        const indexnow = { enabled: true, pinged,
            ping: async (urls) => { posts++; return { sent: 0, status: 400 }; },
            pingSoon: (urls) => { pinged.push(...urls); return urls.length; } };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 970, watch_id: 'w970', title: 'clip 970', channel: { username: 'clipper' } });
        const r = await v.sweep();
        assert.strictEqual(r.pinged, 0, 'nothing announced');
        assert.strictEqual(posts, 1, 'exactly one POST -- a permanent refusal spends no retries');
    });

    await check('a revocation during the send-time moments read stops the POST (01:42)', async () => {
        const feeds = { vods: [{ kind: 'vod', id: 979, watch_id: 'w979', title: 'vod 979', channel: { username: 'user979' } }], clips: [] };
        const live = fakeLive(feeds);
        let sourcePrivate = false;
        live.currentVod = async (id) => ({ vod: { id: Number(id), visibility: sourcePrivate ? 'private' : 'public' } });
        let memCalls = 0;
        live.vodMemories = async () => {
            memCalls++;
            // Call 1 = eligibility, 2-3 = the validation pair, 4 = the send-time recheck's
            // moments read: the source goes private DURING that read. The guard that opens
            // the recheck still sees public; only a final guard after the await refuses.
            if (memCalls === 4) sourcePrivate = true;
            return { memories: [{ offset_seconds: 10, description: 'Moment' }] };
        };
        const pinged = [];
        let posts = 0;
        const indexnow = { enabled: true, pinged,
            ping: async (urls) => { posts++; pinged.push(...urls); return { sent: urls.length, status: 200 }; },
            pingSoon: (urls) => { pinged.push(...urls); return urls.length; } };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift({ kind: 'vod', id: 980, watch_id: 'w980', title: 'vod 980', channel: { username: 'user980' } });
        const r1 = await v.sweep();
        assert.strictEqual(r1.pinged, 0, 'nothing announced: the final guard saw the revocation');
        assert.strictEqual(posts, 0, 'no POST left the process');
        sourcePrivate = false;
        const r2 = await v.sweep();
        assert.strictEqual(r2.pinged, 1, 'unremembered: re-publication announces on the next sweep');
        assert.ok(pinged.includes('https://openvibe.video/watch?v=w980&t=10'), 'the watch page and moment announce once public again');
    });

    await check('a failed chapter lookup still announces the confirmed public clip bare watch URL (01:52)', async () => {
        const feeds = { vods: [], clips: [{ kind: 'clip', id: 990, watch_id: 'w990', title: 'clip 990', channel: { username: 'clipper' } }] };
        const live = fakeLive(feeds);
        live.currentClip = async (id) => ({ clip: { id: Number(id), vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 45, visibility: 'public' } });
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 10, description: 'Intro setup' }] });
        live.agentSteps = async () => null;
        // Stored-chapter reads work for eligibility, then fail; and from then on the
        // resolver's own id check throws, so every send-time chapter lookup FAILS outright.
        // (A failed override read now withholds moments itself; the id throw keeps this
        // the failed-lookup case.) The clip is confirmed public throughout.
        let storedReads = 0;
        live.isId = (x) => { if (storedReads > 1) throw new Error('chapter lookup down'); return /^\d+$/.test(String(x || '')); };
        const s = { db: { maybe: async () => {
            storedReads++;
            if (storedReads > 1) throw new Error('chapters store down');
            return { chapters: JSON.stringify([{ offset_seconds: 10, description: 'Saved moment' }]) };
        } } };
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, s, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 991, watch_id: 'w991', title: 'clip 991', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'the bare watch URL announces despite the failed lookup');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w991'), 'the plain watch URL rides');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/@clipper'), 'and the channel page');
        assert.ok(!indexnow.pinged.some((u) => u.includes('&t=')), 'no moment URLs fabricate from a failed lookup');
    });

    await check('a refused creator-override read withholds automatic moments, never falls back to them', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        live.currentClip = async (id) => ({ clip: { id: Number(id), vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 45, visibility: 'public' } });
        // Automatic moments exist and WOULD announce if the failed override read were
        // mistaken for 'no override':
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 10, description: 'Intro setup' }] });
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const s = { db: { maybe: async () => { throw new Error('chapters store refused'); } } };
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, s, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 992, watch_id: 'w992', title: 'clip 992', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'the confirmed-public clip still announces bare');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/watch?v=w992'), 'bare watch URL announces');
        assert.ok(!indexnow.pinged.some((u) => u.includes('&t=')), 'no automatic moments publish on a failed override read');
    });

    await check('a malformed stored-chapters value also withholds (failed read, not no override)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        live.currentClip = async (id) => ({ clip: { id: Number(id), vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 45, visibility: 'public' } });
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 10, description: 'Intro setup' }] });
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const s = { db: { maybe: async () => ({ chapters: 'not json{' }) } };
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, s, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 993, watch_id: 'w993', title: 'clip 993', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'the confirmed-public clip still announces bare');
        assert.ok(!indexnow.pinged.some((u) => u.includes('&t=')), 'no moments publish on malformed stored chapters');
    });

    await check('a protected no-episode completes a clip; an outage or denial is reconsidered on later sweeps', async () => {
        for (const [initialStatus, initialReason] of [[503, 'unavailable'], [404, 'not_allowed'], [200, 'no_episode']]) {
            const feeds = { vods: [], clips: [] };
            const live = fakeLive(feeds);
            live.currentVod = async (id) => ({ vod: { id, stream_id: 55, visibility: 'public', duration_seconds: 100 } });
            live.vodMemories = async () => ({ memories: [{ offset_seconds: 0, description: 'Opening frame' }] });
            const liveUrl = 'http://127.0.0.1:3000';
            const networkInternalUrl = 'http://127.0.0.1:4000';
            let status = initialStatus;
            let reason = initialReason;
            let requests = 0;
            const client = createLiveClient({
                config: { video: { liveUrl }, networkInternalUrl, oauth: { clientId: 'media-hub', clientSecret: 'fixture-only' } },
                log: quiet,
                fetchImpl: async (url, init) => {
                    if (url === networkInternalUrl + '/oauth/token') return Response.json({ access_token: 'fixture-token', expires_in: 300 });
                    if (url === liveUrl + '/internal/rundown/episodes/55/status?vod_id=101') {
                        requests++;
                        assert.equal(init.headers.Authorization, 'Bearer fixture-token');
                        return Response.json({ reason }, { status });
                    }
                    assert.ok(url === liveUrl + '/api/rundown/e/55' || url === liveUrl + '/api/rundown/e/55?fresh=1', url);
                    return Response.json({ code: 'rundown.no_episode' }, { status: 404, headers: { 'x-ov-fresh-read': '1' } });
                },
            });
            live.isId = client.isId;
            live.rundownEpisode = client.rundownEpisode;
            live.rundownEpisodeForIndexNow = client.rundownEpisodeForIndexNow;
            const indexnow = fakeIndexNow();
            indexnow.ping = async (urls) => { indexnow.pinged.push(...urls); return { sent: urls.length }; };
            const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
            assert.deepStrictEqual(await v.sweep(), { pinged: 0 });
            feeds.clips.push(item('clip', 201, 'clipper'));
            assert.deepStrictEqual(await v.sweep(), { pinged: 1 });
            assert.ok(requests >= 2, 'the actual send-time check calls Live with the same exact source id');
            assert.ok(indexnow.pinged.includes('https://openvibe.video/c/201?t=0'), 'healthy memories announce independently of Rundown');
            assert.deepStrictEqual(await v.sweep(), { pinged: initialReason === 'no_episode' ? 0 : 1 });
            status = 200;
            reason = 'no_episode';
            assert.deepStrictEqual(await v.sweep(), { pinged: initialReason === 'no_episode' ? 0 : 1 }, 'retry completes on protected recovery only');
            assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'confirmed no-episode is remembered, not resubmitted');
        }
    });

    await check('public segments before a draft episode publishes do not strand its later chapters', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        live.currentClip = async (id) => ({ clip: { id, vod_id: 101, start_time: 0, end_time: 30, duration_seconds: 30, visibility: 'public' } });
        live.currentVod = async (id) => ({ vod: { id, stream_id: 55, visibility: 'public', duration_seconds: 100 } });
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 0, description: 'Opening frame' }] });
        let published = false;
        const liveUrl = 'http://127.0.0.1:3000';
        const client = createLiveClient({
            config: { video: { liveUrl } }, log: quiet,
            fetchImpl: async (url) => {
                assert.ok(url === liveUrl + '/api/rundown/e/55' || url === liveUrl + '/api/rundown/e/55?fresh=1', url);
                const episode = published ? { type: 'episode', stream_id: 55, chapters: [{ sec: 15, title: 'Now published' }] } : null;
                return Response.json({ episode, segments: [{ type: 'segment', stream_id: 55, sec: 0 }] }, { headers: { 'x-ov-fresh-read': '1' } });
            },
        });
        live.isId = client.isId;
        live.rundownEpisode = client.rundownEpisode;
        live.rundownEpisodeForIndexNow = client.rundownEpisodeForIndexNow;
        const indexnow = fakeIndexNow();
        indexnow.ping = async (urls) => { indexnow.pinged.push(...urls); return { sent: urls.length }; };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 });
        feeds.clips.push(item('clip', 201, 'clipper'));
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 });
        assert.ok(indexnow.pinged.includes('https://openvibe.video/c/201?t=0'), 'the separately proven AI chapter still goes out');
        assert.ok(!indexnow.pinged.includes('https://openvibe.video/c/201?t=15'));
        published = true;
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'the segment-only tick did not mark the clip complete');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/c/201?t=15'), 'a later published Rundown chapter is announced');
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'the published episode completes the clip');
    });

    await check('a late override failure still sends only an independently verified bare clip; recovery completes it', async () => {
        for (const revoke of [false, true]) {
            const feeds = { vods: [], clips: [] };
            const live = fakeLive(feeds);
            let reads = 0, fail = true;
            const s = { db: { maybe: async () => {
                if (++reads === 4 && fail) {
                    if (revoke) live.privateIds.add('v101');
                    throw new Error('fixture: creator store unavailable after approval');
                }
                return { chapters: [{ offset_seconds: 12, description: 'Creator chapter' }] };
            } } };
            const indexnow = fakeIndexNow();
            const sweep = createVideoIndexNow({ config, live, indexnow, log: quiet, s }).sweep;
            await sweep();
            feeds.clips.push(item('clip', 204, 'clipper'));
            assert.deepStrictEqual(await sweep(), { pinged: revoke ? 0 : 1 });
            assert.strictEqual(indexnow.pinged.includes('https://openvibe.video/c/204'), !revoke, 'fresh public pair required for the bare link');
            assert.ok(!indexnow.pinged.some((url) => url.includes('t=')), 'no creator or automatic moments on override failure');
            fail = false; live.privateIds.delete('v101'); indexnow.pinged.length = 0;
            assert.deepStrictEqual(await sweep(), { pinged: 1 }, 'not remembered before recovery');
            assert.ok(indexnow.pinged.includes('https://openvibe.video/c/204?t=7'), 'approved creator chapter after recovery');
            assert.deepStrictEqual(await sweep(), { pinged: 0 }, 'complete after recovery');
        }
    });

    await check('a missing source, mismatched source identity, or unproved clip admits no bare link', async () => {
        for (const invalid of ['missing', 'wrong-id', 'unproved']) {
            const feeds = { vods: [], clips: [] };
            const live = fakeLive(feeds);
            live.currentClip = async (id) => ({ _freshProof: invalid !== 'unproved', clip: { id, visibility: 'public',
                vod_id: invalid === 'missing' ? undefined : 101, start_time: 0, end_time: 20 } });
            live.currentVod = async () => ({ vod: { id: invalid === 'wrong-id' ? 999 : 101, visibility: 'public' } });
            const indexnow = fakeIndexNow();
            const sweep = createVideoIndexNow({ config, live, indexnow, log: quiet }).sweep;
            await sweep(); feeds.clips.push(item('clip', 207, 'clipper'));
            assert.deepStrictEqual(await sweep(), { pinged: 0 }, invalid);
            assert.deepStrictEqual(indexnow.pinged, [], invalid);
        }
    });

    await check('missing revisions keep only the public watch page; a same-window stamp change invalidates pending offsets', async () => {
        for (const mode of ['missing-clip', 'missing-source', 'moved-clip', 'moved-source']) {
            const feeds = { vods: [], clips: [] };
            const live = fakeLive(feeds);
            const clip = { id: 208, vod_id: 101, visibility: 'public', start_time: 5, end_time: 15 };
            const source = { id: 101, duration_seconds: 35, visibility: 'public' };
            if (mode === 'missing-clip') clip.source_revision = undefined;
            if (mode === 'missing-source') source.source_revision = undefined;
            live.currentClip = async () => ({ clip: { ...clip } });
            live.currentVod = async () => ({ vod: { ...source } });
            let reads = 0;
            live.vodMemories = async () => {
                if (++reads === 4 && mode === 'moved-clip') clip.source_revision = 'e'.repeat(64);
                if (reads === 4 && mode === 'moved-source') source.source_revision = 'd'.repeat(64);
                return { memories: [{ offset_seconds: 10, description: 'A moment' }] };
            };
            const indexnow = fakeIndexNow();
            const sweep = createVideoIndexNow({ config, live, indexnow, log: quiet }).sweep;
            await sweep(); feeds.clips.push(item('clip', 208, 'clipper'));
            const missing = mode.startsWith('missing-');
            assert.deepStrictEqual(await sweep(), { pinged: missing ? 1 : 0 });
            assert.strictEqual(indexnow.pinged.includes('https://openvibe.video/c/208'), missing);
            assert.ok(!indexnow.pinged.some((url) => url.includes('t=')), mode);
            if (mode === 'missing-clip') clip.source_revision = CLIP_REV;
            if (mode === 'missing-source') source.source_revision = SOURCE_REV;
            assert.deepStrictEqual(await sweep(), { pinged: 1 }, 'matching authority proof can retry');
            assert.ok(indexnow.pinged.includes('https://openvibe.video/c/208?t=5'), mode);
            assert.deepStrictEqual(await sweep(), { pinged: 0 }, 'complete once stamp is valid and stable');
        }
    });

    await check('a final chapter outage with identical approved rows stays retryable', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        live.isId = (id) => Number(id) > 0;
        live.currentVod = async (id) => ({ vod: { id, stream_id: 57, visibility: 'public', duration_seconds: 45 } });
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 10, description: 'Available memory' }] });
        let freshCalls = 0;
        live.rundownEpisodeForIndexNow = async () => (++freshCalls === 3 ? null : { episode: null, segments: [] });
        const indexnow = fakeIndexNow();
        const sweep = createVideoIndexNow({ config, live, indexnow, log: quiet }).sweep;
        await sweep(); feeds.clips.push(item('clip', 209, 'clipper'));
        assert.deepStrictEqual(await sweep(), { pinged: 1 }, 'healthy memories remain announceable');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/c/209?t=5'));
        assert.deepStrictEqual(await sweep(), { pinged: 1 }, 'identical URLs did not conceal the incomplete result');
        assert.deepStrictEqual(await sweep(), { pinged: 0 }, 'confirmed-empty Rundown completes the next sweep');
    });

    await check('a clip trimmed during the final source read is fenced before submit', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        const clip = { id: 210, vod_id: 101, visibility: 'public', source_revision: CLIP_REV, start_time: 5, end_time: 15 };
        live.currentClip = async () => ({ clip: { ...clip } });
        let sourceReads = 0;
        live.currentVod = async (id) => {
            // Initial eligibility is 1; the two approval resolutions read the
            // source before/after each lookup (2–5). The final send does the
            // same (6–7); the clip changes DURING the last VOD authority read.
            if (++sourceReads === 7) Object.assign(clip, { start_time: 8, end_time: 18, source_revision: 'e'.repeat(64) });
            return { vod: { id, visibility: 'public', duration_seconds: 30 } };
        };
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 10, description: 'Available memory' }] });
        const indexnow = fakeIndexNow();
        const sweep = createVideoIndexNow({ config, live, indexnow, log: quiet }).sweep;
        await sweep(); feeds.clips.push(item('clip', 210, 'clipper'));
        assert.deepStrictEqual(await sweep(), { pinged: 0 }, 'no approval from the pre-trim clip survives the final source await');
        assert.deepStrictEqual(indexnow.pinged, []);
        assert.deepStrictEqual(await sweep(), { pinged: 1 }, 'the new stable snapshot is still eligible');
        assert.ok(indexnow.pinged.includes('https://openvibe.video/c/210?t=2'));
        assert.ok(!indexnow.pinged.includes('https://openvibe.video/c/210?t=5'));
    });

    await check('a stale feed watch ID does not re-submit the same verified URLs next sweep (01:52)', async () => {
        const feeds = { vods: [], clips: [{ kind: 'clip', id: 995, watch_id: 'w995', title: 'clip 995', channel: { username: 'clipper' } }] };
        const live = fakeLive(feeds);
        live.currentClip = async (id) => ({ clip: { id: Number(id), vod_id: 101, watch_id: `w${Number(id)}current`, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 45, visibility: 'public' } });
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 10, description: 'Intro setup' }] });
        live.agentSteps = async () => null;
        live.isId = (x) => /^\d+$/.test(String(x || ''));
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.clips.unshift({ kind: 'clip', id: 996, watch_id: 'w996retired', title: 'clip 996', channel: { username: 'clipper' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'the verified URL announces once');
        const announced = indexnow.pinged.length;
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'the next sweep dedupes by the verified identity, feed path included');
        assert.strictEqual(indexnow.pinged.length, announced, 'nothing was submitted twice');
    });

    await check('a retired feed watch ID is superseded by the verified canonical URL (01:44)', async () => {
        const feeds = { vods: [{ kind: 'vod', id: 970, watch_id: 'w970retired', title: 'vod 970', channel: { username: 'user970' } }], clips: [] };
        const live = fakeLive(feeds);
        live.currentVod = async (id) => ({ vod: { id: Number(id), visibility: 'public', watch_id: `w${Number(id)}current` } });
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 10, description: 'Moment' }] });
        const pinged = [];
        const indexnow = { enabled: true, pinged,
            ping: async (urls) => { pinged.push(...urls); return { sent: urls.length, status: 200 }; },
            pingSoon: (urls) => { pinged.push(...urls); return urls.length; } };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift({ kind: 'vod', id: 971, watch_id: 'w971retired', title: 'vod 971', channel: { username: 'user971' } });
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 });
        assert.ok(pinged.includes('https://openvibe.video/watch?v=w971current&t=10'), 'moments ride the verified canonical URL');
        assert.ok(!pinged.some((u) => u.includes('w971retired')), 'never the retired feed watch ID');
        const announced = pinged.length;
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'the next sweep dedupes by verified identity (feed path remembered too, 01:52)');
        assert.strictEqual(pinged.length, announced, 'nothing submitted twice');
    });

    await check('a permanent refusal backs off across sweeps instead of re-POSTing (01:44)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        let posts = 0;
        const indexnow = { enabled: true, pinged: [],
            ping: async () => { posts++; return { sent: 0, status: 400 }; },
            pingSoon: () => 0 };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift({ kind: 'vod', id: 980, watch_id: 'w980', title: 'vod 980', channel: { username: 'user980' } });
        assert.strictEqual((await v.sweep()).pinged, 0, 'nothing announced');
        assert.strictEqual(posts, 1, 'one POST, then the permanent refusal stops the retries');
        assert.strictEqual((await v.sweep()).pinged, 0, 'still nothing on the next sweep');
        assert.strictEqual(posts, 1, 'backed off: the next sweep does not re-POST either');
    });

    await check('a permanent refusal backs off under BOTH feed and verified identities (01:52)', async () => {
        const feeds = { vods: [{ kind: 'vod', id: 989, watch_id: 'w989', title: 'vod 989', channel: { username: 'user989' } }], clips: [] };
        const live = fakeLive(feeds);
        live.currentVod = async (id) => ({ vod: { id: Number(id), visibility: 'public', watch_id: `w${Number(id)}current` } });
        let posts = 0;
        const indexnow = { enabled: true, pinged: [],
            ping: async () => { posts++; return { sent: 0, status: 400 }; },
            pingSoon: () => 0 };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift({ kind: 'vod', id: 990, watch_id: 'w990retired', title: 'vod 990', channel: { username: 'user990' } });
        assert.strictEqual((await v.sweep()).pinged, 0, 'nothing announced');
        assert.strictEqual(posts, 1, 'one POST before the permanent refusal backs off');
        assert.strictEqual((await v.sweep()).pinged, 0, 'still nothing next sweep');
        assert.strictEqual(posts, 1, 'backed off under the feed identity too -- the feed keeps serving the retired ID, the block still applies');
    });

    await check('without a key nothing is read and nothing starts', async () => {
        const live = fakeLive({ vods: [], clips: [] });
        const v = createVideoIndexNow({ config, live, indexnow: fakeIndexNow(false), log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 });
        assert.strictEqual(v.start(), false);
        assert.strictEqual(live.calls, 0);
    });

    await check('the memory stays bounded', async () => {
        const feeds = { vods: [], clips: [] };
        for (let i = 1; i <= 30; i++) feeds.vods.push(item('vod', i, 'streamer'));
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live: fakeLive(feeds), indexnow, log: quiet, maxRemembered: 10, recheckDelayMs: 0 });
        await v.sweep();
        feeds.vods = [item('vod', 31, 'streamer')];
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 });
    });

    // The key file, served by the app on the video host only (a computed stand-in key).
    const key = ['video', 'index', 'now'].join('') + '2468';
    await check('eviction never drops the active front page: no re-announce on the third sweep (10:17)', async () => {
        // Paginated feed, newest first, two per page; the cap holds the front page plus two
        // more, far fewer than the catalog the baseline walk remembers. The walk inserts
        // newest first, so plain insertion-order eviction deleted the front page itself.
        const all = [];
        for (let i = 30; i >= 1; i--) all.push(item('vod', i, 'streamer'));
        const feeds = { vods: all, clips: [] };
        const live = fakeLive(feeds);
        live.feed = async ({ type, cursor }) => {
            const off = cursor ? Number(cursor) : 0;
            const items = feeds[type].slice(off, off + 2);
            return { items, next: off + 2 < feeds[type].length ? String(off + 2) : null };
        };
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, maxRemembered: 4, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime over the paginated walk');
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'second sweep announces nothing');
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'third sweep: the front page survived eviction, no re-announce with no feed change');
        assert.deepStrictEqual(indexnow.pinged, [], 'nothing was ever announced');
    });

    await check('send-time chapter approval reads moments fresh, not the cached copy (10:17)', async () => {
        const feeds = { vods: [item('vod', 101, 'streamer')], clips: [] };
        const live = fakeLive(feeds);
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 10 }] });   // the stale cached copy
        live.vodMemoriesFresh = async () => ({ memories: [{ offset_seconds: 4 }] });
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift(item('vod', 102, 'streamer'));
        assert.strictEqual((await v.sweep()).pinged, 1, 'the new recording announces');
        assert.ok(indexnow.pinged.some((u) => u.includes('t=4')), 'the moment URL carries the fresh offset');
        assert.ok(!indexnow.pinged.some((u) => u.includes('t=10')), 'the stale cached offset never ships');
    });

    await check('an incomplete first feed never becomes the baseline (02:05)', async () => {
        const feeds = { vods: [item('vod', 101, 'streamer')], clips: [item('clip', 201, 'clipper')] };
        let phase = 'partial';
        const live = fakeLive(feeds);
        const realFeed = live.feed;
        live.feed = async (args) => {
            if (phase === 'partial') {
                if (args.cursor) throw new Error('page 2 unavailable');
                return { items: feeds[args.type].slice(), next: 'cursor-2' };
            }
            if (phase === 'malformed') return {};
            return realFeed(args);
        };
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0, skipped: 'feed' }, 'a truncated baseline walk remembers nothing');
        phase = 'full';
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'the first COMPLETE read primes silently');
        assert.deepStrictEqual(indexnow.pinged, [], 'the pre-existing catalog was never announced from a partial baseline');
        phase = 'malformed';
        assert.deepStrictEqual(await v.sweep(), { pinged: 0, skipped: 'feed' }, 'a malformed page after priming pings and remembers nothing');
        phase = 'full';
        feeds.vods.unshift(item('vod', 102, 'streamer'));
        assert.strictEqual((await v.sweep()).pinged, 1, 'only the genuinely new page announces after a complete baseline');
    });

    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', INDEXNOW_KEY: key } });
    try {
        await check('with a key, /<key>.txt on openvibe.video answers the key as text/plain', async () => {
            const r = await request(t.base, `/${key}.txt`, 'openvibe.video');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers['content-type'], /^text\/plain/);
            assert.strictEqual(r.text, key);
            const d = await request(t.base, `/${key}.txt`, 'openvibe.download');
            assert.notStrictEqual(d.text, key, 'the drive host does not serve the video host\'s key');
        });
    } finally { await t.close(); }
    const off = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video' } });
    try {
        await check('without a key there is no key file', async () => {
            const r = await request(off.base, `/${key}.txt`, 'openvibe.video');
            assert.strictEqual(r.status, 404);
        });
    } finally { await off.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
