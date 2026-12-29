'use strict';
/**
 * OpenVibe.Video uploads (server/video/uploads.js, upload-routes.js): a signed-in person uploads a video in 8 MB parts
 * from openvibe.video; it becomes a Media VOD in MediaHub's tenant (the bytes appended in order, QuickTime sent as
 * MP4), completes in the background, and gets a watch page, a place on the channel and the home page, and the sitemap.
 *   - only a signed-in, same-origin person may upload; types, sizes and the order of parts are checked;
 *   - a processing upload says so and reloads itself, then plays from Media's file and HLS;
 *   - unlisted and private ones stay off lists, private ones off the page for anyone but the owner;
 *   - the owner edits (Media's title follows) and deletes (Media's VOD is deleted);
 *   - reports: one per person, a child-safety report hides it at once; the owner still sees it, labelled.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const MB = 1024 * 1024;

function startLive() {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ vods: [], clips: [], items: [], hasMore: false }));
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

function vreq(base, path, { method = 'GET', cookie, form, json, body, same = true, type } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        if (same) h['sec-fetch-site'] = 'same-origin';
        let data;
        if (form) { data = Buffer.from(new URLSearchParams(form).toString()); h['content-type'] = 'application/x-www-form-urlencoded'; }
        if (json) { data = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; }
        if (body) { data = body; h['content-type'] = type || 'application/octet-stream'; }
        if (data) h['content-length'] = data.length;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                // A numbered watch page answers 301 to /watch?v=<id>: a GET follows it, as a browser does.
                if (res.statusCode === 301 && method === 'GET' && res.headers.location) { vreq(base, res.headers.location, { cookie }).then(resolve, reject); return; }
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url, VIDEO_UPLOADS_PER_DAY: '4', MEDIAHUB_STUDIO_VIDEO_EDIT: 'off' } });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const kimCookie = t.signIn(kim);
    const samCookie = t.signIn(sam);
    const file = Buffer.alloc(8 * MB + 1234, 7);
    file.write('ftypqt  ', 4);
    let id = null;

    await check('signed out, cross-site, wrong type and too big are refused before Media hears of it', async () => {
        const meta = { title: 'Trip', size: file.length, content_type: 'video/quicktime', name: 'trip.mov', visibility: 'public' };
        assert.strictEqual((await vreq(t.base, '/api/v1/videos', { method: 'POST', json: meta })).status, 401);
        assert.strictEqual((await vreq(t.base, '/api/v1/videos', { method: 'POST', json: meta, cookie: kimCookie, same: false })).status, 403);
        const avi = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { ...meta, content_type: 'video/x-msvideo', name: 'trip.avi' }, cookie: kimCookie });
        assert.strictEqual(avi.status, 415);
        assert.match(avi.json().detail, /MP4, MOV, WebM or MKV/);
        assert.strictEqual((await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { ...meta, size: 3 * 1024 * MB }, cookie: kimCookie })).status, 413);
        assert.strictEqual(t.media.vods.size, 0, 'no VOD was created');
    });

    await check('upload page uses the shared picker, progress and a rules sheet', async () => {
        const page = await vreq(t.base, '/upload', { cookie: kimCookie });
        assert.strictEqual(page.status, 200, page.text.slice(0, 180));
        assert.ok(page.text.includes('data-ov-upload-picker data-ov-guide="video.upload"'), 'the upload picker has the Quest guide target');
        assert.ok(page.text.includes('/shared/ov-upload.js') && page.text.includes('/shared/ov-upload.css'));
        assert.ok(page.text.includes('<ov-progress') && page.text.includes('data-ov-upload-picker'));
        assert.ok(page.text.includes('data-upload-rules-sheet'));
        assert.ok(!page.text.includes('type="file"') && !page.text.includes('<select name="visibility"'));
        // UI note #185 (12-08): before a video is chosen the button says so; the status says how the steps go.
        assert.ok(page.text.includes('type="submit" disabled data-save-label="Save title and sharing">Choose a video first</button>'), 'Choose a video first');
        assert.ok(page.text.includes('it starts uploading at once, and you can fill these in meanwhile'), 'the order said');
        assert.ok(!page.text.includes('>Save details<'));
    });

    await check('a MOV goes up in 8 MB parts, in order, to one Media VOD as MP4, and completes in the background', async () => {
        const start = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: { title: 'Trip to the coast', description: 'Line one\nLine two', size: file.length, content_type: 'video/quicktime', name: 'trip.mov', visibility: 'public' }, cookie: kimCookie });
        assert.strictEqual(start.status, 201, start.text);
        const up = start.json().upload;
        id = up.id;
        const initial = await vreq(t.base, `/api/v1/videos/${id}/status`, { cookie: kimCookie });
        assert.strictEqual(initial.status, 200);
        assert.strictEqual(initial.json().upload.parts_received, 0);
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${id}/status`, { cookie: samCookie })).status, 404);
        const stopped = await vreq(t.base, '/me/videos', { cookie: kimCookie });
        assert.strictEqual(stopped.status, 200);
        assert.ok(stopped.text.includes('Upload stopped at 0%') && stopped.text.includes('Resume upload'), 'a stopped upload is resumable from Your videos');
        assert.ok(stopped.text.includes('data-ov-upload-progress') && stopped.text.includes('/shared/ov-upload.js'), 'the shared meter on its row');
        const details = await vreq(t.base, `/api/v1/videos/${id}`, { method: 'PATCH', cookie: kimCookie, json: { title: 'Trip to the coast', description: 'Line one\nLine two', visibility: 'public' } });
        assert.strictEqual(details.status, 200, details.text);
        assert.match(id, /^vup_[0-9A-Z]{26}$/);
        assert.deepStrictEqual([up.part_size, up.parts_expected], [8 * MB, 2]);
        const out = await vreq(t.base, `/api/v1/videos/${id}/parts/2`, { method: 'PUT', body: file.subarray(8 * MB), cookie: kimCookie });
        assert.strictEqual(out.status, 409, 'part 1 first');
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${id}/parts/1`, { method: 'PUT', body: file.subarray(0, 100), cookie: kimCookie })).status, 422, 'a part is its full size');
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${id}/parts/1`, { method: 'PUT', body: file.subarray(0, 8 * MB), cookie: samCookie })).status, 404, 'not sam\'s upload');
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${id}/parts/1`, { method: 'PUT', body: file.subarray(0, 8 * MB), cookie: kimCookie })).status, 200);
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${id}/status`, { cookie: kimCookie })).json().upload.parts_received, 1, 'a reloaded page resumes at the next part');
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${id}/parts/2`, { method: 'PUT', body: file.subarray(8 * MB), cookie: kimCookie })).status, 200);
        const vod = [...t.media.vods.values()][0];
        assert.ok(vod.bytes.equals(file), 'Media has the file, byte for byte');
        assert.deepStrictEqual(vod.types, ['video/mp4', 'video/mp4'], 'QuickTime is sent as MP4');
        assert.strictEqual(vod.user_id, undefined, 'Media\'s user_id is a number: no subject there');
        assert.strictEqual(vod.meta.owner_subject, kim.subject, 'the uploader is in the VOD\'s meta');
        const done1 = await vreq(t.base, `/api/v1/videos/${id}/complete`, { method: 'POST', cookie: kimCookie });
        assert.strictEqual(done1.status, 202);
        assert.strictEqual(done1.json().video.url, `/watch?v=${[...t.media.vods.values()][0].watch_id}`);
        assert.ok(!('edit_url' in done1.json().video), 'no Studio link until MEDIAHUB_STUDIO_VIDEO_EDIT is on');
    });

    await check('the watch page plays it from Media, and it is on the channel, the home page and the sitemap', async () => {
        let page = null;
        for (let i = 0; i < 20; i++) {
            page = await vreq(t.base, `/u/${id}`);
            if (page.status === 200 && page.text.includes('data-ovv-video')) break;
            await new Promise((r) => setTimeout(r, 50));
        }
        assert.strictEqual(page.status, 200, page.text.slice(0, 200));
        assert.ok(page.text.includes('<h1 class="ovv-title">Trip to the coast</h1>'));
        assert.ok(page.text.includes('src="https://openvibe.media/v/vod-1.mp4"') && page.text.includes('data-ovv-hls="https://openvibe.media/o/med_vod1/master.m3u8"'), 'the file, and HLS on the same origin');
        assert.ok(page.text.includes('Line one\nLine two'));
        assert.ok(page.text.includes('<a class="ovv-channel-name" href="/@kim" data-ov-user="kim">@kim</a>'));
        // The upload's watch page carries the Ask your agent chip beside Share too.
        const asks = page.text.match(/<button[^>]*data-ov-ask[^>]*>/g) || [];
        assert.strictEqual(asks.length, 1, 'one Ask your agent chip: ' + asks.join(' | '));
        assert.match(asks[0], /data-ov-ask="About the video “Trip to the coast” on OpenVibe\.Video \(https:\/\/openvibe\.video\/watch\?v=[A-Za-z0-9_-]+\): "/);
        assert.ok(asks[0].includes('class="ovk-ask ovk-btn'), 'the shared kit chip');
        assert.ok(page.text.includes('Report this video'), 'others may report it');
        assert.ok(!page.text.includes('Manage this video'));
        const wid = [...t.media.vods.values()][0].watch_id;
        assert.ok((await vreq(t.base, '/')).text.includes(`href="/watch?v=${wid}"`), 'the home page');
        assert.ok((await vreq(t.base, '/@kim')).text.includes(`href="/watch?v=${wid}"`), 'the channel');
        assert.ok((await vreq(t.base, '/sitemap.xml')).text.includes(`https://openvibe.video/watch?v=${wid}`), 'the sitemap');
        const mine = await vreq(t.base, '/me/videos', { cookie: kimCookie });
        assert.ok(mine.text.includes('Trip to the coast') && mine.text.includes('Public'));
        assert.ok(mine.text.includes('/shared/ov-upload.css') && mine.text.includes('js/my-videos.js'), 'Your videos uses the kit');
        assert.ok(mine.text.includes('data-delete-sheet') && mine.text.includes(`data-delete-video="${id}"`), 'Delete opens the kit sheet');
        assert.ok(!/window\.confirm|onclick="return confirm/.test(mine.text), 'never a browser confirm');
    });

    await check('a processing upload\'s owner page loads video.js so its Edit and Delete controls work', async () => {
        const wid = [...t.media.vods.values()][0].watch_id;
        const db = t.ctx.s.db;
        await db.query("UPDATE video_uploads SET status = 'processing' WHERE id = $1", [id]);
        try {
            const page = await vreq(t.base, `/watch?v=${wid}`, { cookie: kimCookie });
            assert.strictEqual(page.status, 200, page.text.slice(0, 200));
            assert.ok(page.text.includes('ovv-player-wrap ovv-processing') && page.text.includes('Processing: OpenVibe.Media'), 'the processing status is shown');
            assert.ok(/class="ovv-ownerbar"[\s\S]*?data-ovv-open="manage"/.test(page.text), 'the owner Edit control is offered');
            assert.strictEqual(String(page.headers.refresh || ''), '15', 'the processing page keeps its 15-second idle status refresh');
            assert.ok(page.text.includes('/js/video.js?v='), 'the script that opens Edit loads on the processing page');
            assert.ok(!page.text.includes('/js/comments.js?v='), 'comments wait until the video is ready');
        } finally {
            await db.query("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [id]);
        }
    });

    await check('a ready upload goes in a playlist (kind upload, by its number): listed, played, and next in line', async () => {
        const watch = await vreq(t.base, `/u/${id}`, { cookie: samCookie });
        assert.ok(watch.text.includes('title="Add to a playlist"'), 'a signed-in viewer can add it to a playlist');
        // 12-09: one button reads Save (the network's Saved); the playlist one reads Playlist.
        assert.ok(/<summary class="ovv-btn" title="Add to a playlist"><i[^>]*><svg [^>]*aria-hidden="true">(?:(?!<\/svg>)[\s\S])*<\/svg><\/i> Playlist<\/summary>/.test(watch.text), 'Playlist, not a second Save');
        assert.ok(watch.text.includes('<input type="hidden" name="kind" value="upload">'));
        const seq = Number((/<input type="hidden" name="id" value="(\d+)">/.exec(watch.text) || [])[1]);
        assert.ok(seq > 0, 'the form carries the upload\'s number');
        const saved = await vreq(t.base, '/playlists/add', { method: 'POST', cookie: samCookie, form: { kind: 'upload', id: String(seq), title: 'Road trips' } });
        assert.strictEqual(saved.status, 303, saved.text.slice(0, 200));
        const listUrl = saved.headers.location;
        const listId = listUrl.split('/').pop();
        const list = await vreq(t.base, listUrl, { cookie: samCookie });
        const wid = [...t.media.vods.values()][0].watch_id;
        assert.ok(list.text.includes(`href="/watch?v=${wid}"`) && list.text.includes('Trip to the coast'), 'the playlist shows the upload');
        assert.ok(list.text.includes(`href="/watch?v=${wid}&amp;list=${listId}"`), 'Play all starts it');
        await vreq(t.base, `/playlists/${listId}/visibility`, { method: 'POST', cookie: samCookie, form: { visibility: 'public' } });
        await vreq(t.base, '/playlists/add', { method: 'POST', cookie: samCookie, form: { kind: 'vod', id: '101', playlist: listId } });
        const inList = await vreq(t.base, `/u/${id}?list=${listId}`);
        assert.ok(inList.text.includes('Up next in') && inList.text.includes(`data-ovv-next="/v/101?list=${listId}"`), 'the next item plays after it');
        const api = await vreq(t.base, `/api/v1/video/playlists/${listId}`, { cookie: samCookie });
        assert.ok(api.text.includes('"kind":"upload"'), api.text.slice(0, 300));
    });

    await check('the owner edits (Media follows) and makes it private: gone for everyone else, still the owner\'s', async () => {
        // Every audience change carries a FRESH revision off the current form (03:10):
        // a missing/stale aud_rev is a stale save and the audience must not move.
        const formToken = async () => /name="aud_rev" value="([^"]+)"/.exec((await vreq(t.base, `/u/${id}`, { cookie: kimCookie })).text)?.[1];
        const r = await vreq(t.base, `/u/${id}/manage`, { method: 'POST', cookie: kimCookie, form: { title: 'Coast trip', description: 'x', visibility: 'private', aud_rev: await formToken(), ovv_draft_id: 'ab'.repeat(16) } });
        assert.strictEqual(r.status, 303);
        assert.ok(!String(r.headers.location).includes('aud=stale'), 'a fresh revision saves the audience change');
        const receipt = new URL(r.headers.location, 'https://test.invalid');
        assert.strictEqual(receipt.searchParams.get('ovv_saved'), 'ab'.repeat(16));
        assert.strictEqual(receipt.searchParams.get('ovv_fields'), 'title,description,visibility');
        assert.strictEqual([...t.media.vods.values()][0].title, 'Coast trip');
        assert.strictEqual((await vreq(t.base, `/u/${id}`)).status, 404);
        assert.strictEqual((await vreq(t.base, `/u/${id}`, { cookie: samCookie })).status, 404);
        const own = await vreq(t.base, `/u/${id}`, { cookie: kimCookie });
        assert.ok(own.text.includes('Private: only you') && own.text.includes('noindex'));
        assert.ok(!(await vreq(t.base, '/')).text.includes(`/u/${id}`), 'off the home page');
        assert.strictEqual((await vreq(t.base, `/u/${id}/manage`, { method: 'POST', cookie: samCookie, form: { title: 'Mine now' } })).status, 404);
        await vreq(t.base, `/u/${id}/manage`, { method: 'POST', cookie: kimCookie, form: { title: 'Coast trip', visibility: 'public', aud_rev: await formToken() } });
    });

    await check('staff may submit metadata with a fresh unchanged audience without widening or dropping validation', async () => {
        const staff = t.network.addUser('video_moderator', { role: 'admin' });
        const staffCookie = t.signIn(staff);
        const token = async () => /name="aud_rev" value="([^"]+)"/.exec((await vreq(t.base, `/u/${id}`, { cookie: kimCookie })).text)[1];
        const manage = (cookie, form) => vreq(t.base, `/u/${id}/manage`, { method: 'POST', cookie, form });
        const initial = await token();
        const unchanged = await manage(staffCookie, { title: 'Coast trip', visibility: 'public', aud_rev: initial });
        assert.strictEqual(unchanged.status, 303);
        assert.strictEqual(await token(), initial, 'same visibility radio made no audience write');
        const invalid = await manage(staffCookie, { audience: 'public', visibility: 'unsupported', aud_rev: initial });
        assert.strictEqual(invalid.status, 422, 'a second invalid field still takes the normal validation path');
        const narrow = await manage(staffCookie, { visibility: 'private', aud_rev: initial });
        assert.strictEqual(narrow.status, 303, 'the authorized staff transition remains usable');
        const narrowed = await token();
        assert.notStrictEqual(narrowed, initial);
        const refused = await manage(staffCookie, { visibility: 'public', aud_rev: narrowed });
        assert.ok([403, 404].includes(refused.status), 'staff still cannot widen access');
        assert.strictEqual(await token(), narrowed);
        const specific = await manage(kimCookie, { audience: 'people', aud_rev: narrowed });
        assert.strictEqual(specific.status, 303);
        const people = await token();
        const sameSpecific = await manage(staffCookie, { title: 'Coast trip', audience: 'people', aud_rev: people });
        assert.strictEqual(sameSpecific.status, 303);
        assert.strictEqual(await token(), people, 'the explicit same-audience select remains a metadata-only save');
        const restore = await manage(kimCookie, { visibility: 'public', aud_rev: people });
        assert.strictEqual(restore.status, 303);
    });

    await check('a short description is kept, and the meta description says what the video is (SEO audit 11-03)', async () => {
        const page = (await vreq(t.base, `/u/${id}`)).text;
        const m = page.match(/<meta name="description" content="([^"]*)"/);
        assert.ok(m, 'a meta description');
        assert.ok(m[1].startsWith('x. '), `the uploader's own word first (${m[1]})`);
        assert.ok(m[1].length >= 50 && m[1].length <= 300, `long enough for a search result (${m[1].length})`);
    });

    await check('a child-safety report hides it at once; one report per person; the owner sees why', async () => {
        const r = await vreq(t.base, `/u/${id}/report`, { method: 'POST', cookie: samCookie, form: { reason: 'child_safety', note: 'look at 0:12' } });
        assert.strictEqual(r.status, 303);
        assert.strictEqual((await vreq(t.base, `/u/${id}`)).status, 404, 'hidden from everyone');
        const own = await vreq(t.base, `/u/${id}`, { cookie: kimCookie });
        assert.ok(own.text.includes('Hidden after reports'));
        assert.strictEqual((await vreq(t.base, `/u/${id}/report`, { method: 'POST', cookie: samCookie, form: { reason: 'nonsense' } })).status, 404, 'hidden: not reportable by others');
    });

    await check('a recording: pieces of any size go up in order while it records, then it completes and plays', async () => {
        const startR = await vreq(t.base, '/api/v1/videos/recordings', { method: 'POST', json: { title: '', visibility: 'unlisted', content_type: 'video/webm;codecs=vp9,opus' }, cookie: samCookie });
        assert.strictEqual(startR.status, 201, startR.text);
        const rid = startR.json().upload.id;
        const pieces = [Buffer.from('webm-header+cluster-1'), Buffer.alloc(300 * 1024, 2), Buffer.alloc(17, 3)];
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${rid}/chunks/2`, { method: 'PUT', body: pieces[1], cookie: samCookie })).status, 409, 'in order');
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${rid}/parts/1`, { method: 'PUT', body: pieces[0], cookie: samCookie })).status, 409, 'a recording takes pieces, not parts');
        for (const [i, p] of pieces.entries()) {
            const r = await vreq(t.base, `/api/v1/videos/${rid}/chunks/${i + 1}`, { method: 'PUT', body: p, cookie: samCookie });
            assert.strictEqual(r.status, 200, r.text);
        }
        const vod = [...t.media.vods.values()].find((v) => v.visibility === 'unlisted');
        assert.ok(vod.bytes.equals(Buffer.concat(pieces)), 'Media has every piece, in order');
        assert.deepStrictEqual([...new Set(vod.types)], ['video/webm']);
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${rid}/complete`, { method: 'POST', cookie: samCookie })).status, 202);
        let page = null;
        for (let i = 0; i < 20; i++) { page = await vreq(t.base, `/u/${rid}`, { cookie: samCookie }); if (page.text.includes('data-ovv-video')) break; await new Promise((r) => setTimeout(r, 50)); }
        assert.ok(page.text.includes('data-ovv-video'), 'it plays');
        assert.match(page.text, /<h1 class="ovv-title">Recording, \d{4}-\d\d-\d\d \d\d:\d\d UTC<\/h1>/, 'an untitled recording is named by its time');
        assert.strictEqual((await vreq(t.base, `/api/v1/videos/${rid}/chunks/4`, { method: 'PUT', body: pieces[2], cookie: samCookie })).status, 409, 'closed once complete');
        const rec = await vreq(t.base, '/record', { cookie: samCookie });
        assert.ok(rec.text.includes('data-video-record') && rec.text.includes('js/video-record.js'), 'the recorder page');
        // 12-11 (the owner: "record a video featuring an interconnect with openvibe.cam and more better"): two big choices,
        // Cam named with a way to its settings, who can see it as chips with the person's default chosen.
        assert.ok(rec.text.includes('class="ovv-rec-tile is-primary" type="button" data-record-open="video"') && rec.text.includes('data-record-open="screen"'), 'Camera and Screen tiles');
        // 12-12 (UI note 580): each tile says it starts the recording; an empty status line takes no room.
        assert.strictEqual((rec.text.match(/<em class="ovv-rec-go">Start recording<\/em><\/button>/g) || []).length, 2, 'both tiles say Start recording');
        assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8'), /\.ovv-record \.ovv-upload-status:empty \{ display: none; \}/);
        assert.ok(rec.text.includes('Recorded with OpenVibe.Cam.') && rec.text.includes('href="https://openvibe.cam/app"'), 'Cam is named, with its settings');
        assert.ok(/<input type="radio" name="audience" value="public" checked>/.test(rec.text) && !rec.text.includes('<select name="audience">'), 'who can see it as chips, the default chosen');
        assert.ok(rec.text.includes('https://openvibe.cam/embed/cam-kit.js?v=') && rec.text.includes('integrity="sha384-'), 'Cam kit is pinned');
        // The ?v= is the hash's own first twelve characters (12-11: Cam #295 changed the kit, the old pin made Record say
        // "the camera is unavailable"): a new pin changes both together, so the address and the hash never disagree.
        const pin = /cam-kit\.js\?v=([A-Za-z0-9+/]{12})" integrity="sha384-([A-Za-z0-9+/=]{64})"/.exec(rec.text);
        assert.ok(pin, 'the kit tag carries its version and its hash');
        assert.strictEqual(pin[1], pin[2].slice(0, 12), 'the version is the hash');
        assert.ok(rec.text.includes('data-video-upload') && rec.text.includes('js/video-upload.js'), 'Cam returns a file to the existing upload path');
        assert.ok(rec.text.includes('data-record-open="video"') && rec.text.includes('data-record-open="screen"'));
        assert.ok(!rec.text.includes('ovv-record-preview'), 'the old recorder UI is gone');
        assert.strictEqual((await vreq(t.base, '/record')).status, 200, 'signed out: a real page (the menu links here) that asks to sign in');
    });

    await check('delete removes the VOD in Media; the daily limit holds', async () => {
        const r = await vreq(t.base, `/u/${id}/delete`, { method: 'POST', cookie: kimCookie, form: { confirm: '1' } });
        assert.strictEqual(r.status, 303);
        assert.deepStrictEqual(t.media.deletedVods, [1]);
        assert.strictEqual((await vreq(t.base, `/u/${id}`, { cookie: kimCookie })).status, 404);
        const meta = { title: 'More', size: 10, content_type: 'video/mp4', name: 'a.mp4' };
        for (let i = 0; i < 3; i++) assert.strictEqual((await vreq(t.base, '/api/v1/videos', { method: 'POST', json: meta, cookie: kimCookie })).status, 201);
        const fifth = await vreq(t.base, '/api/v1/videos', { method: 'POST', json: meta, cookie: kimCookie });
        assert.strictEqual(fifth.status, 429);
    });

    await t.close();
    await live.close();
    done();
})();
