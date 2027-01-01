'use strict';

/**
 * Watch together (plan 204): /api/v1/video/watchable while OpenVibe.Live is down. A recording's or clip's lookup Live
 * did not answer (a 5xx, a dropped connection, not JSON) is a 503 problem with Retry-After, never the 404
 * "video.not_watchable" Chat shows as "can't be watched", and it is never kept: the next try asks Live again and gets
 * the real answer. Live's own 404 stays a 404.
 */

const assert = require('node:assert/strict');
const http = require('node:http');
const { boot, check, done } = require('./helpers/boot');

const site = 'https://openvibe.video';
const watchable = '/api/v1/video/watchable';
const down = new Map();   // Live path → 'error' | 'drop' | 'busy' | 'html': how the fake Live fails it while set

function request(base, path) {
    return new Promise((resolve, reject) => {
        http.get(base + path, { headers: { host: 'openvibe.video' } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
            });
            res.on('error', reject);
        }).on('error', reject);
    });
}

async function startLive() {
    const vod = (id) => ({ id, title: `Recording ${id}`, username: 'reader', duration_seconds: 60, visibility: 'public', playback_url: `https://openvibe.media/v/${id}` });
    const clip = (id) => ({ id, title: `Clip ${id}`, username: 'reader', duration_seconds: 20, visibility: 'public', file_url: `https://openvibe.media/c/${id}` });
    let asked = 0;
    const server = http.createServer((req, res) => {
        const { pathname } = new URL(req.url, 'http://127.0.0.1');
        if (/^\/api\/(vods|clips)\/\d+$/.test(pathname)) asked++;
        const how = down.get(pathname);
        if (how === 'drop') return req.socket.destroy();
        if (how === 'error') return res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"boom"}');
        if (how === 'busy') return res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '7' }).end('{"error":"busy"}');
        if (how === 'html') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Bad gateway</h1>');
        let m = /^\/api\/vods\/(7\d)$/.exec(pathname);
        if (m) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ vod: vod(Number(m[1])), clips: [] }));
        m = /^\/api\/clips\/(8\d)$/.exec(pathname);
        if (m) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ clip: clip(Number(m[1])) }));
        return res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not found"}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${server.address().port}`, asked: () => asked, close: () => new Promise((resolve) => server.close(resolve)) };
}

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: site, MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live' } });
    const q = (page) => request(t.base, `${watchable}?url=${encodeURIComponent(page)}`);
    const spec = (await request(t.base, '/openapi.json')).json();
    const saysDown = (r, what) => {
        assert.equal(r.status, 503, `${what}: ${r.status} ${r.text}`);
        assert.equal(r.headers['content-type'].split(';')[0], 'application/problem+json');
        assert.equal(r.headers['cache-control'], 'no-store', `${what}: not kept by anyone`);
        assert.ok(Number(r.headers['retry-after']) > 0, `${what}: says when to try again`);
        const body = r.json();
        assert.equal(body.status, 503);
        assert.equal(body.code, 'video.source_unavailable');
        assert.notEqual(body.code, 'video.not_watchable', `${what}: never the "can't be watched" answer`);
        return body;
    };
    try {
        await check('Live failing a recording\'s lookup is a 503, not the "not watchable" 404', async () => {
            down.set('/api/vods/71', 'error');
            saysDown(await q(`${site}/v/71`), 'a 500 from Live');
            down.set('/api/vods/72', 'drop');
            saysDown(await q(`${site}/v/72`), 'Live dropping the connection');
            down.set('/api/vods/73', 'html');
            saysDown(await q(`${site}/v/73`), 'Live answering not JSON');
        });

        await check('a clip, and a recording\'s old OpenVibe.Live address, the same', async () => {
            down.set('/api/clips/81', 'error');
            saysDown(await q(`${site}/c/81`), 'a clip');
            down.set('/api/clips/82', 'drop');
            saysDown(await q('https://openvibe.live/clip/82'), 'a clip\'s old Live address');
            down.set('/api/vods/74', 'error');
            saysDown(await q('https://openvibe.live/vod/74'), 'a recording\'s old Live address');
        });

        await check('Live naming a wait passes it on as Retry-After', async () => {
            down.set('/api/vods/75', 'busy');
            const r = await q(`${site}/v/75`);
            saysDown(r, 'Live busy');
            assert.equal(r.headers['retry-after'], '7');
        });

        await check('two at once during the outage both say "did not answer"', async () => {
            down.set('/api/vods/76', 'error');
            const before = live.asked();
            const [a, b] = await Promise.all([q(`${site}/v/76`), q(`${site}/v/76`)]);
            saysDown(a, 'the first');
            saysDown(b, 'the second');
            assert.equal(live.asked(), before + 1, 'one lookup for the two');
        });

        await check('the 503 is never kept: once Live is back the same link plays', async () => {
            down.delete('/api/vods/71');
            down.delete('/api/clips/81');
            const before = live.asked();
            const one = await q(`${site}/v/71`);
            assert.equal(one.status, 200, one.text);
            assert.equal(one.json().file_url, 'https://openvibe.media/v/71');
            const clip = await q(`${site}/c/81`);
            assert.equal(clip.status, 200, clip.text);
            assert.equal(clip.json().file_url, 'https://openvibe.media/c/81');
            assert.ok(live.asked() >= before + 2, 'Live was asked again');
        });

        await check('warm-busy: a link that played says "did not answer" once its minute is out, not the old 200', async () => {
            const realNow = Date.now;
            const at = realNow();   // before the first answer is kept, so at + 59 999 ms is still inside its minute
            try {
                const warm = await q(`${site}/v/77`);
                assert.equal(warm.status, 200, warm.text);
                down.set('/api/vods/77', 'busy');
                let before = live.asked();
                Date.now = () => at + 59_999;
                const kept = await q(`${site}/v/77`);
                assert.equal(kept.status, 200, `inside the minute the kept answer: ${kept.status} ${kept.text}`);
                assert.equal(live.asked(), before, 'inside the minute Live is not asked');
                Date.now = () => at + 600_000;
                before = live.asked();
                const busy = await q(`${site}/v/77`);
                saysDown(busy, 'a warm link while Live is busy');
                assert.equal(busy.headers['retry-after'], '7', 'Live\'s own wait');
                assert.ok(live.asked() > before, 'Live was asked, not an old answer served');
                before = live.asked();
                saysDown(await q(`${site}/v/77`), 'the next try');
                assert.ok(live.asked() > before, 'the 503 was not kept: the next try asks Live again');
                down.delete('/api/vods/77');
                const back = await q(`${site}/v/77`);
                assert.equal(back.status, 200, back.text);
            } finally {
                Date.now = realNow;
                down.delete('/api/vods/77');
            }
        });

        await check('Live\'s own 404 is still "not watchable"', async () => {
            const r = await q(`${site}/v/99`);
            assert.equal(r.status, 404, r.text);
            assert.equal(r.json().code, 'video.not_watchable');
            assert.equal((await q(`${site}/c/99`)).status, 404);
        });

        await check('the published API documents the 503 as a problem', async () => {
            const doc = spec.paths[watchable].get.responses[503];
            assert.ok(doc, 'a documented 503');
            assert.ok(doc.content['application/problem+json'], 'as problem+json');
        });
    } finally {
        await t.close?.();
        await live.close();
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
