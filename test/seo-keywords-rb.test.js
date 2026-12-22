'use strict';
/**
 * SEO keywords (M5-1), on the served routes: the OpenVibe.Video home carries the words people search ("free video
 * hosting") in its title, description and WebApplication featureList; its WebSite node's SearchAction, followed with
 * real words, lands on /search and finds the recording; and every watch page shows its breadcrumbs, which an indexable
 * one (a public recording, a public clip, a chapter moment of either) also carries as exactly one BreadcrumbList that
 * matches them, while a private, unlisted, thin or AI watch page carries none.
 *
 *   node test/seo-keywords-rb.test.js
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const BASE = 'https://openvibe.video';
const W = {
    vod: 'AAAAAAAAAAA', unlistedVod: 'UUUUUUUUUUU', privateVod: 'PPPPPPPPPPP', thinVod: 'TTTTTTTTTTT',
    clip: 'CCCCCCCCCCC', aiClip: 'IIIIIIIIIII', unlistedClip: 'LLLLLLLLLLL', privateClip: 'QQQQQQQQQQQ',
};

const decode = (s) => String(s).replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const titleOf = (text) => decode((text.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (text, name) => decode((text.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');
const canonicalOf = (text) => decode((text.match(/<link rel="canonical" href="([^"]*)">/) || [])[1] || '');
function nodesOf(text) {
    return [...text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
        .map((m) => JSON.parse(m[1])).flatMap((b) => b['@graph'] || [b]);
}
/** The page's visible breadcrumbs, in order: [{ name, href | null }]. */
function visibleCrumbs(text) {
    const nav = (text.match(/<nav class="crumbs" aria-label="Breadcrumbs">([\s\S]*?)<\/nav>/) || [])[1];
    if (nav == null) return null;
    return nav.split(' / ').map((part) => {
        const a = /^<a href="([^"]*)">([\s\S]*)<\/a>$/.exec(part.trim());
        return a ? { name: decode(a[2]), href: decode(a[1]) } : { name: decode(part.trim()), href: null };
    });
}
/** One BreadcrumbList that names exactly the visible crumbs, links resolved on the video host, the last one the canonical. */
function assertCrumbsMatch(text, expectNames) {
    const shown = visibleCrumbs(text);
    assert.ok(shown, 'the page shows breadcrumbs');
    assert.deepStrictEqual(shown.map((c) => c.name), expectNames, 'the visible breadcrumbs');
    const lists = nodesOf(text).filter((n) => n['@type'] === 'BreadcrumbList');
    assert.strictEqual(lists.length, 1, `exactly one BreadcrumbList (got ${lists.length})`);
    const items = lists[0].itemListElement;
    const canonical = canonicalOf(text);
    assert.ok(canonical, 'a canonical');
    assert.deepStrictEqual(items.map((it) => ({ position: it.position, name: it.name, item: it.item })),
        shown.map((c, i) => ({ position: i + 1, name: c.name, item: c.href ? new URL(c.href, BASE).href : canonical })),
        'the BreadcrumbList is the visible breadcrumbs');
}
/** A watch page that shows its breadcrumbs but carries no structured breadcrumbs, and is not indexed. */
function assertNoStructuredCrumbs(text) {
    assert.ok(visibleCrumbs(text), 'the page still shows breadcrumbs');
    assert.match(text, /<meta name="robots" content="noindex/, 'noindex');
    assert.strictEqual(nodesOf(text).filter((n) => n['@type'] === 'BreadcrumbList').length, 0, 'no BreadcrumbList');
    assert.ok(!text.includes('BreadcrumbList'), 'no BreadcrumbList anywhere in the page');
}

const usernameOf = (auth) => {
    const tok = String(auth || '').replace(/^Bearer /, '');
    try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8')).username || null; } catch { return null; }
};

function startLive() {
    const vod = (o) => ({
        duration_seconds: 600, created_at: '2026-10-12T10:00:00.000Z', thumbnail_url: null, hls_url: null,
        visibility: 'public', username: 'streamer', display_name: 'Streamer', view_count: 10, is_recording: false,
        ai_overview: '', ai_transcript_json: null, description: 'A long stream about building a synth', ...o,
        playback_url: `https://openvibe.media/v/${o.id}`,
    });
    const vods = {
        101: vod({ id: 101, watch_id: W.vod, title: 'Building & testing a synth' }),
        102: vod({ id: 102, watch_id: W.unlistedVod, title: 'An unlisted recording', visibility: 'unlisted' }),
        103: vod({ id: 103, watch_id: W.privateVod, title: 'Kim private', visibility: 'private', username: 'kim', display_name: 'Kim' }),
        // Under two minutes with nothing written about it: a thin page, played but never indexed.
        104: vod({ id: 104, watch_id: W.thinVod, title: 'Test stream', duration_seconds: 30, description: '' }),
    };
    const clip = (o) => ({
        vod_id: 101, start_time: 100, end_time: 160, duration_seconds: 60, created_at: '2026-10-13T10:00:00.000Z',
        thumbnail_url: null, visibility: 'public', auto_generated: false, username: 'clipper', display_name: 'Clipper',
        source_streamer_username: 'streamer', source_streamer_display_name: 'Streamer', ai_overview: 'A clip overview', view_count: 3, ...o,
        playback_url: `https://openvibe.media/c/${o.id}`,
    });
    const clips = {
        201: clip({ id: 201, watch_id: W.clip, title: 'The best bit' }),
        202: clip({ id: 202, watch_id: W.aiClip, title: 'An AI clip', auto_generated: true }),
        203: clip({ id: 203, watch_id: W.unlistedClip, title: 'An unlisted clip', visibility: 'unlisted' }),
        204: clip({ id: 204, watch_id: W.privateClip, title: 'Kim private clip', visibility: 'private', username: 'kim', display_name: 'Kim' }),
    };
    const searches = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        const p = url.pathname;
        const who = usernameOf(req.headers.authorization);
        const fresh = url.searchParams.get('fresh') === '1';
        const json = (status, body) => {
            const text = JSON.stringify(body);
            res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...(fresh ? { 'Cache-Control': 'no-store', 'x-ov-fresh-read': '1' } : {}) });
            res.end(text);
        };
        const readable = (item) => item && (item.visibility !== 'private' || (who && who === item.username));
        const mem = /^\/api\/vods\/(\d+)\/memories$/.exec(p);
        if (mem) {
            if (!readable(vods[mem[1]])) return json(404, { error: 'not found' });
            return json(200, { memories: mem[1] === '101' ? [{ offset_seconds: 0, description: 'Intro & setup' }, { offset_seconds: 120, description: 'The main part' }] : [] });
        }
        const one = /^\/api\/(vods|clips)\/(\d+)$/.exec(p);
        if (one) {
            const item = (one[1] === 'vods' ? vods : clips)[one[2]];
            if (!readable(item)) return json(404, { error: 'not found' });
            return json(200, one[1] === 'vods' ? { vod: item, clips: [] } : { clip: item });
        }
        const feedItem = (x, kind) => ({ key: `${kind}:${x.id}`, kind, id: x.id, watch_id: x.watch_id, title: x.title, created_at: x.created_at, views: x.view_count, duration_seconds: x.duration_seconds, thumbnail_url: null, excerpt: '', channel: { username: x.username } });
        const pub = (map) => Object.values(map).filter((x) => x.visibility === 'public');
        const first = !Number(url.searchParams.get('offset') || 0);
        if (p === '/api/content/feed') return json(200, { items: url.searchParams.get('type') === 'clips' ? pub(clips).map((c) => feedItem(c, 'clip')) : pub(vods).map((v) => feedItem(v, 'vod')), next: null });
        if (p === '/api/vods') return json(200, { vods: first ? pub(vods).map((v) => ({ ...feedItem(v, 'vod'), is_public: 1 })) : [], total: pub(vods).length, hasMore: false });
        if (p === '/api/clips') return json(200, { clips: first ? pub(clips).map((c) => ({ ...feedItem(c, 'clip'), is_public: 1 })) : [], total: pub(clips).length, hasMore: false });
        if (p === '/api/streams') return json(200, { streams: [] });
        if (p === '/api/v1/search') {
            const q = url.searchParams.get('q') || '';
            searches.push({ q, type: url.searchParams.get('type') });
            const hit = /synth/i.test(q) && url.searchParams.get('type') === 'vod';
            return json(200, { results: hit ? [{ type: 'vod', id: '101', title: vods[101].title, facets: { channel: 'streamer', duration_seconds: 600 }, published_at: vods[101].created_at }] : [], next_cursor: null, facets: { category: [], channel: [] } });
        }
        return json(404, { error: 'not found' });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
        url: `http://127.0.0.1:${server.address().port}`, vods, clips, searches,
        close: () => new Promise((r) => server.close(r)),
    })));
}

