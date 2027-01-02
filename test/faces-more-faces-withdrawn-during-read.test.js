'use strict';
// faces-more-faces-withdrawn-during-read: another face in the "More new faces" list withdrawn after that list
// was read (during the gallery re-check that follows it) must not still show its name or URL on the face page.
// The list is asked again after the open face is re-checked last, so the withdrawn card is gone.
const assert = require('assert');
const http = require('http');
const { boot } = require('./helpers/boot');
const gallery = require('../server/pics/gallery');
const mainId = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RN';
const goneId = 'med_01KZK5GRQ088Y3CW1TMEF4Z4R2';
const keptId = 'med_01KZK5GRQ088Y3CW1TMEF4Z4R3';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
(async () => {
    let main, gone, kept;
    let goneWithdrawn = false;
    const realFetch = globalThis.fetch;
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(String(url));
        if (u.pathname.startsWith('/api/v1/profile-pictures')) {
            if (u.pathname === '/api/v1/profile-pictures') {
                const all = [main, goneWithdrawn ? null : gone, kept].filter(Boolean);
                return json({ pictures: u.searchParams.get('by') ? all.filter((p) => p.subject === u.searchParams.get('by')) : all });
            }
            return json(main);
        }
        if (u.hostname === 'openvibe.community') {
            if (u.pathname.endsWith('/resolve')) return json({ thread: { id: 'cth_1234567890123456789012' } });
            if (u.pathname.endsWith('/section-reactions')) return json({ sections: { item: { up: 0, down: 0, mine: 0 } } });
            return json({ thread: { id: 'cth_1234567890123456789012', ref: main.ref, comment_count: 0 }, comments: [], next_cursor: null, viewer: { can_comment: true } });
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
    const realRefs = gallery.publicViewRefs;
    let withdrawDuringRefs = false;
    gallery.publicViewRefs = async (s, rows) => {
        if (withdrawDuringRefs) { withdrawDuringRefs = false; goneWithdrawn = true; }
        return realRefs(s, rows);
    };
    try {
        const owner = t.network.addUser('Bula_Mukhi');
        const goneOwner = t.network.addUser('Gone_Face');
        const keptOwner = t.network.addUser('Kept_Face');
        const face = (object_id, name, subject, refId) => ({ object_id, url: `https://openvibe.media/o/${object_id}`, name, subject, at: '2026-12-26T06:00:00Z', ref: { service: 'network', type: 'avatar', id: refId } });
        main = face(mainId, 'Bula_Mukhi', owner.subject, '71');
        gone = face(goneId, 'Gone_Face', goneOwner.subject, '72');
        kept = face(keptId, 'Kept_Face', keptOwner.subject, '73');
        // A public gallery picture by the same owner, so the page holds and re-checks its rows (publicViewRefs) after the first reads.
        const picId = 'pic_01J0000000000000000000KEPTPIC';
        await t.ctx.s.db.exec(`INSERT INTO pics_images (id, slug, owner, title, object_id, mime_type, ext, width, height, bytes, sha256, source_sha256, dhash, created_at, updated_at, listed, state, audience, tags, published_at, author_name)
            VALUES ($1, $2, $3, $2, $4, 'image/png', 'png', 4, 4, 1, $1, $1, '0123456789abcdef', $5, $5, true, 'active', 'public', $6, $7::timestamptz, $2)`,
        [picId, 'KeptPic', `user:${owner.subject}`, `med_${picId.slice(4)}`, '2026-12-26T06:00:00.000Z', '[]', '2026-12-26T06:00:00.000Z']);
        await t.ctx.s.db.exec(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('mediahub', 'picture', $1, $2, 'public')`,
            [picId, JSON.stringify({ kind: 'user', subject: owner.subject })]);
        const pagePath = `/faces/${mainId}`;
        let r = await picsGet(pagePath);
        assert.equal(r.status, 200, r.text.slice(-500));
        assert.ok(r.text.includes('More new faces') && r.text.includes('Gone_Face') && r.text.includes(gone.url) && r.text.includes('Kept_Face'),
            'faces-more-faces-withdrawn-during-read: both other faces show before any withdrawal');
        // Withdraw Gone_Face while the gallery rows are re-checked: that check runs after the "More new faces" list was read.
        withdrawDuringRefs = true;
        r = await picsGet(pagePath);
        assert.equal(goneWithdrawn, true, 'faces-more-faces-withdrawn-during-read: the withdrawal ran inside the gallery re-check');
        assert.equal(r.status, 200, r.text.slice(-500));
        assert.ok(!r.text.includes('Gone_Face') && !r.text.includes(gone.url) && !r.text.includes(`/faces/${goneId}`),
            'faces-more-faces-withdrawn-during-read: a face withdrawn during the read shows no name, URL or link in More new faces');
        assert.ok(r.text.includes('More new faces') && r.text.includes('Kept_Face') && r.text.includes(kept.url),
            'faces-more-faces-withdrawn-during-read: a still-public other face keeps its card');
        assert.ok(r.text.includes('Bula_Mukhi'), 'faces-more-faces-withdrawn-during-read: the open face still shows');
        process.stdout.write('faces-more-faces-withdrawn-during-read: a face withdrawn during the read shows no card in More new faces\n');
    } finally {
        gallery.publicViewRefs = realRefs;
        await t.close();
    }
})().catch((e) => { process.stderr.write(e.stack + '\n'); process.exit(1); });
