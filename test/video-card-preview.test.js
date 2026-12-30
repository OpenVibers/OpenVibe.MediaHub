'use strict';
/**
 * Every video card plays the one shared preview (openvibe-shared ov-card-preview.js, the owner's ask 57): card() marks
 * article.ovv-card with Live's preview_url / preview_webm_url (a recording or clip) or its DVR playlist plus
 * data-ov-preview-auto (a live card), and .ovv-card-media with data-ov-preview-box; a playlist row the same. A card
 * without a preview, or with a content label, stays a picture. A page with such a card loads the shared file and
 * video-cards.js, which names the vendored hls.js; a page without one loads neither.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const P = 'https://openvibe.media/p';
const at = (h) => new Date(Date.parse('2026-12-28T12:00:00.000Z') - h * 3600000).toISOString();
const VODS = [
    { id: 1, title: 'With preview', preview_url: `${P}/v1.mp4`, preview_webm_url: `${P}/v1.webm` },
    { id: 2, title: 'No preview' },
    { id: 3, title: 'Labelled', preview_url: `${P}/v3.mp4`, content_labels: { labels: ['graphic'] } },
    { id: 4, title: 'Bad address', preview_url: 'javascript:alert(1)' },
].map((v, i) => ({ duration_seconds: 600, thumbnail_url: null, username: 'streamer', display_name: 'Streamer', visibility: 'public', created_at: at(i * 2), ...v }));
const CLIPS = [{ id: 100, title: 'A clip', preview_url: `${P}/c100.mp4`, duration_seconds: 20, thumbnail_url: null, username: 'clipper', streamer_username: 'streamer', visibility: 'public', created_at: at(1) }];
const STREAMS = [
    { username: 'onair', title: 'On air', viewer_count: 9, preview_url: 'https://openvibe.media/v/77/dvr.m3u8' },
    { username: 'quiet', title: 'No recording', viewer_count: 1, preview_url: null },
];

function startLive() {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
            if (u.pathname === '/api/vods') return json(200, { vods: VODS, total: VODS.length });
            if (u.pathname === '/api/clips') return json(200, { clips: CLIPS, total: CLIPS.length });
            if (u.pathname === '/api/streams') return json(200, { streams: STREAMS });
            if (u.pathname === '/api/content/feed') return json(200, { items: [], next: null });
            let m = /^\/api\/vods\/(\d+)$/.exec(u.pathname);
            if (m) { const v = VODS.find((x) => x.id === +m[1]); return v ? json(200, { vod: v, clips: [] }) : json(404, {}); }
            m = /^\/api\/clips\/(\d+)$/.exec(u.pathname);
            if (m) { const c = CLIPS.find((x) => x.id === +m[1]); return c ? json(200, { clip: c }) : json(404, {}); }
            return json(404, { error: 'not found' });
        });
        server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, server }));
    });
}

function get(base, path) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Host: 'openvibe.video' } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}
/** Each card's opening tag and its picture link's opening tag, by the card's title. */
function cards(text, open = 'article class="ovv-card"', media = 'ovv-card-media', title = 'ovv-card-title"><a href="[^"]+">') {
    const out = {};
    const re = new RegExp(`<${open}([^>]*)>[\\s\\S]*?<a class="${media}"([^>]*)>[\\s\\S]*?${title}([^<]+)<`, 'g');
    for (const m of text.matchAll(re)) out[m[3].trim()] = { card: m[1], media: m[2] };
    return out;
}
const loadsPreview = (text) => /<script src="\/shared\/ov-card-preview\.js\?v=[^"]+" defer><\/script>/.test(text)
    && /<link rel="stylesheet" href="\/shared\/ov-card-preview\.css\?v=[^"]+">/.test(text)
    && /<script src="\/js\/video-cards\.js\?v=[^"]+" data-hls-src="\/vendor\/hls\.light\.min\.js\?v=[^"]+" defer><\/script>/.test(text);

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_SEARCH_URL: live.url, MEDIAHUB_VIDEO_SEARCH: 'off' } });

    await check('recordings and clips: preview_url and preview_webm_url on the card, the box on its picture', async () => {
        const r = await get(t.base, '/');
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        const c = cards(r.text);
        assert.match(c['With preview'].card, new RegExp(` data-ov-preview="${P}/v1\\.mp4" data-ov-preview-webm="${P}/v1\\.webm"`));
        assert.match(c['With preview'].media, / data-ov-preview-box/);
        assert.doesNotMatch(c['With preview'].card, /data-ov-preview-auto|data-ov-preview-hls/, 'a recording does not play by itself');
        assert.match(c['A clip'].card, new RegExp(` data-ov-preview="${P}/c100\\.mp4"`));
        assert.doesNotMatch(c['A clip'].card, /data-ov-preview-webm/, 'no WebM, no WebM attribute');
        assert.ok(loadsPreview(r.text), 'the page loads the shared preview and video-cards.js with the vendored hls.js');
    });

    await check('a card without a preview, with a label, or with a bad address stays a picture', async () => {
        const c = cards((await get(t.base, '/')).text);
        for (const name of ['No preview', 'Labelled', 'Bad address']) {
            assert.ok(c[name], `${name} is on the page`);
            assert.doesNotMatch(c[name].card, /data-ov-preview/, `${name}: no preview attributes`);
            assert.doesNotMatch(c[name].media, /data-ov-preview-box/, `${name}: no preview box`);
        }
    });

    await check('live cards: the DVR playlist as data-ov-preview-hls and data-ov-preview-auto; none without a recording', async () => {
        const r = await get(t.base, '/?feed=live');
        const c = cards(r.text);
        assert.match(c['On air'].card, / data-ov-preview-hls="https:\/\/openvibe\.media\/v\/77\/dvr\.m3u8" data-ov-preview-auto/);
        assert.doesNotMatch(c['On air'].card, / data-ov-preview="/, 'no MP4 for a live card');
        assert.match(c['On air'].media, / data-ov-preview-box/);
        assert.doesNotMatch(c['No recording'].card, /data-ov-preview/);
    });

    await check('playlist rows: the same attributes on li.ovv-item-row, the box on .ovv-item-media', async () => {
        const kim = t.network.addUser('kim');
        const owner = `user:${kim.subject}`;
        const made = await t.ctx.playlists.create(owner, { title: 'Mix', visibility: 'public', ownerUsername: 'kim' });
        assert.ok(made.ok, JSON.stringify(made));
        for (const [kind, id] of [['vod', 1], ['vod', 2], ['clip', 100], ['vod', 3]]) assert.ok((await t.ctx.playlists.addItem(owner, made.playlist.id, { kind, id })).ok);
        const r = await get(t.base, `/playlists/${made.playlist.id}`);
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        const rows = cards(r.text, 'li class="ovv-item-row"', 'ovv-item-media', 'ovv-item-title" href="[^"]+">');
        assert.match(rows['With preview'].card, new RegExp(` data-ov-preview="${P}/v1\\.mp4" data-ov-preview-webm="${P}/v1\\.webm"`));
        assert.match(rows['With preview'].media, / data-ov-preview-box/);
        // The same row names its channel in Live's display spelling, the handle in other capitals (#890).
        assert.match(r.text, /<li class="ovv-item-row" data-ov-preview="[^"]*\/v1\.mp4"[^>]*>[\s\S]*?With preview<\/a><span class="ovv-meta" data-ov-user="streamer">@Streamer<\/span>/, 'the previewing row shows @Streamer');
        assert.match(rows['A clip'].card, new RegExp(` data-ov-preview="${P}/c100\\.mp4"`));
        assert.doesNotMatch(rows['No preview'].card, /data-ov-preview/);
        assert.doesNotMatch(rows.Labelled.card, /data-ov-preview/, 'a labelled item has no preview in a playlist either');
        assert.ok(loadsPreview(r.text));
    });

    await check('a page without a previewable card loads neither file', async () => {
        const r = await get(t.base, '/no-such-page');
        assert.strictEqual(r.status, 404);
        assert.match(r.text, /<main id="main"/);
        assert.doesNotMatch(r.text, /ov-card-preview\.js|video-cards\.js/);
    });

    await check('the seconds that count are the ones that played: a seek back adds none, a loop that came round does', () => {
        const file = require('path').join(__dirname, '..', 'public', 'js', 'video-cards.js');
        const on = {}; let counted = 0;
        const document = { currentScript: null, addEventListener: (n, f) => { on[n] = f; } };
        const window = { addEventListener() {}, OpenVibeViews: { preview: () => ({ tick: (s) => { counted += s; }, stop() {} }) } };
        require('vm').runInNewContext(require('fs').readFileSync(file, 'utf8'), { window, document });
        const card = { getAttribute: (n) => (n === 'data-ov-view' ? 'live:vod:1' : null) };
        const video = { loop: true, paused: false, seeking: false, duration: 6, currentTime: 0, addEventListener(n, f) { this.tell = f; }, removeEventListener() {} };
        const at = (t, state = {}) => { Object.assign(video, { paused: false, seeking: false, currentTime: t }, state); video.tell(); };
        on['ov:card-preview']({ target: card, detail: { on: true, video } });
        at(1); at(2); assert.strictEqual(counted, 2);
        at(1, { paused: true, seeking: true }); assert.strictEqual(counted, 2, 'a paused seek back played nothing');
        at(2); at(1); assert.strictEqual(counted, 3, 'a step back in the middle played nothing either');
        at(2.9); at(4.8); at(5.8); const before = counted;
        at(0.4); assert.ok(Math.abs(counted - before - 0.4) < 1e-9, 'the loop came round: the new lap counts');
    });

    live.server.close();
    await done(t);
})();