function request(base, path, cookie) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const headers = { Host: 'openvibe.video', ...(cookie ? { cookie } : {}) };
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers, agent: false }, (res) => {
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
    const t = await boot({
        env: {
            MEDIAHUB_VIDEO_URL: BASE,
            MEDIAHUB_LIVE_URL: live.url,
            MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live',
            MEDIAHUB_CHAT_URL: live.url,
            MEDIAHUB_SEARCH_URL: live.url,
            MEDIAHUB_VIDEO_SEARCH: 'off',
        },
    });
    // Media resolves a watch id to its Live item (one id space for recordings and clips).
    const byWatch = new Map([
        ...Object.values(live.vods).map((v) => [v.watch_id, { kind: 'vod', id: v.id }]),
        ...Object.values(live.clips).map((c) => [c.watch_id, { kind: 'clip', id: c.id }]),
    ]);
    const mediaResolve = t.ctx.media.watchResolve.bind(t.ctx.media);
    t.ctx.media.watchResolve = async (watchId) => (byWatch.has(watchId) ? { ok: true, data: byWatch.get(watchId) } : mediaResolve(watchId));
    const kim = t.network.addUser('kim');
    live.vods[103].creator_subject_id = kim.subject;
    const kimCookie = t.signIn(kim);
    const get = (p, cookie) => request(t.base, p, cookie);

    try {
        await check('the served home: free video hosting in its title, description, featureList and WebSite', async () => {
            const r = await get('/');
            assert.strictEqual(r.status, 200);
            const title = titleOf(r.text);
            assert.match(title, /Free Video Hosting/, `title: ${title}`);
            assert.strictEqual((title.match(/OpenVibe\.Video/g) || []).length, 1, `the brand once in the title: ${title}`);
            assert.ok(title.length <= 60, `title fits 60 characters (${title.length}): ${title}`);
            assert.strictEqual(metaOf(r.text, 'og:title'), title);
            const description = metaOf(r.text, 'description');
            assert.ok(description.startsWith('Free video hosting on OpenVibe.Video'), description);
            assert.ok(description.length <= 160, `description fits 160 (${description.length})`);
            assert.strictEqual(metaOf(r.text, 'og:description'), description);
            assert.strictEqual(canonicalOf(r.text), `${BASE}/`);
            const nodes = nodesOf(r.text);
            const site = nodes.filter((n) => n['@type'] === 'WebSite');
            assert.strictEqual(site.length, 1, 'one WebSite node');
            assert.strictEqual(site[0].url, BASE);
            assert.strictEqual(site[0].description, description, 'the WebSite says what the page says');
            const apps = nodes.filter((n) => n['@type'] === 'WebApplication' || n['@type'] === 'SoftwareApplication');
            assert.strictEqual(apps.length, 1, 'one application node');
            assert.ok(Array.isArray(apps[0].featureList) && apps[0].featureList.length >= 3, 'a featureList');
            assert.ok(apps[0].featureList.some((f) => /^Free video hosting/.test(f)), 'the featureList leads with free video hosting');
            assert.ok(!r.text.includes('BreadcrumbList'), 'the home has no breadcrumbs');
        });

        await check('the home SearchAction, followed with real words, lands on /search and finds the recording', async () => {
            const site = nodesOf((await get('/')).text).find((n) => n['@type'] === 'WebSite');
            const action = site && site.potentialAction;
            assert.ok(action && action['@type'] === 'SearchAction', 'a SearchAction');
            const input = /^required name=([A-Za-z_]+)$/.exec(action['query-input']);
            assert.ok(input, `query-input: ${action['query-input']}`);
            const template = action.target && action.target.urlTemplate;
            assert.ok(template && template.includes(`{${input[1]}}`), `the template names its input: ${template}`);
            const target = new URL(template.replace(`{${input[1]}}`, encodeURIComponent('modular synth')));
            assert.strictEqual(target.origin, BASE, 'the search is on this site');
            assert.strictEqual(target.pathname, '/search');
            const before = live.searches.length;
            const r = await get(target.pathname + target.search);
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
            assert.ok(r.text.includes('Results for “modular synth”'), 'the results page for the words');
            assert.ok(live.searches.slice(before).some((s) => s.q === 'modular synth'), 'Search was asked for the words');
            assert.ok(r.text.includes('data-ov-view="media:vod:101"') && r.text.includes('Building &amp; testing a synth'), 'the matching recording is in the results');
        });

        await check('a public recording: visible breadcrumbs and exactly one matching BreadcrumbList', async () => {
            const r = await get(`/watch?v=${W.vod}`);
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
            assert.strictEqual(canonicalOf(r.text), `${BASE}/watch?v=${W.vod}`);
            assertCrumbsMatch(r.text, ['Home', '@streamer', 'Building & testing a synth']);
            assert.strictEqual(nodesOf(r.text).filter((n) => n['@type'] === 'VideoObject').length, 1, 'its VideoObject stays');
        });

        await check('a timestamped recording URL on a chapter: the moment crumb, its canonical, one BreadcrumbList', async () => {
            const r = await get(`/watch?v=${W.vod}&t=120`);
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
            assert.ok(r.text.includes('class="ovv-moment"'), 'a moment page');
            assert.strictEqual(canonicalOf(r.text), `${BASE}/watch?v=${W.vod}&t=120`);
            assertCrumbsMatch(r.text, ['Home', '@streamer', 'The main part']);
        });

        await check('a timestamped recording URL between chapters: the plain page, one BreadcrumbList', async () => {
            const r = await get(`/watch?v=${W.vod}&t=90`);
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
            assert.ok(!r.text.includes('class="ovv-moment"'), 'no moment');
            assert.strictEqual(canonicalOf(r.text), `${BASE}/watch?v=${W.vod}`);
            assertCrumbsMatch(r.text, ['Home', '@streamer', 'Building & testing a synth']);
        });

        await check('a public clip, and a chapter moment of it: one matching BreadcrumbList each', async () => {
            const r = await get(`/watch?v=${W.clip}`);
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
            assertCrumbsMatch(r.text, ['Home', '@streamer', 'The best bit']);
            const m = await get(`/watch?v=${W.clip}&t=20`);
            assert.strictEqual(m.status, 200, m.text.slice(0, 200));
            assert.ok(m.text.includes('class="ovv-moment"'), 'a clip moment page');
            assert.strictEqual(canonicalOf(m.text), `${BASE}/watch?v=${W.clip}&t=20`);
            assertCrumbsMatch(m.text, ['Home', '@streamer', 'The main part']);
        });

        await check('unlisted, thin and AI watch pages show breadcrumbs but carry no BreadcrumbList', async () => {
            for (const [label, id] of [['unlisted recording', W.unlistedVod], ['thin recording', W.thinVod], ['AI clip', W.aiClip], ['unlisted clip', W.unlistedClip]]) {
                const r = await get(`/watch?v=${id}`);
                assert.strictEqual(r.status, 200, `${label}: ${r.status}`);
                try { assertNoStructuredCrumbs(r.text); } catch (e) { e.message = `${label}: ${e.message}`; throw e; }
                const at = await get(`/watch?v=${id}&t=${id === W.thinVod || id === W.unlistedVod ? 0 : 20}`);
                try { assertNoStructuredCrumbs(at.text); } catch (e) { e.message = `${label} at a timestamp: ${e.message}`; throw e; }
            }
        });

        await check('private watch pages, seen by their owner, show breadcrumbs but carry no BreadcrumbList', async () => {
            for (const [label, id] of [['private recording', W.privateVod], ['private clip', W.privateClip]]) {
                assert.strictEqual((await get(`/watch?v=${id}`)).status, 404, `${label}: hidden signed out`);
                const r = await get(`/watch?v=${id}`, kimCookie);
                assert.strictEqual(r.status, 200, `${label}: ${r.status}`);
                assert.ok(r.text.includes('Private: only you'), `${label}: the owner's private page`);
                try { assertNoStructuredCrumbs(r.text); } catch (e) { e.message = `${label}: ${e.message}`; throw e; }
            }
        });
    } finally {
        await t.close();
        await live.close();
    }
    done();
})();
