'use strict';
/**
 * Plan 83 (PLATFORM-04): an empty Pics gallery offers no bulk action that has nothing to act on, while a full one keeps
 * it and it still works. The bulk action is "Apply to all my existing pictures / albums" under the sharing defaults.
 */
const assert = require('assert');
const http = require('http');
const sharp = require('sharp');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video' } });
    const empty = t.network.addUser('pics-empty');
    const full = t.network.addUser('pics-full');
    const requester = (user) => `user:${user.subject}`;
    const request = (path, user, form) => new Promise((resolve, reject) => {
        const target = new URL(t.base);
        const body = form ? Buffer.from(new URLSearchParams(form).toString()) : null;
        const req = http.request({ hostname: target.hostname, port: target.port, path, method: body ? 'POST' : 'GET',
            headers: { Host: 'openvibe.pics', Cookie: t.signIn(user),
                ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': body.length, 'Sec-Fetch-Site': 'same-origin' } : {}) } }, (res) => {
            const chunks = [];
            res.on('data', (part) => chunks.push(part));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
    const applyBox = /<input type="checkbox" name="apply"/;
    try {
        await check('an empty picture gallery keeps the default for new uploads but offers no apply-to-all', async () => {
            const mine = await request('/mine', empty);
            assert.strictEqual(mine.status, 200, mine.text.slice(0, 200));
            assert.ok(mine.text.includes('class="ovk-empty"') && mine.text.includes('No pictures yet'), 'the empty gallery');
            assert.ok(mine.text.includes('New pictures start as <select'), 'the default for new pictures stays');
            assert.ok(!mine.text.includes('Apply to all my existing pictures'), 'no bulk action with nothing to act on');
            assert.ok(!applyBox.test(mine.text), 'no apply checkbox at all');
        });
        await check('an empty album list offers no apply-to-all either', async () => {
            const albums = await request('/albums', empty);
            assert.strictEqual(albums.status, 200, albums.text.slice(0, 200));
            assert.ok(albums.text.includes('No albums yet'));
            assert.ok(albums.text.includes('New albums start as <select'), 'the default for new albums stays');
            assert.ok(!albums.text.includes('Apply to all my existing albums'));
            assert.ok(!applyBox.test(albums.text));
        });
        await check('a full gallery offers apply-to-all, and it changes every existing picture', async () => {
            const ids = [];
            for (const n of [1, 2]) {
                const buffer = await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: n * 40, g: 9, b: 99 } } }).png().toBuffer();
                const out = await t.ctx.pics.upload({ requester: requester(full) }, { buffer, name: `${n}.png` }, { audience: 'public' });
                assert.strictEqual(out.ok, true, JSON.stringify(out));
                ids.push(out.image.id);
            }
            const mine = await request('/mine', full);
            assert.strictEqual(mine.status, 200);
            assert.ok(mine.text.includes('Apply to all my existing pictures') && applyBox.test(mine.text), 'the bulk action is there');
            const saved = await request('/mine/share-default', full, { audience: 'private', apply: '1' });
            assert.strictEqual(saved.status, 303, saved.text.slice(0, 200));
            for (const id of ids) assert.strictEqual((await t.ctx.sharing.shareOf('picture', id)).audience, 'private', 'each picture follows');
            // An older page that happens to hold no rows is not an empty gallery: the person still has pictures.
            const older = await request('/mine?before=pic_00000000000000000000000000', full);
            assert.strictEqual(older.status, 200);
            assert.ok(older.text.includes('Apply to all my existing pictures'));
        });
        await check('a full album list offers apply-to-all, and it changes every existing album', async () => {
            const made = await t.ctx.pics.createAlbum(requester(full), { title: 'Coast', audience: 'public' });
            assert.strictEqual(made.ok, true, JSON.stringify(made));
            const albums = await request('/albums', full);
            assert.ok(albums.text.includes('Apply to all my existing albums') && applyBox.test(albums.text));
            const saved = await request('/albums/share-default', full, { audience: 'link', apply: '1' });
            assert.strictEqual(saved.status, 303, saved.text.slice(0, 200));
            assert.strictEqual((await t.ctx.sharing.shareOf('album', made.album.id)).audience, 'link');
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
