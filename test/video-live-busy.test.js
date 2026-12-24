'use strict';
/**
 * Plan 117: when OpenVibe.Live says "busy, come back in N seconds" (503 or 429 with Retry-After, as it does when Media
 * refused to sign a private clip for now), the watch page answers 503 with that Retry-After and loads itself again
 * after the wait, a few times at most. It is never the "No page here" page, which tells the owner the clip is gone.
 * Someone who may not see the item still gets the plain 404, and once Live answers, the page plays.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const CLIP_WATCH = 'CCCCCCCCCCC';
const usernameOf = (auth) => {
    const tok = String(auth || '').replace(/^Bearer /, '');
    try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8')).username || null; } catch { return null; }
};

/** A Live that answers the owner's read of a private item with `busy` ({ status, retryAfter }) while it is set. */
function startLive() {
    const vods = {
        401: { id: 401, title: 'Kim private', duration_seconds: 20, created_at: '2026-12-20T09:00:00.000Z', playback_url: 'https://openvibe.media/v/401', visibility: 'private', username: 'kim', display_name: 'Kim' },
    };
    const clips = {
        301: { id: 301, title: 'Kim private clip', duration_seconds: 10, created_at: '2026-12-20T10:00:00.000Z', playback_url: 'https://openvibe.media/c/301?sig=ok', visibility: 'private', username: 'kim', display_name: 'Kim', status: 'ready' },
    };
    const state = { busy: null, reads: 0 };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const who = usernameOf(req.headers.authorization);
        const fresh = url.searchParams.get('fresh') === '1';
        const json = (status, body, extra = {}) => {
            res.writeHead(status, { 'Content-Type': 'application/json', ...(fresh ? { 'Cache-Control': 'no-store', 'x-ov-fresh-read': '1' } : {}), ...extra });
            res.end(JSON.stringify(body));
        };
        const busyExtra = () => (state.busy && state.busy.retryAfter != null ? { 'Retry-After': String(state.busy.retryAfter) } : {});
        // Comments: Live answers a rate-limited read with 429 + Retry-After while busy is set.
        if (/^\/api\/comments\/(vod|clip)\/\d+$/.test(url.pathname) && req.method === 'GET') {
            if (state.busy) return json(state.busy.status, { error: 'Too many requests' }, busyExtra());
            return json(200, { comments: [], total: 0 });
        }
        const m = /^\/api\/(vods|clips)\/(\d+)$/.exec(url.pathname);
        if (!m || req.method !== 'GET') return json(404, { error: 'not found' });
        const item = (m[1] === 'vods' ? vods : clips)[m[2]];
        // Live checks access first: a stranger or a signed-out read is the missing-item 404, never "busy".
        if (!item || (item.visibility === 'private' && who !== item.username)) return json(404, { error: 'not found' });
        state.reads += 1;
        if (state.busy) return json(state.busy.status, { error: 'Media is busy; try again shortly', retry: true }, busyExtra());
        return json(200, m[1] === 'vods' ? { vod: item, clips: [] } : { clip: item });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise((r) => server.close(r)) })));
}

function vget(base, path, cookie) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const headers = { Host: 'openvibe.video', ...(cookie ? { cookie } : {}) };
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

