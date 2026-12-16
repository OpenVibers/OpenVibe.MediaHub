'use strict';
// Other sites' private Media pictures (12-16, Task E): MediaHub serves private Media objects through Media's signed
// /download?format=json URL. Asking for a new URL on every picture request spent Media's 120-reads-a-minute allowance
// and answered 429; a signed URL is now kept until a minute before expires_at (asked with ttl=3600), concurrent
// lookups share one call, and Media busy is a 503 with Retry-After and no-store, never a 404.
const assert = require('assert');
const { load } = require('../server/config');
const { createMediaClient } = require('../server/media/client');
const { boot, check, done } = require('./helpers/boot');
const { bytes, sha256, upload } = require('./helpers/drive');

(async () => {
    const ID = 'med_01J0000000000000000000000C';
    let clock = 1_000_000;
    let downloadCalls = 0;
    let busy = false;
    const asked = [];
    const fetchImpl = async (url, options) => {
        if (String(url).endsWith('/oauth/token')) {
            return new Response(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (String(url).includes('/download?')) {
            downloadCalls += 1;
            asked.push(new URL(url).searchParams);
            if (busy) return new Response(JSON.stringify({ code: 'media.rate_limited', detail: 'slow down' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '7' } });
            await new Promise((r) => setTimeout(r, 15));
            const expires = new Date(clock + 3600_000).toISOString();
            return new Response(JSON.stringify({ url: `https://openvibe.media/o/${ID}?exp=1&sig=${downloadCalls}`, expires_at: expires, public: false }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
    };
    const config = load({ OV_NETWORK_INTERNAL_URL: 'http://network.test', OV_OAUTH_CLIENT_ID: 'media-hub', OV_OAUTH_CLIENT_SECRET: 'test-secret', MEDIAHUB_MEDIA_URL: 'http://media.test' });
    const client = createMediaClient({ config, fetchImpl, now: () => clock });

    await check('a signed URL is asked once with ttl=3600, shared in flight and kept until a minute before expiry', async () => {
        const [a, b] = await Promise.all([client.downloadUrl(ID), client.downloadUrl(ID)]);
        assert.strictEqual(a.ok, true);
        assert.strictEqual(a.url, b.url);
        assert.strictEqual(downloadCalls, 1, 'two lookups at once share one call');
        assert.strictEqual(asked[0].get('format'), 'json');
        assert.strictEqual(asked[0].get('ttl'), '3600');
        assert.strictEqual((await client.downloadUrl(ID)).url, a.url);
        assert.strictEqual(downloadCalls, 1, 'kept while it is good');
        clock += 3540_000 - 1_000;
        await client.downloadUrl(ID);
        assert.strictEqual(downloadCalls, 1, 'still kept a minute before expiry');
        clock += 2_000;
        await client.downloadUrl(ID);
        assert.strictEqual(downloadCalls, 2, 'asked again once within a minute of expiry');
    });

    await check('a Media 429 keeps Retry-After on the client answer', async () => {
        busy = true;
        const out = await client.downloadUrl('med_01J0000000000000000000000D');
        busy = false;
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.status, 429);
        assert.strictEqual(out.retryAfter, 7);
    });

    const t = await boot();
    const kim = t.network.addUser('kim');
    const photo = bytes(300, 'picture bytes');
    const file = (await upload(t, kim, photo, { name: 'holiday.png', contentType: 'image/png' })).json().file;

    await check('a picture preview hit by Media 429 is 503 with Retry-After and no-store, and the retry reuses one signed URL', async () => {
        t.media.busyDownloads(1);
        const before = t.media.downloadCalls();
        const busyRes = await t.get(`/files/${file.id}/preview?w=96`, { as: kim });
        assert.strictEqual(busyRes.status, 503, busyRes.text);
        assert.strictEqual(busyRes.headers.get('retry-after'), '7');
        assert.match(busyRes.headers.get('cache-control') || '', /no-store/);
        assert.strictEqual(t.media.downloadCalls(), before + 1, 'one download ask, counted');
        const again = await t.get(`/files/${file.id}/preview?w=96`, { as: kim });
        assert.strictEqual(again.status, 200, again.text);
        assert.match(again.buffer.toString(), /^variant:96:webp:/);
        assert.strictEqual(t.media.downloadCalls(), before + 2, 'the retry asks once');
        const wide = await t.get(`/files/${file.id}/preview?w=640`, { as: kim });
        assert.strictEqual(wide.status, 200);
        assert.strictEqual(t.media.downloadCalls(), before + 2, 'the next size reuses the kept signed URL');
        assert.ok(t.media.requests.some((q) => q.path.endsWith('/download') && /[?&]format=json&ttl=3600/.test(q.query)), 'asked with format=json&ttl=3600');
    });

    await check('a file download hit by Media 429 is 503 with Retry-After and no-store, never a 404 or 410', async () => {
        const other = bytes(256, 'other file');
        const row = (await upload(t, kim, other, { name: 'other.bin', contentType: 'application/octet-stream' })).json().file;
        t.media.busyDownloads(1);
        const busyRes = await t.get(`/files/${row.id}/download`, { as: kim });
        assert.strictEqual(busyRes.status, 503, busyRes.text);
        assert.strictEqual(busyRes.headers.get('retry-after'), '7');
        assert.match(busyRes.headers.get('cache-control') || '', /no-store/);
        const ok = await t.get(`/files/${row.id}/download`, { as: kim });
        assert.strictEqual(ok.status, 200, ok.text);
        assert.strictEqual(sha256(ok.buffer), sha256(other));
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
