'use strict';
// A picture's owner turns it a quarter from its page: plain kit buttons, a form POST (works without JavaScript), the
// picture and its stored thumbnail both turned in Media with the owner as X-OV-Subject, and the page's size follows.
const assert = require('assert');
const http = require('http');
const sharp = require('sharp');
const { boot, check, done } = require('./helpers/boot');

/** t.get with a Host header (Node's fetch drops one): the pics host only answers on openvibe.pics. */
function hostClient(t) {
    return (p, o = {}) => new Promise((resolve, reject) => {
        const headers = { Host: 'openvibe.pics', ...(o.headers || {}) };
        if (o.as) headers.cookie = t.signIn(o.as);
        let body = o.body;
        if (o.form !== undefined) { body = Buffer.from(new URLSearchParams(o.form).toString()); headers['content-type'] = 'application/x-www-form-urlencoded'; }
        if (body != null) headers['content-length'] = String(Buffer.byteLength(body));
        const u = new URL(t.base + p);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: o.method || (body != null ? 'POST' : 'GET'), headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: res.statusCode, headers: { get: (k) => res.headers[String(k).toLowerCase()] || null }, text, json() { return JSON.parse(text); } }); });
        });
        req.on('error', reject);
        if (body != null) req.write(body);
        req.end();
    });
}

const PICS = { Host: 'openvibe.pics' };
const SAME = { ...PICS, 'sec-fetch-site': 'same-origin' };
const photo = () => sharp({ create: { width: 300, height: 200, channels: 3, background: '#357' } }).jpeg({ quality: 90 }).toBuffer();

