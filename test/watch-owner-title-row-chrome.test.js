'use strict';
/**
 * 12-20 owner phone screenshot review, in real headless Chrome at 390 and 1280 px, dark and light themes, across
 * recordings, clips and uploads and four viewer roles (owner, staff, a signed-in member, a guest), with an equipped
 * crown/hat AND a Workshop badge on the channel name (as openvibe-shared items.js inserts both):
 *   - the owner controls (visibility chip, Edit, Delete) sit inside the title row, top within the title row's box;
 *   - no panel background or border behind them; each control is a 44 px target;
 *   - the equipped hat and the Workshop badge both stay visible and never overlap; the name+badge+hat share one line
 *     box, badged inline after the name;
 *   - the avatar, name+badges and Follow stay one row at 390 px (name truncates for a long handle), no sideways scroll;
 *   - a long title wraps the controls under it, right-aligned, still inside the title row (never a separate boxed row).
 *
 * Runs the real server-rendered watch pages and the real public/css/video.css in Chrome; skips (exit 0) when
 * Playwright or Chrome is unavailable, unless OV_REQUIRE_BROWSER=1 (the CI chrome lane sets it).
 *
 *   node test/watch-owner-title-row-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { boot } = require('./helpers/boot');

let playwright = null;
for (const name of ['playwright', 'playwright-core']) {
    try { playwright = require(name); break; } catch { /* try the next driver */ }
}
if (!playwright && process.env.PLAYWRIGHT_MODULE) {
    try { playwright = require(process.env.PLAYWRIGHT_MODULE); } catch { playwright = null; }
}
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !playwright || !fs.existsSync(CHROME)) {
    const why = process.env.OV_SKIP_BROWSER === '1' ? 'OV_SKIP_BROWSER=1' : !playwright ? 'no playwright/playwright-core driver' : `no Chrome at ${CHROME}`;
    if (process.env.OV_REQUIRE_BROWSER === '1') {
        process.stderr.write(`watch-owner-title-row-chrome: FAIL (not skipped): ${why}\n`);
        process.exit(1);
    }
    process.stdout.write(`watch-owner-title-row-chrome: skipped (${why})\n`);
    process.exit(0);
}

