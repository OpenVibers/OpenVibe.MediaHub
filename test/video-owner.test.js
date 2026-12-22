'use strict';
/**
 * OpenVibe.Video owner tools: a recording's channel (and a clip's maker or channel) gets a Manage panel on the watch
 * page; edits and deletions are made on OpenVibe.Live AS the signed-in person (their Network token as a Bearer), are
 * same-origin web forms, are validated before Live is called, and show Live's own refusal. A private item is shown
 * to its owner only (noindex, private), and Live's answer is re-read after a change (the read cache is dropped).
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const subjectOf = (auth) => {
    const tok = String(auth || '').split(' ')[1] || '';
    try { return JSON.parse(Buffer.from(tok.split('.')[1] || '', 'base64url').toString('utf8')).subject_id || null; } catch { return null; }
};
const usernameOf = (auth) => {
    const tok = String(auth || '').replace(/^Bearer /, '');
    try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8')).username || null; } catch { return null; }
};

function startLive() {
    const vods = {
        101: { id: 101, title: 'Kim stream', description: 'First', duration_seconds: 45, created_at: '2026-10-12T10:00:00.000Z', playback_url: 'https://openvibe.media/v/101', visibility: 'public', username: 'kim', display_name: 'Kim' },
        103: { id: 103, title: 'Kim private', description: '', duration_seconds: 20, created_at: '2026-10-12T09:00:00.000Z', playback_url: 'https://openvibe.media/v/103', visibility: 'private', username: 'kim', display_name: 'Kim' },
    };
    const clips = {
        201: { id: 201, vod_id: 101, title: 'Kim clip', start_time: 5, end_time: 15, duration_seconds: 10, playback_url: 'https://openvibe.media/c/201', visibility: 'public', username: 'kim', display_name: 'Kim' },
    };
    const calls = [];
    let refuseClipAudience = false;
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const who = usernameOf(req.headers.authorization);
        const subjectId = subjectOf(req.headers.authorization);
        const freshReq = String(url.searchParams.get('fresh') || '') === '1';
        const json = (status, body) => { const t = JSON.stringify(body); res.writeHead(status, { 'Content-Type': 'application/json', ...(freshReq ? { 'Cache-Control': 'no-store', 'x-ov-fresh-read': '1' } : {}) }); res.end(t); };
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : null;
            if (req.method !== 'GET') calls.push({ method: req.method, path: url.pathname, who, body });
            const mem = /^\/api\/vods\/(\d+)\/memories$/.exec(url.pathname);
            if (mem) {
                const item = vods[mem[1]];
                if (!item) return json(404, { error: 'not found' });
                const owns = item.creator_subject_id ? (subjectId && subjectId === item.creator_subject_id) : (who && who === item.username);
                if (item.visibility === 'private' && !owns) return json(404, { error: 'not found' });
                return json(200, { memories: mem[1] === '103' ? [{ offset_seconds: 5, description: 'Automatic moment' }] : [] });
            }
            const m = /^\/api\/(vods|clips)\/(\d+)(\/title|\/visibility)?$/.exec(url.pathname);
            if (m) {
                const store = m[1] === 'vods' ? vods : clips;
                const item = store[m[2]];
                if (!item) return json(404, { error: 'not found' });
                // Live keys ownership on the immutable account (subject), not the mutable username.
                const owns = item.creator_subject_id ? (subjectId && subjectId === item.creator_subject_id) : (who && who === item.username);
                if (req.method === 'GET') {
                    if (item.visibility === 'private' && !owns) return json(404, { error: 'not found' });
                    return json(200, m[1] === 'vods' ? { vod: item, clips: [] } : { clip: item });
                }
                if (!who) return json(401, { error: 'Authentication required' });
                if (!owns) return json(403, { error: 'Not authorized' });
                if (req.method === 'DELETE') { delete store[m[2]]; return json(200, { message: 'deleted' }); }
                if (refuseClipAudience && m[1] === 'clips' && m[3] === '/visibility') return json(403, { error: 'Audience change refused' });
                Object.assign(item, body);
                return json(200, m[1] === 'vods' ? { vod: item } : { message: 'ok' });
            }
            if (url.pathname === '/api/vods') return json(200, { vods: Object.values(vods).filter((v) => v.visibility === 'public'), hasMore: false });
            if (url.pathname === '/api/clips') return json(200, { clips: Object.values(clips).filter((c) => c.visibility === 'public') });
            return json(404, { error: 'not found' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, vods, clips, calls, refuseClipAudience: (value) => { refuseClipAudience = value; }, close: () => new Promise((r) => server.close(r)) })));
}

function vreq(base, path, { method = 'GET', cookie, form, same = true } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        if (same && method !== 'GET') h['sec-fetch-site'] = 'same-origin';
        let data;
        if (form) { data = Buffer.from(new URLSearchParams(form).toString()); h['content-type'] = 'application/x-www-form-urlencoded'; h['content-length'] = data.length; }
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const kimCookie = t.signIn(kim);
    live.vods[101].creator_subject_id = kim.subject;   // as Live's withUserFields overlay sends it (M38)
    live.vods[103].creator_subject_id = kim.subject;
    const samCookie = t.signIn(sam);

    await check('only the channel sees the Manage panel', async () => {
        const mine = await vreq(t.base, '/v/101', { cookie: kimCookie });
        assert.strictEqual(mine.status, 200);
        assert.ok(mine.text.includes('Edit this recording') && mine.text.includes('action="/v/101/manage"'), 'the owner panel');
        // The owner's own bar under the title, Edit and Delete in plain sight (11-17, Maticus: "the 'edit' button is
        // buried … and delete below that"): never in More, and before the action row.
        assert.ok(/class="ovv-ownerbar"[^>]*aria-label="Your recording"[\s\S]*?class="ovv-btn ovv-btn--edit" href="#manage" data-ovv-open="manage"[\s\S]*?class="ovv-pop ovv-deleter"/.test(mine.text), 'Edit and Delete in the owner bar');
        // 12-15 (the owner: "these button styles are whack", "some icons are hard to see"): a filled button's icon is its
        // words' colour (the pencil was the accent on the accent), and Delete's words and bin are red.
        const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
        assert.ok(/\.ovv-btn--primary i, \.ovv-watch \.ovv-ownerbar \.ovv-btn--edit i \{ color: inherit; \}/.test(css), 'Edit\'s icon is its words\' colour');
        assert.ok(/\.ovv-ownerbar \.ovv-deleter > summary\.ovv-btn \{ color: var\(--danger-text, var\(--live-red, #ef4444\)\) !important;/.test(css), 'Delete is red, over the base button\'s white');
        assert.ok(mine.text.indexOf('class="ovv-ownerbar"') < mine.text.indexOf('class="ovv-actions"'), 'the bar is above the action row');
        const more = mine.text.slice(mine.text.indexOf('class="ovv-more-actions"'));
        assert.ok(!/ovv-btn--edit|ovv-deleter/.test(more.slice(0, more.indexOf('</details>'))), 'not in More');
        // The row never scrolls: Watch together and Ask your agent are in More, Download is also a row of it.
        assert.ok(/class="ovv-more-dl" href="#download" data-ovv-more-dl/.test(more) && /<details class="ovv-dl" id="download"/.test(mine.text), 'More opens Download');
        assert.ok(mine.text.indexOf('id="manage"') < mine.text.indexOf('id="about"'), 'the panel sits under the player, before About');
        assert.strictEqual((mine.text.match(/<input type="radio" name="visibility" value="(public|unlisted|private)"/g) || []).length, 3, 'three visibility choices');
        assert.ok(/class="ovv-vis-badge ovv-vis-badge--/.test(mine.text), 'the owner sees who can see it');
        assert.ok(mine.text.includes('value="Kim stream"') && mine.text.includes('<input type="radio" name="visibility" value="public" checked>'), 'prefilled');
        const other = await vreq(t.base, '/v/101', { cookie: samCookie });
        assert.ok(!other.text.includes('Edit this recording'), 'not for someone else');
        assert.ok(!other.text.includes('class="ovv-ownerbar"'), 'no owner bar for someone else');
        assert.ok(!other.text.includes('ovv-btn--edit'), 'no Edit for someone else');
        // 11-18 (the owner's phone: "this ain't my clip"): staff may manage anyone's, and the bar says so, never "Your".
        const ada = t.network.addUser('ada-staff', { role: 'admin' });
        const staff = await vreq(t.base, '/v/101', { cookie: t.signIn(ada) });
        assert.ok(/class="ovv-ownerbar is-staff"[^>]*aria-label="Staff tools on this recording"/.test(staff.text), 'the staff bar');
        assert.ok(/As staff · (?:<span data-ov-(?:subject|user)="[^"]*">)?@kim(?:<\/span>)?(?:&#x27;|&#39;|')s recording/.test(staff.text), 'whose it is');
        assert.ok(!/Your recording/.test(staff.text), 'never Your recording, as staff');
        assert.ok(staff.text.includes('ovv-btn--edit'), 'staff keep Edit');
        const anon = await vreq(t.base, '/v/101');
        assert.ok(!anon.text.includes('Edit this recording'), 'not signed out');
    });

    await check('recording likes are counted per signed-in person', async () => {
        const path = '/watch/like';
        const body = { kind: 'vod', id: '101' };
        assert.strictEqual((await vreq(t.base, path, { method: 'POST', form: body })).status, 401);
        let r = await vreq(t.base, path, { method: 'POST', cookie: kimCookie, form: body });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(JSON.parse(r.text), { count: 1, liked: true });
        r = await vreq(t.base, '/v/101', { cookie: samCookie });
        assert.match(r.text, /class="ovv-like-count">1<\/span>/);
        r = await vreq(t.base, path, { method: 'POST', cookie: samCookie, form: body });
        assert.deepStrictEqual(JSON.parse(r.text), { count: 2, liked: true });
        r = await vreq(t.base, path, { method: 'POST', cookie: kimCookie, form: body });
        assert.deepStrictEqual(JSON.parse(r.text), { count: 1, liked: false });
        assert.strictEqual((await vreq(t.base, path, { method: 'POST', cookie: kimCookie, form: { kind: 'clip', id: '999' } })).status, 404);
        assert.strictEqual((await vreq(t.base, path, { method: 'POST', cookie: kimCookie, form: body, same: false })).status, 403);
    });

    await check('an edit is made on Live as the person, then the page shows it', async () => {
        await vreq(t.base, '/v/101');   // warm the read cache
        const r = await vreq(t.base, '/v/101/manage', { method: 'POST', cookie: kimCookie, form: { title: 'Kim renamed', description: 'Second', visibility: 'unlisted', ovv_draft_id: 'ab'.repeat(16) } });
        assert.strictEqual(r.status, 303, r.text.slice(0, 300));
        const receipt = new URL(r.headers.location, 'https://test.invalid');
        assert.strictEqual(receipt.searchParams.get('ovv_saved'), 'ab'.repeat(16));
        assert.strictEqual(receipt.searchParams.get('ovv_fields'), 'title,description,visibility');
        const call = live.calls.pop();
        assert.deepStrictEqual(call, { method: 'PUT', path: '/api/vods/101', who: 'kim', body: { title: 'Kim renamed', description: 'Second', visibility: 'unlisted' } });
        const after = await vreq(t.base, '/v/101?saved=1', { cookie: kimCookie });
        assert.ok(after.text.includes('Saved on OpenVibe.Live.'), 'a saved notice');
        assert.ok(after.text.includes('<h1 class="ovv-title">Kim renamed</h1>'), 'the cached read was dropped');
    });

    await check('forms are validated, same-origin, and Live\'s refusal is shown', async () => {
        const before = live.calls.length;
        let r = await vreq(t.base, '/v/101/manage', { method: 'POST', cookie: kimCookie, form: { title: '', visibility: 'public' } });
        assert.strictEqual(r.status, 422);
        r = await vreq(t.base, '/v/101/manage', { method: 'POST', cookie: kimCookie, form: { title: 'x', visibility: 'friends' } });
        assert.strictEqual(r.status, 422);
        r = await vreq(t.base, '/v/101/manage', { method: 'POST', cookie: kimCookie, same: false, form: { title: 'x', visibility: 'public' } });
        assert.strictEqual(r.status, 403, 'cross-site');
        r = await vreq(t.base, '/v/101/manage', { method: 'POST', form: { title: 'x', visibility: 'public' } });
        assert.strictEqual(r.status, 401, 'signed out');
        assert.strictEqual(live.calls.length, before, 'Live was never called');
        r = await vreq(t.base, '/v/101/manage', { method: 'POST', cookie: samCookie, form: { title: 'Taken', visibility: 'public' } });
        assert.strictEqual(r.status, 403);
        assert.ok(r.text.includes('OpenVibe.Live said: Not authorized'), r.text.slice(0, 400));
        assert.strictEqual(live.vods[101].title, 'Kim renamed', 'nothing changed');
    });

    await check('a private recording is shown to its owner only, never indexed', async () => {
        assert.strictEqual((await vreq(t.base, '/v/103')).status, 404);
        assert.strictEqual((await vreq(t.base, '/v/103', { cookie: samCookie })).status, 404);
        const r = await vreq(t.base, '/v/103', { cookie: kimCookie });
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('Private: only you'), 'a private notice');
        assert.ok(r.text.includes('noindex'), 'noindex');
        assert.match(String(r.headers['cache-control']), /private/);
        assert.ok(r.text.includes('Edit this recording'), 'so the owner can make it public again');
    });

    await check('a clip\'s maker changes only what changed; deletes need the box ticked', async () => {
        const n = live.calls.length;
        let r = await vreq(t.base, '/c/201/manage', { method: 'POST', cookie: kimCookie, form: { title: 'Kim clip 2', visibility: 'public' } });
        assert.strictEqual(r.status, 303, r.text.slice(0, 300));
        assert.deepStrictEqual(live.calls.slice(n).map((c) => `${c.method} ${c.path}`), ['PUT /api/clips/201/title'], 'the title only');
        r = await vreq(t.base, '/c/201/manage', { method: 'POST', cookie: kimCookie, form: { title: 'Kim clip 2', visibility: 'unlisted' } });
        assert.deepStrictEqual(live.calls.slice(n + 1).map((c) => `${c.method} ${c.path}`), ['PUT /api/clips/201/visibility']);
        live.refuseClipAudience(true);
        r = await vreq(t.base, '/c/201/manage', { method: 'POST', cookie: kimCookie,
            form: { title: 'Confirmed clip title', visibility: 'public', ovv_draft_id: 'ab'.repeat(16) } });
        live.refuseClipAudience(false);
        assert.strictEqual(r.status, 403, 'independent audience write can be refused');
        assert.strictEqual(live.clips[201].title, 'Confirmed clip title');
        assert.strictEqual(live.clips[201].visibility, 'unlisted');
        assert.ok(r.text.includes('ovv_fields=title') && !r.text.includes('ovv_fields=title%2Cvisibility'), 'only the committed title is acknowledged');
        r = await vreq(t.base, '/c/201/delete', { method: 'POST', cookie: kimCookie, form: {} });
        assert.strictEqual(r.status, 422, 'no confirmation');
        r = await vreq(t.base, '/c/201/delete', { method: 'POST', cookie: kimCookie, form: { confirm: '1' } });
        assert.strictEqual(r.status, 303);
        assert.strictEqual(r.headers.location, '/@kim?deleted=1');
        assert.ok(!live.clips[201], 'deleted on Live');
    });

    await check('creator chapters: the owner saves, chapters.vtt serves them, clearing restores automatic (M38)', async () => {
        // No automatic chapters in this world (no memories stub): the track 404s until kim saves his.
        assert.strictEqual((await vreq(t.base, '/v/101/chapters.vtt')).status, 404, 'no chapters before the owner saves any');
        const mine = await vreq(t.base, '/v/101', { cookie: kimCookie });
        assert.ok(mine.text.includes('action="/v/101/chapters"') && mine.text.includes('name="chapters_text"'), 'the owner panel carries the chapter editor');
        const strangerPage = await vreq(t.base, '/v/101', { cookie: samCookie });
        assert.ok(!strangerPage.text.includes('name="chapters_text"'), 'a stranger sees no editor');

        let r = await vreq(t.base, '/v/101/chapters', { method: 'POST', cookie: kimCookie, form: { chapters_text: '0:00 Cold open\n0:20 The good part', ovv_draft_id: 'ab'.repeat(16) } });
        assert.strictEqual(r.status, 302, `the owner saves (${r.status})`);
        const receipt = new URL(r.headers.location, 'https://test.invalid');
        assert.strictEqual(receipt.searchParams.get('chapters'), 'saved');
        assert.strictEqual(receipt.searchParams.get('ovv_saved'), 'ab'.repeat(16));
        assert.strictEqual(receipt.searchParams.get('ovv_fields'), 'chapters_text');
        const vtt = await vreq(t.base, '/v/101/chapters.vtt');
        assert.strictEqual(vtt.status, 200);
        assert.ok(vtt.text.includes('Cold open') && vtt.text.includes('The good part'), 'chapters.vtt serves the saved chapters');
        const page = await vreq(t.base, '/v/101', { cookie: kimCookie });
        assert.ok(page.text.includes('0:20 The good part'), 'the editor is prefilled with the saved chapters');

        r = await vreq(t.base, '/v/101/chapters', { method: 'POST', cookie: samCookie, form: { chapters_text: '0:00 Forged' } });
        assert.strictEqual(r.status, 403, 'a stranger may not edit chapters');
        r = await vreq(t.base, '/v/101/chapters', { method: 'POST', cookie: kimCookie, form: { chapters_text: 'soon-ish Nope' } });
        assert.strictEqual(r.status, 400, 'a malformed line is refused');
        const still = await vreq(t.base, '/v/101/chapters.vtt');
        assert.ok(still.text.includes('Cold open') && !still.text.includes('Forged'), 'refused saves stored nothing');

        // Renamed owner: same subject, new username — a username match would refuse her.
        const renamedKim = { ...kim, username: 'kim2' };
        r = await vreq(t.base, '/v/101/chapters', { method: 'POST', cookie: t.signIn(renamedKim), form: { chapters_text: '0:00 Renamed save' } });
        assert.strictEqual(r.status, 302, `the renamed owner (same subject) still saves (${r.status})`);
        // Squatter: holds the freed username but is a different subject — a username match would have allowed him.
        const squatter = t.network.addUser('kim');
        r = await vreq(t.base, '/v/101/chapters', { method: 'POST', cookie: t.signIn(squatter), form: { chapters_text: '0:00 Squatted' } });
        assert.strictEqual(r.status, 403, 'a username squatter (different subject) may not edit chapters');
        const squatterPage = await vreq(t.base, '/v/101', { cookie: t.signIn(squatter) });
        assert.ok(!squatterPage.text.includes('name="chapters_text"'), 'the squatter sees no chapter editor');
        const renamedVtt = await vreq(t.base, '/v/101/chapters.vtt');
        assert.ok(renamedVtt.text.includes('Renamed save') && !renamedVtt.text.includes('Squatted'), "only the verified owner's save landed");
        const renamedPage = await vreq(t.base, '/v/101', { cookie: t.signIn(renamedKim) });
        assert.ok(renamedPage.text.includes('name="chapters_text"'), 'the renamed owner still sees the editor (subject gate, not username)');

        // Private recording (round 2 boundary): the owner edits and reads the standalone track;
        // everyone else finds neither.
        r = await vreq(t.base, '/v/103/chapters', { method: 'POST', cookie: kimCookie, form: { chapters_text: '0:00 Secret start\n0:10 Hidden gem' } });
        assert.strictEqual(r.status, 302, `the owner edits a private recording's chapters (${r.status})`);
        const privVtt = await vreq(t.base, '/v/103/chapters.vtt', { cookie: kimCookie });
        assert.strictEqual(privVtt.status, 200, 'the private owner reads their chapters.vtt');
        assert.ok(privVtt.text.includes('Hidden gem'));
        assert.strictEqual((await vreq(t.base, '/v/103/chapters.vtt')).status, 404, 'anonymous finds no private chapters.vtt');
        assert.strictEqual((await vreq(t.base, '/v/103/chapters.vtt', { cookie: samCookie })).status, 404, 'a stranger finds no private chapters.vtt');

        // Renamed owner on the PRIVATE recording (round 3): subject-verified page + chapters-only
        // panel (Manage controls stay behind their gate), private no-store track, squatter shut out.
        const renamedPriv = await vreq(t.base, '/v/103', { cookie: t.signIn(renamedKim) });
        assert.strictEqual(renamedPriv.status, 200, `the renamed owner sees their private recording (${renamedPriv.status})`);
        assert.ok(renamedPriv.text.includes('name="chapters_text"'), 'the renamed owner sees the chapter editor on the private page');
        assert.ok(!renamedPriv.text.includes('action="/v/103/manage"'), 'unrelated Manage controls stay behind their existing gate');
        const renamedPrivVtt = await vreq(t.base, '/v/103/chapters.vtt', { cookie: t.signIn(renamedKim) });
        assert.strictEqual(renamedPrivVtt.status, 200, 'the renamed owner reads the private chapters.vtt');
        assert.ok(/private/.test(renamedPrivVtt.headers['cache-control'] || ''), 'the private track is never shared-cached');
        r = await vreq(t.base, '/v/103/chapters', { method: 'POST', cookie: t.signIn(renamedKim), form: { chapters_text: '0:00 Renamed private' } });
        assert.strictEqual(r.status, 302, 'the renamed owner edits private chapters');
        assert.strictEqual((await vreq(t.base, '/v/103', { cookie: t.signIn(squatter) })).status, 404, 'the username squatter finds no private page');

        // After Clear (re-check 10:57): the standalone track reads automatic chapters AS the renamed
        // owner — the credentials the watch page uses — never the public read Live refuses.
        r = await vreq(t.base, '/v/103/chapters', { method: 'POST', cookie: t.signIn(renamedKim), form: { chapters_text: '' } });
        assert.strictEqual(r.status, 302, 'the renamed owner clears their private chapters');
        const autoVtt = await vreq(t.base, '/v/103/chapters.vtt', { cookie: t.signIn(renamedKim) });
        assert.strictEqual(autoVtt.status, 200, 'after Clear the renamed owner reads automatic chapters on the standalone track');
        assert.ok(autoVtt.text.includes('Automatic moment'), 'automatic chapters arrived with the owner credentials');
        assert.ok(/private/.test(autoVtt.headers['cache-control'] || ''), 'still never shared-cached');
        assert.strictEqual((await vreq(t.base, '/v/103/chapters.vtt')).status, 404, 'a guest finds no automatic private track');

        r = await vreq(t.base, '/v/101/chapters', { method: 'POST', cookie: kimCookie, form: { chapters_text: '' } });
        assert.strictEqual(r.status, 302);
        assert.ok(String(r.headers.location || '').includes('chapters=cleared'));
        assert.strictEqual((await vreq(t.base, '/v/101/chapters.vtt')).status, 404, 'clearing returns to the automatic chapters (none here)');
    });


    await check('a recording deleted from Video is gone from its channel page', async () => {
        await vreq(t.base, '/@kim');   // warm the list cache
        const r = await vreq(t.base, '/v/101/delete', { method: 'POST', cookie: kimCookie, form: { confirm: '1' } });
        assert.strictEqual(r.status, 303);
        const ch = await vreq(t.base, '/@kim?deleted=1', { cookie: kimCookie });
        assert.ok(ch.text.includes('Deleted on OpenVibe.Live.'), 'a deleted notice');
        assert.ok(!ch.text.includes('/v/101"'), 'the list cache was dropped');
        assert.strictEqual((await vreq(t.base, '/v/101')).status, 404);
    });

    await t.close();
    await live.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
