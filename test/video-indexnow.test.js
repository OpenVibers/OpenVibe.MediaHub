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
    const live = { calls: 0, down: false, privateIds: new Set() };
    live.feed = async ({ type }) => {
        live.calls++;
        if (live.down) throw new Error('Live did not answer');
        return { items: feeds[type].slice(), next: null };
    };
    live.currentVod = async (id) => ({ vod: { id, visibility: live.privateIds.has(`v${id}`) ? 'private' : 'public' } });
    live.currentClip = async (id) => ({ clip: { id, visibility: live.privateIds.has(`c${id}`) ? 'private' : 'public' } });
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

    await check('a revocation inside Live\'s ten-second cache does not dispatch; the boundary crossing is authoritative (23:21)', async () => {
        const feeds = { vods: [item('vod', 101, 'streamer')], clips: [] };
        const live = fakeLive(feeds);
        const backing = { visibility: 'public' };
        const cache = new Map();
        const cached = (key, load) => {
            const hit = cache.get(key);
            if (hit && Date.now() - hit.at < 10_000) return hit.value;
            const value = load();
            cache.set(key, { at: Date.now(), value });
            return value;
        };
        live.currentVod = async (id) => cached(`v:${id}`, () => ({ vod: { id: Number(id), visibility: backing.visibility } }));
        live.vodMemories = async () => ({ memories: [{ offset_seconds: 10, description: 'Moment' }] });
        const indexnow = fakeIndexNow();
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 600 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift(item('vod', 104, 'streamer'));
        await live.currentVod(104);
        cache.get('v:104').at = Date.now() - 9_400;
        backing.visibility = 'private';
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'eligibility reads the cached public copy; the recheck past the ten-second boundary refuses');
        assert.deepStrictEqual(indexnow.pinged, []);
        backing.visibility = 'public';
        cache.get('v:104').at = Date.now() - 10_500;
        assert.deepStrictEqual(await v.sweep(), { pinged: 1 }, 'not remembered while revoked: re-publication announces');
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
        const pinged = [];
        let posts = 0;
        const indexnow = { enabled: true, pinged,
            ping: async (urls) => { posts++; return { sent: 0, status: 400 }; },
            pingSoon: (urls) => { pinged.push(...urls); return urls.length; } };
        const v = createVideoIndexNow({ config, live, indexnow, log: quiet, recheckDelayMs: 0 });
        assert.deepStrictEqual(await v.sweep(), { pinged: 0 }, 'prime');
        feeds.vods.unshift({ kind: 'vod', id: 960, watch_id: 'w960', title: 'vod 960', channel: { username: 'user960' } });
        const r = await v.sweep();
        assert.strictEqual(r.pinged, 0, 'nothing announced');
        assert.strictEqual(posts, 1, 'exactly one POST -- a permanent refusal spends no retries');
        assert.deepStrictEqual(pinged, [], 'no URL was accepted');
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
