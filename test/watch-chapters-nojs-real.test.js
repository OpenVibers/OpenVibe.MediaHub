'use strict';
/**
 * #763 review: a long chapter list on the real server-rendered watch pages — a recording, a clip and an upload, each
 * with 60 chapters, a 60-line transcript (and the recording a 60-message chat replay) — at 390x844 on a touch phone,
 * in the Paper and Vibe themes, with the page's own JavaScript off. Without video.js the companion is the server's
 * shape (every panel shown, no --tabs), where video.css capped each panel body at 22rem and a long chapter list ran
 * out of its box under the transcript. Here:
 *   - the 60th chapter lies inside the companion, above the transcript panel, and a tap on it lands on its link;
 *   - chat replay and transcript keep their bounded boxes (at most 26rem) and still scroll inside them;
 *   - nothing scrolls sideways.
 * "JavaScript off" is the page's scripts removed with only the network theme loader kept (so the theme is the
 * reader's Paper or Vibe), plus one run with scripting disabled in Chrome (the default theme). The real app.css and
 * video.css and the shared stylesheets the page links are served from this checkout. Runs in the hosted chrome lane
 * (.github/workflows/ci.yml) with OV_REQUIRE_BROWSER=1; skips without Chrome otherwise.
 *
 *   node test/watch-chapters-nojs-real.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') { console.error('watch-chapters-nojs-real: OV_REQUIRE_BROWSER=1 but no Chrome — failing instead of skipping'); process.exit(1); }
    console.log('watch-chapters-nojs-real: skipped (no Chrome)'); process.exit(0);
}
const { boot } = require('./helpers/boot');

const ROOT = path.join(__dirname, '..');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const N = 60;
const STEP = 60;   // a chapter, a transcript line and a chat message each minute of an hour
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const chapterRows = Array.from({ length: N }, (_, i) => ({ offset_seconds: i * STEP, description: `Chapter ${i + 1}: what happened in minute ${i + 1} of the stream` }));
const segments = Array.from({ length: N }, (_, i) => ({ start: i * STEP, end: i * STEP + 30, text: `Transcript line ${i + 1}, said in minute ${i + 1}` }));
const pad = (n) => String(n).padStart(2, '0');
const messages = Array.from({ length: N }, (_, i) => ({ id: i + 1, message_type: 'chat', username: `viewer${i}`, display_name: `Viewer ${i}`,
    message: `Chat message ${i + 1}`, timestamp: `2026-12-20T${pad(9 + Math.floor((30 + i) / 60))}:${pad((30 + i) % 60)}:10Z` }));

function vget(base, p) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + p);
        http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Host: 'openvibe.video' } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}

/** The page with its scripts removed (and the navbar and footer they style); every stylesheet it links (this app's and the shared ones) is served from
 *  this checkout. `theme` keeps the shared theme loader alone, with the reader's choice stored first (seasonal themes
 *  off, so December's Frost does not stand in for a reader's Vibe). */
function staticPage(raw, theme) {
    let out = raw.replace(/<script[\s\S]*?<\/script>/g, '');
    // The navbar's and footer's styles arrive with their scripts: without those their markup would be unstyled, so
    // it goes (as in watch-owner-title-row-chrome), and a sideways scroll is the watch page's own.
    out = out.replace(/<nav class="openvibe-navbar[\s\S]*?<\/nav>/g, '').replace(/<footer[\s\S]*?<\/footer>/g, '');
    out = out.replace(/<link rel="stylesheet" href="([^"]+)"/g, (m, href) => {
        const u = new URL(href, 'https://openvibe.video');
        const file = path.basename(u.pathname);
        if (u.pathname.startsWith('/css/')) return `<link rel="stylesheet" href="/css/${file}"`;
        return fs.existsSync(path.join(SHARED, file)) ? `<link rel="stylesheet" href="/shared/${file}"` : '<link rel="x-dropped" href="#"';
    });
    if (theme) {
        out = out.replace('</head>', `<script>try { localStorage.setItem('ov_theme', JSON.stringify({ id: '${theme}' })); localStorage.setItem('ov_display', JSON.stringify({ seasonal: 'off' })); } catch { /* storage */ }</script><script src="/shared/theme-loader.js"></script></head>`);
    }
    return out;
}

