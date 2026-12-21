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
            method: opts.method || 'GET', headers: { Host: 'openvibe.video', ...(opts.headers || {}) },
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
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
    const reset = async () => {
        await db.query('DELETE FROM video_uploads');
        await db.query('DELETE FROM video_feed_publications');
    };
    const insert = async (n, o = {}) => {
        const id = o.id || idOf(n);
        const at = o.at || `2026-12-${String(10 + n).padStart(2, '0')}T10:00:00.000Z`;
        await db.query(`INSERT INTO video_uploads (id, watch_id, owner, owner_username, title, description, visibility,
                media_vod_id, content_type, size_bytes, part_size, parts_expected, parts_received, status, state,
                created_at, updated_at, ready_at, published_at, thumbnail_url, views)
            VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, 'video/mp4', 10, 10, 1, 1, $8, $9, $10, $10, $10, $10, $11, $12)`, [
            id, o.watchId === undefined ? (n <= WATCH.length ? WATCH[n - 1] : null) : o.watchId,
            `user:${ownerOf(n)}`, o.ownerUsername || `maker${n}`, o.title || `Video ${n}`, o.description || '',
            o.visibility || 'public', o.status || 'ready', o.state || 'active', at,
            o.thumbnail === undefined ? `https://openvibe.media/t/vod-${n}.jpg` : o.thumbnail, o.views === undefined ? 0 : o.views,
        ]);
        return id;
    };
    const feed = async (query = '', headers = {}) => get(t.base, `/api/v1/feed/public${query}`, { headers });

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
        assert.strictEqual(r.headers['cache-control'], 'public, max-age=60');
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
        const weak = await feed('?limit=50', { 'If-None-Match': `W/${r.headers.etag}` });
        assert.strictEqual(weak.status, 304, 'weak validator matches too');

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

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
