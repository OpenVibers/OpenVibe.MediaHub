'use strict';
// MediaHub's Media client reads a canonical Media object's verified timeline snapshot
// (media brain item 165): GET /v1/timelines/:objectId with the service token or a viewer
// bearer, checked for the requested object id and array sections, never accepting garbage.
const assert = require('assert');
const { load } = require('../server/config');
const { createMediaClient } = require('../server/media/client');

const OBJECT = 'med_01K9WC28KB3AXPVD0C9W3E7Y6F';
const snap = (over = {}) => ({
    object_id: OBJECT, revision: 4, snapshot_at: '2026-12-19T10:00:00.000Z',
    ranges: [{ from_ms: 0, to_ms: 60000 }], gaps: [], markers: [{ id: 'm1', at_ms: 1000, kind: 'chapter' }],
    live_edge_ms: 60000, hls: null, thumbnails: null, ...over,
});

async function main() {
    const requests = [];
    let reply = (url) => {
        if (url.includes('/oauth/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'svc-media', token_type: 'Bearer', expires_in: 300 }) };
        return { ok: true, status: 200, json: async () => snap() };
    };
    const fetchImpl = async (url, options) => { requests.push({ url: String(url), options }); return reply(String(url), options); };
    const config = load({
        OV_NETWORK_INTERNAL_URL: 'http://network.test', OV_OAUTH_CLIENT_ID: 'media-hub',
        OV_OAUTH_CLIENT_SECRET: 'test-secret', MEDIAHUB_MEDIA_URL: 'http://media.test',
    });
    const client = createMediaClient({ config, fetchImpl, log: { warn() {} } });

    // Service-token path: token is fetched once and the snapshot comes from Media's v1 timeline route.
    const out = await client.timeline(OBJECT);
    assert.strictEqual(out.ok, true, JSON.stringify(out));
    assert.strictEqual(out.data.object_id, OBJECT);
    assert.strictEqual(requests[0].url, 'http://network.test/oauth/token');
    assert.strictEqual(requests[1].url, `http://media.test/v1/timelines/${OBJECT}`);
    assert.strictEqual(requests[1].options.method, 'GET');
    assert.strictEqual(requests[1].options.headers.Authorization, 'Bearer svc-media');
    await client.timeline(OBJECT);
    assert.strictEqual(requests.filter((r) => r.url.endsWith('/oauth/token')).length, 1, 'the service token is cached');

    // Viewer credential rides as-is without asking for a service token.
    const nTok = requests.filter((r) => r.url.endsWith('/oauth/token')).length;
    const viewer = await client.timeline(OBJECT, { authorization: 'Bearer viewer-token' });
    assert.strictEqual(viewer.ok, true, JSON.stringify(viewer));
    const last = requests.at(-1);
    assert.strictEqual(last.url, `http://media.test/v1/timelines/${OBJECT}`);
    assert.strictEqual(last.options.headers.Authorization, 'Bearer viewer-token');
    assert.strictEqual(requests.filter((r) => r.url.endsWith('/oauth/token')).length, nTok, 'no service token for a delegated caller');

    // Malformed ids never reach Media.
    const nReq = requests.length;
    for (const bad of ['', 'med_bad', 'https://evil.example/x', null]) {
        const r = await client.timeline(bad);
        assert.strictEqual(r.ok, false); assert.strictEqual(r.status, 400); assert.strictEqual(r.code, 'media.invalid_object');
    }
    assert.strictEqual(requests.length, nReq);

    // A wrong object echo or missing sections is media.bad_timeline, not accepted.
    for (const bad of [snap({ object_id: 'med_11111111111111111111111111' }), snap({ ranges: null }), snap({ markers: {} }), snap({ gaps: undefined }), null]) {
        reply = (url) => url.includes('/oauth/token')
            ? { ok: true, status: 200, json: async () => ({ access_token: 'svc-media', token_type: 'Bearer', expires_in: 300 }) }
            : { ok: true, status: 200, json: async () => bad };
        const r = await client.timeline(OBJECT);
        assert.strictEqual(r.ok, false, JSON.stringify(bad));
        assert.strictEqual(r.status, 502); assert.strictEqual(r.code, 'media.bad_timeline');
    }

    // Media refusal maps like every other call; an unreachable Media is 502 media.unreachable.
    reply = () => ({ ok: false, status: 404, json: async () => ({ code: 'resource.not_found', detail: 'Timeline not found' }) });
    const refused = await client.timeline(OBJECT);
    assert.strictEqual(refused.ok, false); assert.strictEqual(refused.status, 404); assert.strictEqual(refused.code, 'resource.not_found');
    const down = createMediaClient({ config, fetchImpl: async () => { throw new Error('boom'); }, log: { warn() {} } });
    const unreachable = await down.timeline(OBJECT);
    assert.strictEqual(unreachable.ok, false); assert.strictEqual(unreachable.status, 502); assert.strictEqual(unreachable.code, 'media.unreachable');

    // An unconfigured client refuses before any network call (unless a viewer credential is supplied).
    const none = createMediaClient({ config: load({ OV_OAUTH_CLIENT_SECRET: '' }), fetchImpl });
    const unconfigured = await none.timeline(OBJECT);
    assert.strictEqual(unconfigured.code, 'media.not_configured');

    console.log('media-timeline: service token + viewer bearer, url/method, invalid ids locally, bad snapshot 502, refusal mapping, unreachable 502');
}

main().then(() => console.log('media timeline passed'), (err) => { console.error(err); process.exitCode = 1; });