(async () => {
    const booted = await boot();
    const t = { ...booted, get: hostClient(booted) };
    try {
        const kim = t.network.addUser('kim');
        const lee = t.network.addUser('lee');
        const up = async (as) => t.get('/api/v1/images', { as, method: 'POST', body: await photo(), headers: { ...SAME, 'content-type': 'image/jpeg', 'x-title': 'Sideways' } });
        let slug;
        await check('the owner sees the Rotate control, a stranger does not', async () => {
            const made = await up(kim);
            assert.strictEqual(made.status, 201, `upload answered ${made.status}: ${made.text.replace(/\s+/g, ' ').slice(0, 200)}`);
            slug = made.json().slug;
            assert.deepStrictEqual([made.json().width, made.json().height], [300, 200]);
            const ownerPage = await t.get(`/i/${slug}`, { headers: PICS, as: kim });
            assert.ok(ownerPage.text.includes(`action="/i/${slug}/rotate"`), 'the owner has the turn form');
            assert.ok(ownerPage.text.includes('>Turn left<') && ownerPage.text.includes('>Turn right<'), 'both directions, plain kit buttons');
            assert.ok(ownerPage.text.includes('class="ovk-btn ovk-btn--quiet"'));
            assert.ok(!(await t.get(`/i/${slug}`, { headers: PICS, as: lee })).text.includes(`/i/${slug}/rotate`), 'a stranger never sees it');
            const stored = [...t.media.objects.values()].find((o) => o.init);
            assert.strictEqual(stored.init.metadata.orientation_status, 'orientation applied', 'Pics tells Media the EXIF was already applied, so the detector never turns an upright picture');
        });

        await check('a right turn turns the picture and its thumbnail in Media, as the owner', async () => {
            const preTurnRow = await t.ctx.s.db.maybe('SELECT * FROM pics_images WHERE slug = $1', [slug]);
            const before = t.media.requests.length;
            const r = await t.get(`/i/${slug}/rotate`, { as: kim, method: 'POST', form: { direction: 'right' }, headers: SAME });
            assert.strictEqual(r.status, 303, r.text);
            assert.strictEqual(r.headers.get('location'), `/i/${slug}?turned=1`);
            const calls = t.media.requests.slice(before).filter((x) => /\/rotate$/.test(x.path));
            assert.strictEqual(calls.length, 2, 'the picture and its stored thumbnail both turn');
            assert.ok(calls.every((c) => c.subject === kim.subject), 'Media sees the owner, never the service alone');
            assert.ok(calls.every((c) => c.authorization === 'Bearer svc-media'), 'and the service token');
            const base = `pics-rotate:${preTurnRow.id}:${preTurnRow.sha256}:90`;
            assert.deepStrictEqual(calls.map((c) => c.idempotencyKey), [`${base}:main`, `${base}:thumb`],
                'each turn names the click by picture row content hash, angle and target');
            assert.deepStrictEqual(calls.map((c) => c.ifMatch), [preTurnRow.sha256, null],
                'the main picture names the content hash the click was made on; the thumbnail has no stored hash');
            const row = await t.ctx.s.db.maybe('SELECT width, height, sha256 FROM pics_images WHERE slug = $1', [slug]);
            assert.deepStrictEqual([Number(row.width), Number(row.height)], [200, 300], 'the page size follows the turn');
            const objects = [...t.media.objects.values()].filter((o) => o.rotation === 90);
            assert.ok(objects.length >= 2, 'the stand-in Media recorded a 90-degree turn on both objects');
            const mainObj = t.media.objects.get(preTurnRow.object_id);
            const thumbObj = t.media.objects.get(preTurnRow.thumb_object_id);
            assert.deepStrictEqual([mainObj.turnCount, thumbObj.turnCount], [1, 1], 'one actual turn on each object');
            assert.strictEqual(row.sha256, mainObj.content_hash, 'Pics records the turned content hash Media returned');
            const page = await t.get(`/i/${slug}?turned=1`, { headers: PICS, as: kim });
            assert.ok(page.text.includes('Turned a quarter.'), 'the page says what happened');

            // Same click retried (as after a lost reply, with the pre-turn row Pics still held): the same
            // Idempotency-Key is answered from Media's receipt, so neither object turns a second time.
            const replayBefore = t.media.requests.length;
            const replay = await t.ctx.pics.rotate(preTurnRow, 90, { requester: preTurnRow.owner });
            assert.strictEqual(replay.ok, true, JSON.stringify(replay));
            const replayCalls = t.media.requests.slice(replayBefore).filter((x) => /\/rotate$/.test(x.path));
            assert.deepStrictEqual(replayCalls.map((c) => c.idempotencyKey), [`${base}:main`, `${base}:thumb`],
                'a retry of the same click carries the same operation ids');
            assert.deepStrictEqual([mainObj.turnCount, thumbObj.turnCount], [1, 1],
                'a same-click retry is one turn, not two, on the picture and its thumbnail');
            let afterReplay = await t.ctx.s.db.maybe('SELECT * FROM pics_images WHERE slug = $1', [slug]);
            assert.deepStrictEqual([Number(afterReplay.width), Number(afterReplay.height), afterReplay.sha256],
                [200, 300, row.sha256], 'the retried click leaves the committed row unchanged');

            // A new click after the first turn is made on the turned row: new content hash -> new operation id,
            // and it turns again as a separate intent.
            const newClickRow = afterReplay;
            const freshBase = `pics-rotate:${newClickRow.id}:${newClickRow.sha256}:90`;
            assert.notStrictEqual(freshBase, base, 'the new click derives a different operation identity');
            const nextBefore = t.media.requests.length;
            const next = await t.ctx.pics.rotate(newClickRow, 90, { requester: newClickRow.owner });
            assert.strictEqual(next.ok, true, JSON.stringify(next));
            const nextCalls = t.media.requests.slice(nextBefore).filter((x) => /\/rotate$/.test(x.path));
            assert.deepStrictEqual(nextCalls.map((c) => c.idempotencyKey), [`${freshBase}:main`, `${freshBase}:thumb`]);
            assert.strictEqual(nextCalls[0].ifMatch, newClickRow.sha256, 'the new click matches the current turned content hash');
            assert.deepStrictEqual([mainObj.turnCount, thumbObj.turnCount], [2, 2], 'a distinct click is its own turn');
            afterReplay = await t.ctx.s.db.maybe('SELECT width, height, sha256 FROM pics_images WHERE slug = $1', [slug]);
            assert.deepStrictEqual([Number(afterReplay.width), Number(afterReplay.height)], [300, 200], 'the new click turns again');
            assert.strictEqual(afterReplay.sha256, mainObj.content_hash);

            // An older click on the previous content with another direction is stale (no receipt exists for that
            // operation id, and If-Match names the older bytes): Media refuses it and nothing turns.
            const staleBefore = t.media.requests.length;
            const stale = await t.ctx.pics.rotate(preTurnRow, 270, { requester: preTurnRow.owner });
            assert.deepStrictEqual([stale.ok, stale.status, stale.code], [false, 412, 'media.rotate.stale']);
            assert.deepStrictEqual([mainObj.turnCount, thumbObj.turnCount], [2, 2], 'a stale click turns nothing');
            assert.strictEqual(t.media.requests.slice(staleBefore).filter((x) => /\/rotate$/.test(x.path)).length, 1,
                'the stale main click is refused before the thumbnail is asked');
        });

        await check('someone else cannot turn it', async () => {
            const before = t.media.requests.length;
            const r = await t.get(`/i/${slug}/rotate`, { as: lee, method: 'POST', form: { direction: 'left' }, headers: SAME });
            assert.strictEqual(r.status, 403);
            assert.strictEqual(t.media.requests.slice(before).filter((x) => /\/rotate$/.test(x.path)).length, 0, 'nothing reached Media');
        });

        await check('a cross-site form post never turns it', async () => {
            const r = await t.get(`/i/${slug}/rotate`, { as: kim, method: 'POST', form: { direction: 'left' }, headers: { ...PICS, 'sec-fetch-site': 'cross-site' } });
            assert.strictEqual(r.status, 403);
        });
    } finally { await t.close(); }
    done();
})();
