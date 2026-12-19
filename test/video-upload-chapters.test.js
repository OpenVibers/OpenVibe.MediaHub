'use strict';
/**
 * Creator-edited chapters on OpenVibe.Video uploads (media-brain §2.2): the AI makes automatic chapters, and the
 * upload's owner (or staff) can replace them with their own lines. Stored chapters drive the watch page, the
 * chapters.vtt track, chapter downloads and chapter moments everywhere; clearing returns the upload to its AI
 * chapters. Same account/staff gate and same-site form checks as the rest of the upload owner tools.
 */
const assert = require('assert');
const http = require('http');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { boot, check, done } = require('./helpers/boot');

function startStub(handler) {
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const out = handler(req, raw ? JSON.parse(raw) : null);
            res.writeHead(out.status || 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out.body || {}));
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

function vreq(base, path, { method = 'GET', cookie, form, json, body } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        if (method !== 'GET') h['sec-fetch-site'] = 'same-origin';
        let data;
        if (form) { data = Buffer.from(new URLSearchParams(form).toString()); h['content-type'] = 'application/x-www-form-urlencoded'; }
        if (json) { data = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; }
        if (body) { data = body; h['content-type'] = 'application/octet-stream'; }
        if (data) h['content-length'] = data.length;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

const OUTPUT = {
    duration_seconds: 300, analyzed_seconds: 300,
    overview: { text: 'A walk along the coast at sunset.', source: 'local_model', provider: 'local', model: 'qwen' },
    transcript: { available: true, language: 'en', text: 'hello', segments: [{ start: 0.5, end: 4, text: 'Hello from the coast.' }] },
    highlights: [{ start: 130, end: 140, score: 0.8, reasons: ['speech'], excerpt: 'Look at those birds over the water' }, { start: 40, end: 50, score: 0.9, reasons: ['loud'], excerpt: 'Waves' }],
};

(async () => {
    let aiGets = 0, aiPosts = 0;
    const ai = await startStub((req) => {
        if (req.method === 'GET') aiGets++; else aiPosts++;
        return { status: req.method === 'GET' ? 200 : 201, body: { run: { id: 'run_1', status: 'succeeded', output: OUTPUT } } };
    });
    const live = await startStub(() => ({ body: { vods: [], clips: [], items: [], hasMore: false } }));
    const pinged = [];
    const fakeIndexNow = { enabled: true, pingSoon: (urls) => { pinged.push(...urls); return urls.length; }, keyFile: (_req, _res, next) => next() };
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url, OV_AI_INTERNAL_URL: ai.url }, indexnow: fakeIndexNow });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const kimCookie = t.signIn(kim);
    const samCookie = t.signIn(sam);
    let id;

    async function sitemapXml() {
        return (await vreq(t.base, '/sitemap.xml')).text.replace(/&amp;/g, '&');
    }
    async function watchAt(uploadId) {
        const row = await t.ctx.videoUploads.byId(uploadId);
        return row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${uploadId}`;
    }
    const makeUpload = async (title, cookie) => {
        const start = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { title, size: 10, content_type: 'video/mp4', name: 'u.mp4', visibility: 'public' }, cookie });
        const uploadId = start.json().upload.id;
        await vreq(t.base, `/api/v1/videos/${uploadId}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie });
        await vreq(t.base, `/api/v1/videos/${uploadId}/complete`, { method: 'POST', cookie });
        for (let i = 0; i < 20; i++) {
            const p = await page(`/u/${uploadId}`, { cookie });
            if (p.status === 200 && p.text.includes('data-ovv-video')) break;
            await new Promise((r) => setTimeout(r, 50));
        }
        return uploadId;
    };

    async function page(path, opts = {}) {
        let r = await vreq(t.base, path, opts);
        for (let i = 0; i < 3 && [301, 302, 303].includes(r.status) && r.headers.location; i++) r = await vreq(t.base, r.headers.location, opts);
        return r;
    }

    await check('upload with AI chapters: owner sees the chapter editor; a viewer does not', async () => {
        const start = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { title: 'Coast', size: 10, content_type: 'video/mp4', name: 'c.mp4', visibility: 'public' }, cookie: kimCookie });
        id = start.json().upload.id;
        await vreq(t.base, `/api/v1/videos/${id}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie: kimCookie });
        await vreq(t.base, `/api/v1/videos/${id}/complete`, { method: 'POST', cookie: kimCookie });
        for (let i = 0; i < 20; i++) {
            const p = await page(`/u/${id}`, { cookie: kimCookie });
            if (p.status === 200 && p.text.includes('data-ovv-video')) break;
            await new Promise((r) => setTimeout(r, 50));
        }
        await t.ctx.videoAi.sweep();
        const mine = await page(`/u/${id}`, { cookie: kimCookie });
        assert.ok(mine.text.includes(`action="/u/${id}/chapters"`), 'owner has the chapters editor');
        assert.ok(mine.text.includes('0:40 Waves') && mine.text.includes('2:10 Look at those birds'), 'prefilled with the automatic chapters');
        const other = await page(`/u/${id}`, { cookie: samCookie });
        assert.ok(!other.text.includes(`action="/u/${id}/chapters"`), 'viewer has no chapters editor');
        assert.ok(other.text.includes('Waves'), 'viewer sees the automatic chapters');
        assert.ok((await vreq(t.base, `/u/${id}/chapters.vtt`)).text.includes('Waves'));
    });

    await check('owner saves chapters: page, chapters.vtt, downloads, sitemap and IndexNow use them instead of the AI chapters', async () => {
        const at = await watchAt(id), sep = at.includes('?') ? '&' : '?';
        const warmBefore = await sitemapXml();
        assert.ok(warmBefore.includes(`<loc>https://openvibe.video${at}${sep}t=40</loc>`) && warmBefore.includes(`<loc>https://openvibe.video${at}${sep}t=130</loc>`), 'warm sitemap has the AI chapter moments before the edit');
        pinged.length = 0;
        const save = await vreq(t.base, `/u/${id}/chapters`, { method: 'POST', cookie: kimCookie, form: { chapters_text: '0:00 Cold open\n0:10 The good part' } });
        assert.strictEqual(save.status, 303, save.text.slice(0, 300));
        assert.strictEqual(save.headers.location, `/u/${id}?chapters=saved`);
        assert.deepStrictEqual(pinged, [], 'the save acknowledges without waiting on IndexNow');
        const queued = await t.ctx.s.db.maybe('SELECT state FROM video_upload_announce WHERE upload_id = $1', [id]);
        assert.strictEqual(queued.state, 'pending', 'the announcement is queued durably on save');
        await t.ctx.videoAi.drainAnnouncements();
        assert.ok(pinged.includes(`https://openvibe.video${at}`) && pinged.includes(`https://openvibe.video${at}${sep}t=10`), 'IndexNow announces the edited chapter moments');
        assert.ok(!pinged.some((u) => u.endsWith('t=40') || u.endsWith('t=130')), 'IndexNow drops the stale AI moments');
        const warmAfter = await sitemapXml();
        assert.ok(warmAfter.includes(`<loc>https://openvibe.video${at}${sep}t=10</loc>`), 'warm sitemap immediately carries the edited moments');
        assert.ok(!warmAfter.includes(`${at}${sep}t=40</loc>`) && !warmAfter.includes(`${at}${sep}t=130</loc>`), 'warm sitemap drops the stale AI moments');
        const view = await page(`/u/${id}?chapters=saved`);
        assert.ok(view.text.includes('Your chapters are saved.'), 'saved notice');
        assert.ok(view.text.includes('Cold open') && view.text.includes('The good part'), 'the saved chapters are on the page');
        assert.ok(!view.text.includes('0:40 Waves'), 'automatic chapters are replaced');
        assert.ok(view.text.includes('From your chapters'), 'the companion names the source');
        assert.ok(view.text.includes('"name":"Cold open"'), 'the VideoObject JSON-LD carries the chapter moments');
        const vtt = await vreq(t.base, `/u/${id}/chapters.vtt`);
        assert.ok(vtt.text.startsWith('WEBVTT') && vtt.text.includes('Cold open') && vtt.text.includes('The good part') && !vtt.text.includes('Waves'));
        const txt = await vreq(t.base, `/u/${id}/download/chapters.txt`);
        assert.strictEqual(txt.status, 200, txt.text.slice(0, 200));
        assert.ok(txt.text.includes('0:00 Cold open') && txt.text.includes('0:10 The good part') && !txt.text.includes('Waves'));
        const info = JSON.parse((await vreq(t.base, `/u/${id}/download/chapters.json`)).text);
        const seconds = Number((await t.ctx.videoUploads.byId(id)).duration_seconds);
        assert.deepStrictEqual(info.chapters.map((c) => [c.start, c.end, c.title]), [[0, 10, 'Cold open'], [10, seconds, 'The good part']]);
    });

    await check('editing is validated and gated: bad lines stay unsaved, strangers/cross-site/signed-out are refused', async () => {
        const bad = await vreq(t.base, `/u/${id}/chapters`, { method: 'POST', cookie: kimCookie, form: { chapters_text: 'soon-ish Nope' } });
        assert.strictEqual(bad.status, 400);
        assert.ok(bad.text.includes('Those chapters were not saved'));
        assert.ok((await vreq(t.base, `/u/${id}/chapters.vtt`)).text.includes('Cold open'), 'stored chapters unchanged');
        const saved = await vreq(t.base, `/u/${id}/chapters`, { method: 'POST', cookie: kimCookie, form: { chapters_text: '0:00 Forged' } });
        assert.strictEqual(saved.status, 303, 'control request is valid format');
        // Cross-site / signed-out / stranger are refused by the real route guards.
        const rawPost = (cookie, same) => new Promise((resolve) => {
            const data = Buffer.from(new URLSearchParams({ chapters_text: '0:00 Nope' }).toString());
            const h = { Host: 'openvibe.video', 'content-type': 'application/x-www-form-urlencoded', 'content-length': data.length };
            if (cookie) h.cookie = cookie;
            if (same !== false) h['sec-fetch-site'] = 'same-origin';
            const req = http.request({ hostname: new URL(t.base).hostname, port: new URL(t.base).port, path: `/u/${id}/chapters`, method: 'POST', headers: h }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
            req.end(data);
        });
        assert.strictEqual(await rawPost(kimCookie, false), 403, 'cross-site refused');
        assert.strictEqual(await rawPost(null, true), 401, 'signed out refused');
        assert.strictEqual(await rawPost(samCookie, true), 404, 'another person refused');
        const after = (await vreq(t.base, `/u/${id}/chapters.vtt`)).text;
        assert.ok(after.includes('Forged') && !after.includes('Nope'), 'the guard refusals wrote nothing');
    });

    await check('empty save clears the creator chapters and returns the upload to its AI chapters', async () => {
        const at = await watchAt(id), sep = at.includes('?') ? '&' : '?';
        pinged.length = 0;
        const clear = await vreq(t.base, `/u/${id}/chapters`, { method: 'POST', cookie: kimCookie, form: { chapters_text: '   ' } });
        assert.strictEqual(clear.status, 303);
        assert.strictEqual(clear.headers.location, `/u/${id}?chapters=cleared`);
        assert.deepStrictEqual(pinged, [], 'the clear acknowledges without waiting on IndexNow');
        await t.ctx.videoAi.drainAnnouncements();
        assert.ok(pinged.includes(`https://openvibe.video${at}${sep}t=40`) && pinged.includes(`https://openvibe.video${at}${sep}t=130`), 'IndexNow announces the restored AI moments');
        assert.ok(!pinged.some((u) => u.endsWith('t=10')), 'IndexNow drops the cleared saved moment');
        const warmCleared = await sitemapXml();
        assert.ok(warmCleared.includes(`<loc>https://openvibe.video${at}${sep}t=40</loc>`) && warmCleared.includes(`<loc>https://openvibe.video${at}${sep}t=130</loc>`), 'warm sitemap restores the AI moments');
        assert.ok(!warmCleared.includes(`${at}${sep}t=10</loc>`), 'warm sitemap drops the cleared saved moment');
        const pageAfter = await page(`/u/${id}?chapters=cleared`);
        assert.ok(pageAfter.text.includes('Your chapters were removed; the automatic chapters are back.'));
        assert.ok(pageAfter.text.includes('Waves') && !pageAfter.text.includes('Cold open'), 'automatic chapters are back');
        assert.ok(pageAfter.text.includes('Made by AI from the video'));
        const vtt = await vreq(t.base, `/u/${id}/chapters.vtt`);
        assert.ok(vtt.text.includes('Waves') && !vtt.text.includes('Cold open'));
        const row = await t.ctx.s.db.maybe('SELECT 1 AS yes FROM video_upload_chapters WHERE upload_id = $1', [id]);
        assert.strictEqual(row, null, 'the stored row is gone');
    });

    await check('a single saved chapter renders on the watch page', async () => {
        const save = await vreq(t.base, `/u/${id}/chapters`, { method: 'POST', cookie: kimCookie, form: { chapters_text: '0:00 Solo chapter' } });
        assert.strictEqual(save.status, 303);
        const view = await page(`/u/${id}`);
        assert.ok(view.text.includes('data-ovv-chapter="0"') && view.text.includes('Solo chapter'), 'the one saved chapter is listed on the page');
        await t.ctx.videoAi.drainAnnouncements();
        await vreq(t.base, `/u/${id}/chapters`, { method: 'POST', cookie: kimCookie, form: { chapters_text: '' } });
        await t.ctx.videoAi.drainAnnouncements();
    });

    await check('a saved-chapter upload with no AI analysis still appears on the page, sitemap and IndexNow', async () => {
        const id2 = await makeUpload('Saved only', kimCookie);
        assert.strictEqual(await t.ctx.s.db.maybe('SELECT 1 AS yes FROM video_upload_ai WHERE upload_id = $1', [id2]), null, 'no AI row for this upload');
        const at = await watchAt(id2), sep = at.includes('?') ? '&' : '?';
        pinged.length = 0;
        const save = await vreq(t.base, `/u/${id2}/chapters`, { method: 'POST', cookie: kimCookie, form: { chapters_text: '0:00 Only saved' } });
        assert.strictEqual(save.status, 303);
        assert.deepStrictEqual(pinged, [], 'a saved-only upload acknowledges without waiting on IndexNow');
        assert.ok(await t.ctx.s.db.maybe('SELECT state FROM video_upload_announce WHERE upload_id = $1', [id2]), 'the saved-only upload is durably queued without an AI row');
        await t.ctx.videoAi.drainAnnouncements();
        assert.ok(pinged.includes(`https://openvibe.video${at}`) && pinged.includes(`https://openvibe.video${at}${sep}t=0`), 'IndexNow announces a saved-only upload');
        const view = await page(`/u/${id2}`);
        assert.ok(view.text.includes('data-ovv-chapter="0"') && view.text.includes('Only saved'), 'single saved chapter on the watch page');
        // Expire the warm sitemap so this newly created upload enters a fresh build, then poll for its moment.
        { const realNow = Date.now; Date.now = () => realNow() + 11 * 60 * 1000; try { await sitemapXml(); } finally { Date.now = realNow; } }
        let sm = '';
        for (let i = 0; i < 60 && !sm.includes(`${at}${sep}t=0`); i++) { sm = await sitemapXml(); if (!sm.includes(`${at}${sep}t=0`)) await new Promise((r) => setTimeout(r, 100)); }
        assert.ok(sm.includes(`<loc>https://openvibe.video${at}${sep}t=0</loc>`), 'the saved-only upload has its chapter moment in the sitemap');
    });

    await check('a verified public upload with zero chapters announces only the bare watch URL and completes its queue', async () => {
        const id4 = await makeUpload('AI zero chapters', kimCookie);
        const at = await watchAt(id4), sep = at.includes('?') ? '&' : '?';
        await t.ctx.s.db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at)
            VALUES ($1, 'done', 1, '', '[]', '[]', '[]', 'en', $2)
            ON CONFLICT (upload_id) DO UPDATE SET status = 'done', chapters = '[]', updated_at = EXCLUDED.updated_at`, [id4, t.ctx.s.iso()]);
        await t.ctx.videoAi.announceChapters(id4);
        pinged.length = 0;
        await t.ctx.videoAi.drainAnnouncements();
        assert.deepStrictEqual(pinged, [`https://openvibe.video${at}`], 'zero chapters sends the bare watch URL exactly once');
        assert.ok(!pinged.some((u) => u.includes(`${sep}t=`)), 'no fabricated chapter moment');
        assert.strictEqual((await t.ctx.videoAi.forUpload({ id: id4 })).announce_state, 'done', 'the zero-chapter announcement is marked done, not retried forever');
        await t.ctx.videoAi.drainAnnouncements();
        assert.strictEqual(pinged.length, 1, 'a completed zero-chapter announcement is not re-sent');
    });

    await check('an in-flight AI announcement cannot mark a newer creator chapter override complete', async () => {
        const id5 = await makeUpload('Override race', kimCookie);
        const at = await watchAt(id5), sep = at.includes('?') ? '&' : '?';
        await t.ctx.s.db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at, announce_state, announce_at)
            VALUES ($1, 'done', 1, '', $2, '[]', '[]', 'en', $3, 'pending', NULL)
            ON CONFLICT (upload_id) DO UPDATE SET status = 'done', chapters = EXCLUDED.chapters, announce_state = 'pending', announce_at = NULL, updated_at = EXCLUDED.updated_at`,
        [id5, JSON.stringify([{ start: 0, title: 'AI start' }, { start: 40, title: 'AI middle' }]), t.ctx.s.iso()]);
        await t.ctx.videoAi.announceChapters(id5);
        pinged.length = 0;
        let first = true;
        fakeIndexNow.ping = async (urls) => {
            pinged.push(...urls);
            if (first) {
                first = false;
                await t.ctx.s.db.query(`INSERT INTO video_upload_chapters (upload_id, chapters, updated_by, updated_at) VALUES ($1, $2, 'kim', $3)
                    ON CONFLICT (upload_id) DO UPDATE SET chapters = EXCLUDED.chapters, updated_at = EXCLUDED.updated_at`,
                [id5, JSON.stringify([{ offset_seconds: 0, description: 'Creator override' }]), t.ctx.s.iso()]);
                await t.ctx.videoAi.announceChapters(id5);
            }
            return { sent: urls.length, status: 200 };
        };
        try {
            assert.strictEqual(await t.ctx.videoAi.drainAnnouncements(), 0, 'the stale AI send does not complete');
            const pending = await t.ctx.s.db.maybe('SELECT state, attempts, next_at FROM video_upload_announce WHERE upload_id = $1', [id5]);
            assert.deepStrictEqual(pending, { state: 'pending', attempts: 0, next_at: null }, 'the stale send cannot complete, count an attempt against, or delay the new generation');
        } finally { delete fakeIndexNow.ping; }
        pinged.length = 0;
        await t.ctx.videoAi.drainAnnouncements();
        assert.ok(pinged.includes(`https://openvibe.video${at}${sep}t=0`), 'the creator override announces after the stale AI send');
        assert.ok(!pinged.some((u) => u.endsWith('t=40')), 'the stale AI chapter moment is never announced');
        assert.strictEqual((await t.ctx.s.db.maybe('SELECT state FROM video_upload_announce WHERE upload_id = $1', [id5])).state, 'done', 'completion binds to the override version sent');
        assert.strictEqual((await t.ctx.videoAi.forUpload({ id: id5 })).announce_state, 'done');
    });

    const db = t.ctx.s.db;
    const postChapters = (uploadId, chapters_text) => vreq(t.base, `/u/${uploadId}/chapters`, { method: 'POST', cookie: kimCookie, form: { chapters_text } });
    const queueFor = (uploadId) => db.maybe('SELECT state, attempts, next_at FROM video_upload_announce WHERE upload_id = $1', [uploadId]);
    // Fail a real SQL statement on the same SDK transaction and non-owner app role,
    // only at the outbox insert. This also works against native PostgreSQL without DDL rights.
    async function withFailedQueueWrite(run) {
        const tx = db.tx;
        db.tx = (fn, options) => tx((q) => {
            const query = q.query.bind(q);
            q.query = (sql, params) => /^INSERT INTO video_upload_announce\b/.test(sql)
                ? query('SELECT 1 / $1::integer', [0]) : query(sql, params);
            return fn(q);
        }, options);
        try { return await run(); } finally { db.tx = tx; }
    }


    await check('a saved reply completes with AI disabled and an unfinished AI row', async () => {
        const uploadId = await makeUpload('Creator after stopped analysis', kimCookie);
        const at = await watchAt(uploadId);
        await db.exec("INSERT INTO video_upload_ai (upload_id, status, updated_at, next_at) VALUES ($1, 'queued', $2, '9999-01-01T00:00:00Z')", [uploadId, t.ctx.s.iso()]);
        assert.strictEqual((await postChapters(uploadId, '0:00 Owner only')).status, 303);
        const { createAiEdit } = require('../server/video/ai-edit');
        const queueOnly = createAiEdit({ s: t.ctx.s, media: t.ctx.media, config: { ...t.config, ai: { ...t.config.ai, videoAnalysis: false } }, indexnow: fakeIndexNow });
        assert.equal(queueOnly.enabled, false);
        pinged.length = 0;
        await queueOnly.sweep();
        assert.ok(pinged.includes(`https://openvibe.video${at}`));
        assert.deepStrictEqual(await queueFor(uploadId), { state: 'done', attempts: 0, next_at: null });
        assert.equal((await db.maybe('SELECT status FROM video_upload_ai WHERE upload_id = $1', [uploadId])).status, 'queued');
        pinged.length = 0;
        await queueOnly.sweep();
        assert.deepStrictEqual(pinged, [], 'a completed creator announcement is not repeated');
    });

    await check('a real outbox write error rolls back both a creator replace and clear; retry works', async () => {
        const uploadId = await makeUpload('Atomic creator save', kimCookie);
        assert.strictEqual((await postChapters(uploadId, '0:00 Previous chapters')).status, 303);
        await t.ctx.videoAi.drainAnnouncements();
        await withFailedQueueWrite(async () => {
            assert.strictEqual((await postChapters(uploadId, '0:00 New chapters')).status, 503);
            assert.strictEqual((await postChapters(uploadId, '')).status, 503);
            const stored = await db.value('SELECT chapters FROM video_upload_chapters WHERE upload_id = $1', [uploadId]);
            assert.strictEqual(stored[0].description, 'Previous chapters', 'neither transaction changes the previous chapters');
            assert.strictEqual((await queueFor(uploadId)).state, 'done', 'the queue also remains in the prior committed state');
        });
        assert.strictEqual((await postChapters(uploadId, '')).status, 303);
        assert.strictEqual(await db.value('SELECT chapters FROM video_upload_chapters WHERE upload_id = $1', [uploadId]), null);
        assert.strictEqual((await queueFor(uploadId)).state, 'pending');
        await t.ctx.videoAi.drainAnnouncements();
        assert.strictEqual((await queueFor(uploadId)).state, 'done');
    });

    await check('a real outbox write error rolls back completed AI analysis even on its last attempt; retry uses the same run', async () => {
        const uploadId = await makeUpload('Atomic analysis result', kimCookie);
        const now = t.ctx.s.iso();
        // Only this upload is due. Do not start unrelated analyses created by earlier cases.
        await db.exec("INSERT INTO video_upload_ai (upload_id, status, updated_at) SELECT id, 'failed', $2 FROM video_uploads WHERE id <> $1 ON CONFLICT DO NOTHING", [uploadId, now]);
        await db.exec("UPDATE video_upload_ai SET next_at = '9999-01-01T00:00:00Z' WHERE upload_id <> $1 AND status IN ('queued', 'running')", [uploadId]);
        await db.exec("INSERT INTO video_upload_ai (upload_id, status, attempts, updated_at) VALUES ($1, 'queued', 3, $2)", [uploadId, now]);
        const postsBefore = aiPosts, getsBefore = aiGets;
        await withFailedQueueWrite(async () => {
            await t.ctx.videoAi.sweep();
            const aiRow = await db.maybe('SELECT status, attempts, run_id, chapters FROM video_upload_ai WHERE upload_id = $1', [uploadId]);
            assert.deepStrictEqual(aiRow, { status: 'running', attempts: 4, run_id: 'run_1', chapters: [] }, 'successful output stays unpublished until it can be committed together with the queue');
            assert.strictEqual(await queueFor(uploadId), null);
        });
        await db.exec('UPDATE video_upload_ai SET next_at = NULL WHERE upload_id = $1', [uploadId]);
        await t.ctx.videoAi.sweep();
        assert.strictEqual((await queueFor(uploadId)).state, 'done', 'the recovered generation is sent after the atomic commit');
        const finished = await db.maybe('SELECT status, attempts, run_id FROM video_upload_ai WHERE upload_id = $1', [uploadId]);
        assert.deepStrictEqual(finished, { status: 'done', attempts: 4, run_id: 'run_1' });
        assert.strictEqual(aiPosts, postsBefore + 1, 'one analysis request');
        assert.strictEqual(aiGets, getsBefore + 1, 'retry reads the existing completed run');
    });

    await check('migration carries pending legacy announcements forward with their due times and does not reopen newer queue work', async () => {
        const due = await makeUpload('Legacy pending due', kimCookie);
        const deferred = await makeUpload('Legacy pending deferred', kimCookie);
        const stopped = await makeUpload('Legacy completed', kimCookie);
        // The harness has applied the schema migration. Add legacy rows that have no outbox entry
        // and execute the exact backfill statement using the real database/app-role permissions.
        for (const [uploadId, state, nextAt] of [[due, 'pending', null], [deferred, 'pending', '9999-01-01T00:00:00Z'], [stopped, 'done', null]]) {
            await db.exec("INSERT INTO video_upload_ai (upload_id, status, chapters, updated_at, announce_state, announce_at) VALUES ($1, 'done', '[]', $2, $3, $4)", [uploadId, t.ctx.s.iso(), state, nextAt]);
        }
        const migration = readFileSync(join(__dirname, '../migrations/0046_video_upload_announce.sql'), 'utf8');
        const backfill = migration.replace(/^\s*--.*$/gm, '').split(';').map((v) => v.trim())
            .find((sql) => /^INSERT INTO video_upload_announce\b/.test(sql));
        assert.ok(backfill, 'the migration contains the legacy outbox backfill');
        const migrate = () => db.exec(backfill);
        await migrate();
        assert.deepStrictEqual(await queueFor(due), { state: 'pending', attempts: 0, next_at: null });
        assert.deepStrictEqual(await queueFor(deferred), { state: 'pending', attempts: 0, next_at: '9999-01-01T00:00:00Z' });
        assert.strictEqual(await queueFor(stopped), null);
        // Fail the first sweep over the due legacy job, then recover without losing its new queue state.
        fakeIndexNow.ping = async () => ({ sent: 0, status: 503 });
        try { await t.ctx.videoAi.drainAnnouncements(); } finally { delete fakeIndexNow.ping; }
        assert.strictEqual((await queueFor(due)).attempts, 1);
        pinged.length = 0;
        await t.ctx.videoAi.drainAnnouncements();
        assert.ok(pinged.includes(`https://openvibe.video${await watchAt(due)}`));
        assert.ok(!pinged.includes(`https://openvibe.video${await watchAt(deferred)}`));
        await migrate();
        assert.strictEqual((await queueFor(due)).state, 'done');
        assert.strictEqual((await queueFor(deferred)).next_at, '9999-01-01T00:00:00Z');
    });

    await t.close();
    await ai.close();
    await live.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
