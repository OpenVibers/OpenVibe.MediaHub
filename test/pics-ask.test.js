'use strict';
/**
 * Plan 122: an openvibe.pics picture page has one Ask your agent chip beside Share (openvibe-shared kit.askAgent). Its
 * words are the picture's name, type and size only: no link, slug, description, alt text, uploader or date. The
 * uploader reads "my picture", anyone else "this picture"; a picture hidden by reports has no chip at all.
 */
const assert = require('assert');
const http = require('http');
const sharp = require('sharp');
const { boot, check, done } = require('./helpers/boot');

const PICS = { Host: 'openvibe.pics' };
const SAME = { ...PICS, 'sec-fetch-site': 'same-origin' };

function hostGet(t, p, { as = null, method = 'GET', body = null, headers = {}, json } = {}) {
    return new Promise((resolve, reject) => {
        const h = { ...PICS, ...headers };
        if (as) h.cookie = t.signIn(as);
        let payload = body;
        if (json !== undefined) { payload = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; }
        if (payload != null) h['content-length'] = String(Buffer.byteLength(payload));
        const u = new URL(t.base + p);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }); });
        });
        req.on('error', reject);
        if (payload != null) req.write(payload);
        req.end();
    });
}

const chips = (text) => text.match(/<button[^>]*data-ov-ask[^>]*>/g) || [];
const words = (chip) => (chip.match(/data-ov-ask="([^"]*)"/) || [])[1];

(async () => {
    const t = await boot();
    try {
        const kim = t.network.addUser('kimpics');
        const lee = t.network.addUser('leepics');
        const ana = t.network.addUser('anapics');
        const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#a84' } }).jpeg().toBuffer();
        const up = await hostGet(t, '/api/v1/images', { as: kim, method: 'POST', body: jpeg, headers: { ...SAME, 'content-type': 'image/jpeg' } });
        assert.strictEqual(up.status, 201, up.text.slice(0, 300));
        const pic = up.json();
        const name = 'Dusk <b>"by the sea"</b>';
        const edit = await hostGet(t, `/api/v1/images/${pic.slug}`, { as: kim, method: 'PATCH', headers: SAME,
            json: { title: name, description: 'Secret description words', alt: 'Secret alt words' } });
        assert.strictEqual(edit.status, 200, edit.text.slice(0, 300));
        // The size as the line under the picture says it (64 × 48 · JPEG · <size> · uploaded …).
        const meta = (await hostGet(t, `/i/${pic.slug}`, { as: kim })).text.match(/<p class="ovp-meta">[^<]*· JPEG · ([^·<]+) · uploaded/);
        assert.ok(meta, 'the meta line names the type and size');
        const size = meta[1].trim();
        const escaped = 'Dusk &lt;b&gt;&quot;by the sea&quot;&lt;/b&gt;';

        await check('the uploader sees one kit chip beside Share: my picture, its name, type and size', async () => {
            const page = await hostGet(t, `/i/${pic.slug}`, { as: kim });
            assert.strictEqual(page.status, 200, page.text.slice(0, 300));
            const found = chips(page.text);
            assert.strictEqual(found.length, 1, 'one Ask your agent chip: ' + found.join(' | '));
            assert.ok(found[0].includes('class="ovk-ask ovk-btn'), 'the shared kit chip: ' + found[0]);
            assert.ok(!found[0].includes('ovk-btn--small'), 'as tall as Like and Share beside it');
            assert.strictEqual(words(found[0]), `About my picture “${escaped}” (JPEG, ${size}): `);
            const acts = page.text.slice(page.text.indexOf('<div class="ovp-pic-acts">'));
            assert.ok(acts.indexOf('data-ov-ask') > acts.indexOf('data-ov-share-sheet') && acts.indexOf('data-ov-ask') < acts.indexOf('</div>'), 'in the picture bar, after Share');
        });

        await check('a visitor, signed in or out, gets this picture, and nothing else of it', async () => {
            for (const as of [lee, null]) {
                const page = await hostGet(t, `/i/${pic.slug}`, { as });
                assert.strictEqual(page.status, 200, page.text.slice(0, 300));
                const found = chips(page.text);
                assert.strictEqual(found.length, 1, `one chip for ${as ? 'a signed-in' : 'a signed-out'} visitor`);
                const said = words(found[0]);
                assert.strictEqual(said, `About this picture “${escaped}” (JPEG, ${size}): `);
                for (const never of [pic.slug, 'http', '/i/', 'Secret', 'kimpics', 'uploaded', '<b>'])
                    assert.ok(!said.includes(never), `“${never}” is not in the chip: ${said}`);
            }
        });

        await check('an untitled picture says only its type and size', async () => {
            const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#48a' } }).png().toBuffer();
            const other = (await hostGet(t, '/api/v1/images', { as: lee, method: 'POST', body: png, headers: { ...SAME, 'content-type': 'image/png' } })).json();
            const page = await hostGet(t, `/i/${other.slug}`);
            assert.match(words(chips(page.text)[0] || ''), /^About this picture \(PNG, \d+(\.\d)? (B|KB)\): $/);
        });

        await check('a picture hidden by reports shows its uploader no chip', async () => {
            for (const [as, extra] of [[lee, {}], [ana, {}], [null, { 'x-forwarded-for': '203.0.113.9' }]]) {
                const r = await hostGet(t, `/api/v1/images/${pic.slug}/reports`, { as, method: 'POST', json: { reason: 'spam' }, headers: { ...SAME, ...extra } });
                assert.strictEqual(r.status, 201, r.text.slice(0, 300));
            }
            const own = await hostGet(t, `/i/${pic.slug}`, { as: kim });
            assert.ok(own.status === 200 && own.text.includes('hidden while staff look'), own.text.slice(0, 300));
            assert.strictEqual(chips(own.text).length, 0, 'no Ask your agent on a hidden picture');
        });
    } finally { await t.close(); }
    done();
})();
