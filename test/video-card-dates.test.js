'use strict';
/**
 * A video's date is the reader's own day: a recording's or clip's card writes its day as
 * <time datetime="…Z" data-ov-time="date">, which openvibe-shared theme-loader.js rewrites in the reader's time zone.
 * A live card says how long the stream has been on ("started 3 hours ago"): its <time> is data-ov-time="ago", so the
 * loader never puts a bare day in its place. A watch page's facts say a year-old item's day the same way.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const HOUR = 3600000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const VODS = [
    { id: 1, title: 'Fresh recording', created_at: ago(5 * HOUR) },
    { id: 2, title: 'Old recording', created_at: ago(800 * 24 * HOUR) },
].map((v) => ({ duration_seconds: 600, thumbnail_url: null, username: 'streamer', display_name: 'Streamer', visibility: 'public', ...v }));
const CLIPS = [{ id: 100, title: 'A clip', duration_seconds: 20, thumbnail_url: null, username: 'clipper', streamer_username: 'streamer', visibility: 'public', created_at: ago(2 * HOUR) }];
const STARTED = new Date(Date.now() - 3 * HOUR);
// Live's own stream time: 'YYYY-MM-DD HH:MM:SS' in UTC.
const STREAMS = [{ username: 'onair', title: 'On air', viewer_count: 9, started_at: STARTED.toISOString().slice(0, 19).replace('T', ' ') }];

function startLive() {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
            if (u.pathname === '/api/vods') return json(200, { vods: VODS, total: VODS.length });
            if (u.pathname === '/api/clips') return json(200, { clips: CLIPS, total: CLIPS.length });
            if (u.pathname === '/api/streams') return json(200, { streams: STREAMS });
            if (u.pathname === '/api/content/feed') return json(200, { items: [], next: null });
            const m = /^\/api\/vods\/(\d+)$/.exec(u.pathname);
            if (m) { const v = VODS.find((x) => x.id === +m[1]); return v ? json(200, { vod: v, clips: [] }) : json(404, {}); }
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
/** Each card's meta line, by the card's title. */
function metaOf(text) {
    const out = {};
    for (const m of text.matchAll(/<article class="ovv-card"[\s\S]*?class="ovv-card-title"><a href="[^"]+">([^<]+)<\/a><\/h3>([\s\S]*?)<\/article>/g)) out[m[1].trim()] = m[2];
    return out;
}
const timesIn = (s) => [...s.matchAll(/<time datetime="([^"]*)"([^>]*)>([^<]*)<\/time>/g)].map((m) => ({ iso: m[1], attrs: m[2], text: m[3] }));

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_SEARCH_URL: live.url, MEDIAHUB_VIDEO_SEARCH: 'off' } });

    await check('recording and clip cards write their day as data-ov-time="date" with a datetime a browser can read', async () => {
        const r = await get(t.base, '/');
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        const meta = metaOf(r.text);
        for (const [name, when] of [['Fresh recording', VODS[0].created_at], ['Old recording', VODS[1].created_at], ['A clip', CLIPS[0].created_at]]) {
            assert.ok(meta[name], `${name} is on the page`);
            const times = timesIn(meta[name]);
            assert.strictEqual(times.length, 1, `${name}: one date: ${meta[name]}`);
            assert.match(times[0].attrs, /^ data-ov-time="date"$/, `${name}: the reader's day`);
            assert.strictEqual(Date.parse(times[0].iso), Date.parse(when), `${name}: the datetime is the item's own moment`);
        }
    });

    await check('a live card keeps "started … ago": its time is data-ov-time="ago", never "date"', async () => {
        const r = await get(t.base, '/?feed=live');
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        const meta = metaOf(r.text)['On air'];
        assert.ok(meta, 'the live card is on the page');
        assert.doesNotMatch(meta, /data-ov-time="date"/, 'no bare day in place of how long it has been on');
        assert.match(meta, /started <time datetime="[^"]+" data-ov-time="ago">3 hours ago<\/time>/, meta);
        const [time] = timesIn(meta);
        assert.strictEqual(Date.parse(time.iso), Date.parse(STARTED.toISOString().slice(0, 19) + 'Z'), 'the datetime is when the stream started');
    });

    await check('a year-old recording\'s watch page says its day as data-ov-time="date"; a fresh one says how long ago', async () => {
        const old = await get(t.base, '/v/2');
        assert.strictEqual(old.status, 200, old.text.slice(0, 300));
        const line = /<div class="ovv-about-facts">([\s\S]*?)<\/div>/.exec(old.text)[1];
        const times = timesIn(line).filter((x) => / data-ov-time="date"/.test(x.attrs));
        assert.strictEqual(times.length, 1, 'the day is a <time> the loader writes in the reader\'s zone: ' + line);
        assert.strictEqual(Date.parse(times[0].iso), Date.parse(VODS[1].created_at), 'the datetime is the recording\'s own moment');
        assert.match(times[0].text, /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/, 'a day for no-script and crawlers');
        const fresh = /<div class="ovv-about-facts">([\s\S]*?)<\/div>/.exec((await get(t.base, '/v/1')).text)[1];
        assert.match(fresh, /5 hours ago|today/, fresh);
        assert.doesNotMatch(fresh, /data-ov-time="date"/, 'a fresh one says how long ago, the same in every zone');
    });

    live.server.close();
    await done(t);
})();
