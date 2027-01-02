'use strict';
// pics-home-unpublished-picture-and-withdrawn-face-during-read: the pics home (/) must not render a discovery
// card for a picture unpublished after the gallery browse read it, nor a New faces card for a face withdrawn
// while the page's other reads (view refs, and on the Markdown twin the training batch) were still running.
// The browse wrapper unpublishes right after the real browse returns its rows; the refs wrapper withdraws the
// face inside the public re-check; the training-batch handler withdraws it while that batch is answered.
const assert = require('assert');
const http = require('http');
const { boot } = require('./helpers/boot');
const gallery = require('../server/pics/gallery');
const keptFaceId = 'med_01KZK5GRQ088Y3CW1TMEF4Z4R3';
const goneFaceId = 'med_01KZK5GRQ088Y3CW1TMEF4Z4R2';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
(async () => {
    let keptFace, goneFace, goneWithdrawn = false, withdrawDuringTrainable = false;
    const realFetch = globalThis.fetch;
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(String(url));
        if (u.pathname.startsWith('/api/v1/profile-pictures')) {
            const all = [keptFace, goneWithdrawn ? null : goneFace].filter(Boolean);
            return json({ pictures: all });
        }
        if (u.pathname === '/api/v1/views/counts') return json({ counts: {} });
        if (u.pathname === '/oauth/token') return json({ access_token: 'fixture-token', token_type: 'Bearer', expires_in: 3600 });
        if (u.pathname === '/internal/ai-training/check') {
            if (withdrawDuringTrainable) { withdrawDuringTrainable = false; goneWithdrawn = true; }
            const batch = JSON.parse(String(opts.body)).subjects;
            return json({ subjects: Object.fromEntries(batch.map((s) => [s, { use_for_training: true, revision: 1 }])), checked_at: new Date().toISOString() });
        }
        return realFetch(url, opts);
    };
    const t = await boot({ env: { MEDIAHUB_PICS_AI_TRAINING_SIGNALS: '1' }, fetchImpl });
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
        if (withdrawDuringRefs) { withdrawDuringRefs = false; goneWithdrawn = true; }
        return realRefs(s, rows);
    };
    try {
        const keptOwner = t.network.addUser('Kept_Face');
        const goneOwner = t.network.addUser('Gone_Face');
        const face = (object_id, name, subject, refId) => ({ object_id, url: `https://openvibe.media/o/${object_id}`, name, subject, at: '2026-12-26T06:00:00Z', ref: { service: 'network', type: 'avatar', id: refId } });
        keptFace = face(keptFaceId, 'Kept_Face', keptOwner.subject, '73');
        goneFace = face(goneFaceId, 'Gone_Face', goneOwner.subject, '72');
        const publicPic = async (id, slug) => {
            await t.ctx.s.db.exec(`INSERT INTO pics_images (id, slug, owner, title, object_id, mime_type, ext, width, height, bytes, sha256, source_sha256, dhash, created_at, updated_at, listed, state, audience, tags, published_at, author_name)
                VALUES ($1, $2, $3, $2, $4, 'image/png', 'png', 4, 4, 1, $1, $1, '0123456789abcdef', $5, $5, true, 'active', 'public', $6, $7::timestamptz, $2)`,
            [id, slug, `user:${keptOwner.subject}`, `med_${id.slice(4)}`, '2026-12-26T06:00:00.000Z', '[]', '2026-12-26T06:00:00.000Z']);
            await t.ctx.s.db.exec(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('mediahub', 'picture', $1, $2, 'public')`,
                [id, JSON.stringify({ kind: 'user', subject: keptOwner.subject })]);
        };
        const keptPicId = 'pic_01J0000000000000000000KEPTPIC';
        const gonePicId = 'pic_01J0000000000000000000GONEPIC';
        await publicPic(keptPicId, 'KeptPic'); await publicPic(gonePicId, 'GonePic');
        let r = await picsGet('/');
        assert.equal(r.status, 200, r.text.slice(-500));
        assert.ok(r.text.includes('href="/i/KeptPic"') && r.text.includes('href="/i/GonePic"')
            && r.text.includes('Kept_Face') && r.text.includes('Gone_Face'),
            'pics-home-during-read: both pictures and both faces show before any change');
        // Unpublish GonePic after the browse has read it but before the handler renders: no card for it.
        unpublishOnNextBrowse = gonePicId;
        r = await picsGet('/');
        assert.equal(r.status, 200, r.text.slice(-500));
        assert.ok(r.text.includes('href="/i/KeptPic"'), 'pics-home-during-read: a still-public picture keeps its card');
        assert.ok(!r.text.includes('GonePic'), 'pics-home-during-read: a picture unpublished during the read shows no card');
        assert.ok(r.text.includes('Kept_Face') && r.text.includes('Gone_Face'), 'pics-home-during-read: both faces still show');
        // Withdraw Gone_Face while the gallery rows are re-checked: the faces list read after that check has no card for it.
        withdrawDuringRefs = true;
        r = await picsGet('/');
        assert.equal(goneWithdrawn, true, 'pics-home-during-read: the withdrawal ran inside the gallery re-check');
        assert.equal(r.status, 200, r.text.slice(-500));
        assert.ok(!r.text.includes('Gone_Face') && !r.text.includes(goneFace.url) && !r.text.includes(`/faces/${goneFaceId}`),
            'pics-home-during-read: a face withdrawn during the re-check shows no card');
        assert.ok(r.text.includes('Kept_Face') && r.text.includes(keptFace.url), 'pics-home-during-read: a still-public face keeps its card');
        assert.ok(r.text.includes('href="/i/KeptPic"'), 'pics-home-during-read: the still-public picture keeps its card');
        goneWithdrawn = false;
        // On the Markdown twin the training batch is answered after the faces list was read: a face withdrawn
        // while that batch was answered must not render from the earlier list.
        withdrawDuringTrainable = true;
        r = await picsGet('/index.md');
        assert.equal(goneWithdrawn, true, `pics-home-during-read: the withdrawal ran inside the training batch (status ${r.status}: ${r.text.slice(0, 400)})`);
        assert.equal(r.status, 200, r.text.slice(-500));
        assert.ok(!r.text.includes('Gone\\_Face') && !r.text.includes(goneFace.url),
            'pics-home-during-read: a face withdrawn during the training batch shows no card on the twin');
        assert.ok(r.text.includes('Kept\\_Face') && r.text.includes('KeptPic'), 'pics-home-during-read: the kept face and picture stay on the twin');
        process.stdout.write('pics-home-unpublished-picture-and-withdrawn-face-during-read: no stale card on the home page or its twin\n');
    } finally {
        gallery.publicViewRefs = realRefs;
        gallery.browse = realBrowse;
        await t.close();
    }
})().catch((e) => { process.stderr.write(e.stack + '\n'); process.exit(1); });
