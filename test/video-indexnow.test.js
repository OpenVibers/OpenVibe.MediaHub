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

const config = { video: { url: 'https://openvibe.video' } };
const item = (kind, id, username) => ({ kind, id, title: `${kind} ${id}`, channel: { username } });

function fakeLive(feeds) {
    const live = { calls: 0, down: false };
    live.feed = async ({ type }) => {
        live.calls++;
        if (live.down) throw new Error('Live did not answer');
        return { items: feeds[type].slice(), next: null };
    };
    live.currentVod = async (id) => ({ vod: { id, visibility: 'public' } });
    live.currentClip = async (id) => ({ clip: { id, vod_id: 101, start_time: 0, end_time: 10, duration_seconds: 10, visibility: 'public' } });
    return live;
}
function fakeIndexNow(enabled = true) {
    const pinged = [];
    return { enabled, pinged, pingSoon: (urls) => { pinged.push(...urls); return urls.length; } };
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

    await check('a trim during the LAST chapter lookup cannot ship offsets from the replaced window (01:20)', async () => {
        const feeds = { vods: [], clips: [] };
        const live = fakeLive(feeds);
        const backing = { clip: { id: 901, vod_id: 101, start_time: 5, end_time: 15, duration_seconds: 10, visibility: 'public' } };
        live.currentClip = async (id) => ({ clip: { ...backing.clip } });
        live.currentVod = async (id) => ({ vod: { id: Number(id), duration_seconds: 45, visibility: 'public', updated_at: '2026-10-26T10:00:00.000Z' } });
        let memCalls = 0;
        live.vodMemories = async () => {
            memCalls++;
            // Call 1 = eligibility resolve; call 2 = the send validation's first resolve;
            // call 3 = its revision re-resolve -- the trim lands DURING that last lookup,
            // after the bounds check that preceded it. Only a bounds re-proof after the
            // lookup can refuse the t=5 offsets computed from the 5-15 window.
            if (memCalls === 3) backing.clip = { ...backing.clip, start_time: 8, end_time: 18 };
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
        // resolver's own id check throws, so every send-time chapter lookup FAILS outright
        // (storedChaptersOf itself swallows its error and falls back to the automatic
        // sources -- the throw is what makes the lookup failed, not empty). The clip is
        // confirmed public throughout.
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

    await check('without a key nothing is read and nothing starts', async () => {
        const live = fakeLive({ vods: [], clips: [] });
        const v = createVideoIndexNow({ config, live, indexnow: fakeIndexNow(false), log: quiet });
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
