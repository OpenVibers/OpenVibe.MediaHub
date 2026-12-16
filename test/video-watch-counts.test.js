'use strict';
/**
 * OpenVibe.Video watch page counts (Task 22, views plan step 5): the count under the player is Media's public views
 * (Live's read carries counts.views; view_count is only the fallback), and the owner sees "· N watched" from Media's
 * real numbers read with their own Network token (?real=1). Another person's page never asks for real numbers.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const usernameOf = (auth) => {
    const tok = String(auth || '').replace(/^Bearer /, '');
    try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8')).username || null; } catch { return null; }
};

function startLive() {
    const vods = {
        101: { id: 101, title: 'Kim stream', description: 'First', duration_seconds: 45, created_at: '2026-10-12T10:00:00.000Z', playback_url: 'https://openvibe.media/v/101', visibility: 'public', username: 'kim', display_name: 'Kim', view_count: 100, counts: { views: 55, peak_concurrent: null } },
    };
    const clips = {
        201: { id: 201, vod_id: 101, title: 'Kim clip', start_time: 5, end_time: 15, duration_seconds: 10, playback_url: 'https://openvibe.media/c/201', visibility: 'public', username: 'kim', display_name: 'Kim', view_count: 49, counts: { views: 9, peak_concurrent: null } },
    };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, body) => { const t = JSON.stringify(body); res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(t); };
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const m = /^\/api\/(vods|clips)\/(\d+)$/.exec(url.pathname);
            if (m && req.method === 'GET') {
                const item = (m[1] === 'vods' ? vods : clips)[m[2]];
                if (!item) return json(404, { error: 'not found' });
                return json(200, m[1] === 'vods' ? { vod: item, clips: [] } : { clip: item });
            }
            if (url.pathname === '/api/vods') return json(200, { vods: Object.values(vods), hasMore: false });
            if (url.pathname === '/api/clips') return json(200, { clips: Object.values(clips) });
            return json(404, { error: 'not found' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

function startViewsMedia() {
    const requests = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, body) => { const t = JSON.stringify(body); res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(t); };
        if (url.pathname !== '/api/v1/views/counts') return json(404, { error: 'not found' });
        const who = usernameOf(req.headers.authorization);
        const real = url.searchParams.get('real') === '1';
        const kind = url.searchParams.get('kind'); const id = String(url.searchParams.get('id') || '');
        requests.push({ who, real, service: url.searchParams.get('service'), kind, id, auth: String(req.headers.authorization || '') });
        if (!real) return json(200, { ref: { service: 'media', kind, id }, counts: { views: 0, peak_concurrent: null } });
        if (who !== 'kim') return json(403, { code: 'views.real', detail: 'Only the creator' });
        const watched = id === '101' ? 7 : 3;
        return json(200, { ref: { service: 'media', kind, id }, counts: { views: id === '101' ? 55 : 9, peak_concurrent: null, real: { people: 12, watched, engaged: 4, completed: 2, watch_seconds: 60, by_site: [] } } });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => server.close(r)) })));
}

function vreq(base, path, { cookie } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const headers = { Host: 'openvibe.video' };
        if (cookie) headers.cookie = cookie;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject); req.end();
    });
}

(async () => {
    const live = await startLive();
    const viewsMedia = await startViewsMedia();
    const t = await boot({ env: { MEDIAHUB_MEDIA_URL: viewsMedia.url, MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const kimCookie = t.signIn(kim);
    const samCookie = t.signIn(sam);

    await check('the player shows Media public views and the owner also sees · N watched', async () => {
        const owner = await vreq(t.base, '/v/101', { cookie: kimCookie });
        assert.strictEqual(owner.status, 200);
        assert.ok(owner.text.includes('55 views'), 'public views come from Media counts.views');
        assert.ok(!owner.text.includes('100 views'), 'the old view_count is only a fallback');
        assert.ok(owner.text.includes('7 watched'), 'the owner sees · 7 watched');
        assert.ok(viewsMedia.requests.some((r) => r.real && r.who === 'kim' && r.service === 'media' && r.kind === 'vod' && r.id === '101' && /^Bearer /.test(r.auth)), 'real=1 was asked with the person\'s own token');

        const before = viewsMedia.requests.length;
        const stranger = await vreq(t.base, '/v/101', { cookie: samCookie });
        const anon = await vreq(t.base, '/v/101');
        for (const page of [stranger, anon]) {
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('55 views'));
            assert.ok(!page.text.includes('7 watched'), 'only the owner sees watched');
        }
        assert.strictEqual(viewsMedia.requests.length, before, 'other people\'s pages never ask for real numbers');

        const clip = await vreq(t.base, '/c/201', { cookie: kimCookie });
        assert.strictEqual(clip.status, 200);
        assert.ok(clip.text.includes('9 views') && clip.text.includes('3 watched'), 'the clip page has its public views and the owner\'s watched');
    });

    await done();
    await live.close(); await viewsMedia.close(); await t.close();
})().catch(async (err) => { console.error(err); process.exit(1); });
