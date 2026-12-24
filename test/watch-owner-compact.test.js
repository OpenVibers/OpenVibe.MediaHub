'use strict';
/**
 * 12-20 (the owner's phone screenshot of openvibe.video/watch for his recording "EYE TOKEY 40"):
 * the owner controls — the Public visibility chip, Edit and Delete — ride on the title row, right of the
 * kind and title, as three plain 44 px buttons with no panel background or border around them; a long title
 * wraps them under it, right-aligned, inside the same title row. On a phone Edit and Delete stay compact 44 px
 * icon buttons and "Your recording" leaves the screen (it stays for screen readers); a staff bar keeps whose
 * it is on screen. Only the owner (or staff, labelled) sees the controls at all.
 *
 * The channel row's Workshop badge and equipped hat ride inline after the name on one line (CSS; measured in real
 * Chrome for recordings, clips and uploads across roles, widths and themes by test/watch-owner-title-row-chrome.test.js).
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

    await check('the owner controls are on the title row, right of the title, as three plain 44 px buttons', async () => {
        const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
        // The title row wraps a long title's controls under it, aligned right.
        const titleRule = /\.ovv-watch \.ovv-title-line \{ display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 8px 12px; min-width: 0; margin-bottom: 14px; \}/.exec(css);
        assert.ok(titleRule, 'the title row is a wrapping flex row');
        assert.ok(/\.ovv-watch \.ovv-title-main \{ display: flex; align-items: baseline; gap: 9px; flex: 1 1 auto; min-width: 0; \}/.test(css), 'the kind and title stay one block');
        // No panel behind the controls; three plain controls at 44 px.
        const barRule = /\.ovv-watch \.ovv-ownerbar \{ ([^}]+) \}/.exec(css);
        assert.ok(barRule, 'the owner controls rule exists');
        const bar = barRule[1];
        for (const part of ['flex-wrap: wrap;', 'justify-content: flex-end;', 'margin: 0 0 0 auto;', 'padding: 0;', 'border: 0;', 'border-radius: 0;', 'background: none;']) {
            assert.ok(bar.includes(part), `owner controls: ${part}`);
        }
        assert.ok(!/\.ovv-watch \.ovv-ownerbar \{[^}]*background: color-mix/.test(css), 'no panel background behind the owner controls');
        assert.ok(/\.ovv-watch \.ovv-ownerbar \.ovv-vis-badge \{ box-sizing: border-box; min-height: 44px; padding: 0 14px; font-size: \.82rem; white-space: nowrap; \}/.test(css), 'the visibility chip is a 44 px control');
        assert.ok(/\.ovv-watch \.ovv-ownerbar-tools > \.ovv-btn, \.ovv-watch \.ovv-ownerbar-tools > details > summary\.ovv-btn \{[^}]*min-width: 44px; min-height: 44px;/.test(css), 'Edit and Delete are 44 px controls');
        assert.ok(/\.ovv-watch \.ovv-ownerbar-who:not\(\.is-staff\) \{ position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset\(50%\); white-space: nowrap; \}/.test(css), 'Your recording is screen-reader-only; a staff control stays visible');
        assert.ok(/\.ovv-watch \.ovv-ownerbar-who\.is-staff \{ display: inline-flex; align-items: center; gap: 6px;/.test(css), 'a staff bar keeps whose it is on screen');
        assert.ok(/@media \(max-width: 600px\) \{\n  \.ovv-watch \.ovv-ownerbar \{ position: relative; width: fit-content; max-width: 100%; margin: 0 0 0 auto; padding: 0; gap: 6px; \}/.test(css), 'the phone owner controls stay compact at the title row\'s end');
        assert.ok(css.includes('.ovv-watch .ovv-ownerbar-tools > .ovv-btn, .ovv-watch .ovv-ownerbar-tools > details > summary.ovv-btn { width: 44px; min-width: 44px; min-height: 44px; padding: 0; gap: 0; font-size: 0; }'), 'Edit and Delete are 44 px icon buttons with their words kept for screen readers');
        // The channel row: the Workshop badge and equipped hat (inserted before the name by openvibe-shared items.js)
        // ride inline after the name on one line, each in its own grid cell so both stay visible; the follower count
        // drops below; the name truncates instead of overflowing.
        assert.ok(/\.ovv-watch \.ovv-byline-text \{ display: grid; grid-template-columns: minmax\(0, 1fr\) max-content max-content; align-items: center; justify-content: start; column-gap: 0; row-gap: 2px; flex: 0 1 auto; min-width: 0; \}/.test(css), 'the byline text is a three-track grid so the badge and hat share the name line without overlapping');
        assert.ok(/\.ovv-watch \.ovv-byline-text > \.ovv-channel-name \{ grid-column: 1; grid-row: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/.test(css), 'the name sits first and truncates');
        assert.ok(/\.ovv-watch \.ovv-byline-text > \.ov-badge \{ grid-column: 2; grid-row: 1; margin: 0 0 0 4px; \}/.test(css), 'the Workshop badge sits inline after the name in its own cell');
        assert.ok(/\.ovv-watch \.ovv-byline-text > \.ov-hat \{ grid-column: 3; grid-row: 1; margin: 0 0 0 4px; \}/.test(css), 'the equipped hat sits inline after the badge in its own cell');
        assert.ok(/\.ovv-watch \.ovv-byline-text > \.ovv-meta \{ grid-column: 1 \/ -1; grid-row: 2; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/.test(css), 'the follower line drops under the name');
        const mine = await vreq(t.base, '/v/101', { cookie: kimCookie });
        assert.strictEqual(mine.status, 200);
        assert.ok(/<div class="ovv-title-line"><div class="ovv-title-main"><span class="ovv-kind">Stream recording<\/span><h1 class="ovv-title">Kim stream<\/h1><\/div><div class="ovv-ownerbar" role="group" aria-label="Your recording">/.test(mine.text), 'the owner controls are inside the title row');
        assert.ok(/<div class="ovv-ownerbar"[^>]*aria-label="Your recording"[\s\S]*?<details class="ovv-pop ovv-vis-menu" data-ovv-menu><summary class="ovv-vis-link" title="Change who can see it"[^>]*><span class="ovv-vis-badge ovv-vis-badge--public"/.test(mine.text), 'the Public chip is a control (its own menu, Ask 37)');
        assert.ok(/class="ovv-ownerbar"[^>]*aria-label="Your recording"[\s\S]*?ovv-vis-badge--public[\s\S]*?class="ovv-btn ovv-btn--edit"[^>]*title="Edit this recording[\s\S]*?class="ovv-pop ovv-deleter"[\s\S]*?title="Delete this recording"/.test(mine.text), 'Public chip, Edit and Delete, in order');
        assert.ok((mine.text.match(/class="ovv-ownerbar(?:\s|")/g) || []).length === 1, 'one owner control group, not a second boxed row');
        const headStart = mine.text.indexOf('<div class="ovv-head">');
        const headRowStart = mine.text.indexOf('class="ovv-head-row"');
        const beforeHeadRow = mine.text.slice(headStart, headRowStart);
        assert.strictEqual((beforeHeadRow.match(/class="ovv-ownerbar"/g) || []).length, 1, 'the owner controls appear once, in the title row');
        assert.ok(beforeHeadRow.indexOf('class="ovv-title-line"') < beforeHeadRow.indexOf('class="ovv-ownerbar"'), 'no separate owner row below the title');
        assert.ok(mine.text.includes('Your recording'), 'the who words remain in the DOM for screen readers');
    });

    await check('someone else and a guest get no owner controls at all', async () => {
        for (const [label, cookie] of [['another person', samCookie], ['a guest', null]]) {
            const r = await vreq(t.base, '/v/101', { cookie });
            assert.strictEqual(r.status, 200, label);
            assert.ok(!r.text.includes('class="ovv-ownerbar"'), `no owner controls for ${label}`);
            assert.ok(!r.text.includes('ovv-btn--edit'), `no Edit for ${label}`);
            assert.ok(!r.text.includes('ovv-deleter'), `no Delete for ${label}`);
        }
    });

    await check('staff keep a labelled control, never "Your recording"', async () => {
        const ada = t.network.addUser('ada-staff', { role: 'admin' });
        const r = await vreq(t.base, '/v/101', { cookie: t.signIn(ada) });
        assert.ok(/class="ovv-ownerbar is-staff"/.test(r.text), 'the staff controls');
        assert.ok(r.text.includes('As staff'), 'labelled as staff');
        assert.ok(!/aria-label="Your recording"/.test(r.text), 'never called theirs');
    });

    await done();
    await live.close();
})().catch(async (e) => { console.error(e); process.exit(1); });
