'use strict';
/**
 * The video home shows every recording, clip and upload, newest first, a page at a time (the owner's shots, 12-12:
 * "broke filter" on Uploads, which showed "No videos here yet" because its entries said 'upload' and the filter
 * 'uploads'; "not all VODs and clips visible": ten of each and no more, short streams left out). A fake Live holds 30
 * recordings (one two seconds long) and 5 clips; the database 3 uploads.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const HOUR = 3600000;
const T0 = Date.parse('2026-12-12T12:00:00.000Z');
const at = (h) => new Date(T0 - h * HOUR).toISOString();
// Recordings every hour back from T0 (vod 1 the newest); clips at 2.5, 7.5 … hours; uploads at 0.5, 12.5, 40.5 hours.
const VODS = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, title: `Recording ${i + 1}`, created_at: at(i), duration_seconds: i === 4 ? 2 : 600,
    thumbnail_url: null, username: 'streamer', display_name: 'Streamer', view_count: i, visibility: 'public', stream_category: i < 27 ? 'gaming' : 'desktop' }));
const CLIPS = Array.from({ length: 5 }, (_, i) => ({ id: 100 + i, title: `Clip ${i}`, created_at: at(2.5 + i * 5), duration_seconds: 20,
    thumbnail_url: null, username: 'clipper', streamer_username: 'streamer', streamer_display_name: 'Streamer', view_count: 1, visibility: 'public' }));
const UPLOADS = [[1, 0.5], [2, 12.5], [3, 40.5]];
let liveFlag = true;
// The Live client caches a successful list (and serves it stale when Live later fails), but never caches a
// failure, so the down check below reads a page offset no earlier check has read successfully.
let vodsUnavailable = false;
let clipsUnavailable = false;
let facetGate;
const fixtureFacets = [{ value: 'desktop', count: 3 }, { value: 'music', count: 0 }, { value: 'gaming', count: 27 }];

function startLive() {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
            const page = (rows) => { const o = Number(u.searchParams.get('offset')) || 0; const l = Number(u.searchParams.get('limit')) || 20; return rows.slice(o, o + l); };
            if (u.pathname === '/api/vods' && !u.searchParams.get('username') && vodsUnavailable) return json(503, { error: 'busy' });
            if (u.pathname === '/api/vods' && !u.searchParams.get('username')) return json(200, { vods: page(VODS), total: VODS.length });
            if (u.pathname === '/api/clips' && !u.searchParams.get('username') && clipsUnavailable) return json(503, { error: 'busy' });
            if (u.pathname === '/api/clips' && !u.searchParams.get('username')) return json(200, { clips: page(CLIPS), total: CLIPS.length });
            if (u.pathname === '/api/content/feed') return json(200, { items: [], next: null });
            if (u.pathname === '/api/streams' && liveFlag === 'unavailable') return json(503, { error: 'busy' });
            if (u.pathname === '/api/streams') return json(200, { streams: liveFlag ? [{ username: 'fixturelive', title: 'Fixture live now', viewer_count: 3, category: 'gaming' }] : [] });
            if (u.pathname === '/api/v1/search') {
                if (u.searchParams.has('facets')) {
                    const answer = () => json(200, { results: [], facets: { category: fixtureFacets, channel: [] } });
                    return facetGate ? facetGate.then(answer) : answer();
                }
                const category = u.searchParams.get('facet.category'), rows = VODS.filter(v => v.stream_category === category);
                const offset = u.searchParams.get('cursor') === 'page2' ? 24 : 0;
                return json(200, { results: rows.slice(offset, offset + 24).map(v => ({ type: 'vod', id: v.id, title: v.title, published_at: v.created_at, facets: { channel: v.username, duration_seconds: v.duration_seconds } })), next_cursor: rows.length > offset + 24 ? 'page2' : null });
            }
            const m = /^\/api\/vods\/(\d+)$/.exec(u.pathname); if (m) { const v = VODS.find(x => x.id === +m[1]); return v ? json(200, { vod: v, clips: [] }) : json(404, {}); }
            return json(404, { error: 'not found' });
        });
        server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, server }));
    });
}

function request(base, path) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Host: 'openvibe.video' } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}
/** The feed's cards, in order, as kind:id. */
function cardsOf(text) {
    const feed = text.slice(text.indexOf('id="feed-grid"'), text.indexOf('</section>', text.indexOf('id="feed-grid"')));
    return [...feed.matchAll(/<article class="ovv-card"[\s\S]*?<a class="ovv-card-media" href="([^"]+)"/g)].map((m) => {
        const h = m[1].replace(/&amp;/g, '&');
        const v = /^\/v\/(\d+)$/.exec(h); if (v) return `vod:${v[1]}`;
        const c = /^\/c\/(\d+)$/.exec(h); if (c) return `clip:${c[1]}`;
        const up = /vup_0+1M9A0+(\d)|watch\?v=up(\d)/.exec(h); if (up) return `upload:${up[1] || up[2]}`;
        return h;
    });
}
/** The top-level children of #feed-grid, as HTML: what kit-web.js's pager copies when a page arrives in place. */
function gridChildren(text) {
    const start = text.indexOf('id="feed-grid"');
    if (start < 0) return null;
    const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
    const tag = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)[^>]*?(\/?)>/g;
    tag.lastIndex = text.indexOf('>', start) + 1;
    const out = [];
    let depth = 0, from = -1, m;
    while ((m = tag.exec(text))) {
        if (!m[2]) continue;
        const name = m[2].toLowerCase();
        if (m[1]) { if (depth === 0) return out; if (--depth === 0) out.push(text.slice(from, tag.lastIndex)); continue; }
        if (VOID.has(name) || m[3]) { if (depth === 0) out.push(m[0]); continue; }
        if (depth++ === 0) from = m.index;
    }
    throw new Error('#feed-grid is not closed');
}
/** kit-web.js's pager, on strings: each child is appended unless its first link's href is one the list already shows. */
function loaderAppend(list, fragment) {
    const firstHref = (h) => { const m = /<a\b[^>]*?\shref="([^"]*)"/.exec(h); return m ? m[1] : null; };
    const had = new Set(list.flatMap((h) => [...h.matchAll(/<a\b[^>]*?\shref="([^"]*)"/g)].map((m) => m[1])));
    return [...list, ...fragment.filter((h) => !(firstHref(h) && had.has(firstHref(h))))];
}
const warningsIn = (children) => children.filter((h) => /data-ovv-feed-warning/.test(h));
const nextOf = (text) => { const m = /<a class="ovv-btn" data-ovk-next="#feed-grid" href="([^"]+)"/.exec(text); return m ? m[1].replace(/&amp;/g, '&') : null; };

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_SEARCH_URL: live.url, MEDIAHUB_VIDEO_SEARCH: 'off' } });
    const s = t.ctx.s;
    for (const [n, h] of UPLOADS) {
        const id = `vup_01M9A${'0'.repeat(20)}${4 - n}`;   // ids are time-ordered (ULIDs): the newest is the largest
        await s.db.exec(`INSERT INTO video_uploads (id, watch_id, owner, owner_username, title, description, visibility, media_vod_id, content_type, size_bytes, part_size, parts_expected, parts_received, status, state, created_at, updated_at, ready_at, duration_seconds)
                         VALUES ($1, $2, 'usr_kim', 'kim', $3, '', 'public', $4, 'video/mp4', 1000, 1000, 1, 1, 'ready', 'active', $5, $5, $5, 30)`,
        [id, `up${n}`, `Upload ${n}`, 9000 + n, at(h)]);
    }
    await check('slow facets: the first HTML contains a usable stored category before Search answers', async () => {
        await s.db.exec('INSERT INTO video_home_category_snapshot (singleton, categories, observed_at) VALUES (true, $1::jsonb, 1)',
            [JSON.stringify([{ value: 'gaming', count: 19 }])]);
        let release;
        facetGate = new Promise(resolve => { release = resolve; });
        try {
            const home = await request(t.base, '/');
            const link = /href="([^"]+)" title="19 recordings"/.exec(home.text);
            assert.strictEqual(link?.[1], '/?category=gaming', 'native link before the source was released');
            const filtered = await request(t.base, link[1]); // follow the actual SSR link; no script executed
            assert.deepStrictEqual(cardsOf(filtered.text), VODS.slice(0, 24).filter(v => v.duration_seconds >= 15).map(v => `vod:${v.id}`));
        } finally { release(); facetGate = null; }
        const refreshed = await request(t.base, '/home/filter-bar');
        assert.match(refreshed.text, /href="\/\?category=gaming"[^>]*title="27 recordings"/);
        assert.doesNotMatch(refreshed.text, /category=music/, 'a confirmed zero is not shown');
    });

    await check('Live recordings list down: the feed says OpenVibe.Live did not answer instead of quietly losing every recording', async () => {
        vodsUnavailable = true;
        try {
            const home = await request(t.base, '/?o=999.0.0');
            assert.deepEqual(cardsOf(home.text), ['upload:1', 'clip:100', 'clip:101', 'clip:102', 'upload:2', 'clip:103', 'clip:104', 'upload:3'], 'only clips and uploads are shown');
            assert.match(home.text, /Recordings cannot be read right now because OpenVibe\.Live did not answer\. Try again in a minute\./);
            const children = gridChildren(home.text);
            assert.match(children[0], /data-ovv-feed-warning[\s\S]*cannot be read right now/, 'the word comes inside the grid, before the cards that did load');
            assert.strictEqual(warningsIn(children).length, 1);
            assert.doesNotMatch(home.text, /No videos here yet/);
            const streams = await request(t.base, '/?feed=streams&o=999.0.0');
            assert.deepEqual(cardsOf(streams.text), []);
            assert.match(streams.text, /Recordings cannot be read right now/);
            assert.doesNotMatch(streams.text, /No videos here yet/, 'a failed list is not an empty feed');
        } finally { vodsUnavailable = false; }
    });

    await check('Live clips list down: the feed says OpenVibe.Live did not answer instead of quietly losing every clip', async () => {
        clipsUnavailable = true;
        try {
            const home = await request(t.base, '/?o=0.777.0');
            assert.deepEqual(cardsOf(home.text), ['vod:1', 'upload:1', ...VODS.slice(1, 13).map(v => `vod:${v.id}`), 'upload:2', ...VODS.slice(13, 22).map(v => `vod:${v.id}`)], 'only recordings and uploads are shown');
            assert.match(home.text, /Clips cannot be read right now because OpenVibe\.Live did not answer\. Try again in a minute\./);
            assert.doesNotMatch(home.text, /Recordings cannot be read right now/, 'recordings answered, so no word about them');
            const children = gridChildren(home.text);
            assert.match(children[0], /data-ovv-feed-warning[\s\S]*Clips cannot be read right now/, 'the word comes inside the grid, before the cards that did load');
            assert.strictEqual(warningsIn(children).length, 1);
            assert.doesNotMatch(home.text, /No videos here yet/);
            const clips = await request(t.base, '/?feed=clips&o=0.777.0');
            assert.deepEqual(cardsOf(clips.text), []);
            assert.match(clips.text, /Clips cannot be read right now because OpenVibe\.Live did not answer\. Try again in a minute\./);
            assert.doesNotMatch(clips.text, /No videos here yet/, 'a failed list is not an empty feed');
            const clipChildren = gridChildren(clips.text);
            assert.strictEqual(clipChildren.length, 1, `only the warning: ${clipChildren.map((h) => h.slice(0, 60)).join(' | ')}`);
            assert.match(clipChildren[0], /href="\/\?feed=clips"/, 'its retry is the Clips feed');
            vodsUnavailable = true;
            try {
                const both = await request(t.base, '/?o=888.777.0');
                assert.deepEqual(cardsOf(both.text), ['upload:1', 'upload:2', 'upload:3'], 'only uploads are shown');
                assert.strictEqual(warningsIn(gridChildren(both.text)).length, 2, 'one warning for each list Live did not answer');
                assert.match(both.text, /Recordings cannot be read right now/);
                assert.match(both.text, /Clips cannot be read right now/);
            } finally { vodsUnavailable = false; }
        } finally { clipsUnavailable = false; }
        const empty = await request(t.base, '/?feed=clips&o=0.888.0');
        assert.deepEqual(cardsOf(empty.text), []);
        assert.match(empty.text, /No videos here yet/);
        assert.doesNotMatch(empty.text, /cannot be read right now/, 'an answered empty list is not a failure');
        assert.strictEqual(gridChildren(empty.text), null, 'the ordinary empty state, no warning grid');
    });

    // Offsets no earlier check read successfully (the Live client serves a cached answer stale when Live fails).
    await check('different-warning-next-page: on All a Recordings warning on a later page is not hidden by the Clips warning already shown', async () => {
        const recordings = /Recordings cannot be read right now because OpenVibe\.Live did not answer\./;
        const clipsWord = /Clips cannot be read right now because OpenVibe\.Live did not answer\./;
        let first, failed, again;
        clipsUnavailable = true;
        try {
            first = await request(t.base, '/?o=0.666.0');
            vodsUnavailable = true;
            try { failed = await request(t.base, nextOf(first.text)); } finally { vodsUnavailable = false; }
            again = await request(t.base, '/?o=30.666.3');
        } finally { clipsUnavailable = false; }
        const list = gridChildren(first.text);
        assert.strictEqual(warningsIn(list).length, 1);
        assert.match(warningsIn(list)[0], clipsWord, 'the first page says only that clips failed');
        assert.strictEqual(nextOf(first.text), '/?o=22.666.2');
        const fragment = gridChildren(failed.text);
        assert.strictEqual(warningsIn(fragment).length, 2, 'the next page says both lists failed');
        const shown = loaderAppend(list, fragment);
        assert.strictEqual(warningsIn(shown).length, 2, `appended in place, one of each: ${warningsIn(shown).map((h) => h.slice(0, 90)).join(' | ')}`);
        assert.strictEqual(warningsIn(shown).filter((h) => clipsWord.test(h)).length, 1, 'one Clips warning');
        assert.strictEqual(warningsIn(shown).filter((h) => recordings.test(h)).length, 1, 'one Recordings warning');
        assert.deepStrictEqual(cardsOf(`id="feed-grid">${shown.join('')}</section>`), [...cardsOf(first.text), 'upload:3']);
        // Clips failing again on a later page adds no second Clips warning.
        assert.strictEqual(warningsIn(gridChildren(again.text)).length, 1);
        assert.match(warningsIn(gridChildren(again.text))[0], clipsWord);
        const twice = loaderAppend(shown, gridChildren(again.text));
        assert.strictEqual(warningsIn(twice).filter((h) => clipsWord.test(h)).length, 1, 'still one Clips warning');
        assert.strictEqual(warningsIn(twice).filter((h) => recordings.test(h)).length, 1, 'still one Recordings warning');
        // Both links reload the All feed.
        const hrefs = warningsIn(fragment).map((h) => /href="([^"]*)"/.exec(h)[1].replace(/&amp;/g, '&'));
        assert.notStrictEqual(hrefs[0], hrefs[1], 'each source has its own reload link');
        for (const href of hrefs) {
            const reloaded = await request(t.base, href);
            assert.strictEqual(reloaded.status, 200);
            assert.match(reloaded.text, /<h2 id="feed-title">For you<\/h2>/, `${href} is the All feed`);
        }
    });

    // Everything, newest first: what the pages together must show, each once.
    const expected = [
        ...VODS.map((v) => ({ k: `vod:${v.id}`, t: v.created_at })),
        ...CLIPS.map((c) => ({ k: `clip:${c.id}`, t: c.created_at })),
        ...UPLOADS.map(([n, h]) => ({ k: `upload:${n}`, t: at(h) })),
    ].sort((a, b) => b.t.localeCompare(a.t)).map((x) => x.k);

    // Before the check below reads /?o=18.4.2 successfully: the Live client would serve that answer stale afterwards.
    await check('second-page-outage: the page the loader appends in place carries the recordings warning with the cards that did load', async () => {
        const first = await request(t.base, '/');
        const list = gridChildren(first.text);
        assert.deepStrictEqual(cardsOf(first.text), expected.slice(0, 24));
        assert.strictEqual(warningsIn(list).length, 0, 'a healthy first page says nothing');
        const next = nextOf(first.text);
        assert.strictEqual(next, '/?o=18.4.2');
        let failed, other;
        vodsUnavailable = true;
        try {
            failed = await request(t.base, next);
            other = await request(t.base, '/?o=999.0.0');
        } finally { vodsUnavailable = false; }
        const fragment = gridChildren(failed.text);
        assert.ok(fragment, 'the failed page still has the #feed-grid the loader reads');
        assert.strictEqual(warningsIn(fragment).length, 1, `the warning is one of the children the loader copies: ${fragment.map((h) => h.slice(0, 60)).join(' | ')}`);
        assert.match(warningsIn(fragment)[0], /Recordings cannot be read right now because OpenVibe\.Live did not answer\. Try again in a minute\./);
        assert.doesNotMatch(warningsIn(fragment)[0], /class="ovv-card"/, 'the warning is not a card');
        assert.deepStrictEqual(cardsOf(failed.text), ['clip:104', 'upload:3'], 'the surviving cards, and only they, count as cards');
        const shown = loaderAppend(list, fragment);
        assert.deepStrictEqual(cardsOf(`id="feed-grid">${shown.join('')}</section>`), [...expected.slice(0, 24), 'clip:104', 'upload:3']);
        assert.strictEqual(warningsIn(shown).length, 1, 'appended in place, the warning is visible with the surviving cards');
        // Another failing page appended after it (here its clips and uploads are all shown already) adds no second warning.
        assert.strictEqual(warningsIn(gridChildren(other.text)).length, 1, 'that page carries its own warning');
        const twice = loaderAppend(shown, gridChildren(other.text));
        assert.strictEqual(warningsIn(twice).length, 1, 'one warning however many failing pages arrive');
        assert.deepStrictEqual(cardsOf(`id="feed-grid">${twice.join('')}</section>`), cardsOf(`id="feed-grid">${shown.join('')}</section>`));
        // Live answers again: the same second page appended in place brings every card once and no warning.
        const healthy = await request(t.base, next);
        const all = loaderAppend(list, gridChildren(healthy.text));
        assert.deepStrictEqual(cardsOf(`id="feed-grid">${all.join('')}</section>`), expected, 'all 38 cards, each once');
        assert.strictEqual(expected.length, 38);
        assert.strictEqual(warningsIn(all).length, 0, 'a healthy second page says nothing');
        assert.doesNotMatch(healthy.text, /cannot be read right now/);
    });

    // Before 'Streams and Clips' reads /?feed=streams&o=24.0.0 successfully (the Live client would serve it stale after).
    await check('streams-second-page-outage: a Streams next page with no surviving card is a #feed-grid holding only the warning', async () => {
        const first = await request(t.base, '/?feed=streams');
        const list = gridChildren(first.text);
        assert.deepStrictEqual(cardsOf(first.text), VODS.slice(0, 24).map((v) => `vod:${v.id}`));
        assert.strictEqual(warningsIn(list).length, 0, 'a healthy first page says nothing');
        const next = nextOf(first.text);
        assert.strictEqual(next, '/?feed=streams&o=24.0.0');
        let failed;
        vodsUnavailable = true;
        try { failed = await request(t.base, next); } finally { vodsUnavailable = false; }
        const fragment = gridChildren(failed.text);
        assert.ok(fragment, 'the failed page still has the #feed-grid the loader reads (else it stops with no word)');
        assert.strictEqual(fragment.length, 1, `only the warning: ${fragment.map((h) => h.slice(0, 60)).join(' | ')}`);
        assert.match(warningsIn(fragment)[0] || '', /Recordings cannot be read right now because OpenVibe\.Live did not answer\. Try again in a minute\./);
        assert.match(warningsIn(fragment)[0], /href="\/\?feed=streams"/, 'its retry is the Streams feed');
        assert.deepStrictEqual(cardsOf(failed.text), []);
        assert.doesNotMatch(failed.text, /data-ovv-feed-empty|No videos here yet/, 'no empty state beside the warning');
        const shown = loaderAppend(list, fragment);
        assert.deepStrictEqual(cardsOf(`id="feed-grid">${shown.join('')}</section>`), VODS.slice(0, 24).map((v) => `vod:${v.id}`), 'the 24 stay');
        assert.strictEqual(warningsIn(shown).length, 1, 'appended in place, the warning is visible without a click');
        // Live answers again: the same page brings the last 6 and no warning.
        const healthy = await request(t.base, next);
        const all = loaderAppend(list, gridChildren(healthy.text));
        assert.deepStrictEqual(cardsOf(`id="feed-grid">${all.join('')}</section>`), VODS.map((v) => `vod:${v.id}`), '6 more, each once');
        assert.strictEqual(warningsIn(all).length, 0);
        assert.doesNotMatch(healthy.text, /cannot be read right now/);
    });

    await check('All: every recording, clip and upload, newest first, over pages, each once, short streams too', async () => {
        const first = await request(t.base, '/');
        assert.strictEqual(first.status, 200, first.text.slice(0, 300));
        const one = cardsOf(first.text);
        assert.strictEqual(one.length, 24, 'a page of 24');
        assert.deepStrictEqual(one, expected.slice(0, 24), 'newest first across the three');
        const next = nextOf(first.text);
        assert.ok(next && /^\/\?o=\d+\.\d+\.\d+$/.test(next), `the next page link: ${next}`);
        const second = await request(t.base, next);
        const two = cardsOf(second.text);
        assert.deepStrictEqual([...one, ...two], expected, `the second page brings the rest, in order, nothing twice: got ${two.join(' ')} after ${next}; wanted ${expected.slice(24).join(' ')}`);
        assert.strictEqual(nextOf(second.text), null, 'and is the last');
        assert.ok(one.includes('vod:5'), 'a two-second stream is on the home too');
    });

    await check('Uploads: the uploads (the filter showed nothing)', async () => {
        const r = await request(t.base, '/?feed=uploads');
        assert.deepStrictEqual(cardsOf(r.text), ['upload:1', 'upload:2', 'upload:3']);
        assert.ok(!r.text.includes('No videos here yet'));
        assert.match(r.text, /data-ovv-chip="uploads"[^>]*aria-current="page"/);
    });

    await check('Streams and Clips: one kind each, paged the same way', async () => {
        const streams = await request(t.base, '/?feed=streams');
        assert.deepStrictEqual(cardsOf(streams.text), VODS.slice(0, 24).map((v) => `vod:${v.id}`));
        assert.strictEqual(nextOf(streams.text), '/?feed=streams&o=24.0.0');
        const rest = await request(t.base, '/?feed=streams&o=24.0.0');
        assert.deepStrictEqual(cardsOf(rest.text), VODS.slice(24).map((v) => `vod:${v.id}`));
        const clips = await request(t.base, '/?feed=clips');
        assert.deepStrictEqual(cardsOf(clips.text), CLIPS.map((c) => `clip:${c.id}`));
        assert.strictEqual(nextOf(clips.text), null);
    });

    await check('home category chips and the category page share the same counted filter and cursor', async () => {
        const home = await request(t.base, '/');
        const chipRow = /<nav[^>]*data-ovv-filter-bar[^>]*>([\s\S]*?)<\/nav>/.exec(home.text);
        assert.ok(chipRow, 'one server-rendered filter rail');
        assert.match(chipRow[1], /href="\/\?category=gaming"[^>]*title="27 recordings"/);
        assert.ok(chipRow[1].indexOf('category=gaming') < chipRow[1].indexOf('category=desktop'), 'largest categories first');
        assert.ok(!chipRow[1].includes('category=music') && !chipRow[1].includes('feed=following'), 'empty and unavailable guest filters omitted');
        assert.ok(chipRow[1].includes('feed=live') && chipRow[1].includes('data-ov-icon="game"'));
        const filtered = await request(t.base, '/?category=gaming');
        assert.strictEqual(filtered.status, 200); assert.deepStrictEqual(cardsOf(filtered.text), VODS.slice(0, 24).filter(v => v.duration_seconds >= 15).map(v => `vod:${v.id}`));
        assert.match(filtered.text, /href="\/\?category=gaming"[^>]*aria-current="page"/);
        const link = nextOf(filtered.text); assert.strictEqual(link, '/?category=gaming&after=page2');
        assert.deepStrictEqual(cardsOf((await request(t.base, link)).text), VODS.slice(24, 27).map(v => `vod:${v.id}`));
        assert.deepStrictEqual(cardsOf((await request(t.base, '/category/gaming')).text), cardsOf(filtered.text), 'legacy category address renders the same records');
        assert.deepStrictEqual(cardsOf((await request(t.base, '/?category=no-such-category')).text), cardsOf(home.text), 'unknown category is plain home');
        const search = await request(t.base, '/search'); assert.ok(/data-ovv-filter-bar/.test(search.text) && search.text.includes('title="27 recordings"'), 'same chip renderer under search');
        const livePage = await request(t.base, '/?feed=live'); assert.ok(livePage.text.includes('Fixture live now') && !cardsOf(livePage.text).some(x => x.startsWith('vod:')));
        liveFlag = false; assert.ok(!(await request(t.base, '/')).text.includes('href="/?feed=live"'), 'no live chip without a known live stream');
    });

    await check('Live empty is distinct from an unavailable Live source', async () => {
        liveFlag = 'unavailable';
        const failed = await request(t.base, '/?feed=live');
        assert.doesNotMatch(failed.text, /Nobody is live right now/);
        assert.match(failed.text, /Live streams cannot be read right now/);
        liveFlag = false;
        assert.match((await request(t.base, '/?feed=live')).text, /Nobody is live right now/);
    });
    await check('Recordings list answered empty: the empty feed, with no word of a failure', async () => {
        const r = await request(t.base, '/?feed=streams&o=888.0.0');
        assert.deepEqual(cardsOf(r.text), []);
        assert.match(r.text, /No videos here yet/);
        assert.doesNotMatch(r.text, /cannot be read right now/, 'an answered empty list is not a failure');
        assert.strictEqual(gridChildren(r.text), null, 'the ordinary empty state, no warning grid');
    });
    await done(t);
    live.server.close();
})().catch((e) => { console.error(e); process.exit(1); });
