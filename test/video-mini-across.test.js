'use strict';
/**
 * The small player across sites (plan 216, openvibe-shared mini.js): with MEDIAHUB_VIDEO_MINI_ACROSS unset (the
 * default, production) no watch page names another site and no video is marked; with it set, the mini.js tag names
 * the sites (data-across) and only a public, ready recording or clip with no content labels in force (main's partyPlayable rule) is marked
 * data-ov-mini-public. Unlisted, labelled and not-ready ones never are.
 *   node test/video-mini-across.test.js
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const configLib = require('../server/config');

// ── The switch ──────────────────────────────────────────────────────────────────────────────────────────────────────
assert.deepStrictEqual(configLib.load({}).video.miniAcross, [], 'off unless named');
assert.deepStrictEqual(configLib.load({ MEDIAHUB_VIDEO_MINI_ACROSS: ' OpenVibe.Live, openvibe.video openvibe.live ' }).video.miniAcross, ['openvibe.live', 'openvibe.video'], 'lower case, each once, spaces or commas');
assert.deepStrictEqual(configLib.load({ MEDIAHUB_VIDEO_MINI_ACROSS: 'evil.example openvibe.live.evil.example "><script> https://openvibe.tv' }).video.miniAcross, [], 'only plain openvibe.<word> hosts');

/** A Live with a public, an unlisted and a labelled recording, and a public and an unlisted clip. */
function startLive() {
    const base = { duration_seconds: 30, created_at: '2026-12-01T10:00:00.000Z', username: 'kim', display_name: 'Kim', is_recording: false };
    const vods = {
        501: { ...base, id: 501, title: 'Harbour at night', playback_url: 'https://openvibe.media/v/501', visibility: 'public' },
        502: { ...base, id: 502, title: 'Only with the link', playback_url: 'https://openvibe.media/v/502', visibility: 'unlisted' },
        503: { ...base, id: 503, title: 'Labelled', playback_url: 'https://openvibe.media/v/503', visibility: 'public', content_labels: { labels: ['flashing'], suggested: [] } },
        504: { ...base, id: 504, title: 'Still processing', playback_url: 'https://openvibe.media/v/504', visibility: 'public', status: 'processing' },
    };
    const clips = {
        601: { ...base, id: 601, vod_id: 501, title: 'The boats', start_time: 5, end_time: 15, duration_seconds: 10, playback_url: 'https://openvibe.media/c/601', visibility: 'public' },
        602: { ...base, id: 602, vod_id: 501, title: 'A quiet clip', start_time: 5, end_time: 15, duration_seconds: 10, playback_url: 'https://openvibe.media/c/602', visibility: 'unlisted' },
    };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        const m = /^\/api\/(vods|clips)\/(\d+)$/.exec(url.pathname);
        if (m) {
            const item = (m[1] === 'vods' ? vods : clips)[m[2]];
            if (!item) return json(404, { error: 'not found' });
            return json(200, m[1] === 'vods' ? { vod: item, clips: [] } : { clip: item });
        }
        return json(404, { error: 'not found' });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

/** A GET on the video host (Node's fetch drops Host). */
function video(baseUrl, path) {
    return new Promise((resolve, reject) => {
        const u = new URL(baseUrl + path);
        http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Host: 'openvibe.video' } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}

const miniTag = (text) => (/<script src="[^"]*\/mini\.js[^"]*"[^>]*><\/script>/.exec(text) || [''])[0];
const playerTag = (text) => (/<video class="ovv-player"[^>]*>/.exec(text) || [''])[0];

async function withApp(across, fn) {
    const live = await startLive();
    const env = { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url };
    if (across !== null) env.MEDIAHUB_VIDEO_MINI_ACROSS = across;
    const t = await boot({ env });
    try { await fn((p) => video(t.base, p)); } finally { await t.close(); await live.close(); }
}

(async () => {
    await withApp(null, async (get) => {
        await check('off by default: no site named, no video marked, the small player as before', async () => {
            for (const p of ['/v/501', '/c/601', '/']) {
                const r = await get(p);
                assert.strictEqual(r.status, 200, `${p}: ${r.text.slice(0, 300)}`);
                assert.ok(miniTag(r.text), `${p} loads mini.js`);
                assert.ok(!r.text.includes('data-across'), `${p} names no other site`);
                assert.ok(!r.text.includes('data-ov-mini-public'), `${p} marks nothing public`);
            }
            assert.match(playerTag((await get('/v/501')).text), / data-ov-mini data-ov-mini-title="Harbour at night"/, 'the small player still takes it on this site');
        });
    });

    await withApp('openvibe.video openvibe.live', async (get) => {
        await check('on: every page names the sites on the mini.js tag', async () => {
            for (const p of ['/v/501', '/c/601', '/']) {
                const r = await get(p);
                assert.strictEqual(r.status, 200, `${p}: ${r.text.slice(0, 300)}`);
                assert.match(miniTag(r.text), / data-across="openvibe\.video openvibe\.live" defer>/, `${p} names both sites`);
            }
        });

        await check('on: a public recording and a public clip are marked public', async () => {
            const v = playerTag((await get('/v/501')).text);
            assert.match(v, / data-ov-mini data-ov-mini-title="Harbour at night"[^>]* data-ov-mini-src="https:\/\/openvibe\.media\/v\/501" data-ov-mini-public[ >]/, v);
            const c = playerTag((await get('/c/601')).text);
            assert.match(c, / data-ov-mini data-ov-mini-title="The boats"[^>]* data-ov-mini-public[ >]/, c);
        });

        await check('on: unlisted, labelled and not-ready videos stay on this site (the Watch together rule)', async () => {
            for (const p of ['/v/502', '/c/602', '/v/503', '/v/504']) {
                const r = await get(p);
                assert.strictEqual(r.status, 200, `${p}: ${r.text.slice(0, 300)}`);
                const tag = playerTag(r.text);
                assert.ok(tag.includes(' data-ov-mini '), `${p} still has the small player here`);
                assert.ok(!tag.includes('data-ov-mini-public'), `${p} is not marked public: ${tag}`);
            }
        });
    });
    done();
})().catch((err) => { console.error(err); process.exit(1); });
