'use strict';
/**
 * The agent layer (openvibe-shared/agent-layer) on openvibe.video: /.well-known/agent.json, and a Markdown twin of
 * the home, a recording's and a clip's watch page. A twin is the page's own render, so it cannot drift; a twin
 * request (a .md path, ?format=markdown or an explicit text/markdown preference) is the only thing the layer
 * answers — a browser's request is the app's own page, because a watch page is not one page (the owner's Manage
 * panel, a signed-in person's playlist form) and the layer renders every page signed out.
 */
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const WATCH_102 = crypto.createHash('sha256').update('watch:102').digest('base64url').slice(0, 11);
/** Seed the stand-in Media server's watch-id table with one VOD, as a real upload/recording would be. */
const seedWatch = (media, id, title) => media.vods.set(id, { id, watch_id: WATCH_102, title, visibility: 'public', status: 'ready', user_id: 1, deleted: false });

const LONG_NAME = 'a'.repeat(31) + 'z';   // 32 characters, the longest name Live gives a channel
const usernameOf = (auth) => {
    const tok = String(auth || '').replace(/^Bearer /, '');
    try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8')).username || null; } catch { return null; }
};

function startLive() {
    const vods = {
        101: { id: 101, title: 'Kim stream', description: 'First', duration_seconds: 3600, created_at: '2026-10-12T10:00:00.000Z', playback_url: 'https://openvibe.media/v/101', visibility: 'public', username: 'kim', display_name: 'Kim' },
        102: { id: 102, watch_id: WATCH_102, title: 'Kim watch stream', description: 'Second', duration_seconds: 600, created_at: '2026-10-12T10:30:00.000Z', playback_url: 'https://openvibe.media/v/102', visibility: 'public', username: 'kim', display_name: 'Kim' },
        103: { id: 103, title: 'Kim private', description: '', duration_seconds: 20, created_at: '2026-10-12T09:00:00.000Z', playback_url: 'https://openvibe.media/v/103', visibility: 'private', username: 'kim', display_name: 'Kim' },
        // Channels at Live's shortest and longest names (1-32 characters, live-client.js isUsername).
        104: { id: 104, title: 'Ki stream', description: '', duration_seconds: 20, created_at: '2026-10-11T09:00:00.000Z', playback_url: 'https://openvibe.media/v/104', visibility: 'public', username: 'ki', display_name: 'Ki' },
        105: { id: 105, title: 'Long name stream', description: '', duration_seconds: 20, created_at: '2026-10-11T08:00:00.000Z', playback_url: 'https://openvibe.media/v/105', visibility: 'public', username: LONG_NAME, display_name: 'Long' },
    };
    const clips = {
        201: { id: 201, vod_id: 101, title: 'Kim clip', start_time: 5, end_time: 15, duration_seconds: 10, playback_url: 'https://openvibe.media/c/201', visibility: 'public', username: 'kim', display_name: 'Kim' },
    };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const who = usernameOf(req.headers.authorization);
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        const m = /^\/api\/(vods|clips)\/(\d+)$/.exec(url.pathname);
        if (m) {
            const item = (m[1] === 'vods' ? vods : clips)[m[2]];
            if (!item) return json(404, { error: 'not found' });
            if (item.visibility === 'private' && !(who && who === item.username)) return json(404, { error: 'not found' });
            return json(200, m[1] === 'vods' ? { vod: item, clips: [] } : { clip: item });
        }
        if (url.pathname === '/api/vods/101/memories') return json(200, { memories: [{ offset_seconds: 10, description: 'Intro setup' }, { offset_seconds: 30, description: 'The middle part' }] });
        if (url.pathname === '/api/vods/102/memories') return json(200, { memories: [{ offset_seconds: 10, description: 'Watch intro' }, { offset_seconds: 30, description: 'Watch middle' }] });
        // A channel's list is that person's (?username=), as Live answers it; without one, everyone's.
        const byName = (x) => !url.searchParams.get('username') || x.username === url.searchParams.get('username');
        if (url.pathname === '/api/vods') return json(200, { vods: Object.values(vods).filter((v) => v.visibility === 'public' && byName(v)), hasMore: false });
        if (url.pathname === '/api/clips') return json(200, { clips: Object.values(clips).filter((c) => c.visibility === 'public' && byName(c)) });
        return json(404, { error: 'not found' });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)), setVisibility: (id, v) => { if (vods[id]) vods[id].visibility = v; } })));
}

