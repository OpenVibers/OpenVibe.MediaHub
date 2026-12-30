'use strict';
// Chapters on the OpenVibe.Video watch page at 390 and 1280 px: the merged chapter list from AI moments, the
// Rundown and stream events renders inside the page width, and tapping a chapter seeks the player to it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { boot } = require('./helpers/boot');

const { skipReason, start, tab } = require('./helpers/chrome');
const skip = skipReason('video-chapters-chrome');
if (skip) {
    process.stdout.write(`video-chapters-chrome: skipped (${skip})\n`);
    process.exit(0);
}

const vod = {
    id: 501, title: 'Chapters on every replay', description: 'A replay with all chapter sources', duration_seconds: 300,
    created_at: '2026-10-12T09:30:00.000Z', thumbnail_url: null, playback_url: 'https://openvibe.media/v/501',
    file_url: 'https://openvibe.media/v/501', visibility: 'public', username: 'streamer', display_name: 'Streamer',
    ai_overview: 'AI overview', ai_transcript_json: null, stream_category: 'Just Chatting',
    stream_id: 2001, stream_started_at: '2026-10-12 09:30:00', stream_ended_at: '2026-10-12 09:35:00',
    view_count: 12, is_recording: false,
};
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The page's own https://openvibe.video assets, fetched from the local test server by Host. */
function localVideoAsset(port, url) {
    const u = new URL(url);
    return new Promise((resolve, reject) => {
        const q = http.request({ hostname: '127.0.0.1', port, path: u.pathname + u.search, headers: { Host: 'openvibe.video' } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        q.on('error', reject);
        q.end();
    });
}

(async () => {
    const realFetch = globalThis.fetch;
    const fetchImpl = async (url, opts) => {
        const u = new URL(String(url));
        if (u.hostname === 'live.test' || u.hostname === 'chat.test') {
            const p = u.pathname;
            if (p === '/api/vods/501') return jsonResponse({ vod, clips: [] });
            if (p === '/api/vods/501/memories') return jsonResponse({ memories: [{ offset_seconds: 20, description: 'AI opening' }, { offset_seconds: 160, description: 'AI demo' }] });
            if (p === '/api/rundown/e/2001') return jsonResponse({ episode: { chapters: [{ sec: 70, title: 'Rundown topic: the plan' }, { sec: 220, title: 'Rundown topic: the next build' }] } });
            if (p === '/api/chat/2001/events') return jsonResponse({ stream_id: 2001, events: [{ id: 1, kind: 'device', device: 'phone', from_device: 'desktop', orientation: 'portrait', timestamp: '2026-10-12T09:32:10Z' }, { id: 2, kind: 'source', from_source: 'camera', to_source: 'screen', timestamp: '2026-10-12T09:33:10Z' }, { id: 3, kind: 'reconnect', gap_s: 25, timestamp: '2026-10-12T09:34:00Z' }] });
            if (p === '/api/chat/2001/replay') return jsonResponse({ messages: [] });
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
    const port = new URL(t.base).port;
    const originHost = `openvibe.video:${port}`;
    const url = `http://${originHost}/v/501`;
    const webm = fs.readFileSync(path.join(__dirname, 'fixtures', 'vod-main.webm'));
    let browser;
    try {
        browser = await start({ args: ['--host-resolver-rules=MAP openvibe.video 127.0.0.1'] });
        for (const width of [390, 1280]) {
            const page = await tab(browser, { width, height: width === 390 ? 844 : 900, routes: [
                { url: /^https:\/\/openvibe\.media\//, respond: () => ({ status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes' }, body: webm }) },
                { url: /^https:\/\/openvibe\.video(?::\d+)?\//, respond: async (req) => {
                    const res = await localVideoAsset(port, req.url);
                    const headers = { ...res.headers };
                    delete headers['content-encoding']; delete headers['content-length']; delete headers['transfer-encoding'];
                    return { status: res.status, headers, body: res.body };
                } },
                { url: /^https:\/\/(?!openvibe\.(?:video|media))/, respond: () => 'abort' },
            ] });
            try {
                await page.goto(url, { until: 'domcontentloaded', timeout: 15000 });
                await page.waitFor(() => !!document.querySelector('.ovv-chapter-list a[data-ovv-chapter]'));
                const seen = await page.evaluate(() => ({
                    titles: [...document.querySelectorAll('.ovv-chapter-list a[data-ovv-chapter]')].map((a) => [Number(a.getAttribute('data-ovv-chapter')), a.querySelector('.ovv-chapter-title').textContent]),
                    overflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
                    box: (() => { const r = document.querySelector('.ovv-chapter-list').getBoundingClientRect(); return { left: r.left, right: r.right, width: window.innerWidth }; })(),
                }));
                assert.deepStrictEqual(seen.titles.map((t) => t[0]), [20, 70, 130, 160, 190, 220, 240], `${width}px chapters in order`);
                assert.ok(seen.titles.some((t) => t[1] === 'Switched desktop → phone · portrait'), `${width}px stream event chapter`);
                assert.ok(seen.overflow <= 1, `${width}px no horizontal overflow (${seen.overflow}px)`);
                assert.ok(seen.box.left >= 0 && seen.box.right <= seen.box.width + 1, `${width}px chapter list fits the viewport`);
                // Tapping a chapter seeks the player and puts ?t= in the address.
                await page.evaluate(() => {
                    window.__seeks = [];
                    const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
                    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
                        configurable: true,
                        get() { return desc.get.call(this); },
                        set(v) { window.__seeks.push(Number(v)); desc.set.call(this, v); },
                    });
                });
                await page.click('.ovv-chapter-list a[data-ovv-chapter="130"]');
                await page.waitFor(() => /[?&]t=130\b/.test(location.search), undefined, { timeout: 5000 });
                const seeks = await page.evaluate(() => window.__seeks.slice());
                assert.ok(seeks.includes(130) || seeks.some((v) => Math.abs(v - 130) < 1), `${width}px click seeks to 130 s (${JSON.stringify(seeks)})`);
            } finally { await page.close(); }
        }
        process.stdout.write('video-chapters-chrome: merged chapters render and seek at 390 and 1280 px\n');
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
    }
})().catch((e) => { process.stderr.write((e && e.stack || String(e)) + '\n'); process.exit(1); });
