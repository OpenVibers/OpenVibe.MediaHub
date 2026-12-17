'use strict';
// Only public cacheable reads may share a Live request. Keep the order of overlapping loads deterministic:
// a title edit can invalidate an old answer while the next reader is already waiting for the new one.
const assert = require('node:assert/strict');
const { createLiveClient, LiveUnavailableError } = require('../server/video/live-client');

function fixture() {
    const requests = [];
    const fetchImpl = (url, opts) => new Promise((resolve) => {
        requests.push({
            url, opts,
            answer: (body, status = 200) => resolve({ status, ok: status >= 200 && status < 300, json: async () => body }),
        });
    });
    const client = createLiveClient({ config: { video: { liveUrl: 'https://live.test' } }, fetchImpl, log: { warn() {} } });
    return { client, requests };
}

(async () => {
    {
        const { client, requests } = fixture();
        const readers = Array.from({ length: 20 }, () => client.vod('42'));
        const other = client.vod('43');
        assert.equal(requests.length, 2, 'one cold load per URL');
        requests[0].answer({ vod: { id: 42 } });
        requests[1].answer({ vod: { id: 43 } });
        assert.ok((await Promise.all(readers)).every((d) => d.vod.id === 42));
        assert.equal((await other).vod.id, 43);
        assert.equal((await client.vod('42')).vod.id, 42);
        assert.equal(requests.length, 2, 'normal cache hit after load');
    }
    {
        const { client, requests } = fixture();
        const reads = [client.comments('vod', 42), client.comments('vod', 42), client.vodAs('one', 42), client.vodAs('two', 42)];
        assert.equal(requests.length, 4, 'fresh comment threads and authenticated calls never share');
        requests.forEach((r, i) => r.answer({ i }));
        assert.deepEqual((await Promise.all(reads)).map((a) => a.i), [0, 1, 2, 3]);
    }
    {
        const { client, requests } = fixture();
        const pair = [client.vod(42), client.vod(42)];
        assert.equal(requests.length, 1);
        requests[0].answer({}, 503);
        const failures = await Promise.allSettled(pair);
        assert.ok(failures.every((r) => r.status === 'rejected' && r.reason instanceof LiveUnavailableError));
        const next = client.vod(42);
        assert.equal(requests.length, 2, 'failed reads do not poison future calls');
        requests[1].answer({ vod: { title: 'retry' } });
        assert.equal((await next).vod.title, 'retry');
    }
    for (const read of [(c) => c.vod(42), (c) => c.vodMemories(42), (c) => c.feed({ type: 'vods', limit: 12 })]) {
        const { client, requests } = fixture();
        const old = read(client);
        client.forget('vod', 42);
        const current = read(client);
        assert.equal(requests.length, 2, 'edits detach in-flight public reads');
        requests[0].answer({ title: 'old' });
        await old;
        const alsoCurrent = read(client);
        assert.equal(requests.length, 2, 'older completion cannot detach a replacement');
        requests[1].answer({ title: 'new' });
        assert.equal((await current).title, 'new');
        assert.equal((await alsoCurrent).title, 'new', 'older completion cannot repopulate the cache');
        assert.equal((await read(client)).title, 'new');
    }
    {
        const { client, requests } = fixture();
        const old = client.clip(32);
        client.forgetItem('clip', 32);
        const next = client.clip(32);
        requests[1].answer({ ready: true });
        await next;
        requests[0].answer({}, 404);
        await old;
        assert.equal((await client.clip(32)).ready, true, 'late 404 cannot erase a newer answer');
    }
    {
        const { client, requests } = fixture();
        const realNow = Date.now;
        let now = realNow();
        Date.now = () => now;
        try {
            const initial = client.vod(42);
            requests[0].answer({ title: 'old' });
            await initial;
            now += 61_000;
            assert.equal((await client.vod(42)).title, 'old');
            requests[1].answer({}, 404);
            await client.settled();
            const next = client.vod(42);
            requests[2].answer({}, 404);
            assert.equal(await next, null, 'a confirmed 404 evicts the stale hit');
            const restored = client.vod(42);
            assert.equal(requests.length, 4, '404s are not cached');
            requests[3].answer({ title: 'restored' });
            assert.equal((await restored).title, 'restored');
        } finally { Date.now = realNow; }
    }
    console.log('video live concurrent reads: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
