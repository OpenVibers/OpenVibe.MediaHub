'use strict';
/**
 * V4 (plan-polish-1220): on your own recording/clip watch page (and your own channel page) there is no
 * Follow button — you cannot follow yourself. Anyone else (and a guest) still sees Follow. The byline's
 * @name and follower count sit on one line instead of breaking under the name.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

function startLive() {
    const vod = { id: 6025, stream_id: 2795, title: 'BIRD DRAMA', description: '', duration_seconds: 1899, part_duration_seconds: 678, created_at: '2026-10-26T20:54:07.000Z',
        stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
        playback_url: 'https://openvibe.media/v/6025', file_url: 'https://openvibe.media/v/6025', file_path: 'vod_6025.mp4',
        hls_url: 'https://openvibe.media/o/med_REC/master.m3u8', visibility: 'public', username: 'Maticus', display_name: 'Maticus', follower_count: 3,
        recording: { id: 'med_REC', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 0, parts: [{ vod_id: 6025, start_sec: 0, duration_sec: 678, gap_before_sec: 0, stream_offset_sec: 28 }] } };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        req.resume();
        req.on('end', () => {
            const v = /^\/api\/vods\/(\d+)$/.exec(url.pathname);
            if (v && req.method === 'GET') {
                if (Number(v[1]) !== 6025) return json(404, { error: 'not found' });
                if (url.searchParams.get('fresh') === '1') res.setHeader('x-ov-fresh-read', '1');
                return json(200, { vod, clips: [] });
            }
            if (url.pathname === '/api/vods') return json(200, { vods: [vod], hasMore: false });
            if (url.pathname === '/api/clips') return json(200, { clips: [] });
            if (url.pathname === '/api/chat/2795/replay') return json(200, { messages: [] });
            if (url.pathname === '/api/rundown/e/2795') return json(200, { episode: { chapters: [] } });
            if (url.pathname === '/api/chat/2795/events') return json(200, { events: [] });
            const d = /^\/api\/vods\/(\d+)\/download-url$/.exec(url.pathname);
            if (d) return json(200, { url: `https://openvibe.media/v/${d[1]}?download=1` });
            return json(404, { error: 'not found' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

function vreq(base, p, { cookie } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + p);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

(async () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
    assert.match(css, /\.ovv-byline-text \{[^}]*display: flex[^}]*align-items: baseline/, 'byline name and count share one baseline row');

    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    const maticus = t.network.addUser('Maticus');
    const sam = t.network.addUser('sam');
    const maticusCookie = t.signIn(maticus);
    const samCookie = t.signIn(sam);
    try {
        await check('own recording watch page: no Follow, byline intact', async () => {
            const page = await vreq(t.base, '/v/6025', { cookie: maticusCookie });
            assert.strictEqual(page.status, 200, page.text.slice(0, 300));
            assert.ok(page.text.includes('@Maticus'), 'byline names the channel');
            assert.ok(!page.text.includes('data-ovv-follow'), 'no Follow button on your own video');
        });
        await check('another viewer and a guest still see Follow', async () => {
            const sams = await vreq(t.base, '/v/6025', { cookie: samCookie });
            assert.strictEqual(sams.status, 200, sams.text.slice(0, 300));
            assert.ok(sams.text.includes('data-ovv-follow="Maticus"'), 'Follow for sam');
            const guest = await vreq(t.base, '/v/6025');
            assert.strictEqual(guest.status, 200, guest.text.slice(0, 300));
            assert.ok(guest.text.includes('data-ovv-follow="Maticus"'), 'Follow for a guest');
        });
        await check('own channel page: no Follow; another viewer sees it', async () => {
            const own = await vreq(t.base, '/@Maticus', { cookie: maticusCookie });
            assert.strictEqual(own.status, 200, own.text.slice(0, 300));
            assert.ok(!own.text.includes('data-ovv-follow="'), 'no Follow button on your own channel page (the hidden followers count span stays)');
            const sams = await vreq(t.base, '/@Maticus', { cookie: samCookie });
            assert.strictEqual(sams.status, 200, sams.text.slice(0, 300));
            assert.ok(sams.text.includes('data-ovv-follow="Maticus"'), 'Follow for sam on the channel page');
        });
    } finally {
        await t.close();
        await live.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