const refreshOf = (text) => {
    const m = /<meta http-equiv="refresh" content="(\d+);url=([^"]*)">/.exec(text);
    return m ? { seconds: Number(m[1]), url: m[2].replace(/&amp;/g, '&') } : null;
};

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url, MEDIAHUB_VIDEO_SEARCH: 'off' } });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const kimCookie = t.signIn(kim);
    const samCookie = t.signIn(sam);
    // Media names the clip's watch id (the stand-in knows only VODs).
    const resolve = t.ctx.media.watchResolve.bind(t.ctx.media);
    t.ctx.media.watchResolve = async (w) => (w === CLIP_WATCH ? { ok: true, data: { kind: 'clip', id: 301 } } : resolve(w));

    await check('the owner of a private clip whose signing was refused gets 503 + Retry-After and a page that tries again', async () => {
        live.state.busy = { status: 503, retryAfter: 7 };
        const r = await vget(t.base, '/c/301', kimCookie);
        assert.strictEqual(r.status, 503);
        assert.strictEqual(r.headers['retry-after'], '7');
        assert.ok(/no-store/.test(String(r.headers['cache-control'])), 'never kept by a cache');
        assert.ok(!r.text.includes('No page here') && !r.text.includes('does not exist'), 'not the missing page');
        assert.ok(r.text.includes('Busy for a moment') && r.text.includes('tries again in 7 seconds'), 'plain words');
        assert.deepStrictEqual(refreshOf(r.text), { seconds: 7, url: '/c/301?retry=1' }, 'reloads itself after Retry-After');
        assert.ok(/href="\/c\/301\?retry=1"[^>]*>[\s\S]*?Try again now/.test(r.text), 'and offers Try again now');
    });

    await check('the same through the watch address, and two reads at once', async () => {
        live.state.busy = { status: 503, retryAfter: 7 };
        const [a, b] = await Promise.all([vget(t.base, `/watch?v=${CLIP_WATCH}`, kimCookie), vget(t.base, `/watch?v=${CLIP_WATCH}`, kimCookie)]);
        for (const r of [a, b]) {
            assert.strictEqual(r.status, 503);
            assert.strictEqual(r.headers['retry-after'], '7');
            assert.deepStrictEqual(refreshOf(r.text), { seconds: 7, url: `/watch?v=${CLIP_WATCH}&retry=1` });
        }
    });

    await check('the tries are counted, and after three the page stops reloading', async () => {
        live.state.busy = { status: 503, retryAfter: 7 };
        const second = await vget(t.base, '/c/301?retry=2', kimCookie);
        assert.deepStrictEqual(refreshOf(second.text), { seconds: 7, url: '/c/301?retry=3' });
        const last = await vget(t.base, '/c/301?retry=3', kimCookie);
        assert.strictEqual(last.status, 503);
        assert.strictEqual(last.headers['retry-after'], '7');
        assert.strictEqual(refreshOf(last.text), null, 'no more reloads');
        assert.ok(last.text.includes('still busy') && last.text.includes('Try again now'), 'the person can still try');
        const forged = await vget(t.base, '/c/301?retry=-9', kimCookie);
        assert.deepStrictEqual(refreshOf(forged.text), { seconds: 7, url: '/c/301?retry=1' }, 'a bad count starts at one');
    });

    await check('a read Live rate-limited (429) is busy too, and a wait it does not name is 5 s', async () => {
        live.state.busy = { status: 429, retryAfter: 12 };
        const r = await vget(t.base, '/c/301', kimCookie);
        assert.strictEqual(r.status, 503);
        assert.strictEqual(r.headers['retry-after'], '12');
        live.state.busy = { status: 503, retryAfter: 'Wed, 23 Dec 2026 10:00:00 GMT' };
        const dated = await vget(t.base, '/c/301', kimCookie);
        assert.strictEqual(dated.headers['retry-after'], '5');
        live.state.busy = { status: 503, retryAfter: 9000 };
        const huge = await vget(t.base, '/c/301', kimCookie);
        assert.strictEqual(huge.headers['retry-after'], '60', 'at most a minute');
    });

    await check('Live down without a wait is "did not answer" (502), not "not found"', async () => {
        live.state.busy = { status: 502, retryAfter: null };
        const r = await vget(t.base, '/c/301', kimCookie);
        assert.strictEqual(r.status, 502);
        assert.ok(r.text.includes('OpenVibe.Live did not answer') && !r.text.includes('No page here'));
        assert.strictEqual(r.headers['retry-after'], undefined);
    });

    await check('a 503 with no Retry-After is Live down too: "did not answer" (502), no reload', async () => {
        live.state.busy = { status: 503, retryAfter: null };
        const r = await vget(t.base, '/c/301', kimCookie);
        assert.strictEqual(r.status, 502, 'a bare 503 names no wait, so it is not the busy page');
        assert.ok(r.text.includes('OpenVibe.Live did not answer') && !r.text.includes('No page here'));
        assert.strictEqual(r.headers['retry-after'], undefined);
        assert.strictEqual(refreshOf(r.text), null, 'no reload without a wait Live named');
    });

    await check('someone who may not see it still gets the plain 404, busy or not', async () => {
        live.state.busy = { status: 503, retryAfter: 7 };
        for (const cookie of [samCookie, undefined]) {
            const r = await vget(t.base, '/c/301', cookie);
            assert.strictEqual(r.status, 404);
            assert.ok(r.text.includes('No page here'));
            assert.strictEqual(r.headers['retry-after'], undefined);
            assert.strictEqual(refreshOf(r.text), null);
        }
    });

    await check('the recording page answers the same (its owner view)', async () => {
        live.state.busy = { status: 503, retryAfter: 7 };
        const r = await vget(t.base, '/v/401', kimCookie);
        assert.strictEqual(r.status, 503);
        assert.strictEqual(r.headers['retry-after'], '7');
        assert.deepStrictEqual(refreshOf(r.text), { seconds: 7, url: '/v/401?retry=1' });
    });

    await check('a comment read Live rate-limited is 503 + its Retry-After, signed in or out, not a 502', async () => {
        live.state.busy = { status: 429, retryAfter: 12 };
        for (const cookie of [kimCookie, undefined]) {
            const r = await vget(t.base, '/api/v1/video/comments/vod/401', cookie);
            assert.strictEqual(r.status, 503, `busy is "try again", not broken (${cookie ? 'signed in' : 'signed out'})`);
            assert.strictEqual(r.headers['retry-after'], '12', "Live's own wait");
            assert.ok(/no-store/.test(String(r.headers['cache-control'])));
            assert.strictEqual(JSON.parse(r.text).code, 'video.comment.unavailable', 'the stable code');
        }
        live.state.busy = { status: 502, retryAfter: null };
        const down = await vget(t.base, '/api/v1/video/comments/vod/401', kimCookie);
        assert.strictEqual(down.status, 502, 'Live down without a wait stays 502');
        assert.strictEqual(down.headers['retry-after'], undefined);
        live.state.busy = null;
        const ok = await vget(t.base, '/api/v1/video/comments/vod/401', kimCookie);
        assert.strictEqual(ok.status, 200);
    });

    await check('once Live answers, the retried page plays the signed clip', async () => {
        live.state.busy = null;
        const r = await vget(t.base, '/c/301?retry=1', kimCookie);
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('Kim private clip'));
        assert.ok(r.text.includes('https://openvibe.media/c/301?sig=ok'), 'the signed playback URL');
        assert.strictEqual(refreshOf(r.text), null);
    });

    await live.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
