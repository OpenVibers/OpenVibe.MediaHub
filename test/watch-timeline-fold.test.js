'use strict';
/**
 * V1+V2 (owner phone notes, 12-20): the extra scrubber panel under the player (seek bar + round buttons)
 * folds into one slim button row, collapsed by default, at a reduced height — and it scrolls away with
 * the page instead of sticking under the sticky player. The bar is a sibling after the player wrap (not
 * inside it), folded hides the button row and times but keeps the track laid out, and the toggle flips
 * aria-expanded with the fold.
 * One seek control (#743): the fold is served hidden as the timeline's data mount. Mounted, the timeline
 * replaces the Shared scrubber in the player's own bar and the emptied fold is removed; without that
 * enhancement the fold stays hidden, so there is never a second seek bar beside the player's.
 *
 *   node test/watch-timeline-fold.test.js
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
    live.vod.creator_subject_id = kim.subject;

    await check('the seek panel folds by default, sits after the sticky player, and scrolls away', async () => {
        const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
        assert.ok(css.includes('.ovv-timeline-fold.is-folded .ovtl-controls'), 'folded hides the round-button row');
        assert.ok(css.includes('.ovv-timeline-fold.is-folded .ovtl-trackwrap { padding-top: 10px; }'), 'folded is the slim height');
        assert.ok(css.includes('.ovv-timeline-toggle'), 'the fold button is styled');
        assert.doesNotMatch(css, /\.ovv-timeline-fold\s*\{[^}]*z-index/, 'the fold row never stacks over the player');
        assert.ok(css.includes('.ovv-timelinebar .ovtl-preview { z-index: 31; pointer-events: none; }'), 'only the non-interactive preview floats above the player');
        assert.ok(css.includes('scroll-margin-top: calc(var(--ovnav-real-h, 52px) + 56.25vw + 16px)'), 'focused fold controls park below the pinned player on tall phones');
        const page = await vreq(t.base, '/v/101', { cookie: t.signIn(kim) });
        assert.strictEqual(page.status, 200, page.text.slice(0, 200));
        assert.ok(page.text.includes('class="ovv-timeline-fold is-folded"'), 'the panel starts folded');
        assert.match(page.text, /<div class="ovv-timeline-fold is-folded" hidden><button[^>]*data-ovv-timeline-toggle/, 'the fold is served hidden');
        assert.match(page.text, /<div class="ovv-timelinebar" hidden data-ovv-timeline/, 'its timeline mount is served hidden');
        assert.ok(css.includes('.ovv-timeline-fold[hidden] { display: none; }'), 'hidden beats the fold\'s own display');
        assert.ok(/data-ovv-timeline-toggle[^>]*aria-expanded="false"/.test(page.text), 'the toggle starts collapsed');
        const wrapAt = page.text.indexOf('ovv-player-wrap');
        const foldAt = page.text.indexOf('ovv-timeline-fold');
        assert.ok(wrapAt > 0 && foldAt > wrapAt, 'the fold follows the player');
        assert.ok(!page.text.slice(wrapAt, foldAt).includes('data-ovv-timeline'), 'the seek bar is not inside the sticky player wrap (it scrolls away)');
        assert.ok(page.text.slice(foldAt).includes('data-ovv-timeline'), 'the seek bar still mounts in the fold');
        const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'video-timeline.js'), 'utf8');
        assert.ok(js.includes("btn.setAttribute('aria-expanded', String(!folded))"), 'the toggle flips aria-expanded with the fold');
        assert.ok(js.includes('if (fold && !fold.contains(barEl)) fold.remove();'), 'the emptied fold goes once the timeline is in the player');
    });

    await done();
    await live.close();
})().catch(async (e) => { console.error(e); process.exit(1); });
