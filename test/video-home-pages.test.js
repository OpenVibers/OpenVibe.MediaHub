'use strict';
/**
 * The video home shows every recording, clip and upload, newest first, a page at a time (the owner's shots, 12-12:
 * "broke filter" on Uploads, which showed "No videos here yet" because its entries said 'upload' and the filter
 * 'uploads'; "not all VODs and clips visible": ten of each and no more, short streams left out). A fake Live holds 30
 * recordings (one two seconds long) and 5 clips; the database 3 uploads.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const HOUR = 3600000;
const T0 = Date.parse('2026-12-12T12:00:00.000Z');
const at = (h) => new Date(T0 - h * HOUR).toISOString();
// Recordings every hour back from T0 (vod 1 the newest); clips at 2.5, 7.5 … hours; uploads at 0.5, 12.5, 40.5 hours.
const VODS = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, title: `Recording ${i + 1}`, created_at: at(i), duration_seconds: i === 4 ? 2 : 600,
    thumbnail_url: null, username: 'streamer', display_name: 'Streamer', view_count: i, visibility: 'public' }));
const CLIPS = Array.from({ length: 5 }, (_, i) => ({ id: 100 + i, title: `Clip ${i}`, created_at: at(2.5 + i * 5), duration_seconds: 20,
    thumbnail_url: null, username: 'clipper', streamer_username: 'streamer', streamer_display_name: 'Streamer', view_count: 1, visibility: 'public' }));
const UPLOADS = [[1, 0.5], [2, 12.5], [3, 40.5]];

function startLive() {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
            const page = (rows) => { const o = Number(u.searchParams.get('offset')) || 0; const l = Number(u.searchParams.get('limit')) || 20; return rows.slice(o, o + l); };
            if (u.pathname === '/api/vods' && !u.searchParams.get('username')) return json(200, { vods: page(VODS), total: VODS.length });
            if (u.pathname === '/api/clips' && !u.searchParams.get('username')) return json(200, { clips: page(CLIPS), total: CLIPS.length });
            if (u.pathname === '/api/content/feed') return json(200, { items: [], next: null });
            return json(404, { error: 'not found' });
        });
        server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, server }));
    });
}

function request(base, path) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Host: 'openvibe.video' } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}
/** The feed's cards, in order, as kind:id. */
function cardsOf(text) {
    const feed = text.slice(text.indexOf('id="feed-grid"'), text.indexOf('</section>', text.indexOf('id="feed-grid"')));
    return [...feed.matchAll(/<article class="ovv-card"[\s\S]*?<a class="ovv-card-media" href="([^"]+)"/g)].map((m) => {
        const h = m[1].replace(/&amp;/g, '&');
        const v = /^\/v\/(\d+)$/.exec(h); if (v) return `vod:${v[1]}`;
        const c = /^\/c\/(\d+)$/.exec(h); if (c) return `clip:${c[1]}`;
        const up = /vup_0+1M9A0+(\d)|watch\?v=up(\d)/.exec(h); if (up) return `upload:${up[1] || up[2]}`;
        return h;
    });
}
const nextOf = (text) => { const m = /<a class="ovv-btn" data-ovk-next="#feed-grid" href="([^"]+)"/.exec(text); return m ? m[1].replace(/&amp;/g, '&') : null; };

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_VIDEO_SEARCH: 'off' } });
    const s = t.ctx.s;
    for (const [n, h] of UPLOADS) {
        const id = `vup_01M9A${'0'.repeat(20)}${4 - n}`;   // ids are time-ordered (ULIDs): the newest is the largest
        await s.db.exec(`INSERT INTO video_uploads (id, watch_id, owner, owner_username, title, description, visibility, media_vod_id, content_type, size_bytes, part_size, parts_expected, parts_received, status, state, created_at, updated_at, ready_at, duration_seconds)
                         VALUES ($1, $2, 'usr_kim', 'kim', $3, '', 'public', $4, 'video/mp4', 1000, 1000, 1, 1, 'ready', 'active', $5, $5, $5, 30)`,
        [id, `up${n}`, `Upload ${n}`, 9000 + n, at(h)]);
    }
    // Everything, newest first: what the pages together must show, each once.
    const expected = [
        ...VODS.map((v) => ({ k: `vod:${v.id}`, t: v.created_at })),
        ...CLIPS.map((c) => ({ k: `clip:${c.id}`, t: c.created_at })),
        ...UPLOADS.map(([n, h]) => ({ k: `upload:${n}`, t: at(h) })),
    ].sort((a, b) => b.t.localeCompare(a.t)).map((x) => x.k);

    await check('All: every recording, clip and upload, newest first, over pages, each once, short streams too', async () => {
        const first = await request(t.base, '/');
        assert.strictEqual(first.status, 200, first.text.slice(0, 300));
        const one = cardsOf(first.text);
        assert.strictEqual(one.length, 24, 'a page of 24');
        assert.deepStrictEqual(one, expected.slice(0, 24), 'newest first across the three');
        const next = nextOf(first.text);
        assert.ok(next && /^\/\?o=\d+\.\d+\.\d+$/.test(next), `the next page link: ${next}`);
        const second = await request(t.base, next);
        const two = cardsOf(second.text);
        assert.deepStrictEqual([...one, ...two], expected, `the second page brings the rest, in order, nothing twice: got ${two.join(' ')} after ${next}; wanted ${expected.slice(24).join(' ')}`);
        assert.strictEqual(nextOf(second.text), null, 'and is the last');
        assert.ok(one.includes('vod:5'), 'a two-second stream is on the home too');
    });

    await check('Uploads: the uploads (the filter showed nothing)', async () => {
        const r = await request(t.base, '/?feed=uploads');
        assert.deepStrictEqual(cardsOf(r.text), ['upload:1', 'upload:2', 'upload:3']);
        assert.ok(!r.text.includes('No videos here yet'));
        assert.ok(r.text.includes('aria-current="page">Uploads</a>'));
    });

    await check('Streams and Clips: one kind each, paged the same way', async () => {
        const streams = await request(t.base, '/?feed=streams');
        assert.deepStrictEqual(cardsOf(streams.text), VODS.slice(0, 24).map((v) => `vod:${v.id}`));
        assert.strictEqual(nextOf(streams.text), '/?feed=streams&o=24.0.0');
        const rest = await request(t.base, '/?feed=streams&o=24.0.0');
        assert.deepStrictEqual(cardsOf(rest.text), VODS.slice(24).map((v) => `vod:${v.id}`));
        const clips = await request(t.base, '/?feed=clips');
        assert.deepStrictEqual(cardsOf(clips.text), CLIPS.map((c) => `clip:${c.id}`));
        assert.strictEqual(nextOf(clips.text), null);
    });

    await done(t);
    live.server.close();
})().catch((e) => { console.error(e); process.exit(1); });