const root = path.join(__dirname, '..');
const SHORT_TITLE = 'EYE TOKEY 40';
const LONG_TITLE = 'This is a very long stream recording title that will not fit beside the owner controls on a phone screen at all';
const LONG_USER = 'alex_with_a_very_long_handle_xy';   // 32 chars: a valid Live username that must truncate on a phone
const BADGE_MEDIA = `med_${'0'.repeat(26)}`;
const BADGE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="#f59e0b"/></svg>';
const ROLES = ['owner', 'staff', 'member', 'guest'];
const KINDS = ['vod', 'clip', 'upload'];

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function vreq(base, p, { cookie, form } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + p);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        const body = form && new URLSearchParams(form).toString();
        if (form) Object.assign(h, { Origin: 'https://openvibe.video', 'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(body) });
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search,
            method: form ? 'POST' : 'GET', headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

const MIME = { '.css': 'text/css', '.js': 'application/javascript', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.json': 'application/json' };

/** The static renderer: the real server-rendered page and the real video.css, with only theme-loader, items.js
 *  and ov-glyphs.js run so a load takes milliseconds; navbar/footer markup (whose CSS the stripped page lacks) is
 *  removed so a sideways scroll would be the watch page's own. */
function renderStatic(raw, username) {
    let html = raw.replace(/<script[\s\S]*?<\/script>/g, '');
    html = html.replace(/<nav class="openvibe-navbar[\s\S]*?<\/nav>/g, '').replace(/<div id="navbar-mount"><\/div>/g, '').replace(/<footer[\s\S]*?<\/footer>/g, '');
    html = html.replace('</head>', `<link rel="stylesheet" href="/shared/items.css"><script src="/shared/theme-loader.js"></script><script src="/shared/items.js" defer></script><script src="/shared/ov-glyphs.js" defer></script><script src="/js/video.js" defer></script></head>`);
    return { html, username };
}

(async () => {
    const vods = new Map();
    const makeVod = (id, title, username) => {
        const vod = {
            id, title, description: 'A recording of the stream', duration_seconds: 95,
            created_at: '2026-12-20T10:00:00.000Z', thumbnail_url: null,
            playback_url: `https://openvibe.media/v/${id}`, file_url: `https://openvibe.media/v/${id}`,
            visibility: 'public', username, display_name: username, follower_count: 1234,
            stream_started_at: '2026-12-20 09:30:00', stream_ended_at: '2026-12-20 09:31:35',
            view_count: 3, is_recording: false, ai_overview: '', ai_transcript_json: null,
        };
        vods.set(id, vod);
        return vod;
    };
    makeVod(101, SHORT_TITLE, 'alex');

    const clip = {
        id: 201, title: LONG_TITLE, description: 'A clip of a stream', duration_seconds: 30,
        start_time: 0, end_time: 30, created_at: '2026-12-20T10:00:00.000Z', thumbnail_url: null,
        playback_url: 'https://openvibe.media/v/201', file_url: 'https://openvibe.media/v/201',
        visibility: 'public', username: 'alex', display_name: 'Alex',
        source_streamer_username: 'alex', source_streamer_display_name: 'Alex',
        follower_count: 1234, view_count: 3, ai_overview: '', ai_transcript_json: null,
    };

    const realFetch = globalThis.fetch;
    const fetchImpl = async (url, opts) => {
        const u = new URL(String(url));
        if (u.hostname === 'live.test' || u.hostname === 'chat.test') {
            const p = u.pathname;
            const m = /^\/api\/vods\/(\d+)$/.exec(p);
            if (m) {
                const vod = vods.get(Number(m[1]));
                return vod ? jsonResponse({ vod, clips: [] }) : jsonResponse({ error: 'not found' }, 404);
            }
            if (p === '/api/clips/201') return jsonResponse({ clip });
            if (p === '/api/clips/201/download-url') return jsonResponse({ error: 'not found' }, 404);
            if (/^\/api\/vods\/\d+\/memories$/.test(p)) return jsonResponse({ memories: [] });
            if (p === '/api/chat/2001/replay') return jsonResponse({ messages: [] });
            if (p === '/api/chat/2001/events') return jsonResponse({ stream_id: 2001, events: [] });
            if (p === '/api/vods' || p === '/api/clips') return jsonResponse({ vods: [], clips: [], total: 0, hasMore: false });
            return jsonResponse({ error: 'not found' }, 404);
        }
        return realFetch(url, opts);
    };
    const t = await boot({
        env: {
            MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: 'http://live.test',
            MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: 'http://chat.test',
            MEDIAHUB_SEARCH_URL: 'http://live.test', MEDIAHUB_VIDEO_SEARCH: 'off',
        },
        fetchImpl,
    });
    const alex = t.network.addUser('alex');
    const longUser = t.network.addUser(LONG_USER);
    const staff = t.network.addUser('ada_staff', { role: 'admin' });
    const member = t.network.addUser('sam_viewer');
    vods.get(101).creator_subject_id = alex.subject;
    clip.creator_subject_id = alex.subject;

    const uploadStarted = await t.ctx.videoUploads.start(
        { requester: `user:${longUser.subject}`, username: LONG_USER },
        { title: 'My upload', description: 'An upload for the channel row', visibility: 'public', size: 64, contentType: 'video/mp4', name: 'upload.mp4' },
    );
    await t.ctx.videoUploads.part(uploadStarted, 1, Buffer.alloc(64, 1));
    await t.ctx.videoUploads.complete(await t.ctx.videoUploads.byId(uploadStarted.id));
    let upload = null;
    for (let i = 0; i < 100; i++) {
        upload = await t.ctx.videoUploads.byId(uploadStarted.id);
        if (upload.status === 'ready') break;
        await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(upload && upload.status === 'ready' && upload.watch_id, 'the upload fixture is ready and has a watch id');
    const uploadPath = `/watch?v=${upload.watch_id}`;

    // The processing Upload page (Media still working): it keeps its 15-second self-refresh so the status updates
    // by itself, and the owner/staff still get Edit and Delete (and now video.js, whose draft survives that refresh).
    const processingPages = new Map();
    {
        const db = t.ctx.s.db;
        await db.query("UPDATE video_uploads SET status = 'processing' WHERE id = $1", [upload.id]);
        try {
            for (const [role, user] of [['owner', longUser], ['staff', staff]]) {
                const r = await vreq(t.base, uploadPath, { cookie: t.signIn(user) });
                assert.strictEqual(r.status, 200, `server-rendered processing upload page for ${role}`);
                assert.strictEqual(String(r.headers.refresh || ''), '15', `processing ${role} page keeps the 15-second status refresh header`);
                assert.ok(/class="ovv-ownerbar[^"]*"[\s\S]*?data-ovv-open="manage"/.test(r.text), `processing ${role} page offers Edit`);
                processingPages.set(`upload-processing-${role}`, renderStatic(r.text, user.username));
            }
        } finally {
            await db.query("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [upload.id]);
        }
    }

    const subjects = {
        alex: alex.subject,
        [LONG_USER]: longUser.subject,
        ada_staff: staff.subject,
        sam_viewer: member.subject,
    };
    const pages = new Map();
    const paths = { vod: '/v/101', clip: '/c/201', upload: uploadPath };
    for (const kind of KINDS) {
        const ownerUser = kind === 'upload' ? longUser : alex;
        for (const role of ROLES) {
            const user = role === 'owner' ? ownerUser : role === 'staff' ? staff : role === 'member' ? member : null;
            const r = await vreq(t.base, paths[kind], { cookie: user ? t.signIn(user) : undefined });
            assert.strictEqual(r.status, 200, `server-rendered ${kind} page for ${role} (${r.text.slice(0, 120)})`);
            pages.set(`${kind}-${role}`, renderStatic(r.text, user && user.username));
        }
    }
    for (const [key, page] of processingPages) pages.set(key, page);

    let watchHtml = null;
    let mountedDraft = null;
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (mountedDraft && (u.pathname.startsWith('/u/' + upload.id) || u.pathname === '/watch')) {
            return mountedDraft(req, res, u);
        }
        const key = u.pathname.replace(/^\//, '').split('/')[0];
        if (u.pathname === '/watch' && watchHtml) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            return res.end(watchHtml);
        }
        if (pages.has(key)) {
            let html = pages.get(key).html;
            if (u.searchParams.has('hold')) {
                // Hold the 300 ms delayed-focus callback until the test fires it, even for a direct-link #manage load.
                html = html.replace('</head>', `<script>window.__ovPendingTimers=[];window.__ovRealSetTimeout=window.setTimeout;window.setTimeout=function(fn,ms){if(ms===300){window.__ovPendingTimers.push(fn);return 0;}return window.__ovRealSetTimeout.apply(this,arguments);};</script></head>`);
            }
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            return res.end(html);
        }
        let file = null;
        if (u.pathname.startsWith('/shared/')) file = path.join(root, 'node_modules/openvibe-shared', u.pathname.slice('/shared/'.length));
        else if (u.pathname.startsWith('/css/')) file = path.join(root, 'public', 'css', u.pathname.slice('/css/'.length));
        else if (u.pathname.startsWith('/js/')) file = path.join(root, 'public', 'js', u.pathname.slice('/js/'.length));
        if (file && file.startsWith(path.join(root, 'public')) || file && file.startsWith(path.join(root, 'node_modules/openvibe-shared'))) {
            if (fs.existsSync(file) && fs.statSync(file).isFile()) {
                res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
                return res.end(fs.readFileSync(file));
            }
        }
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    let browser;
    let cases = 0;
    let interactionCases = 0;
    let draftCases = 0;
    try {
        browser = await playwright.chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        for (const theme of ['dark', 'light']) {
            for (const width of [390, 1280]) {
                const ctx = await browser.newContext({
                    viewport: { width, height: width === 390 ? 844 : 900 },
                    colorScheme: theme,
                    hasTouch: width === 390,
                    isMobile: width === 390,
                });
                const page = await ctx.newPage();
                await page.addInitScript(({ subjects, theme, badgeMedia }) => {
                    try { localStorage.setItem('ov_theme', JSON.stringify({ id: theme === 'light' ? 'paper' : 'vibe' })); } catch { /* storage */ }
                    window.fetch = async (input) => {
                        const url = String(input && input.url || input);
                        const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
                        if (url.includes('/api/frame/people/subjects')) return json({ subjects });
                        if (url.includes('/api/frame/items/equipped')) return json({ equipped: Object.entries(subjects).map(([username, subject]) => ({ subject, slots: { 'live.hat:head': { definition_id: 'def_hat', token: 'crown' }, 'network.badge:image': { definition_id: 'def_badge', media_id: badgeMedia } } })) });
                        if (url.includes('/api/frame/items/definitions')) return json({ definitions: [{ id: 'def_hat', art: { emoji: '👑' }, attributes: {} }] });
                        return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
                    };
                }, { subjects, theme, badgeMedia: BADGE_MEDIA });
                const port = new URL(origin).port;
                await page.route(new RegExp(`^https?://(?!127\\.0\\.0\\.1:${port}/)`), (route) => {
                    const url = route.request().url();
                    if (url.startsWith('https://openvibe.media/o/')) return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: BADGE_SVG });
                    return route.fulfill({ status: 404, body: '' });
                });

                const load = async (key) => {
                    await page.goto(`${origin}/${key}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await page.waitForFunction((mode) => document.documentElement.getAttribute('data-theme-mode') === mode, theme, { timeout: 5000 });
                    await page.evaluate(() => window.OpenVibeItems && window.OpenVibeItems.decorate(document));
                    await page.waitForFunction(() => {
                        const byline = document.querySelector('.ovv-byline');
                        if (!byline) return false;
                        const hat = byline.querySelector('.ov-hat');
                        const badge = byline.querySelector('.ov-badge');
                        return Boolean(hat && badge && badge.complete && badge.naturalWidth > 0);
                    }, null, { timeout: 5000 });
                    await page.evaluate(async () => {
                        if (document.fonts && document.fonts.ready) await document.fonts.ready;
                        for (const a of document.getAnimations()) { try { a.finish(); } catch { /* a non-finishing animation */ } }
                    });
                    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
                };

                const measure = () => page.evaluate(() => {
                    const r = (el) => {
                        if (!el) return null;
                        const b = el.getBoundingClientRect();
                        const n = (v) => Math.round(v * 10) / 10;
                        return { top: n(b.top), bottom: n(b.bottom), left: n(b.left), right: n(b.right), width: n(b.width), height: n(b.height), cy: n((b.top + b.bottom) / 2) };
                    };
                    const cs = (el) => el ? getComputedStyle(el) : null;
                    const titleLine = document.querySelector('.ovv-title-line');
                    const title = document.querySelector('.ovv-title');
                    const owner = document.querySelector('.ovv-ownerbar');
                    const vis = owner && owner.querySelector('.ovv-vis-link');
                    const visBadge = vis && vis.querySelector('.ovv-vis-badge');
                    const edit = owner && owner.querySelector('.ovv-btn--edit');
                    const del = owner && owner.querySelector('.ovv-deleter > summary');
                    const who = owner && owner.querySelector('.ovv-ownerbar-who');
                    const byline = document.querySelector('.ovv-byline');
                    const bylineText = byline && byline.querySelector('.ovv-byline-text');
                    const hat = byline && byline.querySelector('.ov-hat');
                    const badge = byline && byline.querySelector('.ov-badge');
                    const name = byline && byline.querySelector('.ovv-channel-name');
                    const avatar = byline && byline.querySelector('.ovv-avatar');
                    const follow = byline && byline.querySelector('.ovv-follow');
                    const meta = bylineText && bylineText.querySelector('.ovv-meta');
                    const chain = [];
                    for (let el = owner; el && el !== document.body; el = el.parentElement) {
                        const s = getComputedStyle(el);
                        chain.push({
                            cls: typeof el.className === 'string' ? el.className : el.tagName,
                            bg: s.backgroundColor, bgImage: s.backgroundImage,
                            borders: [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth],
                            borderStyles: [s.borderTopStyle, s.borderRightStyle, s.borderBottomStyle, s.borderLeftStyle],
                            shadow: s.boxShadow, padding: s.padding, radius: s.borderRadius,
                        });
                    }
                    const scrollWidth = document.documentElement.scrollWidth;
                    const bodyScrollWidth = document.body.scrollWidth;
                    window.scrollTo(200, 0);
                    const scrollX = window.scrollX;
                    window.scrollTo(0, 0);
                    return {
                        theme: document.documentElement.getAttribute('data-theme-mode'),
                        viewport: innerWidth, scrollWidth, bodyScrollWidth, scrollX,
                        titleLine: r(titleLine), title: r(title), owner: r(owner), ownerIsStaff: Boolean(owner && owner.classList.contains('is-staff')),
                        ownerAria: owner ? owner.getAttribute('aria-label') : null,
                        vis: r(vis), visBadge: r(visBadge), edit: r(edit), del: r(del), who: r(who), whoText: who ? who.textContent.trim() : '',
                        ownerParentIsTitleLine: !!owner && owner.parentElement === titleLine,
                        ownerCount: document.querySelectorAll('.ovv-ownerbar').length,
                        ownerPanelAncestor: !!(owner && owner.closest('.ovv-panel, .ovv-owner')),
                        hasEdit: !!document.querySelector('.ovv-btn--edit'),
                        hasDelete: !!document.querySelector('.ovv-deleter'),
                        whoClip: who ? cs(who).clipPath : '',
                        hat: r(hat), badge: r(badge), hatText: hat ? hat.textContent : '', badgeLoaded: Boolean(badge && badge.complete && badge.naturalWidth > 0),
                        name: r(name), avatar: r(avatar), follow: r(follow), byline: r(byline), meta: r(meta),
                        nameScroll: name ? { sw: name.scrollWidth, cw: name.clientWidth, textOverflow: getComputedStyle(name).textOverflow, whiteSpace: getComputedStyle(name).whiteSpace } : null,
                        chain,
                    };
                });

                const assertNoPanelBehind = (m, label) => {
                    for (const el of m.chain) {
                        const bg = el.bg === 'transparent' || /rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/.test(el.bg) || /\/\s*0\)$/.test(el.bg);
                        assert.ok(bg, `${label}: no background behind the controls (${el.cls}: ${el.bg})`);
                        assert.strictEqual(el.bgImage, 'none', `${label}: no background image behind the controls (${el.cls})`);
                        assert.ok(el.borders.every((w) => parseFloat(w) === 0) && el.borderStyles.every((s) => s === 'none' || s === 'hidden'), `${label}: no border behind the controls (${el.cls}: ${el.borders.join('/')})`);
                        assert.strictEqual(el.shadow, 'none', `${label}: no shadow box behind the controls (${el.cls})`);
                    }
                    assert.strictEqual(m.ownerPanelAncestor, false, `${label}: controls are not inside a panel`);
                    const ownerChain = m.chain.find((c) => c.cls.includes('ovv-ownerbar'));
                    assert.ok(ownerChain && ownerChain.padding === '0px' && ownerChain.radius === '0px', `${label}: no ownerbar panel padding/rounding (${ownerChain && ownerChain.padding} / ${ownerChain && ownerChain.radius})`);
                };
                const assertControls = (m, label, role) => {
                    assert.ok(m.owner && m.titleLine, `${label}: owner controls and title row exist`);
                    assert.strictEqual(m.ownerParentIsTitleLine, true, `${label}: owner controls live inside the title row`);
                    assert.strictEqual(m.ownerCount, 1, `${label}: one owner control group`);
                    for (const [name, box] of [['visibility chip', m.vis], ['Edit', m.edit], ['Delete', m.del]]) {
                        assert.ok(box, `${label}: ${name} exists`);
                        assert.ok(box.height >= 43.5, `${label}: ${name} is a 44 px target (${box.height})`);
                        assert.ok(box.width >= 43.5, `${label}: ${name} is at least 44 px wide (${box.width})`);
                        assert.ok(box.top >= m.titleLine.top - 0.5 && box.bottom <= m.titleLine.bottom + 0.5, `${label}: ${name} sits inside the title row box (${box.top}-${box.bottom} vs ${m.titleLine.top}-${m.titleLine.bottom})`);
                        assert.ok(box.top >= m.owner.top - 0.5 && box.bottom <= m.owner.bottom + 0.5, `${label}: ${name} is inside the controls (${box.top}-${box.bottom})`);
                    }
                    assert.ok(m.visBadge && m.visBadge.top >= m.titleLine.top - 0.5 && m.visBadge.bottom <= m.titleLine.bottom + 0.5, `${label}: the visibility chip top is within the title row`);
                    assert.ok(m.owner.top >= m.titleLine.top - 0.5 && m.owner.bottom <= m.titleLine.bottom + 0.5, `${label}: the controls' box is inside the title row (${m.owner.top} < ${m.titleLine.bottom})`);
                    if (role === 'staff') {
                        assert.strictEqual(m.ownerIsStaff, true, `${label}: staff control group is labelled staff`);
                        assert.ok(m.who && m.who.width > 1.5 && /As staff/.test(m.whoText), `${label}: staff see whose item they are managing`);
                        assert.match(String(m.ownerAria || ''), /^Staff tools on this /, `${label}: staff aria label`);
                    } else {
                        assert.strictEqual(m.ownerIsStaff, false, `${label}: owner control group is not staff-labelled`);
                        assert.ok(m.who && m.who.width <= 1.5 && m.who.height <= 1.5 && m.whoClip && m.whoClip !== 'none', `${label}: "Your ..." is screen-reader-only`);
                        assert.match(String(m.ownerAria || ''), /^Your /, `${label}: owner aria label`);
                    }
                    assertNoPanelBehind(m, label);
                };
                const assertNoControls = (m, label) => {
                    assert.strictEqual(m.owner, null, `${label}: no owner controls for this role`);
                    assert.strictEqual(m.ownerCount, 0, `${label}: no owner control group`);
                    assert.strictEqual(m.hasEdit, false, `${label}: no Edit`);
                    assert.strictEqual(m.hasDelete, false, `${label}: no Delete`);
                };
                const assertBadgeAndByline = (m, label, { role, longName = false } = {}) => {
                    assert.ok(m.hat && m.badge && m.name, `${label}: equipped hat, Workshop badge and channel name exist`);
                    assert.strictEqual(m.hatText, '👑', `${label}: the crown/hat rendered`);
                    assert.strictEqual(m.badgeLoaded, true, `${label}: the Workshop badge image loaded`);
                    assert.ok(m.hat.width > 0 && m.hat.height > 0, `${label}: the hat is visible (${m.hat.width}x${m.hat.height})`);
                    assert.ok(m.badge.width > 0 && m.badge.height > 0, `${label}: the Workshop badge is visible (${m.badge.width}x${m.badge.height})`);
                    for (const [what, box] of [['hat', m.hat], ['badge', m.badge]]) {
                        const overlap = Math.min(box.bottom, m.name.bottom) - Math.max(box.top, m.name.top);
                        assert.ok(overlap >= Math.min(box.height, m.name.height) * 0.75, `${label}: ${what} and @name share one line box (overlap ${overlap.toFixed(1)} of ${box.height})`);
                        assert.ok(Math.abs(box.cy - m.name.cy) <= 4, `${label}: ${what} and @name are vertically aligned (${box.cy} vs ${m.name.cy})`);
                    }
                    assert.ok(m.badge.left >= m.name.right - 0.75, `${label}: badge sits inline after the name (${m.badge.left} >= ${m.name.right})`);
                    assert.ok(m.badge.left - m.name.right <= 16, `${label}: badge stays close to the name (${(m.badge.left - m.name.right).toFixed(1)} px)`);
                    assert.ok(m.hat.left >= m.badge.right - 0.75, `${label}: hat sits beside the badge, not overlapping it (${m.hat.left} >= ${m.badge.right})`);
                    assert.ok(m.hat.left - m.badge.right <= 16, `${label}: hat stays close to the badge (${(m.hat.left - m.badge.right).toFixed(1)} px)`);
                    assert.ok(m.name.height <= 46, `${label}: the channel name is one line (${m.name.height})`);
                    // The avatar, name+badges and Follow stay one row at 390 px.
                    assert.ok(m.avatar, `${label}: avatar exists`);
                    const sameRow = (a, b) => a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
                    assert.ok(sameRow(m.avatar, m.name), `${label}: avatar and name share a row (avatar ${m.avatar.top}-${m.avatar.bottom}, name ${m.name.top}-${m.name.bottom})`);
                    assert.ok(m.avatar.left < m.name.left && m.name.left >= m.avatar.right - 1, `${label}: name is right of the avatar`);
                    // The owner in this fixture is also the displayed channel for all three routes.
                    const followExpected = role !== 'owner';
                    if (followExpected) {
                        assert.ok(m.follow, `${label}: Follow exists`);
                        assert.ok(sameRow(m.follow, m.name), `${label}: Follow and name share a row (follow ${m.follow.top}-${m.follow.bottom}, name ${m.name.top}-${m.name.bottom})`);
                        assert.ok(sameRow(m.follow, m.avatar), `${label}: avatar and Follow share a row`);
                        assert.ok(m.follow.left >= Math.max(m.hat.right, m.badge.right) - 1, `${label}: Follow is right of the name+badges`);
                        assert.ok(m.follow.right <= m.byline.right + 1, `${label}: Follow fits inside the channel row`);
                    } else {
                        assert.strictEqual(m.follow, null, `${label}: the displayed channel owner has no Follow button`);
                    }
                    assert.ok(m.byline.height <= 80, `${label}: the channel row does not wrap (height ${m.byline.height})`);
                    if (m.meta) assert.ok(m.meta.left >= m.byline.left - 1 && m.meta.right <= m.byline.right + 1, `${label}: the follower line fits the row`);
                    if (longName) {
                        assert.strictEqual(m.nameScroll.whiteSpace, 'nowrap', `${label}: the long handle stays on one line`);
                        assert.strictEqual(m.nameScroll.textOverflow, 'ellipsis', `${label}: the long handle uses an ellipsis when clipped`);
                        if (m.viewport === 390) assert.ok(m.nameScroll.sw > m.nameScroll.cw + 1, `${label}: a long handle truncates (${m.nameScroll.sw} > ${m.nameScroll.cw})`);
                    }
                };

                const waitTitleFocus = () => page.waitForFunction(() => {
                    const d = document.getElementById('manage');
                    return Boolean(d && d.open && document.activeElement && document.activeElement.matches('#manage input[name="title"]'));
                }, null, { timeout: 2500 });
                const firePending = () => page.evaluate(() => {
                    const before = document.activeElement;
                    const pending = window.__ovPendingTimers.splice(0);
                    pending.forEach((fn) => fn());
                    const a = document.activeElement;
                    return {
                        pending: pending.length,
                        same: a === before,
                        deleteSummary: a === document.querySelector('.ovv-deleter > summary'),
                        visibility: a === document.querySelector('.ovv-vis-link'),
                        edit: a === document.querySelector('.ovv-ownerbar .ovv-btn--edit'),
                        onTitle: Boolean(a && a.matches('#manage input[name="title"]')),
                        body: a === document.body,
                        tag: a && a.tagName,
                    };
                });

                const checkKeyboard = async (label, key) => {
                    const focusEdit = async () => {
                        await page.evaluate(() => document.querySelector('.ovv-ownerbar .ovv-btn--edit').focus());
                        assert.strictEqual(await page.evaluate(() => document.activeElement === document.querySelector('.ovv-ownerbar .ovv-btn--edit')), true, `${label}: Edit takes focus`);
                    };
                    const focusedName = () => page.evaluate(() => {
                        const a = document.activeElement;
                        return { name: a && a.name, type: a && a.type, hidden: Boolean(a && a.type === 'hidden'), edit: a === document.querySelector('.ovv-ownerbar .ovv-btn--edit'), deleteSummary: a === document.querySelector('.ovv-deleter > summary') };
                    });

                    // Edit opens the owner panel and moves keyboard focus to the first usable field, never the hidden
                    // revocation input (Upload's form starts with <input type="hidden" name="aud_rev">).
                    await focusEdit();
                    await page.keyboard.press('Enter');
                    await waitTitleFocus();
                    const opened = await focusedName();
                    assert.deepStrictEqual([opened.name, opened.type, opened.hidden], ['title', 'text', false], `${label}: Edit skips the hidden input and focuses the title field`);
                    await page.evaluate(() => { document.getElementById('manage').open = false; });

                    // Hold Edit's 300 ms delayed focus callback so the rapid keyboard moves below happen before it.
                    // Running the pending callback after the focus moves is the regression: the callback must only
                    // move focus while nothing has taken focus since Edit opened.
                    await page.evaluate(() => {
                        window.__ovPendingTimers = [];
                        window.__ovRealSetTimeout = window.setTimeout;
                        window.setTimeout = function (fn, ms) {
                            if (ms === 300) { window.__ovPendingTimers.push(fn); return 0; }
                            return window.__ovRealSetTimeout.apply(this, arguments);
                        };
                    });

                    // Rapid Tab into Delete before the delay: the pending Edit focus must not steal focus from the
                    // Delete summary.
                    await focusEdit();
                    await page.keyboard.press('Enter');
                    await page.keyboard.press('Tab');
                    assert.strictEqual((await focusedName()).deleteSummary, true, `${label}: rapid Tab reaches the Delete summary`);
                    const rapid = await firePending();
                    assert.ok(rapid.pending > 0, `${label}: Edit scheduled its delayed focus`);
                    assert.strictEqual(rapid.deleteSummary, true, `${label}: delayed Edit focus leaves the Delete summary focused`);
                    assert.strictEqual(rapid.same, true, `${label}: delayed Edit focus left focus untouched`);
                    assert.strictEqual(rapid.onTitle, false, `${label}: delayed Edit focus did not steal focus to the title field`);
                    await page.evaluate(() => { document.getElementById('manage').open = false; });

                    // Moving focus away before the delay (the visibility chip): the pending focus stays where it went.
                    await focusEdit();
                    await page.keyboard.press('Enter');
                    await page.evaluate(() => document.querySelector('.ovv-vis-link').focus());
                    const moved = await firePending();
                    assert.ok(moved.pending > 0, `${label}: Edit scheduled its delayed focus before moving focus away`);
                    assert.strictEqual(moved.visibility, true, `${label}: moving focus away keeps focus on the visibility chip`);
                    assert.strictEqual(moved.same, true, `${label}: delayed Edit focus left the moved focus in place`);
                    assert.strictEqual(moved.onTitle, false, `${label}: delayed Edit focus did not steal moved focus`);
                    await page.evaluate(() => { document.getElementById('manage').open = false; });

                    // Escape inside Delete before the delay: Enter opens Delete, Tab reaches the confirmation, and
                    // Escape closes it and restores the summary; the pending Edit focus must not steal it back.
                    await focusEdit();
                    await page.keyboard.press('Enter');
                    await page.keyboard.press('Tab');
                    await page.keyboard.press('Enter');
                    await page.waitForFunction(() => document.querySelector('.ovv-deleter').open === true, null, { timeout: 2000 });
                    await page.keyboard.press('Tab');
                    const tabbed = await page.evaluate(() => {
                        const a = document.activeElement;
                        return { inDelete: Boolean(a && a.closest('.ovv-deleter')), text: a ? a.textContent.trim() : '' };
                    });
                    assert.ok(tabbed.inDelete && /Delete for good/.test(tabbed.text), `${label}: Tab reaches the Delete confirmation (${tabbed.text})`);
                    await page.keyboard.press('Escape');
                    await page.waitForFunction(() => {
                        const d = document.querySelector('.ovv-deleter');
                        return Boolean(d && !d.open && document.activeElement === d.querySelector('summary'));
                    }, null, { timeout: 2000 });
                    const escaped = await firePending();
                    assert.ok(escaped.pending > 0, `${label}: Edit scheduled its delayed focus before Escape`);
                    assert.strictEqual(escaped.deleteSummary, true, `${label}: Escape restores the Delete summary and keeps it focused past the Edit delay`);
                    assert.strictEqual(escaped.same, true, `${label}: delayed Edit focus left the restored Delete summary in place`);
                    assert.strictEqual(escaped.onTitle, false, `${label}: delayed Edit focus did not steal the restored Delete summary`);
                    await page.evaluate(() => { if (window.__ovRealSetTimeout) window.setTimeout = window.__ovRealSetTimeout; });

                    // A direct-link #manage load (no Edit click): the panel opens and, if nothing takes focus, the title
                    // settles focused after the delay.
                    await page.goto(`${origin}/${key}?direct=1#manage`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await waitTitleFocus();
                    const directSettled = await focusedName();
                    assert.deepStrictEqual([directSettled.name, directSettled.type, directSettled.hidden], ['title', 'text', false], `${label}: direct-link #manage settles focus on the title field`);

                    // Direct-link #manage with a pending callback, then rapid Tab: the Tab target keeps focus.
                    await page.goto(`${origin}/${key}?hold=1#manage`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await page.waitForFunction(() => {
                        const d = document.getElementById('manage');
                        return Boolean(d && d.open && window.__ovPendingTimers && window.__ovPendingTimers.length);
                    }, null, { timeout: 2500 });
                    await page.keyboard.press('Tab');
                    const directTab = await page.evaluate(() => {
                        const a = document.activeElement;
                        return { notBody: Boolean(a && a !== document.body), title: Boolean(a && a.matches('#manage input[name="title"]')) };
                    });
                    assert.ok(directTab.notBody && !directTab.title, `${label}: direct-link rapid Tab lands on a control (${JSON.stringify(directTab)})`);
                    const directRapid = await firePending();
                    assert.ok(directRapid.pending > 0, `${label}: direct-link #manage scheduled its delayed focus`);
                    assert.strictEqual(directRapid.same, true, `${label}: direct-link delayed focus leaves the Tab target focused`);
                    assert.strictEqual(directRapid.onTitle, false, `${label}: direct-link delayed focus did not steal focus to the title field`);

                    // Direct-link #manage, moving focus away before the delay: the moved-to control keeps focus.
                    await page.goto(`${origin}/${key}?hold=2#manage`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await page.waitForFunction(() => {
                        const d = document.getElementById('manage');
                        return Boolean(d && d.open && window.__ovPendingTimers && window.__ovPendingTimers.length);
                    }, null, { timeout: 2500 });
                    await page.evaluate(() => document.querySelector('.ovv-vis-link').focus());
                    const directMoved = await firePending();
                    assert.ok(directMoved.pending > 0, `${label}: direct-link #manage scheduled its delayed focus before moving focus away`);
                    assert.strictEqual(directMoved.visibility, true, `${label}: direct-link moving focus away keeps the visibility chip focused`);
                    assert.strictEqual(directMoved.same, true, `${label}: direct-link delayed focus left moved focus in place`);
                    assert.strictEqual(directMoved.onTitle, false, `${label}: direct-link delayed focus did not steal moved focus`);

                    // Direct-link #manage, Escape inside Delete before the delay: the restored Delete summary keeps focus.
                    await page.goto(`${origin}/${key}?hold=3#manage`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await page.waitForFunction(() => {
                        const d = document.getElementById('manage');
                        return Boolean(d && d.open && window.__ovPendingTimers && window.__ovPendingTimers.length);
                    }, null, { timeout: 2500 });
                    await page.evaluate(() => document.querySelector('.ovv-deleter > summary').focus());
                    await page.keyboard.press('Enter');
                    await page.waitForFunction(() => document.querySelector('.ovv-deleter').open === true, null, { timeout: 2000 });
                    await page.keyboard.press('Tab');
                    const directDeleteTab = await page.evaluate(() => {
                        const a = document.activeElement;
                        return { inDelete: Boolean(a && a.closest('.ovv-deleter')), text: a ? a.textContent.trim() : '' };
                    });
                    assert.ok(directDeleteTab.inDelete && /Delete for good/.test(directDeleteTab.text), `${label}: direct-link Delete confirmation is reachable (${directDeleteTab.text})`);
                    await page.keyboard.press('Escape');
                    await page.waitForFunction(() => {
                        const d = document.querySelector('.ovv-deleter');
                        return Boolean(d && !d.open && document.activeElement === d.querySelector('summary'));
                    }, null, { timeout: 2000 });
                    const directEscape = await firePending();
                    assert.ok(directEscape.pending > 0, `${label}: direct-link #manage scheduled its delayed focus before Escape`);
                    assert.strictEqual(directEscape.deleteSummary, true, `${label}: direct-link Escape restores the Delete summary and keeps it focused`);
                    assert.strictEqual(directEscape.same, true, `${label}: direct-link delayed focus left the restored Delete summary in place`);
                    assert.strictEqual(directEscape.onTitle, false, `${label}: direct-link delayed focus did not steal the restored Delete summary`);
                };

                const checkProcessingDraft = async (label, key) => {
                    await page.goto(`${origin}/${key}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await page.evaluate(() => { try { const panel = document.getElementById('manage'); if (panel) panel.open = false; sessionStorage.clear(); } catch { /* storage */ } });
                    await page.evaluate(() => document.querySelector('.ovv-ownerbar .ovv-btn--edit').focus());
                    await page.keyboard.press('Enter');
                    await waitTitleFocus();
                    const draftTitle = `Draft ${label}`;
                    const draftDescription = `Unsaved description for ${label}`;
                    await page.evaluate(({ title, description }) => {
                        const titleInput = document.querySelector('#manage input[name="title"]');
                        const descriptionInput = document.querySelector('#manage textarea[name="description"]');
                        titleInput.focus();
                        titleInput.value = title;
                        titleInput.dispatchEvent(new Event('input', { bubbles: true }));
                        descriptionInput.value = description;
                        descriptionInput.dispatchEvent(new Event('input', { bubbles: true }));
                        titleInput.focus();
                        titleInput.setSelectionRange(2, 5);
                        titleInput.dispatchEvent(new Event('input', { bubbles: true }));
                    }, { title: draftTitle, description: draftDescription });
                    // The server still reloads this page every 15 s; a reload must keep the open editor and its drafts.
                    await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
                    await page.waitForFunction((title) => {
                        const d = document.getElementById('manage');
                        return Boolean(d && d.open && d.querySelector('input[name="title"]').value === title);
                    }, draftTitle, { timeout: 3000 });
                    const restored = await page.evaluate(() => {
                        const d = document.getElementById('manage');
                        const titleInput = d.querySelector('input[name="title"]');
                        const descriptionInput = d.querySelector('textarea[name="description"]');
                        const a = document.activeElement;
                        return {
                            open: d.open,
                            title: titleInput.value,
                            description: descriptionInput.value,
                            focusedTitle: a === titleInput,
                            start: a === titleInput ? a.selectionStart : null,
                            end: a === titleInput ? a.selectionEnd : null,
                        };
                    });
                    assert.strictEqual(restored.open, true, `${label}: the processing refresh reopens the working editor`);
                    assert.strictEqual(restored.title, draftTitle, `${label}: the title draft survives the processing refresh`);
                    assert.strictEqual(restored.description, draftDescription, `${label}: the description draft survives the processing refresh`);
                    assert.strictEqual(restored.focusedTitle, true, `${label}: the draft field keeps focus after the processing refresh`);
                    assert.deepStrictEqual([restored.start, restored.end], [2, 5], `${label}: the caret stays in its draft field across the processing refresh`);
                    await page.evaluate(() => { try { const panel = document.getElementById('manage'); if (panel) panel.open = false; sessionStorage.clear(); } catch { /* storage */ } });

                    // A refresh that moves the page from /u/<id> to /watch?v=<id> keeps the same draft by video and editor:
                    // focus and caret move without typing, the editor stays open, newer untouched metadata stays as the
                    // server sent it, and an unrelated draft uses the freshly rendered sharing revision.
                    await page.goto(`${origin}/${key}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await page.evaluate(() => { try { const panel = document.getElementById('manage'); if (panel) panel.open = false; sessionStorage.clear(); } catch { /* storage */ } });
                    const source = await page.evaluate(() => {
                        const d = document.getElementById('manage');
                        return {
                            title: d.querySelector('input[name="title"]').value,
                            revision: d.querySelector('input[name="aud_rev"]').value,
                        };
                    });
                    await page.evaluate(() => document.querySelector('.ovv-ownerbar .ovv-btn--edit').focus());
                    await page.keyboard.press('Enter');
                    await waitTitleFocus();
                    await page.evaluate(() => {
                        const t = document.querySelector('#manage textarea[name="description"]');
                        t.focus();
                        t.setSelectionRange(2, 4);
                    });
                    await new Promise((r) => setTimeout(r, 40));
                    const newerDescription = `Newer server description after the ${label} refresh`;
                    watchHtml = pages.get(key).html
                        .replace(/(<textarea name="description"[^>]*>)[\s\S]*?(<\/textarea>)/, `$1${newerDescription}$2`)
                        .replace(/(<input type="hidden" name="aud_rev" value=")[^"]*(")/g, '$1newer-revision-token$2');
                    await page.goto(`${origin}/watch?v=moved`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await page.waitForFunction(() => {
                        const d = document.getElementById('manage');
                        return Boolean(d && d.open && document.activeElement === d.querySelector('textarea[name="description"]'));
                    }, null, { timeout: 3000 });
                    const moved = await page.evaluate(() => {
                        const d = document.getElementById('manage');
                        const active = document.activeElement;
                        const description = d.querySelector('textarea[name="description"]');
                        return {
                            open: d.open,
                            title: d.querySelector('input[name="title"]').value,
                            description: description.value,
                            revision: d.querySelector('input[name="aud_rev"]').value,
                            focusedDescription: active === description,
                            start: active === description ? active.selectionStart : null,
                            end: active === description ? active.selectionEnd : null,
                        };
                    });
                    assert.strictEqual(moved.open, true, `${label}: the /u->/watch refresh reopens the editor`);
                    assert.strictEqual(moved.title, source.title, `${label}: untouched title stays with the newer server metadata`);
                    assert.strictEqual(moved.description, newerDescription, `${label}: untouched description is not overwritten by an older draft`);
                    assert.strictEqual(moved.revision, 'newer-revision-token', `${label}: no audience draft uses the fresh sharing revision across the move`);
                    assert.strictEqual(moved.focusedDescription, true, `${label}: focus moved without typing survives the move`);
                    assert.deepStrictEqual([moved.start, moved.end], [2, 4], `${label}: caret moved without typing survives the move`);

                    // Edit the title on the moved page, refresh again after newer server metadata and revision: only the
                    // edited title is restored and the untouched description and sharing revision stay newer.
                    const movedDraft = `Moved draft ${label}`;
                    await page.evaluate((title) => {
                        const input = document.querySelector('#manage input[name="title"]');
                        input.focus();
                        input.value = title;
                        input.dispatchEvent(new Event('input', { bubbles: true }));
                        input.setSelectionRange(3, 6);
                        input.dispatchEvent(new Event('input', { bubbles: true }));
                    }, movedDraft);
                    const newestDescription = `Even newer server description for ${label}`;
                    watchHtml = watchHtml
                        .replace(/(<textarea name="description"[^>]*>)[\s\S]*?(<\/textarea>)/, `$1${newestDescription}$2`)
                        .replace(/(<input type="hidden" name="aud_rev" value=")[^"]*(")/g, '$1newest-revision-token$2');
                    await page.goto(`${origin}/watch?v=moved2`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await page.waitForFunction((title) => {
                        const d = document.getElementById('manage');
                        return Boolean(d && d.open && d.querySelector('input[name="title"]').value === title);
                    }, movedDraft, { timeout: 3000 });
                    const movedEdited = await page.evaluate(() => {
                        const d = document.getElementById('manage');
                        const active = document.activeElement;
                        const titleInput = d.querySelector('input[name="title"]');
                        return {
                            title: titleInput.value,
                            description: d.querySelector('textarea[name="description"]').value,
                            revision: d.querySelector('input[name="aud_rev"]').value,
                            focusedTitle: active === titleInput,
                            start: active === titleInput ? active.selectionStart : null,
                            end: active === titleInput ? active.selectionEnd : null,
                        };
                    });
                    assert.strictEqual(movedEdited.title, movedDraft, `${label}: the edited title draft survives the moved-address refresh`);
                    assert.strictEqual(movedEdited.description, newestDescription, `${label}: a newer untouched description stays as the server sent it`);
                    assert.strictEqual(movedEdited.revision, 'newest-revision-token', `${label}: a title draft does not restore an old sharing revision`);
                    assert.strictEqual(movedEdited.focusedTitle, true, `${label}: the edited field keeps focus after the moved-address refresh`);
                    assert.deepStrictEqual([movedEdited.start, movedEdited.end], [3, 6], `${label}: the edited field keeps its caret after the moved-address refresh`);
                    const visibility = '#manage input[name="visibility"]';
                    const published = await page.locator(visibility + ':checked').inputValue();
                    const next = published === 'private' ? 'unlisted' : 'private';
                    const pickAudience = (v) => page.locator(visibility + '[value="' + v + '"]').check();
                    const revInput = page.locator('#manage input[name="aud_rev"]');
                    await pickAudience(next);
                    watchHtml = watchHtml.replaceAll('newest-revision-token', 'later-server-revision');
                    await page.goto(`${origin}/watch?v=moved3`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await page.waitForFunction(() => document.getElementById('manage')?.open, null, { timeout: 5000 });
                    assert.strictEqual(await page.locator(visibility + ':checked').inputValue(), next);
                    assert.strictEqual(await revInput.inputValue(), 'newest-revision-token', `${label}: only an unconfirmed audience draft keeps its original revision`);
                    await pickAudience(published);
                    assert.strictEqual(await revInput.inputValue(), 'later-server-revision', `${label}: reverting the audience immediately adopts the server revision`);
                    await pickAudience(next);
                    assert.strictEqual(await revInput.inputValue(), 'later-server-revision', `${label}: a new audience edit starts from the current revision`);
                    watchHtml = watchHtml.replaceAll('later-server-revision', 'confirmed-server-revision')
                        .replace(/(<input type="radio" name="visibility" value="([^"]+)"[^>]*?)\s*(?:checked)?\s*>/g,
                            (_, tag, value) => tag.replace(/\s+checked\b/, '') + (value === next ? ' checked>' : '>'));
                    await page.goto(`${origin}/watch?v=moved4`, { waitUntil: 'domcontentloaded', timeout: 15000 });
                    await page.waitForFunction(() => document.getElementById('manage')?.open, null, { timeout: 5000 });
                    assert.strictEqual(await page.locator(visibility + ':checked').inputValue(), next);
                    assert.strictEqual(await revInput.inputValue(), 'confirmed-server-revision', `${label}: an audience already reflected in the current resource is no longer dirty`);
                    assert.strictEqual(await page.locator('#manage input[name="title"]').inputValue(), movedDraft);
                    await page.evaluate(() => { try { const panel = document.getElementById('manage'); if (panel) panel.open = false; sessionStorage.clear(); } catch { /* storage */ } });
                };

                const checkDraftSaves = async (role) => {
                    const label = `${theme} ${width} ${role}`;
                    const key = `upload-processing-${role}`;
                    const identity = role === 'owner' ? longUser : staff;
                    const cookie = t.signIn(identity);
                    const editor = page.locator('.ovv-ownerbar .ovv-btn--edit');
                    const remove = page.locator('.ovv-ownerbar .ovv-deleter > summary');
                    const title = page.locator('#manage input[name="title"]');
                    const description = page.locator('#manage textarea[name="description"]');
                    const chapters = page.locator('#manage textarea[name="chapters_text"]');
                    const manage = page.locator('#manage form[action$="/manage"]').first();
                    const chapterForm = page.locator('#manage form[action$="/chapters"]');
                    const enter = async () => {
                        if (await page.locator('#manage').evaluate((el) => el.open)) return;
                        await editor.focus();
                        await page.keyboard.press('Enter');
                        await page.waitForFunction(() => document.activeElement === document.querySelector('#manage input[name="title"]'));
                    };
                    await load(key);
                    await page.evaluate(() => { const panel = document.getElementById('manage'); if (panel) panel.open = false; sessionStorage.clear(); });
                    await page.reload({ waitUntil: 'domcontentloaded' });
                    await enter();
                    const phrase = `Draft ${label}`;
                    const words = `Unsaved description ${label}`;
                    await title.fill(phrase);
                    await description.fill(words);
                    await editor.focus();
                    assert.ok(await editor.evaluate((el) => document.activeElement === el), `${label}: real Edit owns focus before refresh`);
                    await page.reload({ waitUntil: 'domcontentloaded' });
                    assert.strictEqual(await title.inputValue(), phrase, `${label}: focusing Edit does not discard drafts`);
                    assert.ok(await editor.evaluate((el) => document.activeElement === el), `${label}: processing refresh preserves focus on the real Edit control`);
                    await remove.focus();
                    await page.reload({ waitUntil: 'domcontentloaded' });
                    assert.strictEqual(await title.inputValue(), phrase, `${label}: reload keeps unsaved title`);
                    assert.ok(await remove.evaluate((el) => document.activeElement === el), `${label}: reload leaves the focus on Delete, not old Description`);
                    assert.strictEqual(await remove.evaluate(el => el.parentElement.open), false, `${label}: does not open a destructive confirmation`);

                    const actorScope = () => page.locator('#manage').getAttribute('data-ovv-draft-scope');
                    const firstScope = await actorScope();
                    assert.ok(firstScope, `${label}: server supplied the authorized editor scope`);
                    await load(`upload-processing-${role === 'owner' ? 'staff' : 'owner'}`);
                    assert.notStrictEqual(await actorScope(), firstScope, `${label}: two authorized editors have distinct scopes`);
                    const otherOwnTitle = `Different editor's own draft ${label}`;
                    await enter();
                    await title.fill(otherOwnTitle);
                    await load(key);
                    assert.strictEqual(await title.inputValue(), phrase, `${label}: this editor keeps their own draft`);
                    await load(`upload-processing-${role === 'owner' ? 'staff' : 'owner'}`);
                    assert.strictEqual(await title.inputValue(), otherOwnTitle, `${label}: the other editor keeps their own draft`);
                    await load(key);

                    // Route only the mounted fixture's navigation/POST to the loopback MediaHub test app;
                    // for GETs keep the same real watch markup and assets that this Chrome matrix measures.
                    let result;
                    let receiptUrl;
                    mountedDraft = (req, res, url) => {
                        const chunks = [];
                        req.on('data', (c) => chunks.push(c));
                        req.on('end', () => {
                            const body = Buffer.concat(chunks);
                            const real = new URL(t.base);
                            const headers = { Host: 'openvibe.video', Origin: 'https://openvibe.video', Cookie: cookie };
                            if (req.method === 'POST') Object.assign(headers, {
                                'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': body.length,
                            });
                            const upstream = http.request({ hostname: real.hostname, port: real.port,
                                path: url.pathname + url.search, method: req.method, headers }, (answer) => {
                                const reply = [];
                                answer.on('data', (c) => reply.push(c));
                                answer.on('end', () => {
                                    const location = answer.headers.location;
                                    if (req.method === 'POST') {
                                        result = answer.statusCode;
                                        if (location) receiptUrl = new URL(location, origin);
                                    }
                                    if (location) { res.writeHead(answer.statusCode, { location }); res.end(); return; }
                                    const text = Buffer.concat(reply).toString('utf8');
                                    res.writeHead(answer.statusCode, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
                                    res.end(answer.statusCode === 200 ? renderStatic(text, identity.username).html : text);
                                });
                            });
                            upstream.on('error', () => { res.writeHead(502); res.end('Local fixture unavailable'); });
                            upstream.end(body);
                        });
                    };
                    const clickSubmit = async (form) => {
                        result = 0;
                        receiptUrl = null;
                        await Promise.all([page.waitForEvent('domcontentloaded'), form.locator('button[type="submit"]').click()]);
                    };
                    try {
                        await title.fill('   ');
                        await clickSubmit(manage);
                        assert.strictEqual(result, 422, `${label}: real Manage refused whitespace-only title`);
                        await page.getByRole('link', { name: 'Back', exact: true }).click();
                        await description.waitFor();
                        assert.strictEqual(await description.inputValue(), words, `${label}: 422 keeps the pending description`);
                        assert.strictEqual(await title.inputValue(), '   ', `${label}: 422 keeps editable title for correction`);

                        await load('upload-' + role);
                        await title.fill(phrase);
                        await chapters.fill('0:00 Opening', { timeout: 5000 });
                        await clickSubmit(chapterForm);
                        assert.strictEqual(result, 303, `${label}: real Chapters form saved`);
                        assert.strictEqual(receiptUrl.searchParams.get('ovv_fields'), 'chapters_text');
                        await title.waitFor({ timeout: 5000 });
                        assert.strictEqual(await title.inputValue(), phrase, `${label}: Chapters did not clear title`);
                        assert.strictEqual(await description.inputValue(), words, `${label}: Chapters did not clear description`);
                        const stored = () => page.evaluate(() => {
                            const d = document.getElementById('manage');
                            const data = JSON.parse(sessionStorage.getItem('ovv-manage-draft:v3:' + d.dataset.ovvDraftScope));
                            return (data && data.fields || []).map(f => f.name).sort();
                        });
                        assert.deepStrictEqual(await stored(), ['description', 'title'], `${label}: only chapters field confirmed`);
                        const oldChapterAck = receiptUrl;
                        await chapters.fill('0:00 A newer chapter draft');
                        // Reload the old acknowledgement address: it cannot consume a newer draft.
                        await page.goto(oldChapterAck.href, { waitUntil: 'domcontentloaded' });
                        await chapters.waitFor({ timeout: 5000 });
                        assert.strictEqual(await chapters.inputValue(), '0:00 A newer chapter draft', `${label}: old receipt is single-use`);

                        await title.fill('  A confirmed title  ');
                        await clickSubmit(manage);
                        assert.strictEqual(result, 303, `${label}: real Manage success`);
                        await title.waitFor({ timeout: 5000 });
                        assert.strictEqual(await title.inputValue(), 'A confirmed title', `${label}: receipt clears the old edit and shows the server's normalized value`);
                        assert.deepStrictEqual(await stored(), ['chapters_text'], `${label}: successful metadata leaves only the other draft`);
                        assert.strictEqual(await chapters.inputValue(), '0:00 A newer chapter draft');

                        // A separate unsaved Chapters form must not replay a stale revision after a real
                        // successful audience write: change the audience twice without touching that draft.
                        const readRevision = async () => {
                            const row = await t.ctx.videoUploads.byId(upload.id);
                            const cur = t.ctx.sharing && await t.ctx.sharing.shareOf('video', row.id).catch(() => null);
                            return cur ? `${cur.audience}:${cur.revision}` : `legacy:${row.visibility}`;
                        };
                        const originalAudience = await manage.locator('input[name="visibility"]:checked').inputValue();
                        const otherAudience = originalAudience === 'unlisted' ? 'public' : 'unlisted';
                        let currentRevision = await readRevision();
                        // Staff can make the upload private but cannot switch it to link or public.
                        if (role === 'staff') assert.strictEqual(originalAudience, 'public');
                        const transitions = role === 'staff' ? ['private'] : [otherAudience, originalAudience];
                        for (const audience of transitions) {
                            await manage.locator('input[name="visibility"][value="' + audience + '"]').check();
                            await clickSubmit(manage);
                            assert.strictEqual(result, 303, `${label}: real audience save redirects`);
                            assert.strictEqual(receiptUrl.searchParams.get('aud'), null, `${label}: successful Manage must not leave a stale revision behind the chapter draft`);
                            assert.ok(receiptUrl.searchParams.get('ovv_fields').split(',').includes('visibility'));
                            await title.waitFor({ timeout: 5000 });
                            const confirmed = await readRevision();
                            assert.notStrictEqual(confirmed, currentRevision, `${label}: the server performed the audience change`);
                            assert.strictEqual(await manage.locator('input[name="aud_rev"]').inputValue(), confirmed,
                                `${label}: the fresh revision accompanies the saved audience`);
                            assert.strictEqual(await chapters.inputValue(), '0:00 A newer chapter draft');
                            assert.deepStrictEqual(await stored(), ['chapters_text']);
                            currentRevision = confirmed;
                        }

                        if (role === 'staff') {
                            await title.fill('Staff metadata after narrowing');
                            await clickSubmit(manage);
                            assert.strictEqual(result, 303, `${label}: staff can still save metadata with the current audience selected`);
                            assert.strictEqual(receiptUrl.searchParams.get('aud'), null);
                            await title.waitFor({ timeout: 5000 });
                            assert.strictEqual(await readRevision(), currentRevision, `${label}: metadata save did not write the audience`);
                            assert.deepStrictEqual(await stored(), ['chapters_text']);
                        }

                        await title.fill('Title saved despite concurrent audience');
                        const staleAudience = transitions.at(-1) === 'private' ? 'unlisted' : 'private';
                        await manage.locator('input[name="visibility"][value="' + staleAudience + '"]').check();
                        await manage.locator('input[name="aud_rev"]').evaluate((el) => { el.value = 'older-revision'; });
                        await clickSubmit(manage);
                        assert.strictEqual(receiptUrl.searchParams.get('aud'), 'stale', `${label}: real stale audience did not save`);
                        assert.strictEqual(receiptUrl.searchParams.get('ovv_fields'), 'title,description', `${label}: only confirmed metadata is acknowledged`);
                        await title.waitFor({ timeout: 5000 });
                        const staleFields = new Set((await stored()).map((n) => n === 'visibility' ? 'audience' : n));
                        assert.deepStrictEqual([...staleFields].sort(), ['audience', 'chapters_text'], `${label}: only the stale audience and chapters are still drafts`);
                        assert.ok(await manage.locator('input[name="visibility"][value="' + staleAudience + '"]').isChecked());
                        const revInput = manage.locator('input[name="aud_rev"]');
                        assert.strictEqual(await revInput.inputValue(), 'older-revision',
                            `${label}: an actually stale audience save keeps the unsaved old audience revision`);
                        if (role === 'staff') {
                            const reset = await vreq(t.base, `/u/${upload.id}/manage`, { cookie: t.signIn(longUser),
                                form: { visibility: originalAudience, aud_rev: await readRevision() } });
                            assert.strictEqual(reset.status, 303, `${label}: the fixture owner restores the audience after the staff-narrowing case`);
                            assert.strictEqual(new URL(reset.headers.location, origin).searchParams.get('aud'), null);
                        }

                        // Open the real fresh Video form; drive both control changes as another tab's legitimate edit.
                        const serverAudience = (audience) => t.ctx.sharing.setAudience({ subject: longUser.subject }, 'video', upload.id, audience);
                        const isFocused = (el) => el.evaluate((node) => document.activeElement === node);
                        const linkRadio = manage.locator('input[name="visibility"][value="unlisted"]');
                        const select = manage.locator('select[name="audience"]');
                        await page.evaluate(() => { document.getElementById('manage').open = false; sessionStorage.clear(); });
                        await page.goto(new URL(uploadPath, origin).href, { waitUntil: 'domcontentloaded' });
                        await enter();
                        await chapters.fill('0:00 Cross-control draft');
                        const radioRevision = await revInput.inputValue();
                        await linkRadio.check();
                        await linkRadio.focus();
                        await serverAudience('people');
                        await page.reload({ waitUntil: 'domcontentloaded' });
                        await select.waitFor({ timeout: 5000 });
                        assert.strictEqual(await select.inputValue(), 'link', `${label}: a link draft survives radios → select`);
                        assert.strictEqual(await revInput.inputValue(), radioRevision, `${label}: same original revision across radios → select`);
                        assert.ok(await isFocused(select), `${label}: the replacement select keeps keyboard focus`);
                        assert.strictEqual(await chapters.inputValue(), '0:00 Cross-control draft');
                        // A stale submission made from the other control must still leave the audience alone.
                        await clickSubmit(manage);
                        assert.strictEqual(receiptUrl.searchParams.get('aud'), 'stale');
                        const peopleRevision = await readRevision();
                        assert.match(peopleRevision, /^people:/);
                        await select.waitFor({ timeout: 5000 });
                        assert.strictEqual(await select.inputValue(), 'link');
                        assert.strictEqual(await revInput.inputValue(), radioRevision);
                        await select.selectOption('people');
                        assert.strictEqual(await revInput.inputValue(), peopleRevision, `${label}: reverting the choice adopts the current revision`);

                        await select.selectOption('link');
                        await select.focus();
                        await serverAudience('public');
                        await page.goto(new URL(`/u/${upload.id}`, origin).href, { waitUntil: 'domcontentloaded' });
                        assert.strictEqual(await page.locator('#manage').evaluate((el) => el.open), true);
                        assert.ok(await linkRadio.isChecked(), `${label}: a link draft survives select → radios and canonical redirect`);
                        assert.strictEqual(await revInput.inputValue(), peopleRevision, `${label}: same original revision across select → radios`);
                        assert.ok(await isFocused(linkRadio), `${label}: the replacement selected radio keeps keyboard focus`);
                        assert.strictEqual(await chapters.inputValue(), '0:00 Cross-control draft');

                        // Drop only the audience draft by choosing the fresh baseline, then save a real select change.
                        await manage.locator('input[name="visibility"][value="public"]').check();
                        assert.strictEqual(await revInput.inputValue(), await readRevision());
                        await serverAudience('people');
                        await page.reload({ waitUntil: 'domcontentloaded' });
                        await select.waitFor({ timeout: 5000 });
                        assert.strictEqual(await select.inputValue(), 'people');
                        assert.strictEqual(await revInput.inputValue(), await readRevision(), `${label}: fresh revision when only chapters are pending`);
                        const changedFrom = await readRevision();
                        const selected = role === 'owner' ? 'link' : 'private';
                        await select.selectOption(selected);
                        await clickSubmit(manage);
                        assert.strictEqual(result, 303);
                        assert.strictEqual(receiptUrl.searchParams.get('aud'), null);
                        assert.ok(receiptUrl.searchParams.get('ovv_fields').split(',').includes('audience'));
                        assert.strictEqual(await revInput.inputValue(), await readRevision(), `${label}: a confirmed select save uses the new revision`);
                        assert.match(await readRevision(), new RegExp('^' + selected + ':'));
                        assert.notStrictEqual(await readRevision(), changedFrom);
                        assert.deepStrictEqual(await stored(), ['chapters_text']);
                        assert.strictEqual(await chapters.inputValue(), '0:00 Cross-control draft');
                        await serverAudience('public');
                    } finally {
                        mountedDraft = null;
                        await page.evaluate(() => { const panel = document.getElementById('manage'); if (panel) panel.open = false; sessionStorage.clear(); });
                    }
                };

                for (const kind of KINDS) {
                    for (const role of ROLES) {
                        const key = `${kind}-${role}`;
                        await load(key);
                        const m = await measure();
                        const label = `${theme} ${width} ${key}`;
                        cases++;
                        assert.strictEqual(m.theme, theme, `${label}: theme applied`);
                        assert.ok(m.scrollWidth <= width + 1, `${label}: no sideways scroll (scrollWidth ${m.scrollWidth} > ${width})`);
                        assert.ok(m.bodyScrollWidth <= width + 1, `${label}: body does not scroll sideways (${m.bodyScrollWidth} > ${width})`);
                        assert.strictEqual(m.scrollX, 0, `${label}: the page cannot be scrolled sideways`);
                        if (role === 'owner' || role === 'staff') {
                            assertControls(m, label, role);
                            if (role === 'owner' && kind === 'clip') {
                                // The long title wraps the controls under it, aligned right, still inside the title row.
                                assert.ok(m.owner.top >= m.title.bottom - 1, `${label}: controls wrap under the long title (owner top ${m.owner.top}, title bottom ${m.title.bottom})`);
                                assert.ok(m.titleLine.bottom >= m.owner.bottom - 0.5, `${label}: the wrapped controls are part of the title row`);
                                assert.ok(Math.abs(m.owner.right - m.titleLine.right) <= 1, `${label}: wrapped controls are right-aligned (${m.owner.right} vs ${m.titleLine.right})`);
                            } else if (role === 'owner' && kind !== 'clip') {
                                // A short title leaves room for the controls beside it in the title row.
                                assert.ok(m.owner.top < m.title.bottom && m.owner.bottom > m.title.top, `${label}: short title and controls share the title line`);
                                assert.ok(m.owner.top < m.titleLine.top + 8, `${label}: controls sit on the title line (top ${m.owner.top}, line top ${m.titleLine.top})`);
                            }
                            await checkKeyboard(label, key);
                            interactionCases++;
                        } else {
                            assertNoControls(m, label);
                        }
                        assertBadgeAndByline(m, label, { kind, role, longName: kind === 'upload' });
                    }
                }
                for (const role of ['owner', 'staff']) {
                    const key = `upload-processing-${role}`;
                    await checkProcessingDraft(`${theme} ${width} ${key}`, key);
                    await checkDraftSaves(role);
                    draftCases++;
                }
                await ctx.close();
            }
        }
        assert.strictEqual(cases, 48, 'all 48 mounted Chromium cases ran (3 kinds x 4 roles x 2 widths x 2 themes)');
        assert.strictEqual(interactionCases, 24, 'all 24 owner/staff keyboard interaction cases ran');
        assert.strictEqual(draftCases, 8, 'all 8 processing-draft refresh cases ran (owner/staff x 2 widths x 2 themes)');
        process.stdout.write('watch-owner-title-row-chrome: 48 cases measured in Chrome — recordings, clips and uploads x owner/staff/member/guest x 390/1280 px x dark/light; controls, hat+badge inline without overlap; 24 keyboard cases (click and direct-link #manage: settled focus, rapid Tab, Escape, moving focus away); 8 processing and mounted draft-save cases including both audience control transitions (owner/staff x 390/1280 x Paper/Vibe)\n');
    } finally {
        if (browser) await browser.close().catch(() => {});
        server.close();
        await t.close();
    }
})().catch((e) => { process.stderr.write((e && e.stack || String(e)) + '\n'); process.exit(1); });
