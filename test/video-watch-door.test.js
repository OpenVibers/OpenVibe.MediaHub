'use strict';
// The mounted watch handler, with an in-memory public Live response and no real
// media/DB or network. A legacy numeric address must never use an owner view.
const assert = require('node:assert/strict');
const test = require('node:test');
const { createLiveClient } = require('../server/video/live-client');
const { mountUploadPages } = require('../server/video/upload-routes');

function fixture() {
    let answer = { status: 200, proof: true, vod: { id: 101, visibility: 'public' } };
    const reads = [], opaque = [];
    const config = { video: { liveUrl: 'https://fixture.invalid' }, videoUploads: {} };
    const live = createLiveClient({ config, fetchImpl: async (url, opts) => {
        const asked = new URL(url);
        assert.equal(asked.pathname, '/api/vods/101');
        assert.equal(opts.credentials, 'omit');
        assert.equal(opts.cache, 'no-store');
        reads.push(asked.searchParams.get('fresh'));
        if (answer.throws) throw new Error('Fixture unavailable');
        return {
            ok: answer.status === 200, status: answer.status,
            headers: { get: name => name === 'x-ov-fresh-read' && answer.proof ? '1' : null },
            json: async () => ({ vod: answer.vod }),
        };
    }, log: { warn() {} } });
    const ctx = {
        config, fetchImpl: () => { throw new Error('Unexpected outside read'); },
        videoUploads: { byWatchId: async () => null },
        media: { watchResolve: async id => {
            opaque.push(id);
            return id === '12345678901' || id === 'AAAAAAAAAAA'
                ? { ok: true, data: { kind: 'clip', id: 33 } }
                : { ok: false, status: 404 };
        } },
    };
    let watch;
    mountUploadPages({
        get(path, ...handlers) { if (path === '/watch') watch = handlers.at(-1); },
        post() {},
    }, { ctx, live, notFound: (_req, res) => res.status(404), signedIn: () => true,
        mustSignIn: () => () => {}, renderVod: () => { throw new Error('Must redirect, not render a legacy address'); },
        renderClip: (_req, res, id) => { assert.equal(id, '33'); return res.status(200); } });
    assert.ok(watch);
    async function get(query) {
        const out = { status: 200, location: null, headers: {} };
        const res = {
            status(n) { out.status = n; return this; },
            redirect(n, at) { out.status = n; out.location = at; return this; },
            set(name, value) { out.headers[name.toLowerCase()] = value; return this; },
        };
        await watch({ query, originalUrl: '/watch', viewer: { kind: 'user', subject: 'fixture-only' } }, res);
        return out;
    }
    return { live, reads, opaque, get, set: v => { answer = v; } };
}
test('watch without a video goes home, while malformed or ambiguous query values do not read a recording', async () => {
    const f = fixture();
    for (const q of [{}, { v: '' }]) {
        const out = await f.get(q);
        assert.deepEqual([out.status, out.location], [301, '/']);
    }
    for (const v of [' 101', '1e2', '0', '-1', '001', '9007199254740992', ['101'], { id: '101' }]) {
        const out = await f.get({ v });
        assert.deepEqual([out.status, out.location], [404, null]);
    }
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.opaque, []);
});
test('only a fresh proven public numbered recording redirects; missing, private and stale evidence are neutral', async () => {
    const f = fixture();
    const good = await f.get({ v: '101', t: '8', list: 'fixture' });
    assert.deepEqual([good.status, good.location], [301, '/v/101?t=8&list=fixture']);
    assert.equal(good.headers['cache-control'], 'private, no-store');
    assert.deepEqual(f.reads, ['1']);
    await f.live.vod(101); // warm the non-authoritative public cache on purpose
    for (const patch of [
        { status: 404 }, { status: 503 }, { throws: true }, { proof: false }, { vod: null },
        { vod: { id: 101 } }, { vod: { id: 101, visibility: 'private' } },
        { vod: { id: 101, visibility: 'unlisted' } }, { vod: { id: 102, visibility: 'public' } }, { vod: { id: [101], visibility: 'public' } },
    ]) {
        f.set({ status: 200, proof: true, vod: { id: 101, visibility: 'public' }, ...patch });
        const out = await f.get({ v: '101' });
        assert.deepEqual([out.status, out.location], [404, null]);
        assert.equal(f.reads.at(-1), '1', 'each decision uses the fresh public read, never the warmed cache');
    }
    assert.equal(f.reads.length, 12);
    assert.deepEqual(f.opaque, []);
});
test('opaque watch ids keep their own namespace, even when all eleven characters are digits', async () => {
    const f = fixture();
    for (const v of ['AAAAAAAAAAA', '12345678901']) assert.equal((await f.get({ v })).status, 200);
    assert.deepEqual(f.opaque, ['AAAAAAAAAAA', '12345678901']);
    assert.deepEqual(f.reads, []);
    const missing = await f.get({ v: '12345678902' });
    assert.deepEqual([missing.status, missing.location], [404, null]);
    assert.deepEqual(f.reads, [], 'unconfirmed opaque ids can never alias an unrelated numbered item');
});
