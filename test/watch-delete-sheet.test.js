'use strict';
/**
 * V5 (owner phone notes, 12-20): the delete confirmation is a destructive sheet — red edge, red glow, red
 * title with its bin glyph — never a plain pop-up. The sheet's form still carries confirm=1, the route still
 * refuses a delete without it, and only the owner (or labelled staff) ever sees the sheet.
 *
 * Outcome table for the delete POST (one row per result):
 *   - owner, confirm=1        -> deleted on Live, redirect to the channel (?deleted=1)
 *   - owner, no confirm       -> 422, nothing deleted
 *   - another person / guest  -> refused, nothing deleted, no sheet in their page
 *
 *   node test/watch-delete-sheet.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');

const usernameOf = (auth) => {
    const tok = String(auth || '').replace(/^Bearer\s+/, '');
    try { return JSON.parse(Buffer.from(tok.split('.')[1] || '', 'base64url').toString('utf8')).username || null; } catch { return null; }
};
const subjectOf = (auth) => {
    const tok = String(auth || '').split(' ')[1] || '';
    try { return JSON.parse(Buffer.from(tok.split('.')[1] || '', 'base64url').toString('utf8')).subject_id || null; } catch { return null; }
};

function startLive() {
    const vod = { id: 101, title: 'Kim stream', description: 'First', duration_seconds: 45, created_at: '2026-10-12T10:00:00.000Z', playback_url: 'https://openvibe.media/v/101', file_url: 'https://openvibe.media/v/101', visibility: 'public', username: 'kim', display_name: 'Kim' };
    const calls = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const who = usernameOf(req.headers.authorization);
        const subjectId = subjectOf(req.headers.authorization);
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        req.resume();
        req.on('end', () => {
            if (req.method !== 'GET') calls.push(`${req.method} ${url.pathname}`);
            const m = /^\/api\/vods\/(\d+)$/.exec(url.pathname);
            if (m && Number(m[1]) === 101) {
                const owns = subjectId && vod.creator_subject_id ? subjectId === vod.creator_subject_id : (who && who === vod.username);
                if (req.method === 'GET') return json(200, { vod, clips: [] });
                if (!who) return json(401, { error: 'Authentication required' });
                if (!owns) return json(403, { error: 'Not authorized' });
                if (req.method === 'DELETE') { vod.__deleted = true; return json(200, { message: 'deleted' }); }
            }
            if (url.pathname === '/api/vods') return json(200, { vods: [vod], hasMore: false });
            if (url.pathname === '/api/clips') return json(200, { clips: [] });
            return json(404, { error: 'not found' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, vod, calls, close: () => new Promise((r) => server.close(r)) })));
}

function vreq(base, p, { cookie, method = 'GET', form } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + p);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        if (method !== 'GET') h['sec-fetch-site'] = 'same-origin';
        let data;
        if (form) { data = Buffer.from(new URLSearchParams(form).toString()); h['content-type'] = 'application/x-www-form-urlencoded'; h['content-length'] = data.length; }
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    live.vod.creator_subject_id = kim.subject;
    const kimCookie = t.signIn(kim);
    const samCookie = t.signIn(sam);

    await check('the delete sheet is destructive: red edge, red glow, red title with its glyph', async () => {
        const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
        assert.ok(/\.ovv-deleter \.ovv-pop-panel \{ border-color: color-mix\(in srgb, var\(--danger, #ef4444\) 60%, transparent\); box-shadow: 0 0 0 1px color-mix\(in srgb, var\(--danger, #ef4444\) 45%, transparent\), 0 0 28px color-mix\(in srgb, var\(--danger, #ef4444\) 35%, transparent\),/.test(css), 'the sheet wears the red glow');
        assert.ok(/\.ovv-deleter \.ovv-pop-title \{ display: flex; align-items: center; gap: 8px; color: var\(--danger-text/.test(css), 'the title is danger red');
        const mine = await vreq(t.base, '/v/101', { cookie: kimCookie });
        assert.strictEqual(mine.status, 200);
        assert.ok(/class="ovv-pop ovv-deleter"[\s\S]*?<p class="ovv-pop-title"><i\s+class="ovg-fill" data-ov-icon="trash" aria-hidden="true" data-ov-drawn="icon:trash"><svg [^>]*aria-hidden="true">(?:(?!<\/svg>)[\s\S])*<\/svg><\/i> Delete this recording\?<\/p>/.test(mine.text), 'the sheet asks, with its glyph');
        assert.ok(/<form method="post" action="\/v\/101\/delete"><input type="hidden" name="confirm" value="1">/.test(mine.text), 'the form still confirms itself');
    });

    await check('no confirm, no delete; someone else and a guest are refused', async () => {
        let r = await vreq(t.base, '/v/101/delete', { method: 'POST', cookie: kimCookie, form: {} });
        assert.strictEqual(r.status, 422, 'no confirmation');
        assert.ok(!live.vod.__deleted, 'still there');
        r = await vreq(t.base, '/v/101/delete', { method: 'POST', cookie: samCookie, form: { confirm: '1' } });
        assert.notStrictEqual(r.headers.location, '/@kim?deleted=1', 'another person is not redirected as if deleted');
        assert.ok(!live.vod.__deleted, 'still there after a stranger (Live refused them)');
        assert.strictEqual(live.calls.filter((c) => c === 'DELETE /api/vods/101').length, 1, 'the stranger reached Live once and was refused there');
        const guest = await vreq(t.base, '/v/101');
        assert.ok(!guest.text.includes('ovv-deleter'), 'a guest gets no sheet');
        const other = await vreq(t.base, '/v/101', { cookie: samCookie });
        assert.ok(!other.text.includes('ovv-deleter'), 'another person gets no sheet');
    });

    await check('the owner with confirm deletes, once, on Live', async () => {
        const before = live.calls.filter((c) => c === 'DELETE /api/vods/101').length;
        const r = await vreq(t.base, '/v/101/delete', { method: 'POST', cookie: kimCookie, form: { confirm: '1' } });
        assert.strictEqual(r.status, 303);
        assert.strictEqual(r.headers.location, '/@kim?deleted=1');
        assert.ok(live.vod.__deleted, 'deleted on Live');
        assert.strictEqual(live.calls.filter((c) => c === 'DELETE /api/vods/101').length, before + 1, 'exactly one new delete call');
    });

    await done();
    await live.close();
})().catch(async (e) => { console.error(e); process.exit(1); });
