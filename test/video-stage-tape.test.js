'use strict';
/**
 * A robot's stage game over its stream's recording (Maticus, 12-04: "stage games are missing from VODs"). OpenVibe.Bot
 * keeps a running game on tape; Live's VOD answer names its player and the video's seconds in live time
 * (stage_tape { url, segments }); the watch page hands that to public/js/vod-stage.js, which frames Bot's player over the
 * video and tells it the time. Only Bot's own origin is framed.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');
const { tapeTimeAt } = require('../public/js/vod-stage.js');

const TAPE = 'https://openvibe.bot/stage/tape/rob_01M8ZDK1F40YZEKE4A7M9Q2BHH';
const AT = Date.UTC(2026, 11, 4, 9, 0, 0);

function startLive() {
    const base = { duration_seconds: 600, created_at: '2026-12-04T09:00:00.000Z', visibility: 'public', username: 'maticus', display_name: 'Maticus' };
    const vods = {
        900: { ...base, id: 900, title: 'Shrimp Quest', playback_url: 'https://openvibe.media/v/900', file_url: 'https://openvibe.media/v/900',
            stage_tape: { url: TAPE, segments: [{ from: 0, to: 600, at: AT }, { from: 'x', at: 1 }] } },
        901: { ...base, id: 901, title: 'Elsewhere', playback_url: 'https://openvibe.media/v/901', file_url: 'https://openvibe.media/v/901',
            stage_tape: { url: 'https://evil.example/stage/tape/rob_01M8ZDK1F40YZEKE4A7M9Q2BHH', segments: [{ from: 0, to: 600, at: AT }] } },
        902: { ...base, id: 902, title: 'A path', playback_url: 'https://openvibe.media/v/902', file_url: 'https://openvibe.media/v/902',
            stage_tape: { url: 'https://openvibe.bot/panel/rob_01M8ZDK1F40YZEKE4A7M9Q2BHH', segments: [{ from: 0, to: 600, at: AT }] } },
        903: { ...base, id: 903, title: 'No robot', playback_url: 'https://openvibe.media/v/903', file_url: 'https://openvibe.media/v/903' },
    };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        const v = /^\/api\/vods\/(\d+)$/.exec(url.pathname);
        if (v) return vods[v[1]] ? json(200, { vod: vods[v[1]], clips: [] }) : json(404, { error: 'not found' });
        return json(404, { error: 'not found' });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

const get = (base, p) => new Promise((resolve, reject) => {
    const u = new URL(base + p);
    http.get({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { Host: 'openvibe.video' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
});

(async () => {
    await check('the video\'s second → the time it showed live: inside a part, between parts nothing (0)', () => {
        const segs = [{ from: 0, to: 120, at: AT }, { from: 120, to: 180, at: AT + 300000 }, { from: 180, to: null, at: AT + 900000 }];
        assert.strictEqual(tapeTimeAt(segs, 0), AT);
        assert.strictEqual(tapeTimeAt(segs, 61.5), AT + 61500);
        assert.strictEqual(tapeTimeAt(segs, 130), AT + 310000, 'the second part, after the gap');
        assert.strictEqual(tapeTimeAt(segs, 5000), AT + 900000 + 4820000, 'an open end runs on');
        assert.strictEqual(tapeTimeAt([{ from: 10, to: 20, at: AT }], 25), 0);
        assert.strictEqual(tapeTimeAt(null, 1), 0);
    });

    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live' } });
    try {
        await check('a bound channel\'s recording hands the player Bot\'s tape and its segments; the page may frame Bot', async () => {
            const r = await get(t.base, '/v/900');
            assert.strictEqual(r.status, 200);
            const m = /<script type="application\/json" data-ovv-stage>([^<]*)<\/script>/.exec(r.text);
            assert.ok(m, 'the tape rides beside the player');
            assert.deepStrictEqual(JSON.parse(m[1]), { url: TAPE, segments: [{ from: 0, to: 600, at: AT }] }, 'a broken segment is left out');
            assert.ok(r.text.indexOf('data-ovv-stage') > r.text.indexOf('data-ovv-video') && r.text.indexOf('data-ovv-stage') < r.text.indexOf('<h1'), 'inside the player wrap');
            assert.match(r.text, /js\/vod-stage\.js/);
            assert.match(String(r.headers['content-security-policy']), /frame-src[^;]*https:\/\/openvibe\.bot/);
        });

        await check('only Bot\'s own tape player is framed: another site or another Bot page is not; no robot, nothing', async () => {
            for (const id of [901, 902, 903]) {
                const r = await get(t.base, `/v/${id}`);
                assert.strictEqual(r.status, 200);
                assert.ok(!r.text.includes('data-ovv-stage'), `vod ${id}`);
            }
        });

        await check('video.js hands the player to vod-stage.js, which frames it see-through and tells it the time from this page only', () => {
            const video = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'video.js'), 'utf8');
            assert.match(video, /if \(window\.VodStage\) window\.VodStage\.attach\(video, \{ root: overlay \|\| undefined \}\);/);
            const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'vod-stage.js'), 'utf8');
            assert.match(js, /frame\.contentWindow\.postMessage\(msg, origin\)/, 'to Bot\'s origin, never *');
            assert.match(js, /frame\.className = 'ovv-stage-tape';/, 'not .ovv-stage: that is the watch page\'s own layout (display: contents on a phone)');
            assert.match(js, /if \(e\.origin !== origin \|\| e\.source !== frame\.contentWindow\) return;/);
            const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
            assert.match(css, /\.ovv-stage-tape \{[^}]*color-scheme: light;[^}]*pointer-events: none;/, 'the same scheme as Bot\'s tape page, or the frame is painted solid');
        });
    } finally {
        await t.close();
        await live.close();
    }
    done();
})();
