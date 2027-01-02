'use strict';
// home-unpublished-during-read: a picture unpublished or hidden after the home page's gallery read
// (pages.js browse) must not render as a card from that stale snapshot. The browse wrapper changes
// the row right after the real browse returns it, inside the read window before the page renders.
const assert = require('assert');
const http = require('http');
const { boot } = require('./helpers/boot');
const gallery = require('../server/pics/gallery');

(async () => {
    const t = await boot();
    const picsGet = (path) => new Promise((resolve, reject) => {
        const u = new URL(t.base + path);
        const req = http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Host: 'openvibe.pics' }, agent: false }, (res) => {
            const parts = [];
            res.on('data', (c) => parts.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString('utf8') }));
        });
        req.setTimeout(20000, () => req.destroy(new Error(`timed out: ${path}`)));
        req.on('error', reject);
    });
    const realBrowse = gallery.browse;
    let changeOnNextBrowse = null;
    gallery.browse = async (s, query) => {
        const result = await realBrowse(s, query);
        if (changeOnNextBrowse) {
            const { id, sql } = changeOnNextBrowse; changeOnNextBrowse = null;
            await s.db.query(sql, [id]);
        }
        return result;
    };
    try {
        const owner = t.network.addUser('homeauthor');
        const publicPic = async (id, slug) => {
            await t.ctx.s.db.exec(`INSERT INTO pics_images (id, slug, owner, title, object_id, mime_type, ext, width, height, bytes, sha256, source_sha256, dhash, created_at, updated_at, listed, state, audience, tags, published_at, author_name)
                VALUES ($1, $2, $3, $2, $4, 'image/png', 'png', 4, 4, 1, $1, $1, '0123456789abcdef', $5, $5, true, 'active', 'public', $6, $7::timestamptz, $2)`,
            [id, slug, `user:${owner.subject}`, `med_${id.slice(4)}`, '2026-12-26T06:00:00.000Z', '[]', '2026-12-26T06:00:00.000Z']);
            await t.ctx.s.db.exec(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('mediahub', 'picture', $1, $2, 'public')`,
                [id, JSON.stringify({ kind: 'user', subject: owner.subject })]);
        };
        const keptId = 'pic_01J0000000000000000000KEPTHOME';
        const goneId = 'pic_01J0000000000000000000GONEHOME';
        const hiddenId = 'pic_01J0000000000000000000HIDHOME';
        await publicPic(keptId, 'KeptHomePic'); await publicPic(goneId, 'GoneHomePic'); await publicPic(hiddenId, 'HiddenHomePic');

        let r = await picsGet('/');
        assert.equal(r.status, 200, r.text.slice(-500));
        assert.ok(r.text.includes('href="/i/KeptHomePic"') && r.text.includes('href="/i/GoneHomePic"') && r.text.includes('href="/i/HiddenHomePic"'),
            'home-unpublished-during-read: every public picture shows before any change');

        changeOnNextBrowse = { id: goneId, sql: 'UPDATE pics_images SET listed = false WHERE id = $1' };
        r = await picsGet('/');
        assert.equal(r.status, 200, r.text.slice(-500));
        assert.ok(r.text.includes('href="/i/KeptHomePic"'), 'home-unpublished-during-read: a still-public picture keeps its card');
        assert.ok(!r.text.includes('GoneHomePic'), 'home-unpublished-during-read: a picture unpublished during the read shows no card on the home page');

        changeOnNextBrowse = { id: hiddenId, sql: "UPDATE pics_images SET state = 'hidden' WHERE id = $1" };
        r = await picsGet('/');
        assert.equal(r.status, 200, r.text.slice(-500));
        assert.ok(r.text.includes('href="/i/KeptHomePic"'), 'home-unpublished-during-read: a still-public picture keeps its card after a hide');
        assert.ok(!r.text.includes('HiddenHomePic'), 'home-unpublished-during-read: a picture hidden during the read shows no card on the home page');
        process.stdout.write('pics-home-unpublished-during-read: unpublished or hidden during the home read shows no card\n');
    } finally {
        gallery.browse = realBrowse;
        await t.close();
    }
})().catch((e) => { process.stderr.write(e.stack + '\n'); process.exit(1); });
