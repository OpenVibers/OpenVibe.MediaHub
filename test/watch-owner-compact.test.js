'use strict';
/**
 * V3 (owner phone notes, 12-20): on a phone the owner actions (Your recording · Public · Edit · Delete) are one
 * small compact control in the corner — the bar shrinks to its contents at the row's end, the "Your recording"
 * words leave the screen (kept for screen readers), and Edit/Delete are icon buttons that still announce their
 * names. On a wide screen nothing changes. Only the owner (or staff, labelled) sees the bar at all.
 *
 *   node test/watch-owner-compact.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');

function startLive() {
    const vod = { id: 101, title: 'Kim stream', description: 'First', duration_seconds: 45, created_at: '2026-10-12T10:00:00.000Z', playback_url: 'https://openvibe.media/v/101', file_url: 'https://openvibe.media/v/101', visibility: 'public', username: 'kim', display_name: 'Kim' };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        req.resume();
        req.on('end', () => {
            const m = /^\/api\/vods\/(\d+)$/.exec(url.pathname);
            if (m && req.method === 'GET') return Number(m[1]) === 101 ? json(200, { vod, clips: [] }) : json(404, { error: 'not found' });
            if (url.pathname === '/api/vods') return json(200, { vods: [vod], hasMore: false });
            if (url.pathname === '/api/clips') return json(200, { clips: [] });
            return json(404, { error: 'not found' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, vod, close: () => new Promise((r) => server.close(r)) })));
}

function vreq(base, p, { cookie } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + p);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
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

    await check('the phone owner bar is one compact control; the words stay in the DOM', async () => {
        const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
        const at = css.indexOf('@media (max-width: 600px) {\n  .ovv-watch .ovv-ownerbar { position: relative; width: fit-content;');
        assert.ok(at > 0, 'the compact phone rule exists');
        const block = css.slice(at, css.indexOf('\n}\n', at));
        assert.ok(block.includes('margin: 10px 0 12px auto'), 'tucked at the row end (the corner), sized to its contents');
        assert.ok(block.includes('.ovv-ownerbar-who:not(.is-staff) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%);'), 'Your recording is screen-reader-only on a phone');
        assert.ok(/\.ovv-ownerbar-who\.is-staff \{[^}]*font-size/.test(block) && !/\.ovv-ownerbar-who\.is-staff \{[^}]*position: absolute/.test(block), 'a staff bar keeps whose it is on screen');
        assert.ok(block.includes('min-height: 44px; padding: 0 13px; gap: 0; font-size: 0;'), 'Edit and Delete are icon buttons with 44 px targets');
        assert.ok(!/\.ovv-ownerbar-tools \{ flex: 1 1 100%/.test(block), 'the old full-width stretch is gone');
        const mine = await vreq(t.base, '/v/101', { cookie: kimCookie });
        assert.strictEqual(mine.status, 200);
        assert.ok(/class="ovv-ownerbar"[^>]*aria-label="Your recording"[\s\S]*?ovv-vis-badge--public[\s\S]*?class="ovv-btn ovv-btn--edit"[^>]*title="Edit this recording/.test(mine.text), 'who, visibility, Edit');
        assert.ok(/class="ovv-pop ovv-deleter"[\s\S]*?title="Delete this recording"/.test(mine.text), 'Delete keeps its title while icon-only');
        assert.ok(mine.text.includes('Your recording'), 'the who words remain in the DOM for screen readers');
    });

    await check('someone else and a guest get no owner bar at all', async () => {
        for (const [label, cookie] of [['another person', samCookie], ['a guest', null]]) {
            const r = await vreq(t.base, '/v/101', { cookie });
            assert.strictEqual(r.status, 200, label);
            assert.ok(!r.text.includes('class="ovv-ownerbar"'), `no owner bar for ${label}`);
            assert.ok(!r.text.includes('ovv-btn--edit'), `no Edit for ${label}`);
            assert.ok(!r.text.includes('ovv-deleter'), `no Delete for ${label}`);
        }
    });

    await check('staff keep a labelled bar, never "Your recording"', async () => {
        const ada = t.network.addUser('ada-staff', { role: 'admin' });
        const r = await vreq(t.base, '/v/101', { cookie: t.signIn(ada) });
        assert.ok(/class="ovv-ownerbar is-staff"/.test(r.text), 'the staff bar');
        assert.ok(r.text.includes('As staff'), 'labelled as staff');
        assert.ok(!/aria-label="Your recording"/.test(r.text), 'never called theirs');
    });

    await done();
    await live.close();
})().catch(async (e) => { console.error(e); process.exit(1); });
