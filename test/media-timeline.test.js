'use strict';
// MediaHub's Media client reads a canonical Media object's verified timeline snapshot
// (media brain item 165): GET /v1/timelines/:objectId with a supported Network person token
// or explicit anonymous public mode, never MediaHub's own service token. The snapshot is
// checked for a 200 JSON response, the exact canonical object id and the media.timeline@1
// contract (nested ranges and timing included), and redirects are refused.
const assert = require('assert');
const { load } = require('../server/config');
const { createMediaClient } = require('../server/media/client');

const OBJECT = 'med_01K9WC28KB3AXPVD0C9W3E7Y6F';
const snap = (over = {}) => ({
    object_id: OBJECT,
    started_at: '2026-12-19T09:59:00.000Z',
    snapshot_at: '2026-12-19T10:00:00.000Z',
    revision: 4,
    live_edge_at: '2026-12-19T10:00:00.000Z',
    ranges: [{ from_ms: 0, to_ms: 60000, sources: ['ram'] }],
    gaps: [],
    markers: [{ id: 'm1', at_ms: 1000, kind: 'chapter' }],
    live_edge_ms: 60000,
    hls: null,
    thumbnails: null,
    ...over,
});

async function main() {
    const requests = [];
    const tokenReply = () => ({ ok: true, status: 200, json: async () => ({ access_token: 'svc-media', token_type: 'Bearer', expires_in: 300 }) });
    let reply = (url) => {
        if (url.includes('/oauth/token')) return tokenReply();
        return { ok: true, status: 200, json: async () => snap() };
    };
    const withJsonType = (r) => (r && !r.headers ? { ...r, headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) } } : r);
    const fetchImpl = async (url, options) => { requests.push({ url: String(url), options }); return withJsonType(reply(String(url), options)); };
    const config = load({
        OV_NETWORK_INTERNAL_URL: 'http://network.test', OV_OAUTH_CLIENT_ID: 'media-hub',
        OV_OAUTH_CLIENT_SECRET: 'test-secret', MEDIAHUB_MEDIA_URL: 'http://media.test',
    });
    const client = createMediaClient({ config, fetchImpl, log: { warn() {} } });
    const tokenCalls = () => requests.filter((r) => r.url.includes('/oauth/token')).length;

    const rich = snap({
        frames: { status: 'ready', max_distance_ms: 1000,
            sheets: [{ url: `/v1/frames/${OBJECT}/assets/s.jpg`, from_ms: 0, to_ms: 1000, cols: 1, rows: 1, tile_w: 10, tile_h: 10, tiles: [{ index: 0, at_ms: 500 }] }],
            recent: [{ at_ms: 1000, url: `/v1/frames/${OBJECT}/assets/r.jpg` }],
            frame_url_template: `/v1/frames/${OBJECT}/image?at_ms={at_ms}` },
        chapters: { status: 'ready', revision: 2, items: [{ id: 'c1', from_ms: 0, to_ms: 1000, title: 'Start', badges: ['topic'], event_ids: [], playback: null }] },
    });
    reply = (url) => (url.includes('/oauth/token') ? tokenReply() : { ok: true, status: 200, json: async () => rich });
    const richOut = await client.timeline(OBJECT, { anonymous: true });
    assert.strictEqual(richOut.ok, true, JSON.stringify(richOut));
    reply = (url) => (url.includes('/oauth/token') ? tokenReply() : { ok: true, status: 200, json: async () => snap() });
    requests.length = 0;

    // List caps: the inclusive boundary is accepted; one item past a cap is refused before validation.
    const rangeAt = (i) => ({ from_ms: i * 10, to_ms: i * 10 + 5, sources: ['ram'] });
    const gapAt = (i) => ({ from_ms: i * 10, to_ms: i * 10 + 5, reason: 'restart' });
    const markerAt = (i) => ({ id: `m${i}`, at_ms: i, kind: 'chapter' });
    reply = () => ({ ok: true, status: 200, json: async () => snap({
        ranges: Array.from({ length: 256 }, (_, i) => rangeAt(i)),
        gaps: Array.from({ length: 256 }, (_, i) => gapAt(i)),
        markers: Array.from({ length: 512 }, (_, i) => markerAt(i)),
    }) });
    const capped = await client.timeline(OBJECT, { authorization: 'Bearer person-token' });
    assert.strictEqual(capped.ok, true, JSON.stringify(capped));
    reply = (url) => (url.includes('/oauth/token') ? tokenReply() : { ok: true, status: 200, json: async () => snap() });
    requests.length = 0;

    // A supported person token rides as-is; no MediaHub service token is requested or used.
    const viewer = await client.timeline(OBJECT, { authorization: 'Bearer person-token' });
    assert.strictEqual(viewer.ok, true, JSON.stringify(viewer));
    assert.strictEqual(viewer.data.object_id, OBJECT);
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].url, `http://media.test/v1/timelines/${OBJECT}`);
    assert.strictEqual(requests[0].options.method, 'GET');
    assert.strictEqual(requests[0].options.headers.Authorization, 'Bearer person-token');
    assert.strictEqual(requests[0].options.redirect, 'error', 'redirects on the canonical timeline fetch are refused');
    assert.strictEqual(tokenCalls(), 0, 'a person token never asks Network for a Media service token');

    // Explicit anonymous public mode sends no Authorization at all and still never borrows the service token.
    for (const options of [{ anonymous: true }, { public: true }, { mode: 'anonymous' }, { mode: 'public' }]) {
        const publicRead = await client.timeline(OBJECT, options);
        assert.strictEqual(publicRead.ok, true, JSON.stringify(options));
        const last = requests.at(-1);
        assert.strictEqual(last.url, `http://media.test/v1/timelines/${OBJECT}`);
        assert.strictEqual(last.options.headers.Authorization, undefined);
        assert.strictEqual(last.options.redirect, 'error');
    }
    assert.strictEqual(tokenCalls(), 0, 'anonymous public reads never ask for a service token');

    // Missing mode and blank/invalid viewer auth fail closed before any network call, with no service-credential fallback.
    const quietBefore = requests.length;
    for (const options of [undefined, {}, { anonymous: false }, { public: false }, { authorization: null }, { authorization: undefined }]) {
        const r = options === undefined ? await client.timeline(OBJECT) : await client.timeline(OBJECT, options);
        assert.strictEqual(r.ok, false, JSON.stringify(options));
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.code, 'media.auth_required');
    }
    for (const authorization of ['', '   ', 'Bearer ', 'Bearer two words', 'Bearer a,b', 'Bearer abc\nX: y', 'Bearer abc\tdef', 'Bearer abc\r', 'Basic abc', 'Token abc', 123, {}, []]) {
        const r = await client.timeline(OBJECT, { authorization });
        assert.strictEqual(r.ok, false, JSON.stringify(authorization));
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.code, 'media.invalid_auth');
    }
    for (const options of [{ anonymous: 'yes' }, { public: 1 }, { mode: 'service' }, [], null, 'Bearer x',
        { authorization: 'Bearer person-token', anonymous: true }]) {
        const r = await client.timeline(OBJECT, options);
        assert.strictEqual(r.ok, false, JSON.stringify(options));
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.code, 'media.invalid_auth');
    }
    assert.strictEqual(requests.length, quietBefore, 'invalid auth/mode never reaches Media or Network');
    assert.strictEqual(tokenCalls(), 0, 'invalid auth/mode never falls back to the service token');

    // Only a canonical string id is accepted; malformed and non-string ids never reach Media.
    const nReq = requests.length;
    for (const bad of ['', 'med_bad', 'https://evil.example/x', null, 123, new String(OBJECT), [OBJECT], { toString: () => OBJECT }, OBJECT.toLowerCase()]) {
        const r = await client.timeline(bad, { anonymous: true });
        assert.strictEqual(r.ok, false, JSON.stringify(bad));
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.code, 'media.invalid_object');
    }
    assert.strictEqual(requests.length, nReq);

    // A wrong object echo, missing sections or any media.timeline@1 violation is media.bad_timeline, not accepted.
    const malformed = [
        snap({ object_id: 'med_11111111111111111111111111' }),
        snap({ ranges: null }),
        snap({ markers: {} }),
        snap({ gaps: undefined }),
        null,
        snap({ started_at: undefined }),
        snap({ snapshot_at: '2026-12-19 10:00:00' }),
        snap({ live_edge_at: 'yesterday' }),
        snap({ live_edge_at: undefined }),
        snap({ live_edge_ms: -1 }),
        snap({ revision: 0 }),
        snap({ ranges: [{ from_ms: 0, to_ms: 60000 }] }),
        snap({ ranges: [{ from_ms: 0, to_ms: 60000, sources: [] }] }),
        snap({ ranges: [{ from_ms: 0, to_ms: 60000, sources: ['ram', 'ram'] }] }),
        snap({ ranges: [{ from_ms: 0, to_ms: 60000, sources: ['ram'], from: '2026-12-19T09:59:00.000Z' }] }),
        snap({ ranges: [{ from_ms: 0.5, to_ms: 60000, sources: ['ram'] }] }),
        snap({ gaps: [{ from_ms: 0, to_ms: 1000, reason: 'paused' }] }),
        snap({ markers: [{ id: 'm1', at_ms: 1000, kind: 'bookmark' }] }),
        snap({ markers: [{ id: 'm1', kind: 'chapter' }] }),
        snap({ extra: true }),
        snap({ ranges: [{ from_ms: 60, to_ms: 60, sources: ['ram'] }] }),
        snap({ ranges: [{ from_ms: 90, to_ms: 60, sources: ['ram'] }] }),
        snap({ gaps: [{ from_ms: 60, to_ms: 60, reason: 'restart' }] }),
        snap({ frames: { status: 'ready', max_distance_ms: 1000, sheets: [], recent: [{ at_ms: 1000, url: `/v1/frames/med_11111111111111111111111111/assets/r.jpg` }], frame_url_template: `/v1/frames/${OBJECT}/image?at_ms={at_ms}` } }),
        snap({ frames: { status: 'ready', max_distance_ms: 1000, sheets: [], recent: [{ at_ms: 1000, url: `/v1/frames/${OBJECT}/assets/r.jpg` }, { at_ms: 1000, url: `/v1/frames/${OBJECT}/assets/s.jpg` }], frame_url_template: `/v1/frames/${OBJECT}/image?at_ms={at_ms}` } }),
        snap({ frames: { status: 'ready', max_distance_ms: 1000, sheets: [{ url: `/v1/frames/${OBJECT}/assets/s.jpg`, from_ms: 0, to_ms: 1000, cols: 1, rows: 2, tile_w: 10, tile_h: 10, tiles: [{ index: 0, at_ms: 900 }, { index: 1, at_ms: 100 }] }], recent: [], frame_url_template: `/v1/frames/${OBJECT}/image?at_ms={at_ms}` } }),
        snap({ chapters: { status: 'ready', revision: 1, items: [{ id: 'c1', from_ms: 0, to_ms: 1000, title: 'Chapter', badges: ['topic', 'topic'], event_ids: [], playback: null }] } }),
        snap({ chapters: { status: 'ready', revision: 1, items: [{ id: 'c1', from_ms: 0, to_ms: 1000, title: 'Chapter', badges: ['topic'], event_ids: ['bad'], playback: null }] } }),
        snap({ ranges: Array.from({ length: 257 }, (_, i) => rangeAt(i)) }),
        snap({ gaps: Array.from({ length: 257 }, (_, i) => gapAt(i)) }),
        snap({ markers: Array.from({ length: 513 }, (_, i) => markerAt(i)) }),
        snap({ chapters: { status: 'ready', revision: 1, items: Array.from({ length: 256 }, (_, i) => ({
            id: `c${i}`, from_ms: i * 10, to_ms: i * 10 + 5, title: 'Chapter', badges: ['topic'], playback: null,
            event_ids: Array.from({ length: 64 }, (_, j) => `evt_${String(i * 64 + j).padStart(26, '0')}`),
        })) } }),
    ];
    for (const bad of malformed) {
        reply = (url) => url.includes('/oauth/token') ? tokenReply() : { ok: true, status: 200, json: async () => bad };
        const r = await client.timeline(OBJECT, { authorization: 'Bearer person-token' });
        assert.strictEqual(r.ok, false, JSON.stringify(bad));
        assert.strictEqual(r.status, 502, JSON.stringify(bad));
        assert.strictEqual(r.code, 'media.bad_timeline', JSON.stringify(bad));
    }

    // A 2xx that is not a 200 JSON snapshot (or is unreadable JSON) is refused too.
    for (const badReply of [
        { ok: true, status: 204, json: async () => snap() },
        { ok: true, status: 201, json: async () => snap() },
        { ok: true, status: 200, json: async () => { throw new SyntaxError('not json'); } },
        { ok: true, status: 200, headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'text/html' : null) }, json: async () => snap() },
        { ok: true, status: 200, headers: { get: () => null }, json: async () => snap() },
    ]) {
        reply = () => badReply;
        const r = await client.timeline(OBJECT, { anonymous: true });
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.status, 502);
        assert.strictEqual(r.code, 'media.bad_timeline');
    }

    // A redirect rejection (fetch refuses the redirect before answering) is a 502 media.unreachable.
    const redirectCalls = [];
    const redirecting = createMediaClient({
        config,
        fetchImpl: async (url, options) => { redirectCalls.push({ url: String(url), options }); throw new TypeError('redirect refused'); },
        log: { warn() {} },
    });
    const redirected = await redirecting.timeline(OBJECT, { anonymous: true });
    assert.strictEqual(redirected.ok, false);
    assert.strictEqual(redirected.status, 502);
    assert.strictEqual(redirected.code, 'media.unreachable');
    assert.strictEqual(redirectCalls[0].url, `http://media.test/v1/timelines/${OBJECT}`);
    assert.strictEqual(redirectCalls[0].options.redirect, 'error');
    assert.strictEqual(redirectCalls.filter((c) => c.url.includes('/oauth/token')).length, 0);

    // Media refusal maps like every other call; an unreachable Media is 502 media.unreachable.
    reply = () => ({ ok: false, status: 404, json: async () => ({ code: 'resource.not_found', detail: 'Timeline not found' }) });
    const refused = await client.timeline(OBJECT, { authorization: 'Bearer person-token' });
    assert.strictEqual(refused.ok, false); assert.strictEqual(refused.status, 404); assert.strictEqual(refused.code, 'resource.not_found');
    const down = createMediaClient({ config, fetchImpl: async () => { throw new Error('boom'); }, log: { warn() {} } });
    const unreachable = await down.timeline(OBJECT, { authorization: 'Bearer person-token' });
    assert.strictEqual(unreachable.ok, false); assert.strictEqual(unreachable.status, 502); assert.strictEqual(unreachable.code, 'media.unreachable');

    // An unconfigured client (no OAuth secret) still needs a mode; person and anonymous public reads need no Media token.
    reply = (url) => url.includes('/oauth/token') ? tokenReply() : { ok: true, status: 200, json: async () => snap() };
    const none = createMediaClient({
        config: load({ OV_OAUTH_CLIENT_SECRET: '', MEDIAHUB_MEDIA_URL: 'http://media.test' }),
        fetchImpl, log: { warn() {} },
    });
    const unconfigured = await none.timeline(OBJECT);
    assert.strictEqual(unconfigured.ok, false); assert.strictEqual(unconfigured.status, 400); assert.strictEqual(unconfigured.code, 'media.auth_required');
    assert.strictEqual((await none.timeline(OBJECT, { authorization: 'Bearer person-token' })).ok, true);
    assert.strictEqual((await none.timeline(OBJECT, { anonymous: true })).ok, true);
    assert.strictEqual(tokenCalls(), 0);

    console.log('media-timeline: person token + anonymous public mode, fail-closed auth/mode, canonical string id, media.timeline@1 contract, 200-only, redirect refusal, refusal mapping, unreachable 502');
}

main().then(() => console.log('media timeline passed'), (err) => { console.error(err); process.exitCode = 1; });
