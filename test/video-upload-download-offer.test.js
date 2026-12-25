'use strict';
/**
 * An upload's watch page offers downloads exactly where /u/:id/download serves them (PR #802): More's Download row and
 * the Download menu appear on a ready, active upload, and on one hidden after reports neither does: its owner and
 * staff still watch it there, but every file it would offer answers 404.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

function vreq(base, path, { method = 'GET', cookie, json, body } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        if (method !== 'GET') h['sec-fetch-site'] = 'same-origin';
        let data;
        if (json) { data = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; }
        else if (body) { data = body; h['content-type'] = 'application/octet-stream'; }
        if (data) h['content-length'] = data.length;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                if (res.statusCode === 301 && method === 'GET' && res.headers.location) { vreq(base, res.headers.location, { cookie }).then(resolve, reject); return; }
                resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}
const stub = () => new Promise((resolve) => { const s = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ vods: [], clips: [], items: [], hasMore: false })); }); s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((ok) => s.close(ok)) })); });
const FILES = ['video', 'transcript.txt', 'chapters.vtt', 'info.json', 'all.zip'];

(async () => {
    const live = await stub();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    const kim = t.network.addUser('kim');
    const mod = t.network.addUser('mod', { role: 'global_mod' });
    const kimCookie = t.signIn(kim);
    const modCookie = t.signIn(mod);
    const make = async (title) => {
        const start = await vreq(t.base, '/api/v1/videos', { method: 'POST', cookie: kimCookie, json: { title, size: 10, content_type: 'video/mp4', name: 'v.mp4', visibility: 'public' } });
        const id = JSON.parse(start.text).upload.id;
        await vreq(t.base, `/api/v1/videos/${id}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie: kimCookie });
        await vreq(t.base, `/api/v1/videos/${id}/complete`, { method: 'POST', cookie: kimCookie });
        return id;
    };
    const shown = await make('Shown');
    const hidden = await make('Hidden after reports');
    const db = t.ctx.s.db;
    for (let i = 0; i < 60; i++) { const n = await db.maybe("SELECT count(*)::int AS n FROM video_uploads WHERE status <> 'ready'"); if (!n || !n.n) break; await new Promise((r) => setTimeout(r, 50)); }
    for (const id of [shown, hidden]) {
        await db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at)
                        VALUES ($1, 'done', 1, '', '[{"start":0,"title":"Opening"}]', '[{"start":1,"end":2,"text":"the words"}]', '[]', 'en', '2026-01-01T00:00:00.000Z')`, [id]);
    }
    await db.query("UPDATE video_uploads SET state = 'hidden' WHERE id = $1", [hidden]);
    const pathOf = async (id) => `/watch?v=${(await db.maybe('SELECT watch_id FROM video_uploads WHERE id = $1', [id])).watch_id}`;

    await check('a ready, active upload offers Download and More\'s Download row, and its files serve', async () => {
        const page = await vreq(t.base, await pathOf(shown), { cookie: kimCookie });
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('id="download"') && page.text.includes(`/u/${shown}/download/all.zip`), 'the Download menu');
        assert.ok(page.text.includes('data-ovv-more-dl'), 'More\'s Download row');
        for (const f of FILES) assert.strictEqual((await vreq(t.base, `/u/${shown}/download/${f}`, { cookie: kimCookie })).status, 200, f);
    });

    for (const [who, cookie] of [['its owner', kimCookie], ['staff', modCookie]]) {
        await check(`an upload hidden after reports offers ${who} no download, as its files are refused`, async () => {
            const page = await vreq(t.base, await pathOf(hidden), { cookie });
            assert.strictEqual(page.status, 200, `${who} still sees the page`);
            assert.ok(page.text.includes('Hidden after reports'), 'the hidden notice');
            assert.ok(!page.text.includes(`/u/${hidden}/download/`), `no download link on the page (${who})`);
            assert.ok(!page.text.includes('id="download"'), `no Download menu (${who})`);
            assert.ok(!page.text.includes('data-ovv-more-dl'), `no Download row in More (${who})`);
            for (const f of FILES) assert.strictEqual((await vreq(t.base, `/u/${hidden}/download/${f}`, { cookie })).status, 404, `${f} stays refused (${who})`);
        });
    }

    // Hidden while the page renders: the entry read saw it active, the fresh read right before the page goes out sees it
    // hidden. The menu follows the fresh read, as the route does, so its owner is not offered files that all answer 404.
    await check('an upload hidden while its page renders offers its owner no download', async () => {
        const racing = await make('Hidden mid-render');
        await db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at)
                        VALUES ($1, 'done', 1, '', '[]', '[{"start":1,"end":2,"text":"the words"}]', '[]', 'en', '2026-01-01T00:00:00.000Z')`, [racing]);
        const ai = t.ctx.videoAi;
        const forUpload = ai.forUpload;
        ai.forUpload = async (row) => {
            if (row && row.id === racing) await db.query("UPDATE video_uploads SET state = 'hidden' WHERE id = $1", [racing]);
            return forUpload.call(ai, row);
        };
        try {
            const page = await vreq(t.base, await pathOf(racing), { cookie: kimCookie });
            assert.strictEqual(page.status, 200, 'its owner still sees the page');
            assert.strictEqual((await db.maybe('SELECT state FROM video_uploads WHERE id = $1', [racing])).state, 'hidden', 'it was hidden mid-render');
            assert.ok(!page.text.includes(`/u/${racing}/download/`), 'no download link on the page');
            assert.ok(!page.text.includes('data-ovv-more-dl'), 'no Download row in More');
        } finally { ai.forUpload = forUpload; }
        for (const f of FILES) assert.strictEqual((await vreq(t.base, `/u/${racing}/download/${f}`, { cookie: kimCookie })).status, 404, `${f} is refused`);
    });

    await live.close();
    await done(t);
})();
