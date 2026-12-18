'use strict';
/**
 * OpenVibe.Video asks OpenVibe.Live for its pages' recordings (server/video/live-client.js). Live waits on OpenVibe.Media,
 * and Media stalls for seconds at times while it remuxes a live stream's DVR: production logged 23 "Live did not
 * answer" in 12 hours on 2026-10-16. A page then shows Live's last answer (up to 30 minutes old) instead of an error;
 * with nothing cached, or an answer older than that, it is still "OpenVibe.Live did not answer".
 *
 *   node test/video-live-stale.test.js
 */
const assert = require('assert');
const { createLiveClient, LiveUnavailableError } = require('../server/video/live-client');

(async () => {
    let now = Date.parse('2026-10-16T20:00:00Z');
    const realNow = Date.now;
    Date.now = () => now;
    let mode = 'ok';
    let proofOff = false;   // the 04:08 proof gate: a fresh answer without the header must not stand
    let calls = 0;
    const urls = [];
    const fetchImpl = async (url) => {
        urls.push(String(url));
        calls++;
        if (mode === 'timeout') { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; }
        if (mode === '502') return { ok: false, status: 502, json: async () => ({}) };
        return { ok: true, status: 200, headers: { get: (h) => (!proofOff && String(h).toLowerCase() === 'x-ov-fresh-read' ? '1' : null) }, json: async () => ({ items: [{ id: calls }] }) };
    };
    const warnings = [];
    const client = createLiveClient({ config: { video: { liveUrl: 'http://127.0.0.1:3000' } }, fetchImpl, log: { warn: (...a) => warnings.push(a.join(' ')) } });
    try {
        const first = await client.feed({ type: 'all', limit: 24 });
        assert.deepStrictEqual(first.items, [{ id: 1 }]);
        now += 10_000;
        assert.deepStrictEqual((await client.feed({ type: 'all', limit: 24 })).items, [{ id: 1 }], 'a fresh answer comes from the cache');
        assert.strictEqual(calls, 1);

        now += 5 * 60_000;
        mode = 'timeout';
        assert.deepStrictEqual((await client.feed({ type: 'all', limit: 24 })).items, [{ id: 1 }], 'Live timing out: the last answer');
        await client.settled();
        mode = '502';
        assert.deepStrictEqual((await client.feed({ type: 'all', limit: 24 })).items, [{ id: 1 }], 'Live failing: the last answer');
        await client.settled();
        assert.ok(warnings.every((w) => /serving its last answer/.test(w)), 'and the log says so');

        mode = 'ok';
        // Under ten minutes old, the last answer is served at once and refreshed behind the page; the next read has it.
        assert.deepStrictEqual((await client.feed({ type: 'all', limit: 24 })).items, [{ id: 1 }], 'served at once while it refreshes');
        await client.settled();
        assert.deepStrictEqual((await client.feed({ type: 'all', limit: 24 })).items, [{ id: calls }], 'Live back: a new answer');
        const before = calls;
        now += 2 * 60_000;
        await Promise.all([client.feed({ type: 'all', limit: 24 }), client.feed({ type: 'all', limit: 24 }), client.feed({ type: 'all', limit: 24 })]);
        await client.settled();
        assert.strictEqual(calls, before + 1, 'one refresh for three readers of an expired answer');

        now += 31 * 60_000;
        mode = 'timeout';
        await assert.rejects(client.feed({ type: 'all', limit: 24 }), LiveUnavailableError, 'an answer older than 30 minutes is not shown');
        await assert.rejects(client.feed({ type: 'video', limit: 12 }), LiveUnavailableError, 'nothing cached: the error as before');

        // Authority reads carry ?fresh=1 on the wire (00:25); ordinary reads do not.
        mode = 'ok';
        await client.currentVod(7);
        await client.currentClip(8);
        await client.vod(7);
        assert.ok(urls.includes('http://127.0.0.1:3000/api/vods/7?fresh=1'), 'currentVod asks Live for the authority read');
        assert.ok(urls.includes('http://127.0.0.1:3000/api/clips/8?fresh=1'), 'currentClip asks Live for the authority read');
        assert.ok(urls.includes('http://127.0.0.1:3000/api/vods/7'), 'the ordinary read stays plain');
        await client.vodAs('tok', 7);
        await client.clipAs('tok', 8);
        assert.ok(urls.includes('http://127.0.0.1:3000/api/vods/7?fresh=1'), 'vodAs is an authenticated fresh read');
        assert.ok(urls.includes('http://127.0.0.1:3000/api/clips/8?fresh=1'), 'clipAs is an authenticated fresh read');
        // Fresh reads require the Live proof header (04:08 addendum): without
        // x-ov-fresh-read the answer is not an authority read and must not stand.
        proofOff = true;
        await assert.rejects(client.currentVod(42), LiveUnavailableError, 'a fresh read without the proof header is not an authority answer');
        proofOff = false;
    } finally {
        Date.now = realNow;
    }
    console.log('video live stale: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