function vreq(base, path, { method = 'GET', cookie, host = 'openvibe.video', accept } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const h = { Host: host };
        if (cookie) h.cookie = cookie;
        if (accept) h.accept = accept;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    seedWatch(t.media, 102, 'Kim watch stream');
    const kim = t.network.addUser('kim');
    const kimCookie = t.signIn(kim);

    await check('the manifest is the video host\'s own', async () => {
        const r = await vreq(t.base, '/.well-known/agent.json');
        assert.strictEqual(r.status, 200);
        assert.ok(/^application\/json/.test(r.headers['content-type']), 'JSON');
        const d = JSON.parse(r.text);
        assert.strictEqual(d.id, 'video');
        assert.strictEqual(d.site, 'openvibe.video');
        assert.strictEqual(d.home, 'https://openvibe.video');
        assert.strictEqual(d.api, 'https://openvibe.video/api/v1/video', 'the API is absolute, on this host');
        assert.strictEqual(d.llms, 'https://openvibe.video/llms.txt');
        assert.strictEqual(d.sitemap, 'https://openvibe.video/sitemap.xml');
        assert.deepStrictEqual(d.policy.auth, ['none', 'Network OIDC']);
        // AGT-4: the id rule of the watch pages, as the pages behave (a private or missing id is a 404 below).
        assert.deepStrictEqual(d.policy.stableIds.map((x) => [x.kind, x.url]), [
            ['recording', 'https://openvibe.video/watch?v={id}'],
            ['clip', 'https://openvibe.video/watch?v={id}'],
            ['upload', 'https://openvibe.video/watch?v={id}'],
        ], 'one watch address for all three kinds of video');
        assert.ok(d.policy.stableIds.every((x) => /never reused/.test(x.id) && /404/.test(x.gone)));
        const drive = await vreq(t.base, '/.well-known/agent.json', { host: 'openvibe.download' });
        assert.strictEqual(drive.status, 200, 'the drive answers with its own manifest');
        const dd = JSON.parse(drive.text);
        assert.strictEqual(dd.id, 'download', 'the drive does not answer with the video manifest');
        assert.strictEqual(dd.site, 'openvibe.download');
    });

    await check('neither manifest names a search address its host answers with a 404', async () => {
        for (const host of ['openvibe.video', 'openvibe.download']) {
            const d = JSON.parse((await vreq(t.base, '/.well-known/agent.json', { host })).text);
            const served = (await vreq(t.base, '/.well-known/search?q=kim', { host })).status;
            assert.ok(!('search' in d) || served !== 404, `${host}: the manifest names ${d.search}, which answers ${served}`);
            assert.ok(!('search' in d), `${host}: no /.well-known/search is routed on this host, so the manifest names none`);
        }
    });

    await check('a recording\'s twin is the page\'s own render', async () => {
        const r = await vreq(t.base, '/v/101.md');
        assert.strictEqual(r.status, 200);
        assert.ok(/^text\/markdown/.test(r.headers['content-type']), 'markdown');
        assert.ok(r.text.startsWith('---\ntitle: '), 'front matter first');
        assert.ok(r.text.includes('canonical: "https://openvibe.video/v/101"'), 'the twin names its page');
        assert.ok(r.text.includes('# Kim stream'), 'the page\'s own title');
        assert.ok(r.text.includes('First'), 'and its description');
        const clip = await vreq(t.base, '/c/201.md');
        assert.strictEqual(clip.status, 200);
        assert.ok(clip.text.includes('# Kim clip') && clip.text.includes('canonical: "https://openvibe.video/c/201"'), 'a clip has its twin too');
        const home = await vreq(t.base, '/index.md');
        assert.strictEqual(home.status, 200);
        assert.ok(home.text.includes('canonical: "https://openvibe.video/"'), 'and so does the home');
    });

    await check('the HTML page names its twin, in the head and the Link header', async () => {
        const r = await vreq(t.base, '/v/101');
        assert.strictEqual(r.status, 200);
        assert.ok(/<link rel="alternate" type="text\/markdown" href="https:\/\/openvibe\.video\/v\/101\.md">/.test(r.text), 'the head names the twin');
        assert.ok(/<link rel="describedby" href="\/llms\.txt">/.test(r.text), 'and llms.txt');
        assert.ok(r.headers.link.includes('<https://openvibe.video/v/101.md>; rel="alternate"; type="text/markdown"'), 'the Link header too');
        assert.ok(!(await vreq(t.base, '/search')).headers.link, 'a page with no twin claims none');
    });

    await check('a /watch?v= page and its moment twin: head and Link name the watch twin, query included', async () => {
        const watchPath = `/watch?v=${WATCH_102}`;
        const momentPath = `${watchPath}&t=10`;
        const page = await vreq(t.base, watchPath);
        assert.strictEqual(page.status, 200, page.text.slice(0, 200));
        assert.ok(page.text.includes(`<link rel="alternate" type="text/markdown" href="https://openvibe.video/watch.md?v=${WATCH_102}">`), 'the HTML head names the /watch twin');
        assert.ok(page.headers.link.includes(`<https://openvibe.video/watch.md?v=${WATCH_102}>; rel="alternate"; type="text/markdown"`), 'the Link header names the /watch twin too');
        const twin = await vreq(t.base, `/watch.md?v=${WATCH_102}`);
        assert.strictEqual(twin.status, 200);
        assert.ok(/^text\/markdown/.test(twin.headers['content-type']), 'markdown');
        assert.ok(twin.text.includes('# Kim watch stream') && twin.text.includes(`canonical: "https://openvibe.video${watchPath}"`), 'the watch twin names the page');
        const momentPage = await vreq(t.base, momentPath);
        assert.strictEqual(momentPage.status, 200);
        assert.ok(momentPage.text.includes(`<link rel="alternate" type="text/markdown" href="https://openvibe.video/watch.md?v=${WATCH_102}&amp;t=10">`), 'the moment page names its own twin');
        assert.ok(momentPage.headers.link.includes(`<https://openvibe.video/watch.md?v=${WATCH_102}&t=10>; rel="alternate"; type="text/markdown"`), 'and the Link header carries the moment query');
        const moment = await vreq(t.base, `/watch.md?v=${WATCH_102}&t=10`);
        assert.strictEqual(moment.status, 200);
        assert.ok(/^text\/markdown/.test(moment.headers['content-type']), 'moment markdown');
        assert.ok(moment.text.includes('title: "Watch intro — Kim watch stream') && moment.text.includes(`canonical: "https://openvibe.video${momentPath}"`), 'the moment twin carries its chapter title and canonical');
        const pref = await vreq(t.base, watchPath, { accept: 'text/markdown' });
        assert.strictEqual(pref.status, 200);
        assert.ok(/^text\/markdown/.test(pref.headers['content-type']) && pref.text.includes('# Kim watch stream'), 'a markdown preference on /watch gets the twin');
    });

    await check('a moment twin (M45): the chapter strip rides in the Markdown, only while the recording is listed-public', async () => {
        const at = await vreq(t.base, '/v/101.md?t=10');
        assert.strictEqual(at.status, 200);
        assert.ok(/^text\/markdown/.test(at.headers['content-type']), 'markdown');
        assert.ok(at.text.includes('title: "Intro setup — Kim stream') && at.text.includes('canonical: "https://openvibe.video/v/101?t=10"'), 'the moment titles the twin and canonicals to the moment');
        const between = await vreq(t.base, '/v/101.md?t=11');
        assert.ok(!between.text.includes('Intro setup — Kim stream'), 'between chapters the twin is the plain page');
        live.setVisibility(101, 'unlisted');
        const unlistedText = (await vreq(t.base, '/v/101.md?t=10')).text;
        live.setVisibility(101, 'public');
        assert.ok(!unlistedText.includes('Intro setup — Kim stream'), 'unlisted: no moment in the twin either');
    });

    await check('a preference for markdown gets the twin from the page path', async () => {
        const r = await vreq(t.base, '/v/101', { accept: 'text/markdown' });
        assert.strictEqual(r.status, 200);
        assert.ok(/^text\/markdown/.test(r.headers['content-type']), 'markdown, not HTML');
        assert.ok(r.text.includes('# Kim stream'));
        const q = await vreq(t.base, '/v/101?format=markdown');
        assert.ok(/^text\/markdown/.test(q.headers['content-type']), '?format=markdown is the twin');
    });

    await check('a signed-in page is never replaced by the signed-out render', async () => {
        const mine = await vreq(t.base, '/v/101', { cookie: kimCookie });
        assert.strictEqual(mine.status, 200);
        assert.ok(mine.text.includes('Edit this recording'), 'the owner panel is still there');
        assert.ok(mine.headers.link.includes('/v/101.md'), 'and the page still names its twin');
        // The twin itself is the signed-out render: it carries no owner controls, whoever asks.
        const twin = await vreq(t.base, '/v/101.md', { cookie: kimCookie });
        assert.ok(!twin.text.includes('Edit this recording'), 'the twin is public and signed out');
    });

    await check('a private recording and a missing page have no twin', async () => {
        assert.strictEqual((await vreq(t.base, '/v/103.md')).status, 404, 'a private recording is not a twin');
        assert.strictEqual((await vreq(t.base, '/v/999.md')).status, 404, 'nor is a missing one');
        assert.strictEqual((await vreq(t.base, '/v/999')).status, 404, 'and the page is a real 404');
        assert.strictEqual((await vreq(t.base, '/v/103')).status, 404, 'a private recording\'s page is a 404 to anyone else, as the manifest says');
    });

    await check('every channel Live answers has a Markdown copy, and only those', async () => {
        // Live's names are 1-32 of A-Z a-z 0-9 _ (live-client.js isUsername); the copy took only 3-24 before.
        for (const name of ['kim', 'ki', LONG_NAME]) {
            const page = await vreq(t.base, `/@${name}`);
            assert.strictEqual(page.status, 200, `/@${name}`);
            assert.ok(page.text.includes(`<link rel="alternate" type="text/markdown" href="https://openvibe.video/@${name}.md">`), `/@${name}: the head names its Markdown copy`);
            assert.ok(String(page.headers.link || '').includes(`<https://openvibe.video/@${name}.md>; rel="alternate"; type="text/markdown"`), `/@${name}: and the Link header`);
            const twin = await vreq(t.base, `/@${name}.md`);
            assert.strictEqual(twin.status, 200, `/@${name}.md`);
            assert.ok(/^text\/markdown/.test(twin.headers['content-type']), `/@${name}.md is Markdown`);
            assert.ok(twin.text.includes(`canonical: "https://openvibe.video/@${name}"`), `/@${name}.md names its page`);
        }
        // A name Live does not answer has no copy (the layer's plain 404): a dot, a doubled .md, 33 characters, a path below.
        for (const path of ['/@a.b.md', '/@kim.md.md', `/@${LONG_NAME}x.md`, '/@kim/more.md']) {
            const r = await vreq(t.base, path);
            assert.strictEqual(r.status, 404, path);
            assert.ok(!r.text.includes('canonical:') && !r.text.includes('@kim'), `${path} is a plain not-found, not a copy of a page`);
        }
        const tooLong = await vreq(t.base, `/@${LONG_NAME}x`);
        assert.strictEqual(tooLong.status, 404, 'a 33-character name has no page');
        assert.ok(!String(tooLong.headers.link || '').includes('text/markdown'), 'and claims no copy');
        const { isTwinPath } = require('../server/video/agent-pages');
        for (const p of ['/@k', '/@ki', '/@kim', `/@${LONG_NAME}`, `/@${LONG_NAME}.md`]) assert.ok(isTwinPath(p), p);
        for (const p of ['/@', '/@a.b', `/@${LONG_NAME}x`, '/@kim/more', '/@ki-m']) assert.ok(!isTwinPath(p), p);
    });

    await live.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
