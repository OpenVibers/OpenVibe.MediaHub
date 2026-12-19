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
        assert.strictEqual((await client.currentVod(42))._freshProof, false, 'a detail without the producer header is marked unproved');
        await assert.rejects(client.vodMemoriesFresh(42), LiveUnavailableError, 'authority-only enrichment rejects a missing producer proof');
        assert.ok(await client.comments('vod', 42), 'uncached guest comments do not need a media authority header');
        assert.ok(await client.commentReplies(null, 17), 'uncached guest replies do not need a media authority header');
        assert.ok(urls.includes('http://127.0.0.1:3000/api/comments/vod/42?inline=1&sort=top&fresh=1'));
        assert.ok(urls.includes('http://127.0.0.1:3000/api/comments/17/replies?fresh=1'));
        proofOff = false;
    } finally {
        Date.now = realNow;
    }
    // A synthetic/misleading public marker cannot serve as an absence proof;
    // only the authenticated, source-bound internal reply can complete it.
    const liveOrigin = 'http://127.0.0.1:3000';
    const networkOrigin = 'http://127.0.0.1:4000';
    const statusUrl = liveOrigin + '/internal/rundown/episodes/55/status?vod_id=101';
    const oauth = { clientId: 'media-hub', clientSecret: 'fixture-only' };
    const json = (body, status = 200, headers) => new Response(JSON.stringify(body), { status, headers });
    let protectedAnswer = () => json({ reason: 'no_episode' });
    let publicAnswer = () => json({ reason: 'no_episode', code: 'rundown.no_episode' }, 404, { 'x-ov-fresh-read': '1' });
    let authCalls = 0;
    let protectedCalls = 0;
    const protectedFetch = async (url, init) => {
        if (url === networkOrigin + '/oauth/token') {
            authCalls++;
            assert.equal(init.method, 'POST');
            assert.equal(init.redirect, 'error');
            const body = new URLSearchParams(init.body);
            assert.deepStrictEqual(Object.fromEntries(body), {
                grant_type: 'client_credentials', client_id: 'media-hub', client_secret: 'fixture-only',
                audience: 'openvibe.live', scope: 'live.episodes.status.read',
            });
            return json({ access_token: 'fixture-token', expires_in: 300 });
        }
        if (url === statusUrl) {
            protectedCalls++;
            assert.equal(init.method, 'GET');
            assert.equal(init.headers.Authorization, 'Bearer fixture-token');
            assert.equal(init.redirect, 'error');
            assert.equal(init.cache, 'no-store');
            assert.equal(init.credentials, 'omit');
            return protectedAnswer();
        }
        assert.ok(url.endsWith('/api/rundown/e/55') || url.endsWith('/api/rundown/e/55?fresh=1'), url);
        assert.equal(init.headers.Authorization, undefined, 'the public route never gets service credentials');
        return publicAnswer();
    };
    const make = (liveUrl, withOauth = true) => createLiveClient({
        config: { video: { liveUrl }, networkInternalUrl: networkOrigin, ...(withOauth ? { oauth } : {}) },
        fetchImpl: protectedFetch,
    });
    const rundown = make(liveOrigin);
    assert.equal(await rundown.rundownEpisode(55), null);
    assert.equal(await rundown.rundownEpisodeForIndexNow(55), null, 'a public 404 is never enough, even with an absence code');
    assert.equal(await rundown.rundownEpisodeForIndexNow(55, 'no-source'), null, 'no call without an exact valid recording');
    assert.equal(await make(liveOrigin, false).rundownEpisodeForIndexNow(55, 101), null, 'no credentials leaves the absence unproven');
    assert.equal(await make('https://openvibe.live').rundownEpisodeForIndexNow(55, 101), null, 'never call the protected route through public Live');
    assert.equal(authCalls, 0);
    assert.equal(protectedCalls, 0);
    for (const denied of [
        () => json({ reason: 'not_allowed' }, 404),
        () => json({ reason: 'unavailable' }, 503),
        () => json({ reason: 'no_episode' }, 404),
        () => json({ reason: 'new_future_reason' }),
        () => json({ reason: 'no_episode', episode: null }),
        () => new Response('not-json'),
        () => { throw new Error('fixture transport down'); },
    ]) {
        protectedAnswer = denied;
        assert.equal(await rundown.rundownEpisodeForIndexNow(55, 101), null, 'denied, unknown, wrong status and outage remain incomplete');
    }
    protectedAnswer = () => json({ reason: 'no_episode' });
    const empty = await rundown.rundownEpisodeForIndexNow(55, 101);
    assert.deepStrictEqual(empty, { episode: null, segments: [] });
    assert.equal(empty._freshProof, true);
    assert.equal(authCalls, 1, 'only one token fetch is needed; absence results themselves are never cached');
    const checked = protectedCalls;
    publicAnswer = () => json({ episode: { type: 'episode', stream_id: 55, chapters: [] }, segments: [] }, 200, { 'x-ov-fresh-read': '1' });
    assert.deepStrictEqual((await rundown.rundownEpisodeForIndexNow(55, 101)).episode, { type: 'episode', stream_id: 55, chapters: [] });
    publicAnswer = () => json({ episode: { type: 'episode', stream_id: 55, chapters: [] }, segments: [] });
    assert.equal(await rundown.rundownEpisodeForIndexNow(55, 101), null, 'a public episode missing the producer proof is not authoritative');
    publicAnswer = () => json({ episode: null, segments: [{ type: 'segment', stream_id: 55, sec: 0 }] }, 200, { 'x-ov-fresh-read': '1' });
    assert.equal(await rundown.rundownEpisodeForIndexNow(55, 101), null, 'segments without a published episode do not finish the sweep');
    publicAnswer = () => json({ episode: null, segments: [] }, 200, { 'x-ov-fresh-read': '1' });
    assert.equal(await rundown.rundownEpisodeForIndexNow(55, 101), null, 'a contentless public success is not protected absence');
    publicAnswer = () => json({ episode: { type: 'episode', stream_id: 56 }, segments: [] }, 200, { 'x-ov-fresh-read': '1' });
    assert.equal(await rundown.rundownEpisodeForIndexNow(55, 101), null, 'an unexpected stream is not current content');
    publicAnswer = () => json({ reason: 'unavailable' }, 503);
    await assert.rejects(rundown.rundownEpisodeForIndexNow(55, 101), LiveUnavailableError);
    assert.equal(protectedCalls, checked, 'positive public results and public service failures do not need an internal lookup');

    console.log('video live stale: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
