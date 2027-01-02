'use strict';
/**
 * An old recording, clip or upload (> a year) shows its day as plain server-time text: a reader in another
 * timezone sees the server's day, not theirs. The day must ride in a <time datetime data-ov-time="date"> so
 * openvibe-shared's theme loader rewrites it in the reader's own zone (its no-script fallback stays the
 * server-rendered day). The upload page must also render the whatItIs line it computes (kind, uploaded day,
 * length, views under the title) instead of dropping it. A recent item keeps its relative words untouched.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

function videoClient(t) {
    return (p, o = {}) => new Promise((resolve, reject) => {
        const headers = { Host: 'openvibe.video', ...(o.headers || {}) };
        if (o.as) headers.cookie = t.signIn(o.as);
        const u = new URL(t.base + p);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: o.method || 'GET', headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: res.statusCode, text }); });
        });
        req.on('error', reject);
        req.end();
    });
}

const DAY = 86400000;
const oldIso = new Date(Date.now() - 800 * DAY).toISOString();
const oldStream = oldIso.slice(0, 19).replace('T', ' ');
const oldStreamIso = `${oldStream.replace(' ', 'T')}.000Z`;   // Live's stream time carries no milliseconds
const recentIso = new Date(Date.now() - 10 * DAY).toISOString();

function startLive() {
    const base = {
        title: 'An old recording', description: 'A stream', duration_seconds: 754, thumbnail_url: null,
        file_url: 'https://openvibe.media/v/501', playback_url: 'https://openvibe.media/v/501', visibility: 'public',
        username: 'streamer', display_name: 'Streamer', view_count: 12, is_recording: false,
        ai_overview: '', stream_category: 'Gaming', stream_id: 9001, ai_transcript_json: null,
    };
    const oldRecording = { ...base, id: 501, created_at: oldIso, stream_started_at: oldStream, stream_ended_at: oldStream };
    const recentRecording = { ...base, id: 503, title: 'A recent recording', created_at: recentIso, stream_started_at: recentIso.slice(0, 19).replace('T', ' '), stream_ended_at: recentIso };
    const clip = {
        id: 601, vod_id: 501, title: 'A clip of it', start_time: 65, end_time: 95, duration_seconds: 30,
        file_url: 'https://openvibe.media/c/601', playback_url: 'https://openvibe.media/c/601', visibility: 'public',
        auto_generated: false, username: 'clipper', display_name: 'Clipper', created_at: oldIso,
        source_streamer_username: 'streamer', source_streamer_display_name: 'Streamer', ai_overview: '', view_count: 3,
    };
    const server = http.createServer((req, res) => {
        const p = new URL(req.url, 'http://x').pathname;
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        const vod = /^\/api\/vods\/(\d+)$/.exec(p);
        if (vod) {
            if (vod[1] === '501') return json(200, { vod: oldRecording, clips: [] });
            if (vod[1] === '503') return json(200, { vod: recentRecording, clips: [] });
            return json(404, { error: 'not found' });
        }
        if (/^\/api\/clips\/(\d+)$/.test(p)) return json(200, { clip });
        if (/^\/api\/vods\/\d+\/memories$/.test(p)) return json(200, { memories: [] });
        if (/^\/api\/comments\/(vod|clip)\/\d+$/.test(p)) return json(200, { comments: [], total: 0, thread: { id: 'thr', url: 'https://openvibe.community/t/x' } });
        if (/^\/api\/chat\/\d+\/replay$/.test(p)) return json(200, { messages: [] });
        if (p === '/api/streams') return json(200, { streams: [] });
        if (p === '/api/content/feed') return json(200, { items: [], next: null });
        if (p === '/api/vods' || p === '/api/clips') return json(200, { vods: [], clips: [], total: 0, hasMore: false });
        if (p === '/api/v1/search') return json(200, { results: [] });
        return json(404, { error: 'not found' });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

(async () => {
    const live = await startLive();
    const t = await boot({ env: {
        MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url,
        MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url, MEDIAHUB_SEARCH_URL: live.url, MEDIAHUB_VIDEO_SEARCH: 'off',
    } });
    const get = videoClient(t);
    try {
        await check('an old recording shows its day in the reader\'s zone, not the server\'s', async () => {
            const r = await get('/v/501');
            assert.strictEqual(r.status, 200);
            const facts = /<div class="ovv-about-facts">([\s\S]*?)<\/div>/.exec(r.text)[1];
            assert.ok(facts.includes(`<time datetime="${oldStreamIso}" data-ov-time="date">`), 'old day carries the reader-zone time: ' + facts);
        });

        await check('an old clip shows its day in the reader\'s zone, not the server\'s', async () => {
            const r = await get('/c/601');
            assert.strictEqual(r.status, 200);
            const facts = /<div class="ovv-about-facts">([\s\S]*?)<\/div>/.exec(r.text)[1];
            assert.ok(facts.includes(`<time datetime="${oldIso}" data-ov-time="date">`), 'old clip day carries the reader-zone time: ' + facts);
        });

        await check('an old upload renders the what-it-is line under its title, with its day in the reader\'s zone', async () => {
            const s = t.ctx.s;
            const id = 'vup_01J0000000000000000000000C';
            t.media.vods.set(951, { id: 951, title: 'An old upload', visibility: 'public', bytes: 1000, types: ['video/mp4'], status: 'ready' });
            await s.db.exec(`INSERT INTO video_uploads (id, owner, owner_username, title, description, visibility, media_vod_id, content_type, size_bytes, part_size, parts_expected, parts_received, status, state, created_at, updated_at, ready_at, duration_seconds, views)
                             VALUES ($1, 'user:nobody', 'kim', 'An old upload', '', 'public', 951, 'video/mp4', 1000, 1000, 1, 1, 'ready', 'active', $2, $2, $2, 125, 7)`, [id, oldIso]);
            const r = await get(`/u/${id}`);
            assert.strictEqual(r.status, 200);
            const what = /<p class="ovv-what">([\s\S]*?)<\/p>/.exec(r.text);
            assert.ok(what, 'the computed what-it-is line is rendered');
            assert.ok(what[1].includes('Upload') && what[1].includes('Uploaded on'), what[1]);
            assert.ok(what[1].includes(`<time datetime="${oldIso}" data-ov-time="date">`), what[1]);
            const facts = /<div class="ovv-about-facts">([\s\S]*?)<\/div>/.exec(r.text)[1];
            assert.ok(facts.includes(`<time datetime="${oldIso}" data-ov-time="date">`), 'about facts old day also reader-zoned: ' + facts);
        });

        await check('a recent recording keeps its relative words, untouched', async () => {
            const r = await get('/v/503');
            assert.strictEqual(r.status, 200);
            const facts = /<div class="ovv-about-facts">([\s\S]*?)<\/div>/.exec(r.text)[1];
            assert.ok(facts.includes('1 week ago'), facts);
            assert.ok(!facts.includes('data-ov-time="date"'), facts);
        });
    } finally {
        await t.close();
        await live.close();
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
