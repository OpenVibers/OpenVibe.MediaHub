'use strict';
/**
 * GET /api/v1/files/:id/content (plan 8.4b, 12-09): a file's bytes for its owner, with their own token, so an app they use
 * (Studio's Open from OpenVibe) reads a private file without a public share link. The same owner check as
 * GET /api/v1/files/:id, and the same attachment headers as every download: nothing is ever rendered.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { bytes, sha256, upload } = require('./helpers/drive');

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const data = bytes(300, 'kim private photo');
    const file = (await upload(t, kim, data, { name: 'private.png', contentType: 'image/png', audience: 'private' })).json().file;
    const page = (await upload(t, kim, bytes(40, 'html'), { name: 'page.html', contentType: 'text/html', audience: 'private' })).json().file;

    await check('the owner gets the bytes of a private file with their token, as an attachment', async () => {
        const r = await t.get(`/api/v1/files/${file.id}/content`, { bearer: t.network.userToken(kim) });
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.strictEqual(sha256(r.buffer), sha256(data), 'the bytes uploaded');
        assert.ok(r.headers.get('content-type').startsWith('image/png'));
        assert.match(r.headers.get('content-disposition'), /^attachment; filename=/);
        assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
        assert.match(r.headers.get('content-security-policy') || '', /default-src 'none'.*sandbox/);
        assert.match(r.headers.get('cache-control'), /no-store/);
    });

    await check('a type that could run is an opaque blob here too', async () => {
        const r = await t.get(`/api/v1/files/${page.id}/content`, { bearer: t.network.userToken(kim) });
        assert.strictEqual(r.status, 200);
        assert.ok(r.headers.get('content-type').startsWith('application/octet-stream'));
    });

    await check('nobody else gets them, and nobody signed out', async () => {
        const other = await t.get(`/api/v1/files/${file.id}/content`, { bearer: t.network.userToken(sam) });
        assert.strictEqual(other.status, 404, 'another person: no such file');
        assert.ok(!other.buffer.includes(data.subarray(0, 32)), 'none of the bytes');
        assert.strictEqual((await t.get(`/api/v1/files/${file.id}/content`)).status, 401);
        assert.strictEqual((await t.get('/api/v1/files/nope/content', { bearer: t.network.userToken(kim) })).status, 404);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