(async () => {
    const vod = {
        id: 101, title: 'An hour with sixty chapters', description: 'A recording', duration_seconds: N * STEP,
        created_at: '2026-12-20T10:30:00.000Z', thumbnail_url: null, playback_url: 'https://openvibe.media/v/101', file_url: 'https://openvibe.media/v/101',
        visibility: 'public', username: 'alex', display_name: 'Alex', follower_count: 3, stream_id: 2001,
        stream_started_at: '2026-12-20 09:30:00', stream_ended_at: '2026-12-20 10:30:00', view_count: 3, is_recording: false,
        ai_overview: '', ai_transcript_json: segments,
    };
    const clip = {
        id: 201, vod_id: 101, title: 'The whole hour as a clip', description: 'A clip', duration_seconds: N * STEP, start_time: 0, end_time: N * STEP,
        created_at: '2026-12-20T10:40:00.000Z', thumbnail_url: null, playback_url: 'https://openvibe.media/v/201', file_url: 'https://openvibe.media/v/201',
        visibility: 'public', username: 'alex', display_name: 'Alex', source_streamer_username: 'alex', source_streamer_display_name: 'Alex',
        follower_count: 3, view_count: 3, ai_overview: '', ai_transcript_json: segments,
    };
    const realFetch = globalThis.fetch;
    const fetchImpl = async (url, opts) => {
        const u = new URL(String(url));
        if (u.hostname !== 'live.test' && u.hostname !== 'chat.test') return realFetch(url, opts);
        const p = u.pathname;
        if (p === '/api/vods/101') return jsonResponse({ vod, clips: [] });
        if (p === '/api/clips/201') return jsonResponse({ clip });
        if (p === '/api/chat/2001/replay') return jsonResponse({ messages });
        if (p === '/api/chat/2001/events') return jsonResponse({ stream_id: 2001, events: [] });
        if (/^\/api\/vods\/\d+\/memories$/.test(p)) return jsonResponse({ memories: [] });
        if (p === '/api/vods' || p === '/api/clips') return jsonResponse({ vods: [], clips: [], total: 0, hasMore: false });
        return jsonResponse({ error: 'not found' }, 404);
    };
    const t = await boot({
        env: {
            MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: 'http://live.test', MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live',
            MEDIAHUB_CHAT_URL: 'http://chat.test', MEDIAHUB_SEARCH_URL: 'http://live.test', MEDIAHUB_VIDEO_SEARCH: 'off',
        },
        fetchImpl,
    });
    const alex = t.network.addUser('alex');
    vod.creator_subject_id = alex.subject;
    clip.creator_subject_id = alex.subject;
    const db = t.ctx.s.db;
    const now = new Date().toISOString();
    await db.query('INSERT INTO video_chapters (vod_id, chapters, updated_by, updated_at) VALUES ($1, $2, $3, $4)', [101, JSON.stringify(chapterRows), alex.subject, now]);

    const started = await t.ctx.videoUploads.start({ requester: `user:${alex.subject}`, username: 'alex' },
        { title: 'An uploaded hour', description: 'An upload', visibility: 'public', size: 64, contentType: 'video/mp4', name: 'hour.mp4' });
    await t.ctx.videoUploads.part(started, 1, Buffer.alloc(64, 1));
    await t.ctx.videoUploads.complete(await t.ctx.videoUploads.byId(started.id));
    const upload = await h.eventually(async () => {
        const row = await t.ctx.videoUploads.byId(started.id);
        assert.ok(row && row.status === 'ready' && row.watch_id, 'the upload fixture is ready with a watch id');
        return row;
    });
    await db.query('UPDATE video_uploads SET duration_seconds = $1 WHERE id = $2', [N * STEP, upload.id]);
    await db.query('INSERT INTO video_upload_chapters (upload_id, chapters, updated_by, updated_at) VALUES ($1, $2, $3, $4)', [upload.id, JSON.stringify(chapterRows), alex.subject, now]);
    await db.query(`INSERT INTO video_upload_ai (upload_id, status, segments, language, updated_at) VALUES ($1, 'done', $2, 'en', $3)
        ON CONFLICT (upload_id) DO UPDATE SET status = 'done', segments = EXCLUDED.segments, language = 'en'`, [upload.id, JSON.stringify(segments), now]);

    const kinds = { recording: '/v/101', clip: '/c/201', upload: `/watch?v=${upload.watch_id}` };
    const raw = {};
    for (const [kind, p] of Object.entries(kinds)) {
        const r = await vget(t.base, p);
        assert.strictEqual(r.status, 200, `the ${kind} page renders (${r.text.slice(0, 160)})`);
        assert.strictEqual((r.text.match(/data-ovv-chapter="/g) || []).length, N, `the ${kind} page lists all ${N} chapters`);
        assert.ok(r.text.includes('data-ovv-tp="transcript"'), `the ${kind} page has its transcript panel`);
        if (kind === 'recording') assert.ok(r.text.includes('data-ovv-tp="chat"'), 'the recording has its chat replay');
        raw[kind] = r.text;
    }
    await t.close();

    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        const m = /^\/page\/(recording|clip|upload)$/.exec(u.pathname);
        if (m) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            return res.end(staticPage(raw[m[1]], u.searchParams.get('theme')));
        }
        const file = u.pathname.startsWith('/css/') ? path.join(ROOT, 'public/css', path.basename(u.pathname))
            : u.pathname.startsWith('/shared/') ? path.join(SHARED, path.basename(u.pathname)) : null;
        if (file && fs.existsSync(file)) {
            res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : 'application/javascript', 'cache-control': 'no-store' });
            return res.end(fs.readFileSync(file));
        }
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chapters-nojs-'));
    const browser = await h.launch({ tmpDir });
    const cases = [];
    try {
        // Paper and Vibe with the page's scripts gone; then Chrome's scripting off altogether (the default theme).
        for (const [theme, js] of [['paper', true], ['vibe', true], [null, false]]) {
            const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844, js, block: ['https://*', 'http://openvibe.*'] });
            for (const kind of Object.keys(kinds)) {
                const label = `${kind} ${theme || 'scripting off'}`;
                await p.goto(`${base}/page/${kind}${theme ? `?theme=${theme}` : ''}`, { maxMs: 10000 });
                const got = await h.eventually(async () => {
                    const v = await p.evaluate(`(() => ({ theme: document.documentElement.getAttribute('data-theme'),
                        coarse: matchMedia('(pointer: coarse)').matches, sheets: document.styleSheets.length }))()`);
                    if (theme) assert.strictEqual(v.theme, theme, `${label}: the ${theme} theme is applied`);
                    return v;
                });
                assert.strictEqual(got.coarse, true, `${label}: a touch phone`);
                const info = await p.evaluate(`(() => {
                    const comp = document.querySelector('.ovv-companion');
                    const links = document.querySelectorAll('.ovv-chapter-list a');
                    const last = links[links.length - 1];
                    const cr = comp.getBoundingClientRect(), lr = last.getBoundingClientRect();
                    const box = (sel) => { const el = document.querySelector(sel); if (!el) return null;
                        return { h: el.clientHeight, scrolls: el.scrollHeight > el.clientHeight + 4, top: el.getBoundingClientRect().top }; };
                    return { tabs: comp.classList.contains('ovv-companion--tabs'), links: links.length,
                        inside: lr.bottom <= cr.bottom + 1 && lr.top >= cr.top - 1,
                        transcriptPanelTop: document.querySelector('[data-ovv-tp="transcript"]').getBoundingClientRect().top, lastBottom: lr.bottom,
                        chat: box('.ovv-chat-body'), transcript: box('.ovv-transcript-body'),
                        rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
                        compLeft: cr.left, compRight: cr.right, listRight: document.querySelector('.ovv-chapter-list').getBoundingClientRect().right,
                        scrollWidth: document.documentElement.scrollWidth, width: innerWidth };
                })()`);
                const facts = JSON.stringify(info);
                assert.strictEqual(info.tabs, false, `${label}: the companion is the server's shape (no video.js)`);
                assert.strictEqual(info.links, N, `${label}: ${N} chapter links`);
                assert.strictEqual(info.inside, true, `${label}: chapter ${N} lies inside the companion, not clipped (${facts})`);
                assert.ok(info.transcriptPanelTop >= info.lastBottom - 1, `${label}: the chapter list ends above the transcript panel (${facts})`);
                for (const key of kind === 'recording' ? ['chat', 'transcript'] : ['transcript']) {
                    assert.ok(info[key], `${label}: the ${key} body is there`);
                    assert.ok(info[key].h <= 26 * info.rem + 1, `${label}: the ${key} keeps its bounded box (${facts})`);
                    assert.strictEqual(info[key].scrolls, true, `${label}: the ${key} still scrolls inside its box`);
                }
                assert.strictEqual(info.width, 390, `${label}: the page fits the phone, not zoomed out (${facts})`);
                assert.ok(info.scrollWidth <= 390, `${label}: no sideways scroll (${facts})`);
                assert.ok(info.compLeft >= 0 && info.compRight <= 390 && info.listRight <= info.compRight + 1, `${label}: the companion and its chapter list fit 390 px (${facts})`);
                const hit = await p.evaluate(`(() => { const last = document.querySelectorAll('.ovv-chapter-list a')[${N - 1}];
                    last.scrollIntoView({ block: 'center' }); const r = last.getBoundingClientRect();
                    const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                    return !!(el && el.closest && el.closest('.ovv-chapter-list a') === last); })()`);
                assert.strictEqual(hit, true, `${label}: a tap on chapter ${N} lands on its link`);
                cases.push(label);
            }
            await p.close();
        }
        process.stdout.write(`watch-chapters-nojs-real: ${cases.length} cases (recording, clip, upload x Paper, Vibe, scripting off) at 390x844 touch — chapter ${N} inside the companion and tappable, chat and transcript still bounded: passed\n`);
    } finally {
        await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { process.stderr.write(`${(e && e.stack) || e}\n`); process.exit(1); });
