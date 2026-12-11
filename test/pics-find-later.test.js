'use strict';
/**
 * "Find it later" on OpenVibe.Pics (plan 3.3c, server/pics/find-later.js): off by default; the owner turns it on for one
 * picture and a 224-pixel JPEG goes to OpenVibe.Vision's private index with the owner's own token, the picture's page as
 * the result; turning it off, or deleting the picture, takes it out again. Nobody else sees the switch.
 */
const assert = require('assert');
const http = require('http');
const sharp = require('sharp');
const { boot, check, done } = require('./helpers/boot');

function startVision() {
    const calls = [];
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            calls.push({ method: req.method, path: req.url, body: raw ? JSON.parse(raw) : null, auth: req.headers.authorization || '' });
            const index = req.method === 'POST' && req.url === '/api/v1/index';
            res.writeHead(index ? 201 : 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ answer: index ? { item_id: 'x' } : { removed: true } }));
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ calls, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

/** A request with Host: openvibe.pics (Node's fetch drops a Host header). */
function picsClient(t) {
    return (p, o = {}) => new Promise((resolve, reject) => {
        const headers = { Host: 'openvibe.pics', 'sec-fetch-site': 'same-origin', ...(o.headers || {}) };
        if (o.as) headers.cookie = t.signIn(o.as);
        let body = o.body;
        if (o.form !== undefined) { body = Buffer.from(new URLSearchParams(o.form).toString()); headers['content-type'] = 'application/x-www-form-urlencoded'; }
        if (body != null) headers['content-length'] = String(Buffer.byteLength(body));
        const u = new URL(t.base + p);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: o.method || (body != null ? 'POST' : 'GET'), headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }); });
        });
        req.on('error', reject);
        if (body != null) req.write(body);
        req.end();
    });
}

(async () => {
    const vision = await startVision();
    const t0 = await boot({ env: { OV_VISION_INTERNAL_URL: vision.url } });
    const t = { ...t0, get: picsClient(t0) };
    try {
        const kim = t.network.addUser('kim');
        const lee = t.network.addUser('lee');
        const jpeg = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#e33' } }).jpeg().toBuffer();
        const up = (await t.get('/api/v1/images', { as: kim, method: 'POST', body: jpeg, headers: { 'content-type': 'image/jpeg', 'x-title': 'Red' } })).json();
        const slug = up.slug || (up.image && up.image.slug);
        assert.ok(slug, `uploaded (${JSON.stringify(up).slice(0, 200)})`);

        await check('off by default: the owner sees Turn on, nobody else sees the switch, nothing is sent', async () => {
            const mine = await t.get(`/i/${slug}`, { as: kim });
            assert.match(mine.text, /Find it later<\/b> · Off/);
            assert.match(mine.text, /name="on" value="1" type="submit">Turn on/);
            const theirs = await t.get(`/i/${slug}`, { as: lee });
            assert.doesNotMatch(theirs.text, /Find it later/);
            assert.strictEqual(vision.calls.length, 0);
        });

        await check('on: a 224-pixel JPEG to Vision with the owner\'s own token and the page as the result', async () => {
            const r = await t.get(`/i/${slug}/find-later`, { as: kim, form: { on: '1' } });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.match(r.text, /Find it later is on/);
            assert.match(r.text, /Find it later<\/b> · On/);
            const call = vision.calls.find((c) => c.method === 'POST');
            assert.ok(call, 'Vision was asked');
            assert.strictEqual(call.path, '/api/v1/index');
            assert.match(call.auth, /^Bearer \S+/, 'the person\'s own token');
            assert.match(call.body.item_id, /^pics:/);
            assert.strictEqual(call.body.result_url, `https://openvibe.pics/i/${slug}`);
            assert.match(call.body.image, /^data:image\/jpeg;base64,/);
            const meta = await sharp(Buffer.from(call.body.image.split(',')[1], 'base64')).metadata();
            assert.strictEqual(Math.min(meta.width, meta.height), 224, `a 224-pixel copy (${meta.width}x${meta.height})`);
        });

        await check('only the owner can turn it on', async () => {
            const n = vision.calls.length;
            const r = await t.get(`/i/${slug}/find-later`, { as: lee, form: { on: '1' } });
            assert.notStrictEqual(r.status, 200);
            assert.strictEqual(vision.calls.length, n, 'nothing sent for someone else');
        });

        await check('off: Vision forgets it, the switch reads Off again', async () => {
            const r = await t.get(`/i/${slug}/find-later`, { as: kim, form: { on: '0' } });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.match(r.text, /Find it later is off/);
            const del = vision.calls.filter((c) => c.method === 'DELETE').pop();
            assert.ok(del && /^\/api\/v1\/index\/pics%3A/.test(del.path), `the item was removed (${del && del.path})`);
        });

        await check('a deleted picture leaves Find too', async () => {
            await t.get(`/i/${slug}/find-later`, { as: kim, form: { on: '1' } });
            const before = vision.calls.filter((c) => c.method === 'DELETE').length;
            const r = await t.get(`/api/v1/images/${slug}`, { as: kim, method: 'DELETE' });
            assert.ok([200, 204].includes(r.status), `deleted (${r.status})`);
            assert.strictEqual(vision.calls.filter((c) => c.method === 'DELETE').length, before + 1, 'and removed from the index');
        });
    } finally {
        await t.close();
        await vision.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
