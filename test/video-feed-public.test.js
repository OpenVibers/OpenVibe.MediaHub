'use strict';
// OpenVibe.Video's public site feed (plan 10c, feed coverage v2): GET /api/v1/feed/public on openvibe.video,
// publishing public ready active uploads for OpenVibe.Network's site-feeds reader, with explicit withdrawals and
// durable restorations at the original publication time across page limits and readers.
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

function get(base, path, opts = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const req = http.request({
            hostname: u.hostname, port: u.port, path: u.pathname + u.search,
            method: opts.method || 'GET', signal: opts.signal, headers: { Host: 'openvibe.video', ...(opts.headers || {}) },
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => { chunks.push(c); opts.onData?.(); });
            res.on('error', reject);
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, headers: res.headers, text, json() { return JSON.parse(text); } });
            });
        });
        req.on('error', reject);
        req.end();
    });
}

const idOf = (n) => `vup_${String(n).padStart(26, '0')}`;
const ownerOf = (n) => `usr_${String(n).padStart(26, '0')}`;
const WATCH = ['wVideo00001', 'wVideo00002', 'wVideo00003', 'wVideo00004', 'wVideo00005'];

(async () => {
    const t = await boot({ media: false });
    const db = t.ctx.s.db;
    const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
    let activeResponse, lastTransaction, stallBody;
    const respond = t.app.handle;
    t.app.handle = function (req, res, next) {
        activeResponse = res;
        if (stallBody) {
            const end = res.end;
            res.end = function (body, encoding) {
                res.end = end;
                if (res.statusCode !== 200 || !body?.length) return end.apply(this, arguments);
                // A real socket receives headers and part of the response, but Node cannot finish it.
                res.write(body.slice(0, Math.max(1, Math.floor(body.length / 2))), encoding);
                return res;
            };
        }
        return respond.call(this, req, res, next);
    };
    const runTransaction = t.ctx.s.tx;
    t.ctx.s.tx = (fn) => (lastTransaction = runTransaction(fn));
    const awaitFeedTransactions = () => lastTransaction?.catch(() => {});
    const reset = async () => {
        await db.query('DELETE FROM video_uploads');
        await db.query('DELETE FROM video_feed_publications');
        await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video'");
    };
    const insert = async (n, o = {}) => {
        const id = o.id || idOf(n);
        const at = o.at || `2026-12-${String(10 + n).padStart(2, '0')}T10:00:00.000Z`;
        const visibility = o.visibility || 'public';
        const status = o.status || 'ready';
        const state = o.state || 'active';
        // Real rows get published_at only when first public, ready and active; a test may override it explicitly.
        const validAt = Number.isFinite(Date.parse(at)) ? at : null;
        const publishedAt = o.publishedAt !== undefined ? o.publishedAt : (validAt && visibility === 'public' && status === 'ready' && state === 'active' ? validAt : null);
        await db.query(`INSERT INTO video_uploads (id, watch_id, owner, owner_username, title, description, visibility,
                media_vod_id, content_type, size_bytes, part_size, parts_expected, parts_received, status, state,
                created_at, updated_at, ready_at, published_at, thumbnail_url, views)
            VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, 'video/mp4', 10, 10, 1, 1, $8, $9, $10, $10, $10, $13, $11, $12)`, [
            id, o.watchId === undefined ? (n <= WATCH.length ? WATCH[n - 1] : null) : o.watchId,
            `user:${ownerOf(n)}`, o.ownerUsername || `maker${n}`, o.title || `Video ${n}`, o.description || '',
            visibility, status, state, at,
            o.thumbnail === undefined ? `https://openvibe.media/t/vod-${n}.jpg` : o.thumbnail, o.views === undefined ? 0 : o.views,
            publishedAt,
        ]);
        return id;
    };
    const setShare = async (id, audience) => {
        await db.query(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience)
            VALUES ('mediahub', 'video', $1, $2::jsonb, $3)
            ON CONFLICT (service, kind, resource_id) DO UPDATE SET audience = EXCLUDED.audience, revision = shares.revision + 1`,
        [id, JSON.stringify({ type: 'user', id: ownerOf(99) }), audience]);
    };
    const feed = async (query = '', headers = {}, method = 'GET') => get(t.base, `/api/v1/feed/public${query}`, { headers, method });

    await check('publishes public ready active uploads in reverse chronological order with a stable 304 validator', async () => {
        await reset();
        const older = await insert(1, { at: '2026-12-20T10:00:00.000Z', title: 'First video', description: 'A description', views: 12 });
        const newer = await insert(2, { at: '2026-12-21T10:00:00.000Z', title: 'Second video', description: '<b>Second</b> description', watchId: null, thumbnail: '/t/relative.jpg' });
        await insert(3, { visibility: 'private', title: 'PRIVATE TITLE' });
        await insert(4, { visibility: 'unlisted', title: 'UNLISTED TITLE' });
        await insert(5, { state: 'hidden', title: 'HIDDEN TITLE' });
        await insert(6, { state: 'removed', title: 'REMOVED TITLE' });
        await insert(7, { status: 'processing', title: 'PROCESSING TITLE' });
        await insert(8, { status: 'failed', title: 'FAILED TITLE' });
        await insert(9, { at: 'not a time', title: 'BAD TIME TITLE' });

        const r = await feed('?limit=50');
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.headers['content-type'], 'application/json; charset=utf-8');
        assert.strictEqual(r.headers['access-control-allow-origin'], '*');
        assert.strictEqual(r.headers['cache-control'], 'public, no-cache', 'GET 200 requires revalidation before reuse');
        assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
        assert.ok(r.headers.etag, 'response has an ETag');
        const body = r.json();
        assert.strictEqual(body.site, 'media-hub');
        assert.strictEqual(body.site_name, 'Video');
        assert.deepStrictEqual(body.items.map((x) => x.id), [newer, older], 'newest first, only public ready active uploads');
        assert.deepStrictEqual(body.items[0], {
            id: newer, type: 'video', kind: 'video', title: 'Second video', text: 'Second description',
            url: `https://openvibe.video/u/${newer}`, at: '2026-12-21T10:00:00.000Z',
            picture: 'https://openvibe.media/t/relative.jpg',
            actor: { subject: ownerOf(2), name: 'maker2' },
        });
        assert.deepStrictEqual(body.items[1], {
            id: older, type: 'video', kind: 'video', title: 'First video', text: 'A description',
            url: 'https://openvibe.video/watch?v=wVideo00001', at: '2026-12-20T10:00:00.000Z',
            picture: 'https://openvibe.media/t/vod-1.jpg',
            actor: { subject: ownerOf(1), name: 'maker1' }, counts: { views: 12 },
        });
        assert.deepStrictEqual(body.withdrawn, []);
        assert.deepStrictEqual(body.restored, []);
        assert.ok(Number.isFinite(Date.parse(body.generated_at)), 'generated_at is a timestamp');
        for (const bad of ['PRIVATE TITLE', 'UNLISTED TITLE', 'HIDDEN TITLE', 'REMOVED TITLE', 'PROCESSING TITLE', 'FAILED TITLE', 'BAD TIME TITLE', 'media_vod_id', 'owner_username', 'status']) {
            assert.ok(!r.text.includes(bad), `raw feed does not leak ${bad}`);
        }
        const cached = await feed('?limit=50', { 'If-None-Match': r.headers.etag });
        assert.strictEqual(cached.status, 304, 'matching If-None-Match revalidates with 304');
        assert.strictEqual(cached.text, '');
        assert.strictEqual(cached.headers['cache-control'], 'public, no-cache', 'GET 304 requires revalidation before reuse');
        const weak = await feed('?limit=50', { 'If-None-Match': `W/${r.headers.etag}` });
        assert.strictEqual(weak.status, 304, 'weak validator matches too');
        const head = await feed('?limit=50', {}, 'HEAD');
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.text, '');
        assert.strictEqual(head.headers['cache-control'], 'public, no-cache', 'HEAD 200 requires revalidation before reuse');
        const headCached = await feed('?limit=50', { 'If-None-Match': head.headers.etag }, 'HEAD');
        assert.strictEqual(headCached.status, 304);
        assert.strictEqual(headCached.text, '');
        assert.strictEqual(headCached.headers['cache-control'], 'public, no-cache', 'HEAD 304 requires revalidation before reuse');

        const one = await feed('?limit=1');
        assert.deepStrictEqual(one.json().items.map((x) => x.id), [newer], 'limit bounds the page');
        const clamped = await feed('?limit=0');
        assert.deepStrictEqual(clamped.json().items.map((x) => x.id), [newer], 'limit below 1 clamps to 1');
    });

    await check('withdraws hidden, removed or non-public uploads and keeps restorations durable across readers', async () => {
        await reset();
        const a = await insert(1, { at: '2026-12-18T10:00:00.000Z', title: 'Oldest public' });
        const b = await insert(2, { at: '2026-12-19T10:00:00.000Z', title: 'Middle public' });
        const c = await insert(3, { at: '2026-12-20T10:00:00.000Z', title: 'Newest public' });

        let r = await feed('?limit=3');
        assert.deepStrictEqual(r.json().items.map((x) => x.id), [c, b, a], 'all three are served and tracked');

        // The middle upload is hidden: it is withdrawn even when a smaller page does not include it.
        await db.query("UPDATE video_uploads SET state = 'hidden' WHERE id = $1", [b]);
        let cached = await feed('?limit=3', { 'If-None-Match': r.headers.etag });
        assert.strictEqual(cached.status, 200, 'withdrawal changes the ETag, so the old validator never answers 304');
        assert.deepStrictEqual(cached.json().items.map((x) => x.id), [c, a]);
        assert.deepStrictEqual(cached.json().withdrawn, [{ id: b, type: 'video' }]);
        assert.strictEqual(cached.headers['cache-control'], 'public, no-cache', 'GET withdrawal (200) cannot be reused for 60 seconds');
        const withdrawnHead = await feed('?limit=3', {}, 'HEAD');
        assert.strictEqual(withdrawnHead.status, 200);
        assert.strictEqual(withdrawnHead.headers['cache-control'], 'public, no-cache', 'HEAD withdrawal (200) cannot be reused for 60 seconds');
        const withdrawn304 = await feed('?limit=3', { 'If-None-Match': cached.headers.etag });
        assert.strictEqual(withdrawn304.status, 304);
        assert.strictEqual(withdrawn304.headers['cache-control'], 'public, no-cache', 'GET 304 after withdrawal requires revalidation');
        const withdrawnHead304 = await feed('?limit=3', { 'If-None-Match': cached.headers.etag }, 'HEAD');
        assert.strictEqual(withdrawnHead304.status, 304);
        assert.strictEqual(withdrawnHead304.headers['cache-control'], 'public, no-cache', 'HEAD 304 after withdrawal requires revalidation');
        const afterHide = cached.headers.etag;
        const narrow = await feed('?limit=1');
        assert.deepStrictEqual(narrow.json().items.map((x) => x.id), [c]);
        assert.deepStrictEqual(narrow.json().withdrawn, [{ id: b, type: 'video' }], 'withdrawal receipt survives a narrower GET');
        assert.strictEqual((await feed('?limit=1', { 'If-None-Match': narrow.headers.etag })).status, 304);

        // It becomes public again: outside a narrow page it is restored at its original time, while a wider
        // reader including it in items must not consume that durable restoration for the narrower poll.
        await db.query("UPDATE video_uploads SET state = 'active' WHERE id = $1", [b]);
        const restoredNarrow = await feed('?limit=1');
        assert.deepStrictEqual(restoredNarrow.json().items.map((x) => x.id), [c]);
        assert.deepStrictEqual(restoredNarrow.json().withdrawn, []);
        assert.deepStrictEqual(restoredNarrow.json().restored.map((x) => [x.id, x.at]), [[b, '2026-12-19T10:00:00.000Z']], 'restored at original timestamp');
        assert.strictEqual(restoredNarrow.json().restored[0].url, 'https://openvibe.video/watch?v=wVideo00002');
        const wide = await feed('?limit=3');
        assert.deepStrictEqual(wide.json().items.map((x) => x.id), [c, b, a]);
        assert.deepStrictEqual(wide.json().restored, [], 'no duplicate card when the item is inside the page');
        const narrowAgain = await feed('?limit=1', { 'If-None-Match': restoredNarrow.headers.etag });
        assert.strictEqual(narrowAgain.status, 304, 'the wider GET left the narrow restoration and ETag stable');
        const narrowNoInm = await feed('?limit=1');
        assert.deepStrictEqual(narrowNoInm.json().restored.map((x) => x.id), [b], 'restoration is still replayed after a wider GET');
        assert.strictEqual(narrowNoInm.headers.etag, restoredNarrow.headers.etag);

        // The newest upload is removed and the middle one made private: both are withdrawn, the feed can be empty.
        await db.query("UPDATE video_uploads SET state = 'removed' WHERE id = $1", [c]);
        await db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [b]);
        const empty = await feed('?limit=50');
        assert.deepStrictEqual(empty.json().items.map((x) => x.id), [a], 'an older public upload stays in the feed');
        assert.deepStrictEqual(empty.json().withdrawn, [{ id: b, type: 'video' }, { id: c, type: 'video' }]);
        assert.deepStrictEqual(empty.json().restored, []);
        await db.query("UPDATE video_uploads SET visibility = 'public', state = 'removed' WHERE id = $1", [a]);
        const allGone = await feed('?limit=50');
        assert.deepStrictEqual(allGone.json().items, []);
        assert.deepStrictEqual(allGone.json().withdrawn, [{ id: a, type: 'video' }, { id: b, type: 'video' }, { id: c, type: 'video' }], 'empty feed still announces every withdrawal');

        // Republished below the page limit: accessible from restored, not lost by a narrow poll.
        await db.query("UPDATE video_uploads SET visibility = 'public', state = 'active' WHERE id = ANY($1::text[])", [[a, b, c]]);
        const oneTop = await feed('?limit=1');
        assert.deepStrictEqual(oneTop.json().items.map((x) => x.id), [c]);
        assert.deepStrictEqual(oneTop.json().restored.map((x) => x.id).sort(), [a, b].sort(), 'republished out-of-page uploads restore');
        assert.deepStrictEqual(oneTop.json().restored.map((x) => x.at).sort(), ['2026-12-18T10:00:00.000Z', '2026-12-19T10:00:00.000Z']);
        assert.deepStrictEqual(oneTop.json().withdrawn, []);
    });

    await check('still-public aged history is never withdrawn or restored, and a failing store answers 503', async () => {
        await reset();
        const a = await insert(1, { at: '2026-12-01T10:00:00.000Z' });
        await feed('?limit=50');
        await insert(2, { at: '2026-12-20T10:00:00.000Z' });
        const aged = await feed('?limit=1');
        assert.deepStrictEqual(aged.json().items.map((x) => x.id), [idOf(2)]);
        assert.deepStrictEqual(aged.json().withdrawn, [], 'an active upload outside the page is history, not a withdrawal');
        assert.deepStrictEqual(aged.json().restored, []);
        assert.ok(!aged.text.includes(a));

        // Simulate a database failure without DDL: the app role cannot rename tables on hosted PostgreSQL.
        const origMany = db.many;
        db.many = async function failingRead(sql, params) {
            if (typeof sql === 'string' && sql.includes('FROM video_uploads')) throw new Error('database down');
            return await origMany.call(db, sql, params);
        };
        try {
            const down = await feed('?limit=50');
            assert.strictEqual(down.status, 503);
            assert.strictEqual(down.headers['cache-control'], 'no-store');
            assert.deepStrictEqual(down.json(), { error: 'The list is not available right now', code: 'feed.unavailable' });
        } finally {
            db.many = origMany;
        }
    });

    await check('authoritative Shares audience drives cards, withdrawals, restores and cache revalidation', async () => {
        await reset();
        const sharedPublic = await insert(10, { at: '2026-12-20T10:00:00.000Z', visibility: 'private', title: 'Shared Public' });
        const link = await insert(11, { at: '2026-12-20T11:00:00.000Z', visibility: 'public', title: 'LINK SECRET' });
        const people = await insert(12, { at: '2026-12-20T12:00:00.000Z', visibility: 'public', title: 'PEOPLE SECRET' });
        const priv = await insert(13, { at: '2026-12-20T13:00:00.000Z', visibility: 'public', title: 'PRIVATE SECRET' });
        const legacy = await insert(14, { at: '2026-12-20T14:00:00.000Z', visibility: 'public', title: 'Legacy Public' });
        await setShare(sharedPublic, 'public');
        await setShare(link, 'link');
        await setShare(people, 'people');
        await setShare(priv, 'private');
        // legacy has no share row: the legacy visibility column is the fallback.
        let r = await feed('?limit=50');
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.json().items.map((x) => x.id), [legacy, sharedPublic], 'only effective Everyone-public uploads');
        for (const secret of ['LINK SECRET', 'PEOPLE SECRET', 'PRIVATE SECRET']) assert.ok(!r.text.includes(secret), secret + ' stays out');
        // Audience changes invalidate the cached public response and are reconciled as withdrawals/restores.
        const publicEtag = r.headers.etag;
        await setShare(sharedPublic, 'link');
        r = await feed('?limit=50', { 'If-None-Match': publicEtag });
        assert.strictEqual(r.status, 200, 'audience narrowing invalidates the old ETag');
        assert.notStrictEqual(r.headers.etag, publicEtag);
        assert.deepStrictEqual(r.json().items.map((x) => x.id), [legacy]);
        assert.ok(r.json().withdrawn.some((w) => w.id === sharedPublic), 'a narrowed shared upload is withdrawn');
        const narrowedEtag = r.headers.etag;
        await setShare(sharedPublic, 'public');
        r = await feed('?limit=50', { 'If-None-Match': narrowedEtag });
        assert.strictEqual(r.status, 200, 'widening invalidates the narrowed ETag');
        assert.ok(r.json().items.some((x) => x.id === sharedPublic), 'public again returns to items');
        await setShare(link, 'public');
        r = await feed('?limit=50');
        assert.ok(r.json().items.some((x) => x.id === link), 'link to public returns');
        // A failed Shares lookup fails closed with 503 and no-store.
        const origMany = db.many;
        db.many = async function failingShares(sql, params) {
            if (typeof sql === 'string' && /JOIN shares/.test(sql)) throw new Error('shares lookup failed');
            return await origMany.call(db, sql, params);
        };
        try {
            const down = await feed('?limit=50');
            assert.strictEqual(down.status, 503);
            assert.strictEqual(down.headers['cache-control'], 'no-store');
            assert.deepStrictEqual(down.json(), { error: 'The list is not available right now', code: 'feed.unavailable' });
        } finally { db.many = origMany; }
    });

    await check('event-only uploads reconcile into the ledger before the first GET; HEAD creates no receipt', async () => {
        await reset();
        // maybePublished stamps published_at after ready_at; 0017's legacy value (equal to ready_at) is not proof.
        const eventOnly = await insert(20, { at: '2026-12-20T10:00:00.000Z', publishedAt: '2026-12-20T10:00:05.000Z', title: 'Event Only' });
        await db.query('DELETE FROM video_feed_publications');
        await db.query("UPDATE video_uploads SET state = 'removed' WHERE id = $1", [eventOnly]);
        const first = await feed('?limit=50');
        assert.strictEqual(first.status, 200, first.text);
        assert.deepStrictEqual(first.json().items, []);
        assert.deepStrictEqual(first.json().withdrawn, [{ id: eventOnly, type: 'video' }], 'removal before the first GET still withdraws a previously published upload');
        assert.strictEqual((await feed('?limit=50', { 'If-None-Match': first.headers.etag })).status, 304);

        await reset();
        const pub = await insert(21, { at: '2026-12-20T12:00:00.000Z', title: 'Head Receipt' });
        await db.query('DELETE FROM video_feed_publications');
        const head = await feed('?limit=50', {}, 'HEAD');
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.text, '');
        assert.strictEqual(Number(await db.value('SELECT count(*) FROM video_feed_publications')), 0, 'HEAD never creates a publication receipt');
        const get = await feed('?limit=50');
        assert.deepStrictEqual(get.json().items.map((x) => x.id), [pub]);
        await awaitFeedTransactions();
        assert.strictEqual(Number(await db.value('SELECT count(*) FROM video_feed_publications')), 1, 'GET records the delivery');
    });


    await check('only a completed GET 200 witnesses the exact body, not HEAD or any matching validator', async () => {
        await reset();
        const row = await insert(40, { at: '2026-12-20T12:00:00.000Z', publishedAt: null });
        const previous = await insert(41, { at: '2026-12-20T13:00:00.000Z', status: 'processing' });
        await db.query('INSERT INTO video_feed_publications (source_id) VALUES ($1)', [previous]);
        const stored = async () => (await db.many('SELECT source_id, withdrawn FROM video_feed_publications ORDER BY source_id'))
            .map(v => [v.source_id, v.withdrawn]);
        const initial = [[previous, false]];
        const head = await feed('', {}, 'HEAD');
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.text, '');
        assert.deepStrictEqual(await stored(), initial);
        for (const tag of [head.headers.etag, 'W/' + head.headers.etag, '"other", W/' + head.headers.etag, '*']) {
            for (const method of ['GET', 'HEAD']) {
                const reply = await feed('', { 'If-None-Match': tag }, method);
                assert.strictEqual(reply.status, 304, method + ' ' + tag);
                assert.strictEqual(reply.text, '');
                assert.strictEqual(reply.headers.etag, head.headers.etag);
                assert.deepStrictEqual(await stored(), initial, method + ' ' + tag + ' cannot witness a body');
            }
        }
        const event = await insert(42, { at: '2026-12-20T14:00:00.000Z', state: 'removed', publishedAt: '2026-12-20T14:00:05.000Z' });
        const result = await feed('', { 'If-None-Match': '"other", W/"different"' });
        assert.strictEqual(result.status, 200);
        assert.deepStrictEqual(result.json().items.map(x => x.id), [row]);
        assert.deepStrictEqual(result.json().withdrawn.map(x => x.id), [previous, event]);
        // The server commits after the HTTP response finishes. Observe the transaction boundary, not client socket timing.
        await awaitFeedTransactions();
        assert.deepStrictEqual(await stored(), [[row, false], [previous, true], [event, true]]);
        assert.strictEqual((await feed('', { 'If-None-Match': result.headers.etag })).status, 304);
    });

    await check('an aborted GET or failed receipt write rolls back; the next delivered GET witnesses it once', async () => {
        for (const phase of ['read', 'write', 'body', 'failure']) {
            await reset();
            const row = await insert(43, { at: '2026-12-20T12:00:00.000Z', publishedAt: null });
            const hit = deferred(), release = deferred();
            const key = phase === 'read' ? 'many' : 'query', original = db[key];
            db[key] = async function (sql, params) {
                const target = phase === 'read' ? /FROM video_uploads v .*ORDER BY/is.test(sql)
                    : /INSERT INTO video_feed_publications/i.test(sql) && params?.flat().includes(row);
                if (target && phase !== 'body') {
                    const result = await original.call(this, sql, params);
                    if (phase === 'failure') throw new Error('fixture receipt transaction failed');
                    hit.resolve(); await release.promise;
                    return result;
                }
                return original.call(this, sql, params);
            };
            try {
                if (phase === 'failure') {
                    const reply = await feed();
                    assert.strictEqual(reply.status, 503);
                    assert.strictEqual(reply.headers['cache-control'], 'no-store');
                    assert.strictEqual(reply.json().code, 'feed.unavailable');
                } else {
                    const abort = new AbortController();
                    stallBody = phase === 'body';
                    const request = get(t.base, '/api/v1/feed/public', { signal: abort.signal, onData: hit.resolve });
                    const refused = assert.rejects(request, err => err.name === 'AbortError' || err.code === 'ECONNRESET');
                    await hit.promise;
                    const closed = activeResponse;
                    assert.ok(closed, 'real response object');
                    const closedEvent = new Promise(resolve => closed.once('close', resolve));
                    if (phase === 'body') assert.ok(closed.headersSent && !closed.writableFinished);
                    abort.abort();
                    await Promise.all([refused, closedEvent]);
                    release.resolve();
                }
                await awaitFeedTransactions();
                assert.strictEqual(Number(await db.value('SELECT count(*) FROM video_feed_publications')), 0, phase + ' never created a receipt');
            } finally {
                stallBody = false;
                release.resolve();
                db[key] = original;
            }
            const retry = await feed();
            assert.strictEqual(retry.status, 200);
            assert.deepStrictEqual(retry.json().items.map(x => x.id), [row]);
            await awaitFeedTransactions();
            assert.strictEqual(Number(await db.value('SELECT count(*) FROM video_feed_publications')), 1);
            assert.strictEqual((await feed('', { 'If-None-Match': retry.headers.etag })).status, 304);
        }
    });

    await check('empty-on-either-read: one empty eligibility read keeps the card; a real removal between reads is withdrawn', async () => {
        await reset();
        const row = await insert(70, { at: '2026-12-20T12:00:00.000Z', title: 'Still public' });
        assert.deepStrictEqual((await feed()).json().items.map(x => x.id), [row]);
        await awaitFeedTransactions();
        const withdrawnOf = async () => (await db.maybe('SELECT withdrawn FROM video_feed_publications WHERE source_id = $1', [row]))?.withdrawn;
        assert.strictEqual(await withdrawnOf(), false, 'first delivery records an active receipt');

        // The nth eligibility read of one poll comes back empty once (a transient fault, not a narrowing);
        // `before` runs just ahead of that read, so a real change can land between two reads.
        const origMany = db.many;
        const emptyOn = (nth, before) => {
            const seen = { reads: 0 };
            db.many = async function transientEmpty(sql, params) {
                if (/v\.id = ANY/.test(String(sql)) && ++seen.reads === nth) {
                    if (before) await before();
                    return [];
                }
                return await origMany.call(db, sql, params);
            };
            return seen;
        };
        // A clean first read answers alone: no second read runs, so an empty second read cannot arise.
        let seen = emptyOn(2);
        try {
            const r = await feed();
            assert.deepStrictEqual(r.json().items.map(x => x.id), [row], 'a clean first read keeps the card');
            await awaitFeedTransactions();
            assert.strictEqual(seen.reads, 1, 'a clean first read is not re-read');
        } finally { db.many = origMany; }
        seen = emptyOn(1);
        try {
            const r = await feed();
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map(x => x.id), [row], 'read 1 empty once: the card is kept');
            assert.deepStrictEqual(r.json().withdrawn, [], 'read 1 empty once: nothing is withdrawn');
            await awaitFeedTransactions();
            assert.strictEqual(seen.reads, 2, 'the omission is confirmed by exactly one more read');
            assert.strictEqual(await withdrawnOf(), false, 'read 1 empty once: no withdrawn receipt is written');
        } finally { db.many = origMany; }

        // A failing eligibility read answers 503 and writes no receipt.
        let throwOnce = true;
        db.many = async function transientThrow(sql, params) {
            if (throwOnce && /v\.id = ANY/.test(String(sql))) { throwOnce = false; throw new Error('transient read failed'); }
            return await origMany.call(db, sql, params);
        };
        try {
            const down = await feed();
            assert.strictEqual(down.status, 503);
            assert.strictEqual(down.headers['cache-control'], 'no-store');
            await awaitFeedTransactions();
            assert.strictEqual(await withdrawnOf(), false, 'a failed read writes no withdrawn receipt');
        } finally { db.many = origMany; }

        // The upload really is removed between the empty read and the next one: the confirming read misses
        // it too, so it is withdrawn and its receipt turns withdrawn.
        emptyOn(1, () => db.query("UPDATE video_uploads SET state = 'removed' WHERE id = $1", [row]));
        try {
            const gone = await feed();
            assert.strictEqual(gone.status, 200, gone.text);
            assert.deepStrictEqual(gone.json().items, [], 'a removed upload is not served');
            assert.deepStrictEqual(gone.json().withdrawn, [{ id: row, type: 'video' }], 'a real removal is withdrawn');
            await awaitFeedTransactions();
            assert.strictEqual(await withdrawnOf(), true, 'a real removal writes the withdrawn receipt');
        } finally { db.many = origMany; }
    });

    await check('swap-during-confirmation: the answer is one snapshot, never the first read plus a later one', async () => {
        const origMany = db.many;
        const receipt = async (id) => (await db.maybe('SELECT withdrawn FROM video_feed_publications WHERE source_id = $1', [id]))?.withdrawn;
        // The confirming read starts only after `between` has committed its change.
        const onConfirm = (between) => {
            const seen = { reads: 0 };
            db.many = async function confirmLater(sql, params) {
                if (/v\.id = ANY/.test(String(sql)) && ++seen.reads === 2 && between) await between();
                return await origMany.call(db, sql, params);
            };
            return seen;
        };
        for (const swap of [false, true]) {
            await reset();
            const a = await insert(1, { at: '2026-12-18T10:00:00.000Z' });
            const b = await insert(2, { at: '2026-12-19T10:00:00.000Z' });
            const c = await insert(3, { at: '2026-12-20T10:00:00.000Z' });
            assert.deepStrictEqual((await feed('?limit=3')).json().items.map(x => x.id), [c, b, a], 'all three are tracked');
            await awaitFeedTransactions();
            // b is hidden after its active receipt: the next poll expects it and does not find it.
            await db.query("UPDATE video_uploads SET state = 'hidden' WHERE id = $1", [b]);
            // b back to active and c hidden in one committed update: b and c are never public together.
            const seen = onConfirm(swap && (() => db.query(
                "UPDATE video_uploads SET state = CASE id WHEN $1 THEN 'active' ELSE 'hidden' END WHERE id = ANY($2::text[])",
                [b, [b, c]])));
            let r;
            try { r = await feed('?limit=3'); } finally { db.many = origMany; }
            await awaitFeedTransactions();
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(seen.reads, 2, `swap=${swap}: the unexpected omission of b is confirmed`);
            const body = r.json();
            if (swap) {
                assert.deepStrictEqual(body.items.map(x => x.id), [b, a], 'after the swap only b and a are public');
                assert.deepStrictEqual(body.withdrawn, [{ id: c, type: 'video' }], 'hidden c is withdrawn, not served');
                assert.ok(!body.restored.some(x => x.id === c), 'hidden c is not restored either');
                assert.strictEqual(await receipt(c), true, 'c gets a withdrawn receipt');
                assert.strictEqual(await receipt(b), false, 'b keeps its active receipt');
            } else {
                assert.deepStrictEqual(body.items.map(x => x.id), [c, a], 'no swap: c and a are served');
                assert.deepStrictEqual(body.withdrawn, [{ id: b, type: 'video' }], 'no swap: hidden b is withdrawn');
                assert.strictEqual(await receipt(b), true, 'no swap: b gets a withdrawn receipt');
                assert.strictEqual(await receipt(c), false, 'no swap: c keeps its active receipt');
            }
        }
    });

    await check('legacy 0017 published_at is not proof: a never-announced upload is never named in withdrawn', async () => {
        await reset();
        await db.query('DELETE FROM event_outbox');
        const backfill = require('fs').readFileSync(require('path').join(__dirname, '..', 'migrations', '0047_video_feed_publications.sql'), 'utf8')
            .split(/;\s*$/m).map(sql => sql.replace(/^\s*--.*$/gm, '').trim()).find(sql => /^INSERT INTO video_feed_publications/.test(sql));
        assert.ok(backfill, 'migration 0047 has its backfill statement');
        const announce = async (id, at) => { await t.ctx.eventsOutbox.videoPublished(await db.maybe('SELECT * FROM video_uploads WHERE id = $1', [id]), at); };
        // 0017 shape: published_at = COALESCE(ready_at, created_at) and no event; the owner later made it link-only.
        const legacyLink = await insert(50, { at: '2026-11-01T10:00:00.000Z', title: 'LEGACY LINK SECRET' });
        await setShare(legacyLink, 'link');
        await db.query("UPDATE video_uploads SET visibility = 'unlisted' WHERE id = $1", [legacyLink]);
        const legacyPrivate = await insert(51, { at: '2026-11-01T11:00:00.000Z', title: 'LEGACY PRIVATE SECRET' });
        await db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [legacyPrivate]);
        // Published by maybePublished (published_at after ready_at); the relay already pruned its sent event.
        const pruned = await insert(52, { at: '2026-11-02T10:00:00.000Z', publishedAt: '2026-11-02T10:00:07.000Z' });
        await db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [pruned]);
        // Its event is still in the outbox, even though published_at happens to equal ready_at.
        const outboxed = await insert(53, { at: '2026-11-03T10:00:00.000Z' });
        await announce(outboxed, '2026-11-03T10:00:00.000Z');
        await db.query("UPDATE video_uploads SET state = 'removed' WHERE id = $1", [outboxed]);
        // Events refused its card, so it never appeared anywhere a withdrawal could correct.
        const rejected = await insert(54, { at: '2026-11-04T10:00:00.000Z', publishedAt: '2026-11-04T10:00:07.000Z', title: 'REJECTED SECRET' });
        await announce(rejected, '2026-11-04T10:00:07.000Z');
        await db.query("UPDATE event_outbox SET rejected_at = 1 WHERE envelope->'subject'->>'id' = $1", [rejected]);
        await db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [rejected]);
        const ledger = async () => (await db.many('SELECT source_id FROM video_feed_publications ORDER BY source_id')).map(r => r.source_id);
        const hidden = [legacyLink, legacyPrivate, rejected];

        // The migration's backfill tracks only uploads with evidence of publication.
        await db.query(backfill);
        assert.deepStrictEqual(await ledger(), [pruned, outboxed]);
        let r = await feed('?limit=50');
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.json().items, []);
        assert.deepStrictEqual(r.json().withdrawn, [{ id: pruned, type: 'video' }, { id: outboxed, type: 'video' }]);
        for (const id of hidden) assert.ok(!r.text.includes(id), id + ' was never announced, so it is never withdrawn');

        // Without any ledger row, the per-request reconciliation applies the same rule.
        await awaitFeedTransactions();
        await db.query('DELETE FROM video_feed_publications');
        r = await feed('?limit=50');
        assert.deepStrictEqual(r.json().withdrawn, [{ id: pruned, type: 'video' }]);
        for (const id of hidden) assert.ok(!r.text.includes(id), id + ' stays out of the reconciliation');

        // A legacy upload that is public is served and tracked like any other; a later narrowing then withdraws it.
        await db.query("UPDATE shares SET audience = 'public' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [legacyLink]);
        await db.query("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [legacyLink]);
        r = await feed('?limit=50');
        assert.deepStrictEqual(r.json().items.map(x => x.id), [legacyLink]);
        await awaitFeedTransactions();
        await setShare(legacyLink, 'link');
        r = await feed('?limit=50');
        assert.ok(r.json().withdrawn.some(w => w.id === legacyLink), 'served once, so its narrowing is withdrawn');
        await db.query('DELETE FROM event_outbox');
    });

    await check('a card keeps its first timestamp when the owner republishes it in the editor after a withdrawal', async () => {
        await reset();
        const vodUpdate = t.ctx.media.vodUpdate;
        t.ctx.media.vodUpdate = async () => ({ ok: true });
        try {
            const owner = `user:${ownerOf(60)}`;
            const T0 = '2026-11-01T10:00:00.000Z', T1 = '2026-11-15T10:00:00.000Z';
            const old = await insert(60, { at: T0, visibility: 'private', title: 'Old private' });
            // "Sharing for new videos" with "Apply to all my existing videos": public through Sharing, no published_at.
            await t.ctx.sharing.applyDefault(owner, 'video', 'public');
            const made = await db.maybe('SELECT visibility, published_at FROM video_uploads WHERE id = $1', [old]);
            assert.deepStrictEqual([made.visibility, made.published_at], ['public', null]);
            const newer = await insert(61, { at: T1, title: 'Newer public' });
            let r = await feed('?limit=50');
            assert.deepStrictEqual(r.json().items.map(x => [x.id, x.at]), [[newer, T1], [old, T0]], 'first card at ready_at');
            await awaitFeedTransactions();

            await t.ctx.sharing.applyDefault(owner, 'video', 'private');
            r = await feed('?limit=50');
            assert.deepStrictEqual(r.json().items.map(x => x.id), [newer]);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: old, type: 'video' }]);
            await awaitFeedTransactions();

            // Republished in the editor: maybePublished stamps published_at now, after the newer video.
            const saved = await t.ctx.videoUploads.update(await t.ctx.videoUploads.byId(old), { audience: 'public', actor: { subject: ownerOf(60) } });
            assert.ok(saved.published_at > T1, 'the editor stamps published_at with the current time');
            r = await feed('?limit=1');
            assert.deepStrictEqual(r.json().items.map(x => [x.id, x.at]), [[newer, T1]], 'the old video does not displace the newer one');
            assert.deepStrictEqual(r.json().restored.map(x => [x.id, x.at]), [[old, T0]], 'restored at its first card time');
            assert.deepStrictEqual(r.json().withdrawn, []);
            r = await feed('?limit=50');
            assert.deepStrictEqual(r.json().items.map(x => [x.id, x.at]), [[newer, T1], [old, T0]]);
        } finally {
            t.ctx.media.vodUpdate = vodUpdate;
        }
    });

    if (process.env.MEDIAHUB_TEST_STORE === 'pg') {
        const mutations = [
            ['Link', async (tx, id) => {
                await tx.exec("UPDATE shares SET audience = 'link' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [id]);
                await tx.exec("UPDATE video_uploads SET visibility = 'unlisted' WHERE id = $1", [id]);
            }],
            ['People', async (tx, id) => {
                await tx.exec("UPDATE shares SET audience = 'people' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [id]);
                await tx.exec("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [id]);
            }],
            ['Private', async (tx, id) => {
                await tx.exec("UPDATE shares SET audience = 'private' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [id]);
                await tx.exec("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [id]);
            }],
            ['reprocessing', (tx, id) => tx.exec("UPDATE video_uploads SET status = 'processing' WHERE id = $1", [id])],
            ['hidden', (tx, id) => tx.exec("UPDATE video_uploads SET state = 'hidden' WHERE id = $1", [id])],
            ['removed', (tx, id) => tx.exec("UPDATE video_uploads SET state = 'removed' WHERE id = $1", [id])],
        ];
        const waitForWriter = async (hasFinished) => {
            const until = Date.now() + 3000;
            while (!hasFinished() && Date.now() < until) {
                const waiting = await db.value("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE %'");
                if (Number(waiting)) return true;
                await new Promise(r => setTimeout(r, 15));
            }
            return false;
        };
        for (const [name, mutate] of mutations) {
            await check('native publication serializes with ' + name + ' in both commit orders', async () => {
                for (const feedFirst of [false, true]) {
                    await reset();
                    const row = await insert(44, { at: '2026-12-20T12:00:00.000Z', publishedAt: null });
                    await setShare(row, 'public');
                    const entered = deferred(), release = deferred(), key = feedFirst ? 'query' : 'many', original = db[key];
                    db[key] = async function (sql, params) {
                        const target = feedFirst ? /INSERT INTO video_feed_publications/i.test(sql) && params?.flat().includes(row)
                            : /FROM video_uploads v .*ORDER BY/is.test(sql);
                        if (!feedFirst) {
                            const result = await original.call(this, sql, params);
                            if (target) { entered.resolve(); await release.promise; }
                            return result;
                        }
                        if (target) { entered.resolve(); await release.promise; }
                        return original.call(this, sql, params);
                    };
                    const pending = feed();
                    let write, finished = false, waited;
                    try {
                        await entered.promise;
                        write = db.tx(tx => mutate(tx, row));
                        write.then(() => { finished = true; }, () => { finished = true; });
                        if (feedFirst) waited = await waitForWriter(() => finished);
                        else await write;
                    } finally {
                        release.resolve();
                        await Promise.allSettled([pending, write]);
                        await awaitFeedTransactions();
                        db[key] = original;
                    }
                    if (feedFirst) {
                        await write;
                        assert.strictEqual(waited, true, name + ' must wait while the publication commits');
                    }
                    const reply = await pending;
                    assert.strictEqual(reply.status, 200, reply.text);
                    assert.deepStrictEqual(reply.json().items.map(x => x.id), feedFirst ? [row] : []);
                    assert.strictEqual(Number(await db.value('SELECT count(*) FROM video_feed_publications WHERE source_id = $1', [row])), feedFirst ? 1 : 0);
                    const updated = await feed();
                    assert.deepStrictEqual(updated.json().items, []);
                    assert.deepStrictEqual(updated.json().withdrawn.map(x => x.id), feedFirst ? [row] : []);
                }
            });
        }
    }

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
