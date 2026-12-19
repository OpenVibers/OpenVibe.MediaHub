'use strict';
/**
 * The AI edit of an upload (server/video/ai-edit.js): OpenVibe.AI's media.analyze on the finished video, read through
 * Media's signed URL (private ones too), never a paid model; the transcript becomes captions, the highlights chapters,
 * the overview a summary the owner may take as the description. A run still going is joined by the same key; a
 * failure waits and retries with a new one.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { chaptersOf } = require('../server/video/ai-edit');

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
            res.on('end', () => {
                // A numbered watch page answers 301 to /watch?v=<id>: a GET follows it, as a browser does.
                if (res.statusCode === 301 && method === 'GET' && res.headers.location) { vreq(base, res.headers.location, { cookie }).then(resolve, reject); return; }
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
    overview: { text: 'A walk along the coast at sunset, talking about the tide and the birds.', source: 'local_model', provider: 'local', model: 'qwen' },
    seen: [{ t: 12, description: 'A beach at sunset with gulls over the water.', tags: ['beach', 'sunset', 'gulls'] }],
    tags: ['beach', 'sunset', 'gulls'],
    transcript: { available: true, language: 'en', text: 'hello', segments: [{ start: 0.5, end: 4, text: 'Hello from the coast.' }, { start: 4, end: 9.2, text: 'The tide is coming in.' }] },
    highlights: [{ start: 130, end: 140, score: 0.8, reasons: ['speech'], excerpt: 'Look at those birds over the water' }, { start: 40, end: 50, score: 0.9, reasons: ['loud'], excerpt: 'Waves' }, { start: 45, end: 55, score: 0.5, reasons: ['speech'], excerpt: 'too close to the last one' }],
};

(async () => {
    await check('chapters: in time order, 20 s apart, a Start chapter, named by what was said', () => {
        assert.deepStrictEqual(chaptersOf(OUTPUT.highlights), [{ start: 0, title: 'Start' }, { start: 40, title: 'Waves' }, { start: 130, title: 'Look at those birds over the water' }]);
        assert.deepStrictEqual(chaptersOf(null), []);
    });

    const runs = [];
    let mode = 'running';
    const ai = await startStub(async (req, body) => {
        runs.push({ method: req.method, path: req.url, body, auth: req.headers.authorization });
        if (mode === 'fail') return { status: 503, body: { code: 'ai.unavailable' } };
        if (mode === 'running') return { status: 202, body: { run: { id: 'run_1', status: 'running' } } };
        // An OpenVibe.AI from before media.analyze could see: it refuses the vision input as Contracts does.
        if (mode === 'old' && req.method === 'POST' && body && body.input && body.input.vision) return { status: 422, body: { code: 'input.invalid', detail: 'input: must NOT have additional properties (vision)' } };
        if (mode === 'done-flip-private' && req.method === 'POST') {
            const m = /analyze:([^:]+):/.exec(String((body && body.idempotency_key) || ''));
            if (m) {
                await t.ctx.s.db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [m[1]]);
                await t.ctx.s.db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [m[1]]);
            }
        }
        return { status: req.method === 'GET' ? 200 : 201, body: { run: { id: 'run_1', status: 'succeeded', output: OUTPUT } } };
    });
    const live = await startStub(() => ({ body: { vods: [], clips: [], items: [], hasMore: false } }));
    const pinged = [];
    const fakeIndexNow = { enabled: true, pingSoon: (urls) => { pinged.push(...urls); return urls.length; }, keyFile: (req, res, next) => next() };
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url, OV_AI_INTERNAL_URL: ai.url }, indexnow: fakeIndexNow });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const kimCookie = t.signIn(kim);
    const samCookie = t.signIn(sam);
    let id;

    await check('a finished private upload is analysed through a signed URL, never a paid model; a run still going is read again by its id', async () => {
        const start = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { title: 'Coast', size: 10, content_type: 'video/mp4', name: 'c.mp4', visibility: 'private' }, cookie: kimCookie });
        id = start.json().upload.id;
        await vreq(t.base, `/api/v1/videos/${id}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie: kimCookie });
        await vreq(t.base, `/api/v1/videos/${id}/complete`, { method: 'POST', cookie: kimCookie });
        for (let i = 0; i < 20 && !(await vreq(t.base, `/u/${id}`, { cookie: kimCookie })).text.includes('data-ovv-video'); i++) await new Promise((r) => setTimeout(r, 50));
        assert.ok(t.ctx.videoAi.enabled);
        await t.ctx.videoAi.sweep();
        assert.strictEqual(runs.length, 1);
        const r = runs[0];
        assert.strictEqual(r.body.workflow, 'media.analyze');
        // 12-12: and what the picture shows (vision: a frame of each scene, the route Live's stream frames use).
        assert.deepStrictEqual(r.body.input, { media_url: 'https://openvibe.media/v/vod-1.mp4?exp=9999999999&sig=stand-in', language: 'auto', allow_paid: false, vision: true });
        assert.strictEqual(r.body.idempotency_key, `media-hub.video.analyze:${id}:1`);
        assert.match(r.path, /^\/api\/v1\/runs\?wait=60000$/);
        assert.ok(String(r.auth).startsWith('Bearer '));
        const row = await t.ctx.videoAi.forUpload({ id });
        assert.strictEqual(row.status, 'running');
        // Due again later: read the same run by its id (posting again would carry a new signed URL under the same key).
        await t.ctx.s.db.query('UPDATE video_upload_ai SET next_at = $1 WHERE upload_id = $2', ['2000-01-01T00:00:00.000Z', id]);
        mode = 'done';
        await t.ctx.videoAi.sweep();
        assert.deepStrictEqual([runs[1].method, runs[1].path], ['GET', '/api/v1/runs/run_1'], 'read, not a second analysis');
        assert.strictEqual((await t.ctx.videoAi.forUpload({ id })).status, 'done');
    });

    await check('IndexNow (M46): the private upload above announced nothing; a public one announces its page and moments when its edit lands', async () => {
        assert.deepStrictEqual(pinged, [], 'nothing announced for the private upload');
        const start = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { title: 'Public coast', size: 10, content_type: 'video/mp4', name: 'c.mp4', visibility: 'public' }, cookie: kimCookie });
        const pubId = start.json().upload.id;
        await vreq(t.base, `/api/v1/videos/${pubId}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie: kimCookie });
        await vreq(t.base, `/api/v1/videos/${pubId}/complete`, { method: 'POST', cookie: kimCookie });
        for (let i = 0; i < 20 && !(await vreq(t.base, `/u/${pubId}`, { cookie: kimCookie })).text.includes('data-ovv-video'); i++) await new Promise((r) => setTimeout(r, 50));
        mode = 'done';
        await t.ctx.videoAi.sweep();
        assert.strictEqual((await t.ctx.videoAi.forUpload({ id: pubId })).status, 'done');
        const up = await t.ctx.videoUploads.byId(pubId);
        const at = up.watch_id ? `/watch?v=${up.watch_id}` : `/u/${pubId}`;
        const cut = at.includes('?') ? '&' : '?';
        assert.deepStrictEqual(pinged, [`https://openvibe.video${at}`, ...chaptersOf(OUTPUT.highlights).map((c) => `https://openvibe.video${at}${cut}t=${c.start}`)], 'the watch page and each chapter moment, once');
    });

    await check('IndexNow (20:53): an upload made private during its analysis announces nothing on save', async () => {
        pinged.length = 0;
        mode = 'done-flip-private';
        const start2 = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { title: 'Flip coast', size: 10, content_type: 'video/mp4', name: 'd.mp4', visibility: 'public' }, cookie: kimCookie });
        const flipId = start2.json().upload.id;
        await vreq(t.base, `/api/v1/videos/${flipId}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie: kimCookie });
        await vreq(t.base, `/api/v1/videos/${flipId}/complete`, { method: 'POST', cookie: kimCookie });
        for (let i = 0; i < 20 && !(await vreq(t.base, `/u/${flipId}`, { cookie: kimCookie })).text.includes('data-ovv-video'); i++) await new Promise((r) => setTimeout(r, 50));
        await t.ctx.videoAi.sweep();
        assert.strictEqual((await t.ctx.videoAi.forUpload({ id: flipId })).status, 'done', 'the edit still lands');
        assert.strictEqual((await t.ctx.videoUploads.byId(flipId)).visibility, 'private', 'the mid-analysis privatization landed');
        assert.deepStrictEqual(pinged, [], 'made private mid-analysis: the save announces nothing');
        mode = 'done';
    });

    await check('IndexNow (01:20): a chunk lost to exhausted retries resumes from persisted state on a later sweep', async () => {
        pinged.length = 0;
        mode = 'done';
        // The transport refuses every POST: the analysis still lands and is marked done (the
        // edit is not the announcement's hostage), but the unsent announcement persists.
        let failAll = true;
        fakeIndexNow.ping = async (urls) => { if (failAll) return { sent: 0, status: 500 }; pinged.push(...urls); return { sent: urls.length, status: 200 }; };
        try {
            const start3 = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { title: 'Resume coast', size: 10, content_type: 'video/mp4', name: 'r.mp4', visibility: 'public' }, cookie: kimCookie });
            const resumeId = start3.json().upload.id;
            await vreq(t.base, `/api/v1/videos/${resumeId}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie: kimCookie });
            await vreq(t.base, `/api/v1/videos/${resumeId}/complete`, { method: 'POST', cookie: kimCookie });
            for (let i = 0; i < 20 && !(await vreq(t.base, `/u/${resumeId}`, { cookie: kimCookie })).text.includes('data-ovv-video'); i++) await new Promise((r) => setTimeout(r, 50));
            await t.ctx.videoAi.sweep();
            const landed = await t.ctx.videoAi.forUpload({ id: resumeId });
            assert.strictEqual(landed.status, 'done', 'the edit lands even though the announcement could not go out');
            assert.strictEqual(landed.announce_state, 'pending', 'the unsent announcement is persisted separately');
            assert.deepStrictEqual(pinged, [], 'nothing was accepted');
            failAll = false;
            await t.ctx.videoAi.sweep();
            const up = await t.ctx.videoUploads.byId(resumeId);
            const at = up.watch_id ? `/watch?v=${up.watch_id}` : `/u/${resumeId}`;
            const cut = at.includes('?') ? '&' : '?';
            assert.deepStrictEqual(pinged, [`https://openvibe.video${at}`, ...chaptersOf(OUTPUT.highlights).map((c) => `https://openvibe.video${at}${cut}t=${c.start}`)], 'the later sweep resumes and announces the page and its moments');
            assert.strictEqual((await t.ctx.videoAi.forUpload({ id: resumeId })).announce_state, 'done', 'the completed announcement is persisted');
        } finally { delete fakeIndexNow.ping; }
    });

    await check('IndexNow (01:44): a permanent refusal backs the upload announcement off instead of re-POSTing every sweep', async () => {
        pinged.length = 0;
        mode = 'done';
        let posts = 0;
        fakeIndexNow.ping = async () => { posts++; return { sent: 0, status: 400 }; };
        try {
            const start4 = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { title: 'Backoff coast', size: 10, content_type: 'video/mp4', name: 'b.mp4', visibility: 'public' }, cookie: kimCookie });
            const backoffId = start4.json().upload.id;
            await vreq(t.base, `/api/v1/videos/${backoffId}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie: kimCookie });
            await vreq(t.base, `/api/v1/videos/${backoffId}/complete`, { method: 'POST', cookie: kimCookie });
            for (let i = 0; i < 20 && !(await vreq(t.base, `/u/${backoffId}`, { cookie: kimCookie })).text.includes('data-ovv-video'); i++) await new Promise((r) => setTimeout(r, 50));
            await t.ctx.videoAi.sweep();
            const landed = await t.ctx.videoAi.forUpload({ id: backoffId });
            assert.strictEqual(landed.status, 'done', 'the edit lands');
            assert.strictEqual(landed.announce_state, 'pending', 'the announcement stays pending');
            assert.ok(Date.parse(landed.announce_at) > Date.now(), 'the next try is backed off into the future');
            const postsAfterDone = posts;
            assert.ok(postsAfterDone >= 1, 'the transport was tried');
            await t.ctx.videoAi.sweep();
            assert.strictEqual(posts, postsAfterDone, 'the next sweep does not re-POST while backed off');
        } finally { delete fakeIndexNow.ping; }
    });

    await check('IndexNow (01:52): a watch-address change mid-announce restarts on the new list instead of resuming at the old offset', async () => {
        pinged.length = 0;
        mode = 'done';
        let posts = 0;
        let flipped = false;
        let restartId = null;
        fakeIndexNow.ping = async (urls) => {
            posts++;
            pinged.push(...urls);
            if (!flipped) {
                flipped = true;
                // The address changes while the first POST is in flight (and it fails
                // retryably): the retry must restart on the new list, not resume the
                // old slice.
                await t.ctx.s.db.query('UPDATE video_uploads SET watch_id = $1 WHERE id = $2', ['watchnew001', restartId]);
                return { sent: 0, status: 500 };
            }
            return { sent: urls.length, status: 200 };
        };
        try {
            const start5 = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { title: 'Restart coast', size: 10, content_type: 'video/mp4', name: 'rs.mp4', visibility: 'public' }, cookie: kimCookie });
            restartId = start5.json().upload.id;
            await vreq(t.base, `/api/v1/videos/${restartId}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie: kimCookie });
            await vreq(t.base, `/api/v1/videos/${restartId}/complete`, { method: 'POST', cookie: kimCookie });
            for (let i = 0; i < 20 && !(await vreq(t.base, `/u/${restartId}`, { cookie: kimCookie })).text.includes('data-ovv-video'); i++) await new Promise((r) => setTimeout(r, 50));
            await t.ctx.videoAi.sweep();
            assert.strictEqual(posts, 2, 'the failed first POST, then one restarted POST on the new list');
            assert.ok(pinged.some((u) => u.includes('watch?v=watchnew001')), 'the restarted chunk rides the current canonical address');
            assert.ok(pinged.filter((u) => u.includes('watch?v=watchnew001')).length >= 1, 'new-address URLs present');
            assert.strictEqual((await t.ctx.videoAi.forUpload({ id: restartId })).announce_state, 'done', 'the restarted announcement completes and persists');
        } finally { delete fakeIndexNow.ping; }
    });

    const makeUpload = async (title, cookie = kimCookie) => {
        const st = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { title, size: 10, content_type: 'video/mp4', name: 'e.mp4', visibility: 'public' }, cookie });
        assert.strictEqual(st.status, 201, st.text);
        const id = st.json().upload.id;
        await vreq(t.base, `/api/v1/videos/${id}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie });
        await vreq(t.base, `/api/v1/videos/${id}/complete`, { method: 'POST', cookie });
        for (let i = 0; i < 20 && !(await vreq(t.base, `/u/${id}`, { cookie })).text.includes('data-ovv-video'); i++) await new Promise((r) => setTimeout(r, 50));
        return id;
    };

    await check('IndexNow (02:05): a chapter edit mid-announce rebinds the stored revision -- no former offsets', async () => {
        pinged.length = 0;
        mode = 'done';
        const flipChapter = async (uploadId) => {
            const row = await t.ctx.s.db.maybe('SELECT chapters FROM video_upload_ai WHERE upload_id = $1', [uploadId]);
            const chs = typeof row.chapters === 'string' ? JSON.parse(row.chapters) : row.chapters;
            chs[1] = { ...chs[1], start: 23, offset_seconds: 23 };
            await t.ctx.s.db.query('UPDATE video_upload_ai SET chapters = $1 WHERE upload_id = $2', [JSON.stringify(chs), uploadId]);
        };
        // (a) Edit lands during a FAILED first POST: the retry must re-read the stored
        // chapters and submit the new offset (23), never the former one (40).
        let editAId = null;
        let postsA = [];
        let flippedA = false;
        fakeIndexNow.ping = async (urls) => {
            postsA.push([...urls]);
            pinged.push(...urls);
            if (!flippedA) {
                flippedA = true;
                await flipChapter(editAId);
                return { sent: 0, status: 500 };
            }
            return { sent: urls.length, status: 200 };
        };
        try {
            editAId = await makeUpload('Chapter edit coast');
            await t.ctx.videoAi.sweep();
            assert.strictEqual(postsA.length, 2, 'the failed POST, then one retry POST');
            assert.ok(postsA[1].some((u) => u.endsWith('t=23')), 'the retry submits the edited offset 23');
            assert.ok(!postsA[1].some((u) => u.endsWith('t=40')), 'the retry never submits the former offset 40');
            assert.strictEqual((await t.ctx.videoAi.forUpload({ id: editAId })).announce_state, 'done', 'the rebound announcement completes');
        } finally { delete fakeIndexNow.ping; }
        // (b) Edit lands during a SUCCESSFUL send: completion is bound to the revision, so the
        // row stays pending and the next sweep announces the edited set whole.
        let editBId = null;
        let flippedB = false;
        pinged.length = 0;
        fakeIndexNow.ping = async (urls) => {
            pinged.push(...urls);
            if (!flippedB) { flippedB = true; await flipChapter(editBId); }
            return { sent: urls.length, status: 200 };
        };
        try {
            editBId = await makeUpload('Chapter edit during send');
            await t.ctx.videoAi.sweep();
            // The edit landed during a SUCCESSFUL send: that announce must not complete on the
            // old revision -- the sweep's drain re-announces the edited set whole, and only
            // then is the row done. (Without the completion binding, no t=23 post would exist.)
            assert.ok(pinged.some((u) => u.endsWith('t=23')), 'the edited chapters are announced whole after the mid-send edit');
            assert.strictEqual((await t.ctx.videoAi.forUpload({ id: editBId })).announce_state, 'done', 'done only after the edited set lands');
        } finally { delete fakeIndexNow.ping; }
    });

    await check('IndexNow fails closed on missing or malformed proof and on audience revocation at the proof read', async () => {
        const db = t.ctx.s.db;
        const read = db.maybe.bind(db);
        const ownerCookie = t.signIn(t.network.addUser('indexproof'));
        for (const condition of ['failure', 'missing', 'malformed', 'revoked']) {
            const uploadId = await makeUpload('IndexNow proof ' + condition, ownerCookie);
            let proofReads = 0;
            pinged.length = 0;
            db.maybe = async (sql, args) => {
                if (args?.[0] !== uploadId || !/^SELECT (?:a\.)?chapters\b/.test(sql) || ++proofReads === 1) return await read(sql, args);
                if (condition === 'failure') throw new Error('chapter proof store unavailable');
                if (condition === 'missing') return null;
                if (condition === 'malformed') return { chapters: [0], watch_id: null };
                // Keep the legacy visibility public: the authoritative share revokes it
                // just as the chapter proof is being read.
                await db.query("UPDATE shares SET audience = 'link' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [uploadId]);
                return await read(sql, args);
            };
            try {
                await t.ctx.videoAi.sweep();
                assert.ok(proofReads >= 2, 'proof attempted at dispatch: ' + condition);
                assert.deepStrictEqual(pinged, [], 'no URL without a current public chapter proof: ' + condition);
                assert.strictEqual((await t.ctx.videoAi.forUpload({ id: uploadId })).announce_state, 'pending');
            } finally {
                db.maybe = read;
                // Other fixtures should not drain this intentionally broken announcement.
                await db.query("UPDATE video_upload_ai SET announce_state = 'done' WHERE upload_id = $1", [uploadId]);
                await db.query("UPDATE video_upload_announce SET state = 'done', next_at = NULL WHERE upload_id = $1", [uploadId]);
            }
        }
    });

    await check('IndexNow cannot complete a replaced canonical address after an accepted POST', async () => {
        const uploadId = await makeUpload('IndexNow completion compare-and-set', t.signIn(t.network.addUser('indexcompletion')));
        const db = t.ctx.s.db;
        const read = db.maybe.bind(db);
        const query = db.query.bind(db);
        let swapped = false;
        const moved = async (sql, args) => {
            if (!swapped && args?.[0] === uploadId && /^UPDATE video_upload_ai (?:a )?SET announce_state = /.test(sql)) {
                swapped = true;
                await query('UPDATE video_uploads SET watch_id = $1 WHERE id = $2', ['watchnew002', uploadId]);
            }
        };
        db.maybe = async (sql, args) => { await moved(sql, args); return await read(sql, args); };
        db.query = async (sql, args) => { await moved(sql, args); return await query(sql, args); };
        let acceptNewAddress = false;
        const accepted = [];
        fakeIndexNow.ping = async (urls) => {
            if (urls[0].includes('watchnew002') && !acceptNewAddress) return { sent: 0, status: 500 };
            accepted.push(...urls);
            return { sent: urls.length, status: 200 };
        };
        try {
            await t.ctx.videoAi.sweep();
            assert.ok(swapped && accepted.length > 0, 'an old address was accepted before the swap');
            assert.strictEqual((await t.ctx.videoAi.forUpload({ id: uploadId })).announce_state, 'pending', 'the old address cannot mark the new one done');
            acceptNewAddress = true;
            await t.ctx.videoAi.sweep();
            assert.ok(accepted.some((u) => u.includes('watchnew002&t=40')), 'the current address and chapter set were submitted');
            assert.strictEqual((await t.ctx.videoAi.forUpload({ id: uploadId })).announce_state, 'done');
        } finally {
            db.maybe = read;
            db.query = query;
            delete fakeIndexNow.ping;
        }
    });

    await check('the page: captions and chapters tracks, the transcript, the chapters, the summary and the owner\'s button', async () => {
        const page = await vreq(t.base, `/u/${id}`, { cookie: kimCookie });
        assert.ok(page.text.includes(`<track kind="captions" label="Captions (AI)" src="/u/${id}/captions.vtt" default>`));
        assert.ok(page.text.includes(`<track kind="chapters" src="/u/${id}/chapters.vtt">`));
        // 11-18: the summary is the description box's words while the video has none, and the owner's Edit offers it.
        assert.ok(page.text.includes('A walk along the coast at sunset') && page.text.includes('AI summary'));
        assert.ok(page.text.includes('Use it as the description'));
        assert.ok(page.text.includes('The tide is coming in.'), 'the transcript');
        for (const tag of ['beach', 'sunset', 'gulls']) assert.ok(page.text.includes(`>${tag}<`) || page.text.includes(`>#${tag}<`), `what the picture shows, as a tag: ${tag}`);
        // 12-12 (plan 10r c): its relatives on the other OpenVibe sites, asked by its title and first tags (Shared ov-related).
        const rel = /<section class="ovv-related" data-ov-related data-q="([^"]+)" data-site="openvibe\.video" data-limit="6"><\/section>/.exec(page.text);
        assert.ok(rel, 'the place for its relatives');
        assert.ok(/ beach sunset gulls$/.test(rel[1]), `the title, then the tags (${rel[1]})`);
        const ai = await t.ctx.videoAi.forUpload({ id });
        assert.deepStrictEqual([ai.tags, ai.seen], [['beach', 'sunset', 'gulls'], [{ t: 12, description: 'A beach at sunset with gulls over the water.' }]]);
        assert.ok(page.text.includes('Look at those birds over the water'), 'the chapters');
        const vtt = await vreq(t.base, `/u/${id}/captions.vtt`, { cookie: kimCookie });
        assert.ok(vtt.text.startsWith('WEBVTT') && vtt.text.includes('00:00:04.000 --> 00:00:09.200'));
        const ch = await vreq(t.base, `/u/${id}/chapters.vtt`, { cookie: kimCookie });
        assert.ok(ch.text.includes('Waves'));
        assert.strictEqual((await vreq(t.base, `/u/${id}/captions.vtt`, { cookie: samCookie })).status, 404, 'private: not for someone else');
        const use = await vreq(t.base, `/u/${id}/manage`, { method: 'POST', cookie: kimCookie, form: { description: OUTPUT.overview.text } });
        assert.strictEqual(use.status, 303);
        const row = await t.ctx.videoUploads.byId(id);
        assert.strictEqual(row.description, OUTPUT.overview.text);
        assert.deepStrictEqual([row.title, row.visibility], ['Coast', 'private'], 'a description-only change keeps the title and visibility');
    });

    await check('an overview that describes a person is read and shown as written', async () => {
        const said = 'A man in a red hoodie walks along the coast at sunset.';
        await t.ctx.s.db.query('UPDATE video_upload_ai SET overview = $1 WHERE upload_id = $2', [said, id]);
        assert.strictEqual((await t.ctx.videoAi.forUpload({ id })).overview, said, 'the overview is stored as written');
        const view = await vreq(t.base, `/u/${id}`, { cookie: kimCookie });
        assert.ok(view.text.includes(said), 'the page shows the overview as written');
        await t.ctx.s.db.query('UPDATE video_upload_ai SET overview = $1 WHERE upload_id = $2', [OUTPUT.overview.text, id]);
    });

    await check('an OpenVibe.AI that cannot see yet: the analysis goes on without vision (either may deploy first)', async () => {
        await t.ctx.s.db.query("UPDATE video_upload_ai SET status = 'queued', next_at = $1 WHERE upload_id = $2", ['2000-01-01T00:00:00.000Z', id]);
        mode = 'old';
        const before = runs.length;
        await t.ctx.videoAi.sweep();
        const posts = runs.slice(before).filter((r) => r.method === 'POST');
        assert.deepStrictEqual(posts.map((r) => !!r.body.input.vision), [true, false], 'asked with vision, then again without');
        assert.match(posts[1].body.idempotency_key, /:no-vision$/, 'under a key of its own');
        assert.strictEqual((await t.ctx.videoAi.forUpload({ id })).status, 'done');
        mode = 'done';
    });

    await check('a failure waits and retries with a new key; four attempts at most', async () => {
        await t.ctx.s.db.query("UPDATE video_upload_ai SET status = 'queued', attempts = 0, next_at = NULL WHERE upload_id = $1", [id]);
        mode = 'fail';
        await t.ctx.videoAi.sweep();
        let row = await t.ctx.videoAi.forUpload({ id });
        assert.deepStrictEqual([row.status, row.attempts], ['queued', 1]);
        assert.ok(row.next_at > new Date().toISOString(), 'waits before the next try');
        await t.ctx.s.db.query("UPDATE video_upload_ai SET attempts = 3, next_at = NULL WHERE upload_id = $1", [id]);
        await t.ctx.videoAi.sweep();
        row = await t.ctx.videoAi.forUpload({ id });
        assert.strictEqual(row.status, 'failed', 'the fourth failure is final');
        assert.strictEqual(runs[runs.length - 1].body.idempotency_key, `media-hub.video.analyze:${id}:4`);
    });

    await t.close();
    await ai.close();
    await live.close();
    done();
})();
