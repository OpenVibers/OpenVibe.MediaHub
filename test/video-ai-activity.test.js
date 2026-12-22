'use strict';
/**
 * MediaHub's ai.activity@1 producer (plan-ai-activity-1217: "Media: AI thumbnails/captions made" /
 * video analysis): a finished AI analysis of a public ready upload emits one counts-only event; a
 * private upload's analysis emits none. Never words, title or title/owner in the payload.
 */
const assert = require('assert');
const http = require('http');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');

function startStub(handler) {
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', async () => {
            const out = await handler(req, raw ? JSON.parse(raw) : null);
            res.writeHead(out.status || 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out.body || {}));
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}
function vreq(base, path, { method = 'GET', cookie, json, body } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        if (method !== 'GET') h['sec-fetch-site'] = 'same-origin';
        let data;
        if (json) { data = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; }
        if (body) { data = body; h['content-type'] = 'application/octet-stream'; }
        if (data) h['content-length'] = data.length;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, text, json: () => JSON.parse(text) });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}
const OUTPUT = {
    duration_seconds: 300, analyzed_seconds: 300,
    overview: { text: 'A walk along the coast at sunset.', source: 'local_model', provider: 'local', model: 'qwen' },
    seen: [{ t: 12, description: 'A beach at sunset.', tags: ['beach'] }], tags: ['beach', 'sunset'],
    transcript: { available: true, language: 'en', text: 'hello', segments: [{ start: 0.5, end: 4, text: 'Hello from the coast.' }] },
    highlights: [{ start: 130, end: 140, score: 0.8, reasons: ['speech'], excerpt: 'Look at those birds' }],
};

async function upload(t, cookie, visibility) {
    const start = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { title: `Title ${visibility}`, size: 10, content_type: 'video/mp4', name: 'c.mp4', visibility }, cookie });
    const id = start.json().upload.id;
    await vreq(t.base, `/api/v1/videos/${id}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie });
    await vreq(t.base, `/api/v1/videos/${id}/complete`, { method: 'POST', cookie });
    for (let i = 0; i < 20 && !(await vreq(t.base, `/u/${id}`, { cookie })).text.includes('data-ovv-video'); i++) await new Promise((r) => setTimeout(r, 50));
    return id;
}
async function activities(t) {
    const rows = await t.ctx.s.db.many("SELECT envelope FROM event_outbox ORDER BY id");
    return rows.map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope)).filter((e) => e.event_type === 'ai.activity');
}

(async () => {
    await check('ai.activity@1 accepts the emitted counts-only payload shape', () => {
        const v = contracts.validate('ai.activity@1', { kind: 'ai_run', site: 'media', at: '2026-12-19T15:00:00.000Z', counts: { actions: 1 }, actor: null });
        assert.deepStrictEqual(v, { valid: true, errors: [] });
        assert.ok(contracts.services.get('media-hub').eventsProduced.includes('ai.activity'), 'the MediaHub manifest declares the producer event type');
    });
    const ai = await startStub(async (req) => ({ status: req.method === 'GET' ? 200 : 201, body: { run: { id: 'run_1', status: 'succeeded', output: OUTPUT } } }));
    const live = await startStub(() => ({ body: { vods: [], clips: [], items: [], hasMore: false } }));
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url, OV_AI_INTERNAL_URL: ai.url } });
    const kim = t.network.addUser('kim');
    const cookie = t.signIn(kim);
    let privId, pubId;

    await check('a private upload finishes its AI analysis and emits no ai.activity', async () => {
        privId = await upload(t, cookie, 'private');
        await t.ctx.videoAi.sweep();
        assert.strictEqual((await t.ctx.videoAi.forUpload({ id: privId })).status, 'done');
        assert.deepStrictEqual(await activities(t), [], 'private work never enters the public activity feed');
    });
    await check('a public upload finishing its AI analysis emits one valid counts-only ai.activity inside the storing transaction', async () => {
        pubId = await upload(t, cookie, 'public');
        await t.ctx.videoAi.sweep();
        assert.strictEqual((await t.ctx.videoAi.forUpload({ id: pubId })).status, 'done');
        const evs = await activities(t);
        assert.strictEqual(evs.length, 1);
        const ev = evs[0];
        assert.strictEqual(ev.visibility, 'internal');
        assert.deepStrictEqual(ev.payload, { kind: 'ai_run', site: 'media', at: ev.payload.at, counts: { actions: 1 }, actor: null });
        assert.match(ev.payload.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
        assert.deepStrictEqual(contracts.validate('ai.activity@1', ev.payload), { valid: true, errors: [] });
        assert.ok(!JSON.stringify(ev.payload).includes('Title public') && !JSON.stringify(ev.payload).includes('Hello from the coast'), 'no title/words in the payload');
    });
    await check('a public upload turned private before its AI result lands emits nothing', async () => {
        const flip = await upload(t, cookie, 'public');
        await t.ctx.s.db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [flip]);
        await t.ctx.s.db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [flip]);
        // Let the sweep see the already-uploaded row; the analysis lands while the upload is private.
        await t.ctx.videoAi.sweep();
        assert.strictEqual((await t.ctx.videoAi.forUpload({ id: flip })).status, 'done');
        assert.strictEqual((await activities(t)).length, 1, 'still only the earlier public event');
    });
    await t.close();
    ai.close();
    live.close();
    done();
})();
