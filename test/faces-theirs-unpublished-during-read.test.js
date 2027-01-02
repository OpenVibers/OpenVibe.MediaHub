'use strict';
// theirs-unpublished-during-read: a public picture unpublished after the face page's first gallery read
// (faces.js browse in the Promise.all batch) must not render as a "More by" card from that stale snapshot.
// The browse wrapper unpublishes the row right after the real browse returns it, inside the read window.
// withdraw-face-during-refs: the face withdrawn while the gallery rows are re-checked is 404, so the Network lookup
// comes last; a picture unpublished during that last lookup waits for the page (its rows are held), then is gone.
const assert = require('assert');
const http = require('http');
const { AsyncResource } = require('async_hooks');
const { boot } = require('./helpers/boot');
const gallery = require('../server/pics/gallery');
const object = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RN';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
(async () => {
    let picture;
    let withdrawn = false;
    let duringLookup = null;
    const realFetch = globalThis.fetch;
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(String(url));
        if (u.pathname.startsWith('/api/v1/profile-pictures')) {
            if (u.pathname === '/api/v1/profile-pictures') return json({ pictures: [!withdrawn && (!u.searchParams.get('by') || u.searchParams.get('by') === picture.subject) ? picture : null].filter(Boolean) });
            if (withdrawn) return json({ error: 'not_found' }, 404);
            // The face page looks the face up twice; the second (last) lookup is the one the gallery rows are held through.
            if (duringLookup && --duringLookup.skip < 0) { const { run } = duringLookup; duringLookup = null; run(); }
            return json(picture);
        }
        if (u.hostname === 'openvibe.community') {
            if (u.pathname.endsWith('/resolve')) return json({ thread: { id: 'cth_1234567890123456789012' } });
            if (u.pathname.endsWith('/section-reactions')) return json({ sections: { item: { up: 0, down: 0, mine: 0 } } });
            return json({ thread: { id: 'cth_1234567890123456789012', ref: picture.ref, comment_count: 0 }, comments: [], next_cursor: null, viewer: { can_comment: true } });
        }
        return realFetch(url, opts);
    };
    const t = await boot({ fetchImpl });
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
    let unpublishOnNextBrowse = null;
    gallery.browse = async (s, query) => {
        const result = await realBrowse(s, query);
        if (unpublishOnNextBrowse) {
            const id = unpublishOnNextBrowse; unpublishOnNextBrowse = null;
            await s.db.query('UPDATE pics_images SET listed = false WHERE id = $1', [id]);
        }
        return result;
    };
    const realRefs = gallery.publicViewRefs;
    let withdrawDuringRefs = false;
    gallery.publicViewRefs = async (s, rows) => {
        // Held here: the face's withdrawal finishes before the gallery check answers.
        if (withdrawDuringRefs) { withdrawDuringRefs = false; withdrawn = true; }
        return realRefs(s, rows);
    };
    // Runs a write as another request would: outside the page's transaction, not inside its async context.
    const elsewhere = AsyncResource.bind((fn) => fn());
    try {
        const owner = t.network.addUser('Bula_Mukhi');
        picture = { object_id: object, url: `https://openvibe.media/o/${object}`, name: 'Bula_Mukhi', subject: owner.subject, at: '2026-12-26T06:00:00Z', ref: { service: 'network', type: 'avatar', id: '71' } };
        const publicPic = async (id, slug) => {
            await t.ctx.s.db.exec(`INSERT INTO pics_images (id, slug, owner, title, object_id, mime_type, ext, width, height, bytes, sha256, source_sha256, dhash, created_at, updated_at, listed, state, audience, tags, published_at, author_name)
                VALUES ($1, $2, $3, $2, $4, 'image/png', 'png', 4, 4, 1, $1, $1, '0123456789abcdef', $5, $5, true, 'active', 'public', $6, $7::timestamptz, $2)`,
            [id, slug, `user:${owner.subject}`, `med_${id.slice(4)}`, '2026-12-26T06:00:00.000Z', '[]', '2026-12-26T06:00:00.000Z']);
            await t.ctx.s.db.exec(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('mediahub', 'picture', $1, $2, 'public')`,
                [id, JSON.stringify({ kind: 'user', subject: owner.subject })]);
        };
        const keptId = 'pic_01J0000000000000000000KEPTPIC';
        const goneId = 'pic_01J0000000000000000000GONEPIC';
        const laterId = 'pic_01J0000000000000000000LATERPIC';
        await publicPic(keptId, 'KeptPic'); await publicPic(goneId, 'GonePic');
        const face = `/faces/${object}`;
        let r = await picsGet(face);
        assert.equal(r.status, 200, r.text.slice(-500));
        assert.ok(r.text.includes('More by Bula_Mukhi') && r.text.includes('href="/i/KeptPic"') && r.text.includes('href="/i/GonePic"'),
            'theirs-unpublished-during-read: both public pictures show before any unpublish');
        // Unpublish GonePic after browse has read it but before the handler renders: the card must not render.
        unpublishOnNextBrowse = goneId;
        r = await picsGet(face);
        assert.equal(r.status, 200, 'theirs-unpublished-during-read: the face picture itself is still live');
        assert.ok(r.text.includes('href="/i/KeptPic"'), 'theirs-unpublished-during-read: a still-public picture keeps its card');
        assert.ok(!r.text.includes('GonePic'), 'theirs-unpublished-during-read: a picture unpublished during the read shows no card');
        assert.ok(r.text.includes('More by Bula_Mukhi'), 'theirs-unpublished-during-read: the section stays for the kept picture');
        // Same window on /new-faces?by=: browse first, then the Network list, then render.
        await publicPic(laterId, 'LaterPic');
        unpublishOnNextBrowse = laterId;
        r = await picsGet(`/new-faces?by=${owner.subject}`);
        assert.equal(r.status, 200, r.text.slice(-500));
        assert.ok(r.text.includes('href="/i/KeptPic"'), 'theirs-unpublished-during-read: /new-faces keeps the still-public card');
        assert.ok(!r.text.includes('LaterPic'), 'theirs-unpublished-during-read: /new-faces shows no card for a picture unpublished during its read');

        // withdraw-face-during-refs: the face is withdrawn while the gallery rows are checked; its page is 404.
        withdrawDuringRefs = true;
        r = await picsGet(face);
        assert.equal(withdrawn, true, 'withdraw-face-during-refs: the withdrawal ran inside the gallery check');
        assert.equal(r.status, 404, 'withdraw-face-during-refs: a face withdrawn during the gallery check is not found');
        assert.ok(!r.text.includes(picture.url) && !r.text.includes('Bula_Mukhi') && !r.text.includes('KeptPic'),
            'withdraw-face-during-refs: no name, image URL or gallery card of the withdrawn face');
        withdrawn = false;
        // The same on /new-faces?by=: the face list is read after the gallery check, so the withdrawn face has no card.
        withdrawDuringRefs = true;
        r = await picsGet(`/new-faces?by=${owner.subject}`);
        assert.equal(withdrawn, true, 'withdraw-face-during-refs: the withdrawal ran inside the /new-faces gallery check');
        assert.equal(r.status, 200);
        assert.ok(!r.text.includes(`/faces/${object}`) && !r.text.includes(picture.url), 'withdraw-face-during-refs: /new-faces shows no card for the withdrawn face');
        assert.ok(r.text.includes('href="/i/KeptPic"'), 'withdraw-face-during-refs: /new-faces keeps the still-public gallery card');
        withdrawn = false;
        // A gallery picture unpublished during the last face lookup waits for the page: it was public at the time of
        // that answer, so its card shows once, the unpublish then lands, and the next page has no card for it.
        let unpublished = null;
        let landed = false;
        duringLookup = { skip: 1, run: () => { unpublished = elsewhere(() => t.ctx.s.db.query('UPDATE pics_images SET listed = false WHERE id = $1', [keptId])).then(() => { landed = true; }); } };
        r = await picsGet(face);
        assert.ok(unpublished, 'withdraw-face-during-refs: the unpublish started during the last face lookup');
        assert.equal(r.status, 200, 'withdraw-face-during-refs: an unchanged face is still 200');
        assert.ok(r.text.includes('href="/i/KeptPic"'), 'withdraw-face-during-refs: the picture public through the last lookup keeps its card');
        await unpublished;
        assert.equal(landed, true);
        r = await picsGet(face);
        assert.equal(r.status, 200);
        assert.ok(!r.text.includes('KeptPic') && !r.text.includes('More by Bula_Mukhi'), 'withdraw-face-during-refs: after the unpublish lands, no card');
        process.stdout.write('faces-theirs-unpublished-during-read: unpublished during the read shows no card, on the face page and /new-faces\n');
    } finally {
        gallery.publicViewRefs = realRefs;
        gallery.browse = realBrowse;
        await t.close();
    }
})().catch((e) => { process.stderr.write(e.stack + '\n'); process.exit(1); });
