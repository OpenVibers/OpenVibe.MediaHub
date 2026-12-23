'use strict';
/**
 * Video uploads carry Shared's duplicate check (upload-dedupe; plan new 88): the page hashes the picked file with
 * OVUpload.preflight, asks GET /api/v1/videos/duplicate, and sends the hash with POST /api/v1/videos, where the server
 * asks again. These run against the real server with stand-ins for Network and Media.
 *   - only the same signed-in owner's finished copy matches; another account's never shows, and never blocks;
 *   - a start without Keep both is refused (409) with the copy, before Media hears of it; with Keep both it goes on;
 *   - a removed copy, an unfinished upload and a row made before the column (no hash) never match;
 *   - a malformed hash is refused; signed out and cross-site are refused.
 */
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

function vreq(base, path, { method = 'GET', cookie, json, body, same = true } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        if (same) h['sec-fetch-site'] = 'same-origin';
        let data;
        if (json) { data = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; }
        if (body) { data = body; h['content-type'] = 'application/octet-stream'; }
        if (data) h['content-length'] = data.length;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

(async () => {
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', VIDEO_UPLOADS_PER_DAY: '20', MEDIAHUB_STUDIO_VIDEO_EDIT: 'off' } });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const kimCookie = t.signIn(kim);
    const samCookie = t.signIn(sam);
    const file = Buffer.alloc(4096, 3);
    file.write('ftypisom', 4);
    const hash = crypto.createHash('sha256').update(file).digest('hex');
    const meta = { title: 'Beach', size: file.length, content_type: 'video/mp4', name: 'beach.mp4' };
    const startAs = (cookie, extra) => vreq(t.base, '/api/v1/videos', { method: 'POST', cookie, json: { ...meta, ...extra } });
    async function uploadAll(cookie, extra) {
        const out = await startAs(cookie, extra);
        assert.strictEqual(out.status, 201, out.text);
        const id = out.json().upload.id;
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${id}/parts/1`, { method: 'PUT', cookie, body: file })).status, 200);
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${id}/complete`, { method: 'POST', cookie })).status, 202);
        return id;
    }
    const lookup = (cookie, h = hash, same = true) => vreq(t.base, `/api/v1/videos/duplicate?sha256=${h}`, { cookie, same });
    let first = null;

    await check('nothing matches before a finished upload; an unfinished one is not a copy', async () => {
        assert.deepStrictEqual((await lookup(kimCookie)).json(), { duplicate: false });
        const open = await startAs(kimCookie, { sha256: hash });
        assert.strictEqual(open.status, 201, open.text);
        assert.deepStrictEqual((await lookup(kimCookie)).json(), { duplicate: false }, 'still uploading: not "already uploaded"');
        await vreq(t.base, `/api/v1/videos/${open.json().upload.id}`, { method: 'DELETE', cookie: kimCookie });
    });

    await check('the owner\'s finished copy is found, and a start without Keep both is refused before Media hears of it', async () => {
        first = await uploadAll(kimCookie, { sha256: hash.toUpperCase() });
        const found = await lookup(kimCookie);
        assert.strictEqual(found.status, 200);
        const body = found.json();
        assert.strictEqual(body.duplicate, true);
        assert.strictEqual(body.object.id, first);
        assert.match(body.object.address, /^\/watch\?v=[A-Za-z0-9_-]{11}$/);
        assert.strictEqual(body.object.edit_url, body.object.address, 'no Studio: edit is the owner\'s watch page');
        assert.match(body.object.date, /^\d{4}-\d{2}-\d{2}T/, 'Shared\'s prompt says the day');
        const vods = t.media.vods.size;
        const again = await startAs(kimCookie, { sha256: hash });
        assert.strictEqual(again.status, 409, again.text);
        assert.strictEqual(again.json().code, 'upload.duplicate');
        assert.strictEqual(again.json().object.id, first, 'the refusal carries the copy for the prompt');
        assert.strictEqual(t.media.vods.size, vods, 'no VOD was created');
    });

    await check('another account never sees the match and is never blocked by it', async () => {
        const theirs = await lookup(samCookie);
        assert.deepStrictEqual(theirs.json(), { duplicate: false });
        assert.ok(!theirs.text.includes(first));
        const start = await startAs(samCookie, { sha256: hash });
        assert.strictEqual(start.status, 201, start.text);
    });

    await check('Keep both uploads a second copy; a start without a hash is as before', async () => {
        const both = await startAs(kimCookie, { sha256: hash, keep_both: true });
        assert.strictEqual(both.status, 201, both.text);
        assert.strictEqual((await startAs(kimCookie, { keep_both: 'yes', sha256: hash })).status, 409, 'only a real true keeps both');
        assert.strictEqual((await startAs(kimCookie, {})).status, 201, 'no hash (too big to hash, or an old page): no check');
    });

    await check('a malformed hash, signed out and cross-site are refused', async () => {
        assert.strictEqual((await lookup(kimCookie, 'abc')).status, 422);
        assert.strictEqual((await startAs(kimCookie, { sha256: 'not-a-hash' })).status, 422);
        assert.strictEqual((await lookup(null)).status, 401);
        assert.strictEqual((await lookup(kimCookie, hash, false)).status, 403);
    });

    await check('a row made before the column, and a removed copy, never match', async () => {
        const old = await uploadAll(kimCookie, { keep_both: true, sha256: hash });
        await t.ctx.s.db.query('UPDATE video_uploads SET source_sha256 = NULL WHERE id = $1', [old]);
        await vreq(t.base, `/api/v1/videos/${first}`, { method: 'DELETE', cookie: kimCookie });
        assert.deepStrictEqual((await lookup(kimCookie)).json(), { duplicate: false }, 'neither the removed nor the hashless row');
        assert.strictEqual((await startAs(kimCookie, { sha256: hash })).status, 201, 'so the start goes on');
    });

    await t.close();
    done();
})();
