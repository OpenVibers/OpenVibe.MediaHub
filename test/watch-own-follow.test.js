'use strict';
/**
 * V4 (plan-polish-1220): on your own recording/clip watch page (and your own channel page) there is no
 * Follow button — you cannot follow yourself. Anyone else (and a guest) still sees Follow. The byline
 * badge and full accessible @name share one group, while the follower count can wrap if needed.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const renamedWatch = 'RenameWatch';
const splitWatch = 'Split_Clip1';

function startLive() {
    const vod = { id: 6025, stream_id: 2795, title: 'BIRD DRAMA', description: '', duration_seconds: 1899, part_duration_seconds: 678, created_at: '2026-10-26T20:54:07.000Z',
        stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00', stream_offset_sec: 28,
        playback_url: 'https://openvibe.media/v/6025', file_url: 'https://openvibe.media/v/6025', file_path: 'vod_6025.mp4',
        hls_url: 'https://openvibe.media/o/med_REC/master.m3u8', visibility: 'public', username: 'Maticus', display_name: 'Maticus', follower_count: 3,
        recording: { id: 'med_REC', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 0, parts: [{ vod_id: 6025, start_sec: 0, duration_sec: 678, gap_before_sec: 0, stream_offset_sec: 28 }] } };
    const renameVod = { ...vod, id: 6026, watch_id: renamedWatch, username: 'NewMaticus', display_name: 'New Maticus',
        recording: { ...vod.recording, vod_id: 6026, parts: [{ ...vod.recording.parts[0], vod_id: 6026 }] } };
    const vods = new Map([[vod.id, vod], [renameVod.id, renameVod]]);
    const clip = (id, username, source = null) => ({ id, stream_id: 2795, title: 'Example clip',
        duration_seconds: 16, created_at: vod.created_at, playback_url: 'https://openvibe.media/c/clip.mp4',
        file_url: 'https://openvibe.media/c/clip.mp4', file_path: 'clip.mp4', visibility: 'public',
        status: 'ready', username, ...(source ? { source_streamer_username: source } : {}) });
    const splitClip = { ...clip(6027, 'sam', 'NewMaticus'), vod_id: renameVod.id, watch_id: splitWatch, start_time: 3, end_time: 19 };
    const soloClip = clip(6028, 'NewMaticus');
    const clips = new Map([[splitClip.id, splitClip], [soloClip.id, soloClip]]);
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        req.resume();
        req.on('end', () => {
            const v = /^\/api\/vods\/(\d+)$/.exec(url.pathname);
            if (v && req.method === 'GET') {
                const row = vods.get(Number(v[1]));
                if (!row) return json(404, { error: 'not found' });
                if (url.searchParams.get('fresh') === '1') res.setHeader('x-ov-fresh-read', '1');
                return json(200, { vod: row, clips: [] });
            }
            const c = /^\/api\/clips\/(\d+)$/.exec(url.pathname);
            if (c && req.method === 'GET') {
                const row = clips.get(Number(c[1]));
                if (!row) return json(404, { error: 'not found' });
                if (url.searchParams.get('fresh') === '1') res.setHeader('x-ov-fresh-read', '1');
                return json(200, { clip: row });
            }
            if (url.pathname === '/api/vods') return json(200, { vods: [...vods.values()].filter(row => String(url.searchParams.get('username') || row.username).toLowerCase() === row.username.toLowerCase()), hasMore: false });
            if (url.pathname === '/api/clips') return json(200, { clips: [] });
            if (url.pathname === '/api/chat/2795/replay') return json(200, { messages: [] });
            if (url.pathname === '/api/rundown/e/2795') return json(200, { episode: { chapters: [] } });
            if (url.pathname === '/api/chat/2795/events') return json(200, { events: [] });
            const d = /^\/api\/vods\/(\d+)\/download-url$/.exec(url.pathname);
            if (d) return json(200, { url: `https://openvibe.media/v/${d[1]}?download=1` });
            return json(404, { error: 'not found' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, vod, renameVod, splitClip, soloClip, close: () => new Promise((r) => server.close(r)) })));
}

function vreq(base, p, { cookie } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + p);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

(async () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
    assert.match(css, /\.ovv-byline-text \{[^}]*display: flex[^}]*align-items: baseline/, 'byline name and count share one baseline row');
    assert.match(css, /\.ovv-channel-identity > \.ovv-channel-name \{[^}]*text-overflow: ellipsis; white-space: nowrap/, 'a long name stays on the badge line');

    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    const maticus = t.network.addUser('maticus');
    const sam = t.network.addUser('sam');
    const maticusCookie = t.signIn(maticus);
    const samCookie = t.signIn(sam);
    const defaultWatchResolve = t.ctx.media.watchResolve;
    t.ctx.media.watchResolve = (watchId) => {
        if (watchId === renamedWatch) return Promise.resolve({ ok: true, data: { kind: 'vod', id: live.renameVod.id } });
        if (watchId === splitWatch) return Promise.resolve({ ok: true, data: { kind: 'clip', id: live.splitClip.id } });
        return defaultWatchResolve(watchId);
    };
    // Model an ordinary handle change: the signed session may still have the old spelling,
    // while Live knows the current name and the immutable subject of the streamer.
    for (const row of [live.renameVod, live.soloClip]) row.creator_subject_id = maticus.subject;
    live.splitClip.creator_subject_id = sam.subject;
    live.splitClip.channel_subject_id = maticus.subject;
    const checkPage = async (p, cookie, followTarget) => {
        const page = await vreq(t.base, p, { cookie });
        assert.strictEqual(page.status, 200, `${p}: ${page.text.slice(0, 300)}`);
        assert.deepStrictEqual([...page.text.matchAll(/data-ovv-follow="([^"]+)"/g)].map((m) => m[1]),
            followTarget ? [followTarget] : [], p);
        if (cookie) assert.match(String(page.headers['cache-control']), /private.*no-store|no-store.*private|^no-store$/);
        return page;
    };
    try {
        await check('own recording watch page: no Follow, byline intact', async () => {
            const page = await vreq(t.base, '/v/6025', { cookie: maticusCookie });
            assert.strictEqual(page.status, 200, page.text.slice(0, 300));
            assert.ok(page.text.includes('@Maticus'), 'byline names the channel');
            assert.ok(!page.text.includes('data-ovv-follow'), 'no Follow button on your own video');
        });
        await check('another viewer and a guest still see Follow', async () => {
            const sams = await vreq(t.base, '/v/6025', { cookie: samCookie });
            assert.strictEqual(sams.status, 200, sams.text.slice(0, 300));
            assert.ok(sams.text.includes('data-ovv-follow="Maticus"'), 'Follow for sam');
            const guest = await vreq(t.base, '/v/6025');
            assert.strictEqual(guest.status, 200, guest.text.slice(0, 300));
            assert.ok(guest.text.includes('data-ovv-follow="Maticus"'), 'Follow for a guest');
        });
        await check('own channel page: no Follow; another viewer sees it', async () => {
            const own = await vreq(t.base, '/@Maticus', { cookie: maticusCookie });
            assert.strictEqual(own.status, 200, own.text.slice(0, 300));
            assert.ok(!own.text.includes('data-ovv-follow="'), 'no Follow button on your own channel page (the hidden followers count span stays)');
            const sams = await vreq(t.base, '/@Maticus', { cookie: samCookie });
            assert.strictEqual(sams.status, 200, sams.text.slice(0, 300));
            assert.ok(sams.text.includes('data-ovv-follow="Maticus"'), 'Follow for sam on the channel page');
            await checkPage('/@Maticus', null, 'Maticus');
        });
        await check('an old session still recognizes the same subject in the public watch byline', async () => {
            const jump = await vreq(t.base, '/v/6026', { cookie: maticusCookie });
            assert.strictEqual(jump.status, 301);
            assert.strictEqual(jump.headers.location, `/watch?v=${renamedWatch}`);
            const recording = await checkPage(jump.headers.location, maticusCookie, null);
            assert.match(recording.text, new RegExp(`class="ovv-channel-identity" title="@NewMaticus"><a class="ovv-channel-name"[^>]*data-ov-subject="${maticus.subject}"[^>]*>@NewMaticus</a>`), 'name and its subject-based badge use one group');
            assert.match(recording.text, /data-ovv-like="vod:6026"/, 'other watch actions stay');
            await checkPage(jump.headers.location, samCookie, 'NewMaticus');
            await checkPage(jump.headers.location, null, 'NewMaticus');
        });
        await check('a free-text display name never stands in for the @handle', async () => {
            // Live's display_name here is "New Maticus": not this handle in other capitals, so no "@New Maticus".
            const watch = await checkPage(`/watch?v=${renamedWatch}`, null, 'NewMaticus');
            assert.match(watch.text, /class="ovv-channel-name"[^>]*>@NewMaticus<\/a>/, 'the watch byline shows the handle');
            const channel = await checkPage('/@NewMaticus', null, 'NewMaticus');
            assert.match(channel.text, /<h1><span class="ovv-channel-identity"[^>]*><span class="ovv-channel-name"[^>]*>@NewMaticus<\/span>/, 'the channel heading shows the handle');
            assert.match(channel.text, /<title>@NewMaticus\b/, 'the page title shows the handle');
            assert.ok(!watch.text.includes('@New Maticus') && !channel.text.includes('@New Maticus'), 'no @ before a name that is not the handle');
        });
        await check('a clip follows the displayed source, not the clip maker; standalone clips use the maker', async () => {
            const jump = await vreq(t.base, '/c/6027', { cookie: maticusCookie });
            assert.strictEqual(jump.status, 301);
            assert.strictEqual(jump.headers.location, `/watch?v=${splitWatch}`);
            await checkPage(jump.headers.location, maticusCookie, null);
            await checkPage(jump.headers.location, samCookie, 'NewMaticus');
            await checkPage(jump.headers.location, null, 'NewMaticus');
            await checkPage('/c/6028', maticusCookie, null);
            await checkPage('/c/6028', samCookie, 'NewMaticus');
        });
        await check('the renamed account owns the channel at either page, even with an older session', async () => {
            // A guest can warm a negative name lookup before the handle changes. Update the fake
            // Network's current username, not the already-minted access cookie or cached lookup.
            await checkPage('/@NewMaticus', null, 'NewMaticus');
            t.network.state.byUsername.delete(maticus.username.toLowerCase());
            maticus.username = 'NewMaticus';
            t.network.state.byUsername.set(maticus.username.toLowerCase(), maticus);
            for (const p of ['/@NewMaticus', '/@NewMaticus?page=2']) {
                await checkPage(p, maticusCookie, null);
                await checkPage(p, samCookie, 'NewMaticus');
                await checkPage(p, null, 'NewMaticus');
            }
        });
        await check('transient identity failures keep public playlists but cannot decide stale-session self-Follow', async () => {
            const path = '/@NewMaticus';
            const marker = 'A fictional public playlist';
            await t.ctx.playlists.create(`user:${maticus.subject}`, { title: marker, visibility: 'public' });
            const includesPlaylist = (page) => page.text.includes(marker);
            const lookup = t.ctx.identity.lookup;
            const names = t.network.state.byUsername;
            const key = maticus.username.toLowerCase();
            assert.ok(includesPlaylist(await checkPage(path, null, 'NewMaticus')), 'warm the verified public list');
            try {
                for (const fail of [async () => ({ status: 'error' }), async () => { throw new Error('fake Network unavailable'); }]) {
                    t.ctx.identity.lookup = fail;
                    assert.ok(includesPlaylist(await checkPage(path, maticusCookie, 'NewMaticus')), 'stale cookie cannot use cached identity as a fresh ownership decision');
                    assert.ok(!includesPlaylist(await checkPage(`${path}?page=2`, maticusCookie, 'NewMaticus')), 'later pages do not gain playlists');
                    t.ctx.identity.lookup = lookup;
                    assert.ok(includesPlaylist(await checkPage(path, null, 'NewMaticus')), 'guest list survives the failed fresh lookup');
                    assert.ok(includesPlaylist(await checkPage(path, maticusCookie, null)), 'recover the verified owner after Network returns');
                }
                names.delete(key);
                assert.ok(!includesPlaylist(await checkPage(path, maticusCookie, 'NewMaticus')), 'authoritative unknown replaces the old public cache');
                assert.ok(!includesPlaylist(await checkPage(path, null, 'NewMaticus')), 'guest never reuses the contradicted owner');
                t.ctx.identity.lookup = async () => ({ status: 'error' });
                assert.ok(!includesPlaylist(await checkPage(path, maticusCookie, 'NewMaticus')), 'a failure with no valid positive entry cannot invent a playlist');
            } finally {
                names.set(key, maticus);
                t.ctx.identity.lookup = lookup;
            }
            assert.ok(includesPlaylist(await checkPage(path, maticusCookie, null)), 'a fresh success repairs an old miss');
        });
    } finally {
        await t.close();
        await live.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
