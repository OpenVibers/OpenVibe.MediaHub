'use strict';
/**
 * An upload's watch page is the recording's (the owner's phone, 11-18: "Unlisted or public?", "so much crap",
 * "can't edit", "not sleek like YouTube", "more from this user … sections that help SEO and discovery", "transcripts and
 * AI overview and chapters … should apply to all videos"): who can see it and Edit under the title for the owner; one row
 * of actions; the channel with how many videos and Follow; chapters with short names and the transcript in lines beside
 * the player; More from the channel and related videos down the side; the analyser's measurements never shown as the
 * summary, and asked for again.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

function graphOf(html) {
    const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.strictEqual(scripts.length, 1, 'one JSON-LD script');
    const graph = JSON.parse(scripts[0][1]);
    assert.strictEqual(graph['@context'], 'https://schema.org');
    return graph['@graph'];
}

function vreq(base, path, { method = 'GET', cookie, json, body, form, noFollow = false } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        if (method !== 'GET') h['sec-fetch-site'] = 'same-origin';
        let data;
        if (json) { data = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; }
        else if (form) { data = Buffer.from(new URLSearchParams(form).toString()); h['content-type'] = 'application/x-www-form-urlencoded'; }
        else if (body) { data = body; h['content-type'] = 'application/octet-stream'; }
        if (data) h['content-length'] = data.length;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                if (!noFollow && res.statusCode === 301 && method === 'GET' && res.headers.location) { vreq(base, res.headers.location, { cookie }).then(resolve, reject); return; }
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}
const stub = () => new Promise((resolve) => { const s = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ vods: [], clips: [], items: [], hasMore: false })); }); s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((ok) => s.close(ok)) })); });
const FACTS = 'Length analysed: 2:13. Streams: video and audio. Scenes: 12. Silence: 0% of the time. Programme loudness -17.9 LUFS.';
const VERSE = 'Got some ashwagandha. Got me some magnesium. Got me some daba. Got me a water. That is my morning routine. Are you going to join me today?';

(async () => {
    const live = await stub();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const kimCookie = t.signIn(kim);
    const samCookie = t.signIn(sam);
    const make = async (cookie, title, visibility) => {
        const start = await vreq(t.base, '/api/v1/videos', { method: 'POST', cookie, json: { title, size: 10, content_type: 'video/mp4', name: 'v.mp4', visibility } });
        const id = start.json().upload.id;
        await vreq(t.base, `/api/v1/videos/${id}/parts/1`, { method: 'PUT', body: Buffer.alloc(10, 1), cookie });
        await vreq(t.base, `/api/v1/videos/${id}/complete`, { method: 'POST', cookie });
        return id;
    };
    const main = await make(kimCookie, 'Morning Routine', 'unlisted');
    const kimOther = await make(kimCookie, 'Cat on the stairs', 'public');
    const kimPrivate = await make(kimCookie, 'Private diary', 'private');
    const samMorning = await make(samCookie, 'My morning stretch', 'public');
    const db = t.ctx.s.db;
    for (let i = 0; i < 60; i++) { const n = await db.maybe("SELECT count(*)::int AS n FROM video_uploads WHERE status <> 'ready'"); if (!n || !n.n) break; await new Promise((r) => setTimeout(r, 50)); }
    await db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at) VALUES ($1, 'done', 1, $2, $3, $4, '[]', 'en', $5)
                    ON CONFLICT (upload_id) DO UPDATE SET status = 'done', attempts = 1, overview = $2, chapters = $3, segments = $4, updated_at = $5`,
    [main, FACTS, JSON.stringify([{ start: 0, title: 'Highlight' }, { start: 30, title: 'Got some ashwagandha. Got me some magnesium. Got me some daba. Got me' }, { start: 75, title: 'Got some ashwagandha. Got me some magnesium.' }]),
        JSON.stringify([{ start: 0, end: 133, text: VERSE }]), '2026-01-01T00:00:00.000Z']);
    const watchOf = async (id) => (await db.maybe('SELECT watch_id FROM video_uploads WHERE id = $1', [id])).watch_id;
    const path = `/watch?v=${await watchOf(main)}`;

    await check('the owner: who can see it and Edit under the title, the edit panel with the three choices, Delete', async () => {
        const page = await vreq(t.base, path, { cookie: kimCookie });
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('<span class="ovv-kind">Upload</span>'), 'it says it is an upload');
        assert.ok(/class="ovv-ownerbar"[\s\S]*?Your video[\s\S]*?ovv-vis-badge--unlisted[\s\S]*?data-ovv-open="manage"/.test(page.text), 'Your video · Unlisted · Edit');
        assert.ok(page.text.includes(`action="/u/${main}/delete"`), 'Delete');
        assert.ok(/<details class="ovv-panel ovv-owner" id="manage"/.test(page.text) && /name="visibility" value="unlisted" checked/.test(page.text), 'Edit opens the panel, the current choice picked');
        assert.ok(!page.text.includes('class="ovv-btn ovv-follow"'), 'no Follow on your own video');
        assert.ok(page.text.includes(`<img src="${t.network.url}/avatar/kim" alt="" loading="lazy">`), 'the upload byline face is the owner\'s handle');
    });

    // Network's public avatar reader (OpenVibe.Network server/profile/avatar.js): /avatar/<name> answers any live
    // account's picture, /avatar/u/<subject> only a public profile's; anything else is the "?" letter, with a 200.
    const networkFace = (url, people) => {
        const m = url.startsWith(`${t.network.url}/avatar/`) && /^(?:u\/(usr_[0-9A-Z]{26})|([A-Za-z0-9_]{1,32}))(?:\?s=\d+)?$/.exec(url.slice(`${t.network.url}/avatar/`.length));
        const who = !m ? null : m[1] ? people.find((p) => p.subject === m[1] && p.profilePublic) : people.find((p) => p.username.toLowerCase() === m[2].toLowerCase());
        return who ? `photo:${who.username}` : 'placeholder';
    };
    const facesOf = (text) => [...text.matchAll(/<img[^>]* src="([^"]*\/avatar\/[^"]*)"|data-ov-avatar="([^"]*)"/g)].map((x) => (x[1] || x[2]).replace(/&amp;/g, '&'));
    const imageMarkup = (text) => (text.match(/<img[^>]*>|<video[^>]*>|<meta[^>]*(?:image|og:image)[^>]*>/g) || []).join('\n');

    await check('a private profile\'s public upload: every face is the owner\'s handle, never their subject (#734 review)', async () => {
        // Kim's Network profile is private; her upload is public. A signed-out viewer's faces must still be her
        // picture (by name), and the page's image markup must not carry her stable subject.
        const people = [{ ...kim, profilePublic: false }, { ...sam, profilePublic: true }];
        const watch = await vreq(t.base, `/watch?v=${await watchOf(kimOther)}`);
        assert.strictEqual(watch.status, 200);
        assert.ok(watch.text.includes(`<a class="ovv-avatar" href="/@kim" aria-hidden="true" tabindex="-1">K<img src="${t.network.url}/avatar/kim" alt="" loading="lazy"></a>`), 'the byline face is /avatar/kim');
        const channel = await vreq(t.base, '/@kim');
        assert.strictEqual(channel.status, 200);
        assert.ok(channel.text.includes('/avatar/kim?s=80'), 'the channel page\'s upload card face is /avatar/kim');
        for (const [what, r] of [['watch page', watch], ['channel page', channel]]) {
            const faces = facesOf(r.text);
            assert.ok(faces.length, `${what}: faces drawn`);
            for (const f of faces) assert.notStrictEqual(networkFace(f, people), 'placeholder', `${what}: ${f} is a picture, not Network's "?"`);
            assert.ok(faces.some((f) => networkFace(f, people) === 'photo:kim'), `${what}: kim's own picture is drawn`);
            assert.ok(!imageMarkup(r.text).includes(kim.subject), `${what}: no image carries kim's subject`);
            assert.ok(!r.text.includes('/avatar/u/'), `${what}: no face by subject`);
        }
    });

    await check('the editor badge and radio follow the current audience, not the legacy column (05:56)', async () => {
        // Diverge the share row from the column directly: the upload is public in its
        // legacy column but Anyone-with-the-link in Sharing, right now.
        await db.exec("UPDATE shares SET audience = 'link' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(kimOther)]);
        assert.strictEqual((await db.maybe('SELECT visibility FROM video_uploads WHERE id = $1', [kimOther])).visibility, 'public', 'the legacy column still says public');
        const page = await vreq(t.base, `/watch?v=${await watchOf(kimOther)}`, { cookie: kimCookie });
        assert.strictEqual(page.status, 200);
        assert.ok(/ovv-vis-badge--unlisted/.test(page.text), 'the badge shows the current link audience');
        assert.ok(/name="visibility" value="unlisted" checked/.test(page.text), 'the current choice is picked in the editor');
        assert.ok(!/name="visibility" value="public" checked/.test(page.text), 'Public is not picked');
        // A title-only save from that editor keeps the link audience: it submits the
        // picked radio and the form's own revision token, and publishes nothing.
        const rev = (/name="aud_rev" value="([^"]+)"/.exec(page.text) || [])[1];
        assert.ok(rev && rev.startsWith('link:'), `the form carries the current audience token (got ${rev})`);
        const saved = await vreq(t.base, `/u/${kimOther}/manage`, { method: 'POST', cookie: kimCookie, form: { title: 'Cat on the stairs, renamed', visibility: 'unlisted', aud_rev: rev } });
        assert.ok(saved.status >= 200 && saved.status < 400, `the save lands (${saved.status})`);
        assert.strictEqual((await db.maybe("SELECT audience FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(kimOther)])).audience, 'link', 'a title-only save does not publish the video');
        assert.strictEqual((await db.maybe('SELECT title FROM video_uploads WHERE id = $1', [kimOther])).title, 'Cat on the stairs, renamed', 'the title saved');
        // Restore the shared fixture for the checks that follow.
        await db.exec("UPDATE shares SET audience = 'public' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(kimOther)]);
        await db.exec("UPDATE video_uploads SET title = 'Cat on the stairs' WHERE id = $1", [kimOther]);
    });

    await check('a guest: one row of actions, the channel with its videos and Follow; no owner tools', async () => {
        const page = await vreq(t.base, path, { cookie: samCookie });
        assert.strictEqual(page.status, 200, 'unlisted: anyone with the link');
        assert.ok(!page.text.includes('class="ovv-ownerbar') && !page.text.includes('id="manage"'), 'no owner tools');
        assert.ok(/class="ovv-actions"[\s\S]*?Share[\s\S]*?ovv-more-menu/.test(page.text), 'Share and More in the row');
        assert.ok(/Watch together|Ask your agent/.test(page.text), 'in More');
        const byline = page.text.match(/<div class="ovv-byline-text">([\s\S]*?)<\/div>/)?.[1] || '';
        assert.match(byline, /<span class="ovv-channel-identity" title="@kim"><a class="ovv-channel-name" href="\/@kim"[^>]*>@kim<\/a><\/span>/, 'the channel link is grouped with the badge');
        assert.match(byline, /<span class="ovv-meta">1 video<span data-ovv-followers="kim" hidden><\/span><\/span>/, 'how many public videos the channel has, the followers filled in by the script');
        assert.ok(page.text.includes('href="https://openvibe.live/@kim"') && page.text.includes('ovv-follow'), 'Follow');
        // 11-28 (axe on Run's check): a plain link carries no aria-pressed; the script makes it a toggle button.
        assert.ok(/<a class="ovv-btn ovv-follow"[^>]*>/.test(page.text) && !/<a class="ovv-btn ovv-follow"[^>]*aria-pressed/.test(page.text), 'Follow is a link with no aria-pressed until the script makes it a button');
        assert.ok(!/<[^>]+\son[a-z]+="/i.test(page.text.split('<body')[1] || ''), 'no inline handlers (the CSP refuses them: script-src-attr none)');
    });

    await check('Watch together: on a video anyone with the link may watch, never on a private one (plan 204)', async () => {
        const partyOf = (text) => (/href="(https:\/\/openvibe\.party\/new\?[^"]*)"/.exec(text) || [])[1];
        const shared = partyOf((await vreq(t.base, path, { cookie: samCookie })).text);
        assert.ok(shared, 'an unlisted video offers it');
        const q = new URL(shared.replace(/&amp;/g, '&')).searchParams;
        assert.ok(/^https:\/\/openvibe\.media\//.test(q.get('media')), `the party plays the file, not the page (${q.get('media')})`);
        assert.strictEqual(q.get('source_url'), `https://openvibe.video${path}`, 'the watch page goes with it as the source');
        const own = await vreq(t.base, `/watch?v=${await watchOf(kimPrivate)}`, { cookie: kimCookie });
        assert.strictEqual(own.status, 200, 'the owner opens their private video');
        assert.ok(own.text.includes('data-ov-ask') && !partyOf(own.text), 'its More menu has no Watch together');
        // The share row decides, not Media's copy: Specific people is not anyone with the link.
        await db.exec("UPDATE shares SET audience = 'people' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(kimOther)]);
        try {
            const people = await vreq(t.base, `/watch?v=${await watchOf(kimOther)}`, { cookie: kimCookie });
            assert.strictEqual(people.status, 200);
            assert.ok(people.text.includes('data-ov-ask') && !partyOf(people.text), 'a Specific-people video has no Watch together');
        } finally {
            await db.exec("UPDATE shares SET audience = 'public' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(kimOther)]);
        }
    });

    await check('chapters have short names; one long segment is read as lines; the measurements are never the summary', async () => {
        const page = await vreq(t.base, path, { cookie: samCookie });
        assert.ok(/<span class="ovv-time">0:30<\/span>[\s\S]*?Got some ashwagandha</.test(page.text) && page.text.includes('Got some ashwagandha (2)'), 'short, numbered when repeated');
        assert.ok(!page.text.includes('Got me some daba. Got me</'), 'never the whole verse');
        const lines = (page.text.match(/class="ovv-line"/g) || []).length;
        assert.ok(lines >= 3, `the transcript in lines (${lines})`);
        assert.ok(!page.text.includes('Length analysed') && !page.text.includes('LUFS'), 'no measurements as the summary');
        assert.ok(page.text.includes('“Got some ashwagandha.'), 'with no description, the box quotes its opening words');
    });

    await check('down the side: More from the channel (public only) and related videos (shared words, someone else\'s)', async () => {
        const page = await vreq(t.base, path, { cookie: samCookie });
        const more = /<section class="ovv-panel ovv-also" aria-labelledby="h-more">([\s\S]*?)<\/section>/.exec(page.text);
        assert.ok(more && more[1].includes('More from @kim') && more[1].includes(`/watch?v=${await watchOf(kimOther)}`), 'the channel\'s other video');
        assert.ok(!page.text.includes(await watchOf(kimPrivate)), 'never a private one');
        const rel = /<section class="ovv-panel ovv-also" aria-labelledby="h-related">([\s\S]*?)<\/section>/.exec(page.text);
        assert.ok(rel && rel[1].includes(`/watch?v=${await watchOf(samMorning)}`), 'a public video whose title shares "morning"');
    });

    await check('a viewer likes an upload and takes it back; a private one is nobody else\'s to like', async () => {
        const seqOf = async (id) => String((await db.maybe('SELECT seq FROM video_uploads WHERE id = $1', [id])).seq);
        const like = (cookie, id) => new Promise((resolve, reject) => {
            const u = new URL(t.base + '/watch/like');
            const body = Buffer.from(new URLSearchParams({ kind: 'upload', id }).toString());
            const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { Host: 'openvibe.video', cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded', 'content-length': body.length } }, (res) => {
                const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(c).toString('utf8') }));
            });
            req.on('error', reject); req.write(body); req.end();
        });
        const seq = await seqOf(main);
        const page = await vreq(t.base, path, { cookie: samCookie });
        assert.ok(page.text.includes(`data-ovv-like="upload:${seq}"`) && page.text.includes('aria-pressed="false"'), 'the Like button, not pressed');
        const on = await like(samCookie, seq);
        assert.strictEqual(on.status, 200, on.text);
        assert.deepStrictEqual(JSON.parse(on.text), { count: 1, liked: true });
        assert.deepStrictEqual(JSON.parse((await like(samCookie, seq)).text), { count: 0, liked: false }, 'a second press takes it back');
        assert.strictEqual((await like(samCookie, await seqOf(kimPrivate))).status, 404, 'a private upload is not someone else\'s to like');
        assert.strictEqual((await like(kimCookie, await seqOf(kimPrivate))).status, 200, 'its owner may');
    });

    await check('Follow: the button carries the channel; a viewer follows and unfollows through Network; a guest sees the count', async () => {
        const page = await vreq(t.base, path, { cookie: samCookie });
        assert.ok(page.text.includes('data-ovv-follow="kim"') && page.text.includes('data-ovv-followers="kim"'), 'the button and the count\'s place');
        const form = (cookie, body) => new Promise((resolve, reject) => {
            const u = new URL(t.base + '/watch/follow');
            const data = Buffer.from(new URLSearchParams(body).toString());
            const rq = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { Host: 'openvibe.video', cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded', 'content-length': data.length } }, (res) => {
                const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => resolve({ status: res.statusCode, json: () => JSON.parse(Buffer.concat(c).toString('utf8')) }));
            });
            rq.on('error', reject); rq.write(data); rq.end();
        });
        const on = await form(samCookie, { channel: 'kim', follow: '1' });
        assert.strictEqual(on.status, 200);
        assert.deepStrictEqual(on.json(), { followers: 1, following: true });
        const state = await vreq(t.base, '/watch/follow?channel=kim', { cookie: samCookie });
        assert.deepStrictEqual(state.json(), { followers: 1, following: true }, 'the viewer\'s own state');
        assert.deepStrictEqual((await vreq(t.base, '/watch/follow?channel=kim')).json(), { followers: 1, following: false }, 'a guest: the count');
        assert.deepStrictEqual((await form(samCookie, { channel: 'kim', follow: '0' })).json(), { followers: 0, following: false }, 'unfollowed');
        assert.strictEqual((await form('', { channel: 'kim' })).status, 401, 'a guest signs in first');
        assert.strictEqual((await form(samCookie, { channel: 'not a name' })).status, 400);
    });

    // Caption translations (M32): ?lang= serves done cache rows; a signed-in ask enqueues a
    // pending row (Review 7: a GET never spends AI budget synchronously) and the test flips
    // rows to done itself, standing in for the ai-edit sweep's bounded drain.
    let translateCalls = 0;
    t.ctx.videoAi.translationsFor = async (row, ai, lang, opts = {}) => {
        const hit = await db.maybe("SELECT segments FROM video_upload_captions WHERE upload_id = $1 AND lang = $2 AND state = 'done'", [row.id, lang]);
        if (hit) return typeof hit.segments === 'string' ? JSON.parse(hit.segments) : hit.segments;
        if (!opts.mayQueue) return null;
        await db.query("INSERT INTO video_upload_captions (upload_id, lang, rev, segments, created_at, state) VALUES ($1, $2, '', '[]', $3, 'pending') ON CONFLICT (upload_id, lang) DO NOTHING", [row.id, lang, '2026-01-01T00:00:00.000Z']);
        return [];   // queued-not-ready, per the real contract (01:31)
    };
    const completePending = async (uploadId, lang) => {
        const ai = await t.ctx.videoAi.forUpload({ id: uploadId });
        const segs = ai.segments.map((x) => ({ ...x, translation: `ES:${x.text}` }));
        await db.query("UPDATE video_upload_captions SET segments = $3, state = 'done' WHERE upload_id = $1 AND lang = $2", [uploadId, lang, JSON.stringify(segs)]);
    };
    t.ctx.videoAi.captionLangs = async (id) => (await db.many("SELECT lang FROM video_upload_captions WHERE upload_id = $1 AND state = 'done' ORDER BY lang ASC", [id])).map((r) => r.lang);

    await check('captions in the viewer\'s language (Review 6): anonymous cold asks queue no AI spend, person reads are private no-store, revocation closes the warm cache', async () => {
        const origShare = await db.maybe("SELECT audience FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [main]);
        await db.query("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [main]);
        await db.query("UPDATE shares SET audience = 'public' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [main]);
        // Cold + anonymous: nothing serves, nothing queues, the fake is never asked to translate.
        assert.strictEqual((await vreq(t.base, `/u/${main}/captions.vtt?lang=es`)).status, 404, 'an anonymous cold ask serves nothing');
        assert.strictEqual(translateCalls, 0, 'no translation was queued for an anonymous read');
        assert.ok(!(await db.maybe('SELECT 1 AS x FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [main, 'es'])), 'no row queued anonymously');
        // A signed-in NON-owner queues nothing (Review 8: queueing is owner-authorized).
        assert.strictEqual((await vreq(t.base, `/u/${main}/captions.vtt?lang=es`, { cookie: samCookie })).status, 404, 'a non-owner signed-in ask serves nothing');
        assert.ok(!(await db.maybe('SELECT 1 AS x FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [main, 'es'])), 'a non-owner queued no spend');
        // Even the OWNER's cold GET queues nothing (00:25): generation is paid work and a
        // read never asks for it. Only the explicit POST does.
        assert.strictEqual((await vreq(t.base, `/u/${main}/captions.vtt?lang=es`, { cookie: kimCookie })).status, 404, 'the owner cold GET serves nothing');
        assert.strictEqual(translateCalls, 0, 'the GET spent no AI budget synchronously');
        assert.ok(!(await db.maybe('SELECT 1 AS x FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [main, 'es'])), 'the owner GET queued no row');
        // A non-owner POST queues nothing either; the owner's POST queues the pending row.
        assert.strictEqual((await vreq(t.base, `/u/${main}/captions/translate?lang=es`, { method: 'POST', cookie: samCookie })).status, 404, 'a non-owner POST ask is refused');
        assert.ok(!(await db.maybe('SELECT 1 AS x FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [main, 'es'])), 'the non-owner POST queued no row');
        assert.strictEqual((await vreq(t.base, `/u/${main}/captions/translate?lang=es`, { method: 'POST', cookie: kimCookie })).status, 202, 'the owner POST ask queues generation');
        const pending = await db.maybe("SELECT state FROM video_upload_captions WHERE upload_id = $1 AND lang = $2", [main, 'es']);
        assert.strictEqual(pending && pending.state, 'pending', 'a pending translation is queued by the explicit ask');
        // The owner's panel form is the product caller (00:46): the sign-in guard turns an
        // unsigned ask away, and the owner's urlencoded POST queues then lands back here.
        const unsigned = await vreq(t.base, `/u/${main}/captions/translate`, { method: 'POST', form: { lang: 'fr' } });
        assert.strictEqual(unsigned.status, 401, 'an unsigned translate ask meets the sign-in guard');
        assert.ok(!(await db.maybe('SELECT 1 AS x FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [main, 'fr'])), 'the unsigned ask queued no row');
        const byForm = await vreq(t.base, `/u/${main}/captions/translate`, { method: 'POST', cookie: kimCookie, form: { lang: 'fr' } });
        assert.strictEqual(byForm.status, 303, 'the owner form queues and redirects back to the watch page');
        assert.strictEqual(byForm.headers.location, `/u/${main}`, 'the form lands on the video page');
        const frRow = await db.maybe('SELECT state FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [main, 'fr']);
        assert.strictEqual(frRow && frRow.state, 'pending', 'the form ask queued the translation');
        // Same-origin covers JSON asks as well (01:31): a cross-site session POST (foreign
        // Origin, no Sec-Fetch-Site) is refused before anything queues.
        const cross = await new Promise((resolve, reject) => {
            const u = new URL(t.base + `/u/${main}/captions/translate?lang=de`);
            const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST', headers: { Host: 'openvibe.video', cookie: kimCookie, Origin: 'https://evil.example' } }, (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode));
            });
            req.on('error', reject);
            req.end();
        });
        assert.strictEqual(cross, 403, 'a cross-site session ask is refused by the same-origin guard');
        assert.ok(!(await db.maybe('SELECT 1 AS x FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [main, 'de'])), 'the cross-site ask queued no row');
        await completePending(main, 'es');
        // A person-authorized read of the warm row is still private, no-store.
        const es = await vreq(t.base, `/u/${main}/captions.vtt?lang=es`, { cookie: samCookie });
        assert.strictEqual(es.status, 200, `the es captions serve (${es.status})`);
        assert.ok(es.text.includes('ES:Got some ashwagandha'), 'the translated words serve');
        assert.strictEqual(es.headers['cache-control'], 'private, no-store', 'a person-authorized read is never shared-cacheable');
        // Warm + anonymous: serves from cache under the public policy.
        const warm = await vreq(t.base, `/u/${main}/captions.vtt?lang=es`);
        assert.strictEqual(warm.status, 200, 'the warm cache serves anonymously');
        assert.match(warm.headers['cache-control'], /public/, 'an anonymous public read keeps the public policy');
        const en = await vreq(t.base, `/u/${main}/captions.vtt?lang=en`);
        assert.ok(en.text.includes('Got some ashwagandha') && !en.text.includes('ES:'), 'the source language serves the original');
        const page = await vreq(t.base, path, { cookie: kimCookie });
        assert.ok(page.text.includes('<track kind="captions" label="Captions (AI)"'), 'the source track stays, default');
        assert.ok(page.text.includes(`srclang="es"`) && page.text.includes(`/u/${main}/captions.vtt?lang=es`), 'the es track joins the page');
        assert.ok(page.text.includes(`/u/${main}/captions/translate`), 'the owner panel carries the translation form');
        await db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at) VALUES ($1, 'done', 1, '', '[]', $2, '[]', 'en', '2026-01-01T00:00:00.000Z') ON CONFLICT (upload_id) DO NOTHING`,
            [kimPrivate, JSON.stringify([{ start: 0, end: 5, text: 'diary words' }])]);
        assert.strictEqual((await vreq(t.base, `/u/${kimPrivate}/captions.vtt?lang=es`)).status, 404, 'a stranger gets no private translation');
        assert.ok(!(await db.maybe('SELECT 1 AS x FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [kimPrivate, 'es'])), 'the stranger queued nothing');
        assert.strictEqual((await vreq(t.base, `/u/${kimPrivate}/captions.vtt?lang=es`, { cookie: kimCookie })).status, 404, 'the owner cold GET queues nothing, then 404s');
        assert.ok(!(await db.maybe('SELECT 1 AS x FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [kimPrivate, 'es'])), 'the private owner GET queued no row');
        assert.strictEqual((await vreq(t.base, `/u/${kimPrivate}/captions/translate?lang=es`, { method: 'POST', cookie: kimCookie })).status, 202, 'the private owner POST ask queues it');
        await completePending(kimPrivate, 'es');
        const own = await vreq(t.base, `/u/${kimPrivate}/captions.vtt?lang=es`, { cookie: kimCookie });
        assert.strictEqual(own.status, 200, 'the owner gets the private translation once drained');
        assert.ok(own.text.includes('ES:diary words'));
        assert.strictEqual(own.headers['cache-control'], 'private, no-store', 'a restricted read is never shared-cacheable');
        // Revocation: tighten the share and the column; the warm entry must not serve strangers.
        await db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [main]);
        await db.query("UPDATE shares SET audience = 'private' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [main]);
        assert.strictEqual((await vreq(t.base, `/u/${main}/captions.vtt?lang=es`)).status, 404, 'after revocation the warm cache does not serve');
        const ownMain = await vreq(t.base, `/u/${main}/captions.vtt?lang=es`, { cookie: kimCookie });
        assert.strictEqual(ownMain.status, 200, 'the owner still reads after revocation');
        assert.strictEqual(ownMain.headers['cache-control'], 'private, no-store');
        // Share lookup FAILURE fails closed (Review 7): a throwing shareOf must not fall back
        // to the legacy public column for the warm cache or the page.
        await db.query("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [main]);
        await db.query("UPDATE shares SET audience = 'public' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [main]);
        const realShareOf = t.ctx.sharing.shareOf;
        t.ctx.sharing.shareOf = async () => { throw new Error('sharing lookup down'); };
        assert.strictEqual((await vreq(t.base, `/u/${main}/captions.vtt?lang=es`)).status, 404, 'a share lookup failure closes the warm cache');
        assert.strictEqual((await vreq(t.base, path)).status, 404, 'and the watch page too');
        t.ctx.sharing.shareOf = realShareOf;
        assert.strictEqual((await vreq(t.base, `/u/${main}/captions.vtt?lang=es`)).status, 200, 'the restored lookup serves again');
        // Revoked during the AI read (21:53): the entry gate allowed, the audience drops
        // while forUpload is in flight -- final authority refuses guest bytes at send time.
        const realForUpload = t.ctx.videoAi.forUpload;
        t.ctx.videoAi.forUpload = async (row) => { await db.query("UPDATE shares SET audience = 'private' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [main]); return realForUpload(row); };
        try {
            assert.strictEqual((await vreq(t.base, `/u/${main}/captions.vtt?lang=es`)).status, 404, 'revoked during the AI read: no guest captions');
            assert.strictEqual((await vreq(t.base, `/u/${main}/captions.vtt`, { cookie: kimCookie })).status, 200, 'the owner still reads after the mid-read revocation');
        } finally {
            t.ctx.videoAi.forUpload = realForUpload;
            await db.query("UPDATE shares SET audience = 'public' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [main]);
        }
        // Final-read authority (22:21): the entry gate reads public, the FINAL share read
        // says people-only -- guest captions are refused at send, not served private.
        const realShareOfT = t.ctx.sharing.shareOf;
        let tCalls = 0;
        t.ctx.sharing.shareOf = async (...a) => { tCalls++; const s = await realShareOfT(...a).catch(() => undefined); return tCalls > 1 && s ? { ...s, audience: 'people' } : s; };
        try {
            assert.strictEqual((await vreq(t.base, `/u/${main}/captions.vtt?lang=es`)).status, 404, 'final people-only audience: guest captions refused at send');
            assert.strictEqual((await vreq(t.base, `/u/${main}/captions.vtt`, { cookie: kimCookie })).status, 200, 'the owner is unaffected');
        } finally { t.ctx.sharing.shareOf = realShareOfT; }
        // ONE final decision (23:30): the audience flips to people-only AFTER the deciding
        // read -- serve and cache label come from that one read, so the guest is served
        // revalidatable-public, never private bytes decided by a later second look.
        const realShareOfU = t.ctx.sharing.shareOf;
        let uCalls = 0;
        t.ctx.sharing.shareOf = async (...a) => { uCalls++; const s = await realShareOfU(...a).catch(() => undefined); return uCalls > 2 && s ? { ...s, audience: 'people' } : s; };
        try {
            const guest = await vreq(t.base, `/u/${main}/captions.vtt`);
            assert.strictEqual(guest.status, 200, 'the deciding read was public: the guest is served');
            assert.ok(!String(guest.headers['cache-control'] || '').includes('private'), 'serve and cache label come from the one deciding read, not a later flip');
        } finally { t.ctx.sharing.shareOf = realShareOfU; }
        // No paid-work enqueue after authority lapses (23:30): the upload is removed while
        // the AI read is in flight; the owner's cold-language ask queues no translation row.
        const realForUpload2 = t.ctx.videoAi.forUpload;
        t.ctx.videoAi.forUpload = async (row) => { await db.query("UPDATE video_uploads SET state = 'removed' WHERE id = $1", [row.id]); return realForUpload2(row); };
        try {
            assert.strictEqual((await vreq(t.base, `/u/${main}/captions.vtt?lang=de`, { cookie: kimCookie })).status, 404, 'removed during the AI read: nothing serves');
            const queued = await db.maybe('SELECT lang FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [main, 'de']);
            assert.strictEqual(queued, null, 'and no translation was enqueued for the removed upload');
        } finally {
            t.ctx.videoAi.forUpload = realForUpload2;
            await db.query("UPDATE video_uploads SET state = 'active' WHERE id = $1", [main]);
        }
        await db.query("UPDATE video_uploads SET visibility = 'unlisted' WHERE id = $1", [main]);
        if (origShare) await db.query("UPDATE shares SET audience = $2 WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [main, origShare.audience]);
    });

    await check('the measurements are asked again: 30 minutes after, then later each time; captions and chapters stay meanwhile', async () => {
        const { requeueSummaries } = require('../server/video/ai-edit');
        const at = (ms) => new Date(Date.now() - ms).toISOString();
        await db.query("UPDATE video_upload_ai SET status = 'done', attempts = 1, updated_at = $1 WHERE upload_id = $2", [at(10 * 60e3), main]);
        assert.strictEqual(await requeueSummaries(t.ctx.s), 0, 'not before 30 minutes');
        await db.query('UPDATE video_upload_ai SET updated_at = $1 WHERE upload_id = $2', [at(31 * 60e3), main]);
        assert.strictEqual(await requeueSummaries(t.ctx.s), 1, 'after 30 minutes');
        assert.strictEqual((await t.ctx.videoAi.forUpload({ id: main })).status, 'queued');
        const page = await vreq(t.base, path, { cookie: samCookie });
        assert.ok(page.text.includes('<track kind="captions"') && page.text.includes('Got some ashwagandha (2)'), 'the first run\'s captions and chapters stay while it is asked again');
        await db.query("UPDATE video_upload_ai SET status = 'done', attempts = 3, updated_at = $1 WHERE upload_id = $2", [at(90 * 60e3), main]);
        assert.strictEqual(await requeueSummaries(t.ctx.s), 0, 'the third: two hours after, not one and a half');
        // Sixteen since 12-12: the measurement-only uploads get four more tries now that the analysis also looks at the picture.
        await db.query("UPDATE video_upload_ai SET attempts = 12, updated_at = $1 WHERE upload_id = $2", [at(3 * 86400e3), main]);
        assert.strictEqual(await requeueSummaries(t.ctx.s), 1, 'twelve is no longer the end');
        await db.query("UPDATE video_upload_ai SET status = 'done', attempts = 16, updated_at = $1 WHERE upload_id = $2", [at(3 * 86400e3), main]);
        assert.strictEqual(await requeueSummaries(t.ctx.s), 0, 'sixteen attempts in all');
    });

    await check('a chapter moment is its own page (M45): excerpt and canonical; an unlisted upload stays the video page', async () => {
        await db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at) VALUES ($1, 'done', 1, $2, $3, $4, '[]', 'en', $5)
                        ON CONFLICT (upload_id) DO UPDATE SET status = 'done', attempts = 1, overview = $2, chapters = $3, segments = $4, updated_at = $5`,
        [kimOther, FACTS, JSON.stringify([{ start: 0, title: 'Stairs intro' }, { start: 30, title: 'The descent' }]),
            JSON.stringify([{ start: 0, end: 10, text: 'Cats on stairs.' }, { start: 30, end: 40, text: 'Down they go.' }]), '2026-01-01T00:00:00.000Z']);
        const otherPath = `/watch?v=${await watchOf(kimOther)}`;
        const at = await vreq(t.base, `${otherPath}&t=30`);
        assert.strictEqual(at.status, 200);
        assert.ok(at.text.includes('<title>The descent — Cat on the stairs'), 'the moment titles the page');
        const canon = (at.text.match(/<link rel="canonical" href="([^"]+)">/) || [])[1] || '';
        assert.ok(canon.replace(/&amp;/g, '&').endsWith(`${otherPath}&t=30`), `the canonical is the moment address (${canon})`);
        assert.ok(at.text.includes('content="The descent: Down they go."'), 'the description is the moment and its words');
        assert.ok(at.text.includes('class="ovv-moment"') && at.text.includes('Down they go.'), 'the strip quotes the chapter');
        const between = await vreq(t.base, `${otherPath}&t=31`);
        assert.ok(!between.text.includes('class="ovv-moment"'), 'between chapters: the plain video page');
        const blank = await vreq(t.base, `${otherPath}&t=`);
        assert.ok(!blank.text.includes('class="ovv-moment"'), 'a blank t= is not chapter zero (re-check)');
        const zero = await vreq(t.base, `${otherPath}&t=0`);
        assert.ok(zero.text.includes('class="ovv-moment"'), 'an explicit t=0 is chapter zero');
        // Legacy-public but currently link-only: the share row decides, fail closed — no moment (re-check).
        await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'link');
        const restricted = await vreq(t.base, `${otherPath}&t=30`);
        assert.ok(!restricted.text.includes('class="ovv-moment"'), 'a link audience gets no moment page despite the legacy public bit');
        await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        const unlisted = await vreq(t.base, `${path}&t=30`, { cookie: samCookie });
        assert.ok(!unlisted.text.includes('class="ovv-moment"'), 'an unlisted upload gets no moment page');
    });
    await check('an upload made unlisted during rendering ships no indexable moment (10:06)', async () => {
        await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'public');
        await db.query("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [kimOther]);
        const baseline = await vreq(t.base, `/u/${kimOther}?t=30`);
        assert.ok(baseline.text.includes('class="ovv-moment"'), 'baseline: the upload moment renders while public');
        const realShareOf = t.ctx.sharing.shareOf;
        let shareCalls = 0;
        t.ctx.sharing.shareOf = async (...a) => {
            const r = await realShareOf(...a);
            shareCalls++;
            if (shareCalls === 2) {
                // The entry reads (gate + effPublic) saw public; the upload goes unlisted right
                // after, while the related/channel lookups are still running. One final
                // decision must govern moment, index and cache together.
                await db.query("UPDATE video_uploads SET visibility = 'unlisted' WHERE id = $1", [kimOther]);
                await db.query("UPDATE shares SET audience = 'link' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
            }
            return r;
        };
        try {
            const page = await vreq(t.base, `/u/${kimOther}?t=30`);
            assert.ok(!page.text.includes('class="ovv-moment"'), 'no moment page when the upload goes unlisted during rendering');
            assert.ok(page.text.includes('<meta name="robots" content="noindex">'), 'noindex on the final decision');
            assert.ok(/private/.test(page.headers['cache-control'] || ''), 'private cache on the final decision');
            assert.ok(!/<link rel="canonical"[^>]*\?t=/.test(page.text), 'the canonical carries no moment address');
        } finally {
            t.ctx.sharing.shareOf = realShareOf;
            await db.query("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [kimOther]);
            await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        }
    });

    await check('an upload made private or removed during rendering serves no body to a guest; the owner keeps a no-store page (10:16)', async () => {
        const setupPublic = async () => {
            await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
            await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'public');
            await db.query("UPDATE video_uploads SET visibility = 'public', state = 'active' WHERE id = $1", [kimOther]);
        };
        await setupPublic();
        const baseline = await vreq(t.base, `/u/${kimOther}?t=30`);
        assert.ok(baseline.text.includes('<track kind="captions"'), 'baseline: the public page carries its tracks');
        const realShareOf = t.ctx.sharing.shareOf;
        const flipOnSecondShareRead = (apply) => {
            let shareCalls = 0;
            t.ctx.sharing.shareOf = async (...a) => {
                const r = await realShareOf(...a);
                shareCalls++;
                if (shareCalls === 2) await apply();
                return r;
            };
        };
        // Public -> private mid-render: the guest gets no entry-time body at all.
        flipOnSecondShareRead(async () => {
            await db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [kimOther]);
            await db.query("UPDATE shares SET audience = 'private' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        });
        try {
            const page = await vreq(t.base, `/u/${kimOther}?t=30`);
            assert.strictEqual(page.status, 404, 'a guest whose access was revoked mid-render gets no page');
            assert.ok(!page.text.includes('<track kind="captions"'), 'no caption track in the revoked body');
            assert.ok(!page.text.includes('class="ovv-moment"'), 'no moment in the revoked body');
        } finally { t.ctx.sharing.shareOf = realShareOf; }
        // The owner keeps their page, no-store, on the same transition.
        await setupPublic();
        flipOnSecondShareRead(async () => {
            await db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [kimOther]);
            await db.query("UPDATE shares SET audience = 'private' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        });
        try {
            const page = await vreq(t.base, `/u/${kimOther}?t=30`, { cookie: kimCookie });
            assert.strictEqual(page.status, 200, 'the owner keeps their page after a mid-render private flip');
            assert.ok(page.text.includes('<meta name="robots" content="noindex">'), 'owner page is noindex on the final decision');
            assert.ok(/private/.test(page.headers['cache-control'] || ''), 'owner page is private-cached on the final decision');
        } finally { t.ctx.sharing.shareOf = realShareOf; }
        // Removal mid-render: no body for a guest either.
        await setupPublic();
        flipOnSecondShareRead(async () => {
            await db.query("UPDATE video_uploads SET state = 'removed' WHERE id = $1", [kimOther]);
        });
        try {
            const page = await vreq(t.base, `/u/${kimOther}?t=30`);
            assert.strictEqual(page.status, 404, 'a removed upload serves no body mid-render');
            assert.ok(!page.text.includes('<track kind="captions"'), 'no tracks from the removed upload');
        } finally {
            t.ctx.sharing.shareOf = realShareOf;
            await db.query("UPDATE video_uploads SET state = 'active', visibility = 'public' WHERE id = $1", [kimOther]);
            await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        }
    });
    await check('the final share snapshot decides body and listing together; removed rows never ride the manage shortcut (10:40)', async () => {
        const setupPublic2 = async () => {
            await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
            await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'public');
            await db.query("UPDATE video_uploads SET visibility = 'public', state = 'active' WHERE id = $1", [kimOther]);
        };
        await setupPublic2();
        const realShareOf2 = t.ctx.sharing.shareOf;
        // The flip lands after the entry-time reads, before the final repeatable-read
        // snapshot: that one snapshot must deny the body and the listing together.
        let shareCalls = 0;
        t.ctx.sharing.shareOf = async (...a) => {
            const r = await realShareOf2(...a);
            shareCalls++;
            if (shareCalls === 2) {
                await db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [kimOther]);
                await db.query("UPDATE shares SET audience = 'private' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
            }
            return r;
        };
        try {
            const page = await vreq(t.base, `/u/${kimOther}?t=30`);
            assert.strictEqual(page.status, 404, 'the final share snapshot denies the body, not only the listing');
            assert.ok(!page.text.includes('<track kind="captions"'), 'no player tracks under a denied final snapshot');
        } finally { t.ctx.sharing.shareOf = realShareOf2; }
        // Removal mid-render: 404 even for the owner -- no removed row rides the manage shortcut.
        await setupPublic2();
        let shareCalls2 = 0;
        t.ctx.sharing.shareOf = async (...a) => {
            const r = await realShareOf2(...a);
            shareCalls2++;
            if (shareCalls2 === 2) await db.query("UPDATE video_uploads SET state = 'removed' WHERE id = $1", [kimOther]);
            return r;
        };
        try {
            const page = await vreq(t.base, `/u/${kimOther}?t=30`, { cookie: kimCookie });
            assert.strictEqual(page.status, 404, 'a removed row answers 404 even to its owner mid-render');
        } finally {
            t.ctx.sharing.shareOf = realShareOf2;
            await db.query("UPDATE video_uploads SET state = 'active', visibility = 'public' WHERE id = $1", [kimOther]);
            await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        }
    });
    await check('downloads for an upload (M42): file, transcript, chapters, details and ZIP, gated like the page', async () => {
        await db.query('UPDATE video_uploads SET duration_seconds = 300 WHERE id = $1', [kimOther]);
        await db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at)
                        VALUES ($1, 'done', 1, '', $2, $3, '[]', 'en', '2026-01-01T00:00:00.000Z')
                        ON CONFLICT (upload_id) DO UPDATE SET status = 'done', chapters = $2, segments = $3, updated_at = EXCLUDED.updated_at`,
            [kimOther, JSON.stringify([{ start: 0, title: 'Opening' }, { start: 30, title: 'The middle' }]), JSON.stringify([{ start: 1, end: 2, text: 'uploaded words' }])]);
        await db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at)
                        VALUES ($1, 'done', 1, '', '[]', $2, '[]', 'en', '2026-01-01T00:00:00.000Z')
                        ON CONFLICT (upload_id) DO UPDATE SET status = 'done', segments = $2, updated_at = EXCLUDED.updated_at`,
            [kimPrivate, JSON.stringify([{ start: 1, end: 2, text: 'diary words' }])]);
        const otherPath = `/watch?v=${await watchOf(kimOther)}`;
        const page = await vreq(t.base, otherPath, { cookie: samCookie });
        assert.ok(page.text.includes(`/u/${kimOther}/download/video`) && page.text.includes(`/u/${kimOther}/download/transcript.txt`) && page.text.includes(`/u/${kimOther}/download/chapters.vtt`) && page.text.includes(`/u/${kimOther}/download/all.zip`), 'the download menu offers the file, transcript, chapters and ZIP');
        const txt = await vreq(t.base, `/u/${kimOther}/download/transcript.txt`);
        assert.strictEqual(txt.status, 200, txt.text);
        assert.ok(txt.text.includes('uploaded words'));
        assert.ok(/no-cache/.test(txt.headers['cache-control'] || ''), 'public downloads revalidate on every serve');
        const vtt = await vreq(t.base, `/u/${kimOther}/download/chapters.vtt`);
        assert.strictEqual(vtt.status, 200);
        assert.ok(vtt.text.includes('The middle'));
        const info = await vreq(t.base, `/u/${kimOther}/download/info.json`);
        assert.strictEqual(info.status, 200);
        assert.ok(info.text.includes('"upload_id"') && info.text.includes('Cat on the stairs'), 'details name the upload');
        const zipRes = await vreq(t.base, `/u/${kimOther}/download/all.zip`);
        assert.strictEqual(zipRes.status, 200);
        assert.ok(zipRes.text.startsWith('PK'), 'the ZIP downloads');
        assert.ok(/no-cache/.test(zipRes.headers['cache-control'] || ''), 'the public ZIP revalidates on every serve');
        const video = await vreq(t.base, `/u/${kimOther}/download/video`);
        assert.strictEqual(video.status, 200, video.text);
        assert.ok(/attachment/.test(video.headers['content-disposition'] || '') && (video.headers['content-disposition'] || '').includes('.mp4'), 'the file downloads as a named attachment');
        const unl = await vreq(t.base, `/u/${main}/download/transcript.txt`);
        assert.strictEqual(unl.status, 200, unl.text);
        assert.strictEqual(unl.headers['cache-control'], 'private, no-store', 'unlisted downloads are never shared-cached');
        assert.strictEqual((await vreq(t.base, `/u/${kimPrivate}/download/transcript.txt`)).status, 404, 'a guest finds no private download');
        const own = await vreq(t.base, `/u/${kimPrivate}/download/transcript.txt`, { cookie: kimCookie });
        assert.strictEqual(own.status, 200);
        assert.ok(own.text.includes('diary words'));
        assert.strictEqual(own.headers['cache-control'], 'private, no-store', 'the owner\'s private download is never shared-cached');
    });

    await check('Sharing failure fails closed on upload reads; the ZIP is byte-bounded (20:53)', async () => {
        const otherPath = `/watch?v=${await watchOf(kimOther)}`;
        const realShareOf = t.ctx.sharing.shareOf;
        t.ctx.sharing.shareOf = async () => { throw new Error('sharing down'); };
        try {
            assert.strictEqual((await vreq(t.base, otherPath)).status, 404, 'anonymous: a failed share lookup is not a legacy public');
            assert.strictEqual((await vreq(t.base, `/u/${kimOther}/download/all.zip`)).status, 404, 'anonymous download fails closed too');
            assert.strictEqual((await vreq(t.base, otherPath, { cookie: kimCookie })).status, 200, 'the owner still sees their own page');
        } finally { t.ctx.sharing.shareOf = realShareOf; }
        const prevBound = t.ctx.config.uploadZipMaxBytes;
        t.ctx.config.uploadZipMaxBytes = 64;
        try {
            assert.strictEqual((await vreq(t.base, `/u/${kimOther}/download/all.zip`)).status, 413, 'a ZIP over the byte bound is refused, not built unbounded');
        } finally { t.ctx.config.uploadZipMaxBytes = prevBound; }
        // Final authority decides the bytes (21:44): the entry gate reads public, the final
        // read says people-only -- a guest gets no transcript, the owner still downloads.
        await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'public');
        const realShareOf2 = t.ctx.sharing.shareOf;
        let shareCalls = 0;
        t.ctx.sharing.shareOf = async (...a) => {
            shareCalls++;
            // Flip the REAL row mid-request (register is create-only): shareOf and
            // canView must agree, as they do when an owner actually changes audience.
            if (shareCalls === 2) await db.query("UPDATE shares SET audience = 'people' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
            return realShareOf2(...a).catch(() => undefined);
        };
        try {
            const guest = await vreq(t.base, `/u/${kimOther}/download/transcript.txt`);
            assert.strictEqual(guest.status, 404, `guest: final people-only audience refuses the bytes (got ${guest.status}, calls=${shareCalls})`);
            assert.ok(!guest.text.includes('uploaded words'), 'no transcript bytes leak under a private cache header');
            assert.strictEqual((await vreq(t.base, `/u/${kimOther}/download/transcript.txt`, { cookie: kimCookie })).status, 200, 'the owner still downloads');
        } finally {
            t.ctx.sharing.shareOf = realShareOf2;
            await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        }
    });

    await check('an audience flipped during assembly still refuses the bytes at send time (21:44)', async () => {
        // Entry and early reads say public; the flip lands after them (the assembly window).
        // Only the send-time re-read sees people-only -- and it must decide the bytes.
        await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'public');
        const realShareOf = t.ctx.sharing.shareOf;
        let shareCalls = 0;
        t.ctx.sharing.shareOf = async (...a) => {
            shareCalls++;
            if (shareCalls === 3) await db.query("UPDATE shares SET audience = 'people' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
            return realShareOf(...a).catch(() => undefined);
        };
        try {
            const guest = await vreq(t.base, `/u/${kimOther}/download/transcript.txt`);
            assert.strictEqual(guest.status, 404, `guest: send-time people-only audience refuses the transcript (got ${guest.status}, calls=${shareCalls})`);
            assert.ok(!guest.text.includes('uploaded words'), 'no transcript bytes under a flipped audience');
            const zip = await vreq(t.base, `/u/${kimOther}/download/all.zip`);
            assert.strictEqual(zip.status, 404, 'guest: send-time people-only audience refuses the ZIP too');
            assert.strictEqual((await vreq(t.base, `/u/${kimOther}/download/transcript.txt`, { cookie: kimCookie })).status, 200, 'the owner still downloads');
        } finally {
            t.ctx.sharing.shareOf = realShareOf;
            await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        }
    });
    await check('send-time decision uses the fresh upload and cache label (09:46)', async () => {
        const realShareOf3 = t.ctx.sharing.shareOf;
        // (a) Removal during assembly: entry reads public; the row is removed before send.
        await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'public');
        let callsA = 0;
        t.ctx.sharing.shareOf = async (...a) => {
            callsA++;
            if (callsA === 2) await db.query("UPDATE video_uploads SET state = 'removed' WHERE id = $1", [kimOther]);
            return realShareOf3(...a).catch(() => undefined);
        };
        try {
            const guest = await vreq(t.base, `/u/${kimOther}/download/transcript.txt`);
            assert.strictEqual(guest.status, 404, 'a removal during assembly refuses the transcript');
            assert.ok(!guest.text.includes('uploaded words'), 'no bytes after removal');
        } finally {
            t.ctx.sharing.shareOf = realShareOf3;
            await db.query("UPDATE video_uploads SET state = 'active' WHERE id = $1", [kimOther]);
        }
        // (b) Legacy upload (no share row) switched private in its column during assembly.
        await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        await db.query("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [kimOther]);
        let callsB = 0;
        t.ctx.sharing.shareOf = async (...a) => {
            callsB++;
            if (callsB === 2) await db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [kimOther]);
            return realShareOf3(...a).catch(() => undefined);
        };
        try {
            const guest = await vreq(t.base, `/u/${kimOther}/download/transcript.txt`);
            assert.strictEqual(guest.status, 404, 'a legacy private switch during assembly refuses the transcript');
            assert.ok(!guest.text.includes('uploaded words'), 'no bytes under the switched-private column');
        } finally {
            t.ctx.sharing.shareOf = realShareOf3;
            await db.query("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [kimOther]);
        }
        // (c) Public -> link at send time: bytes serve, but never under the entry's public cache label.
        await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'public');
        let callsC = 0;
        t.ctx.sharing.shareOf = async (...a) => {
            callsC++;
            if (callsC === 3) await db.query("UPDATE shares SET audience = 'link' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
            return realShareOf3(...a).catch(() => undefined);
        };
        try {
            const guest = await vreq(t.base, `/u/${kimOther}/download/transcript.txt`);
            assert.strictEqual(guest.status, 200, 'a link audience still serves the bytes');
            const cc = guest.headers['cache-control'] || '';
            assert.ok(/no-store/.test(cc) && !/public/.test(cc), `link serves are never publicly cached (got ${cc})`);
        } finally {
            t.ctx.sharing.shareOf = realShareOf3;
            await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
            await db.query("UPDATE video_uploads SET visibility = 'public', state = 'active' WHERE id = $1", [kimOther]);
        }
    });

    await check('clip the best moment (M41): the top-scored highlight as a one-tap clip for a signed-in viewer', async () => {
        await db.query('UPDATE video_uploads SET duration_seconds = 300 WHERE id = $1', [kimOther]);
        await db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at)
                        VALUES ($1, 'done', 1, '', '[]', '[]', $2, 'en', '2026-01-01T00:00:00.000Z')
                        ON CONFLICT (upload_id) DO UPDATE SET status = 'done', highlights = $2, updated_at = EXCLUDED.updated_at`,
            [kimOther, JSON.stringify([{ start: 2, end: 5, score: 1, excerpt: 'early' }, { start: 4.8, end: 64.8, score: 9, excerpt: 'the peak' }])]);
        const otherPath = `/watch?v=${await watchOf(kimOther)}`;
        const page = await vreq(t.base, otherPath, { cookie: samCookie });
        assert.ok(page.text.includes('Clip the best moment · 0:04–1:04'), 'the label rounds the exact range for reading');
        assert.ok(page.text.includes(`action="/u/${kimOther}/clip"`) && page.text.includes('value="4.8"') && page.text.includes('value="64.8"'), 'the one-tap form submits the exact seconds, unrounded');
        assert.ok(!(await vreq(t.base, otherPath, { cookie: kimCookie })).text.includes('Clip the best moment'), 'the owner sees no best-moment form (Studio is theirs)');
        assert.ok(!(await vreq(t.base, otherPath)).text.includes('Clip the best moment'), 'a guest sees no best-moment form');
        const posted = await vreq(t.base, `/u/${kimOther}/clip`, { method: 'POST', cookie: samCookie, form: { start: '4.8', end: '64.8' } });
        assert.strictEqual(posted.status, 303, posted.text);
        const cut = await db.maybe('SELECT ranges FROM video_cuts WHERE upload_id = $1 ORDER BY created_at DESC LIMIT 1', [kimOther]);
        assert.deepStrictEqual(typeof cut.ranges === 'string' ? JSON.parse(cut.ranges) : cut.ranges, [[4.8, 64.8]], 'the queued clip is exactly the best moment, fractions kept');
        // Too long for the endpoint (M41 re-check): the best moment over the cap hides the button.
        await db.query("UPDATE video_upload_ai SET highlights = $2 WHERE upload_id = $1", [kimOther, JSON.stringify([{ start: 10, end: 130, score: 9, excerpt: 'overlong' }])]);
        assert.ok(!(await vreq(t.base, otherPath, { cookie: samCookie })).text.includes('Clip the best moment'), 'a best moment longer than the cap shows no clip button');
        // Oversized source (re-check): a short highlight still hides the button, by the same check the POST
        // enforces (413 cut.too_long) — never a button that can only fail.
        assert.strictEqual(t.ctx.videoCuts.sourceEligible({ duration_seconds: 300 }), true, 'a short source is eligible');
        await db.query("UPDATE video_upload_ai SET highlights = $2 WHERE upload_id = $1", [kimOther, JSON.stringify([{ start: 4.8, end: 64.8, score: 9, excerpt: 'the peak' }])]);
        await db.query('UPDATE video_uploads SET duration_seconds = 20000 WHERE id = $1', [kimOther]);
        assert.strictEqual(t.ctx.videoCuts.sourceEligible({ duration_seconds: 20000 }), false, 'an oversized source is not');
        assert.ok(!(await vreq(t.base, otherPath, { cookie: samCookie })).text.includes('Clip the best moment'), 'a short highlight on an oversized source shows no clip button');
        await db.query('UPDATE video_uploads SET duration_seconds = 300 WHERE id = $1', [kimOther]);
        assert.ok((await vreq(t.base, otherPath, { cookie: samCookie })).text.includes('Clip the best moment'), 'back inside the limit, the button returns');
    });

    await check('upload VideoObject structured data (M43): listed uploads only, chapters as parts', async () => {
        // kimOther state isolated to this check (rebase on #698): whatever earlier checks left behind
        // (visibility, a share row, duration) is reset here, and restored at the end.
        await db.query("UPDATE video_uploads SET visibility = 'public', duration_seconds = 300 WHERE id = $1", [kimOther]);
        await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        await db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at)
                        VALUES ($1, 'done', 1, '', $2, '[]', '[]', 'en', '2026-01-01T00:00:00.000Z')
                        ON CONFLICT (upload_id) DO UPDATE SET status = 'done', chapters = $2, updated_at = EXCLUDED.updated_at`,
            [kimOther, JSON.stringify([{ start: 0, title: 'Opening' }, { start: 30, title: 'The middle' }])]);
        const otherPath = `/watch?v=${await watchOf(kimOther)}`;
        const ld = graphOf((await vreq(t.base, otherPath)).text).find((x) => x['@type'] === 'VideoObject');
        assert.ok(ld, 'a VideoObject on a listed upload');
        assert.strictEqual(ld.url, `https://openvibe.video${otherPath}`);
        assert.strictEqual(ld.name, 'Cat on the stairs');
        assert.ok(Array.isArray(ld.hasPart) && ld.hasPart[1].name === 'The middle' && ld.hasPart[1].startOffset === 30, 'chapters ride as Clip parts');
        const anyLd = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].flatMap((m) => { try { return JSON.parse(m[1])['@graph'] || []; } catch { return []; } });
        for (const [path, cookie, what] of [[`/watch?v=${await watchOf(main)}`, null, 'unlisted'], [`/u/${kimPrivate}`, kimCookie, 'private']]) {
            const page = await vreq(t.base, path, cookie ? { cookie } : {});
            assert.ok(!anyLd(page.text).some((x) => x['@type'] === 'VideoObject'), `no VideoObject on a ${what} upload`);
        }
        // Current audience overrules the legacy bit both ways (re-check): link audience unlists a
        // legacy-public upload (no VideoObject, noindex, never shared-cached); a public share row
        // lists one whose legacy bit went stale-private.
        const dropShare = () => db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        await dropShare();   // an earlier check left a public audience here; start from the legacy bit
        await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'link');
        const downgraded = await vreq(t.base, otherPath);
        assert.ok(!anyLd(downgraded.text).some((x) => x['@type'] === 'VideoObject'), 'link audience: no VideoObject despite the legacy public bit');
        assert.ok(downgraded.text.includes('<meta name="robots" content="noindex">'), 'link audience: the page is no longer indexed');
        assert.strictEqual(downgraded.headers['cache-control'], 'private, no-store', 'link audience: the page is never shared-cached');
        await dropShare();
        await db.query("UPDATE video_uploads SET visibility = 'private' WHERE id = $1", [kimOther]);
        await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'public');
        const upgraded = await vreq(t.base, otherPath);
        assert.ok(anyLd(upgraded.text).some((x) => x['@type'] === 'VideoObject'), 'a public audience overrules a stale private bit');
        await dropShare();
        await db.query("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [kimOther]);
        // A failed share lookup fails closed (re-check): a legacy-public upload does not serve its page
        // to a stranger while sharing is down; the owner still sees their own.
        const realShareOf = t.ctx.sharing.shareOf;
        t.ctx.sharing.shareOf = async () => { throw new Error('sharing down'); };
        try {
            assert.strictEqual((await vreq(t.base, otherPath)).status, 404, 'an anonymous GET 404s while the share lookup fails');
            assert.strictEqual((await vreq(t.base, otherPath, { cookie: kimCookie })).status, 200, 'the owner still sees their own page');
        } finally {
            t.ctx.sharing.shareOf = realShareOf;
        }
        // Without the cuts helper the listing still resolves independently and fails closed (20:53):
        // a link-audience, legacy-public upload gets no public JSON-LD from the legacy bit alone.
        const realCuts = t.ctx.videoCuts;
        t.ctx.videoCuts = { enabled: false };
        try {
            await dropShare();
            await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'link');
            const page2 = await vreq(t.base, otherPath);
            assert.ok(!anyLd(page2.text).some((x) => x['@type'] === 'VideoObject'), 'helper absent: link audience still unlists (no legacy fallback)');
            await dropShare();
            await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'public');
            const page3 = await vreq(t.base, otherPath);
            assert.ok(anyLd(page3.text).some((x) => x['@type'] === 'VideoObject'), 'helper absent: a public audience still lists');
        } finally {
            t.ctx.videoCuts = realCuts;
            await dropShare();
            await db.query("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [kimOther]);
        }
        // The final snapshot governs (02:37): the fresh row + share row are read together
        // after every render await, so once the share drops to link the page carries no
        // indexable VideoObject, noindex, never shared-cached -- even though the legacy
        // visibility bit still says public.
        try {
            await dropShare();
            await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'public');
            const pagePublic = await vreq(t.base, otherPath);
            assert.ok(anyLd(pagePublic.text).some((x) => x['@type'] === 'VideoObject'), 'public share: the VideoObject lists');
            await db.query("UPDATE shares SET audience = 'link', revision = revision + 1 WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
            const page4 = await vreq(t.base, otherPath);
            assert.strictEqual(page4.status, 200, 'revoked: the guest page renders');
            assert.ok(!anyLd(page4.text).some((x) => x['@type'] === 'VideoObject'), 'revoked: no VideoObject from the early allow');
            assert.ok(page4.text.includes('<meta name="robots" content="noindex">'), 'revoked: noindex');
            assert.strictEqual(page4.headers['cache-control'], 'private, no-store', 'revoked: never shared-cached');
        } finally {
            await dropShare();
            await db.query("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [kimOther]);
        }
        // Revoked to PRIVATE before rendering (22:03): the final authorization decides the
        // response itself -- the guest gets the plain 404, never the rendered page; the
        // owner still sees their own page, unindexed.
        try {
            await dropShare();
            await t.ctx.sharing.register(`user:${kim.subject}`, 'video', kimOther, 'public');
            await db.query("UPDATE shares SET audience = 'private', revision = revision + 1 WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
            assert.strictEqual((await vreq(t.base, otherPath)).status, 404, 'revoked to private: the guest gets no page at all');
            const ownerPage = await vreq(t.base, otherPath, { cookie: kimCookie });
            assert.strictEqual(ownerPage.status, 200, 'the owner still sees their own page');
            assert.ok(ownerPage.text.includes('<meta name="robots" content="noindex">'), 'the owner page stays unindexed');
            assert.ok(!/[\s\S]*VideoObject/.test(ownerPage.text.split('application/ld+json').slice(1).join('')), 'no VideoObject for the owner either while unlisted');
        } finally {
            await dropShare();
            await db.query("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [kimOther]);
        }
    });

    await check('a transcript line can be clipped in one tap (M44)', async () => {
        // kimOther state isolated to this check (rebase on #698): reset whatever earlier checks left
        // on the shared upload (visibility, duration, share row) before setting this check's own state.
        await db.query("UPDATE video_uploads SET visibility = 'public', duration_seconds = 300 WHERE id = $1", [kimOther]);
        await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [kimOther]);
        // Sam's earlier best-moment clip (M41 check above) may still be pending — one pending cut per
        // person would refuse this check's post with cut.busy. Settle it; this check posts its own.
        await db.query("UPDATE video_cuts SET status = 'failed' WHERE owner = $1 AND status IN ('queued', 'measuring', 'rendering')", [`user:${sam.subject}`]);
        // kimOther gets AI lines of its own: a fractional cue before a gap, a short one, one far over the clip
        // cap, and a last cue whose known end still counts.
        await db.query("UPDATE video_uploads SET duration_seconds = 300 WHERE id = $1", [kimOther]);
        await db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at) VALUES ($1, 'done', 1, $2, '[]', $3, '[]', 'en', $4)
                        ON CONFLICT (upload_id) DO UPDATE SET status = 'done', attempts = 1, overview = $2, chapters = '[]', segments = $3, updated_at = $4`,
        [kimOther, FACTS, JSON.stringify([
            { start: 0, end: 4.8, text: 'Hello stairs world.' },
            { start: 20, end: 24, text: 'The cat descends.' },
            { start: 24, end: 200, text: 'One very long sentence that keeps going and going and going.' },
            { start: 200, end: 205, text: 'The final line here.' },
        ]), '2026-01-01T00:00:00.000Z']);
        const otherPath = `/watch?v=${await watchOf(kimOther)}`;
        const asViewer = await vreq(t.base, otherPath, { cookie: samCookie });
        assert.strictEqual(asViewer.status, 200);
        const lineForms = (text) => [...text.matchAll(/<form class="ovv-line-clip" method="post" action="\/u\/([0-9A-Za-z_]+)\/clip"><input type="hidden" name="start" value="([\d.]+)"><input type="hidden" name="end" value="([\d.]+)">/g)];
        const forms = lineForms(asViewer.text);
        assert.deepStrictEqual(forms.map((m) => [m[2], m[3]]), [['0', '4.8'], ['20', '24'], ['200', '205']], 'a fractional cue before a gap keeps its own end (not the next line start), the last cue keeps its known end, and the over-cap line gets none');
        assert.ok(forms.every((m) => m[1] === kimOther), 'every line form posts to this upload');
        // Posting the first line's range makes the viewer's clip, through the same endpoint as the panel.
        const made = await new Promise((resolve, reject) => {
            const u = new URL(t.base + `/u/${kimOther}/clip`);
            const data = Buffer.from(new URLSearchParams({ start: forms[0][2], end: forms[0][3] }).toString());
            const rq = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { Host: 'openvibe.video', cookie: samCookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded', 'content-length': data.length } }, (res) => { res.resume(); res.on('end', () => resolve(res)); });
            rq.on('error', reject);
            rq.write(data); rq.end();
        });
        assert.strictEqual(made.statusCode, 303, 'the line clip is accepted');
        assert.strictEqual(made.headers.location, '/me/videos?clipped=1', 'and lands with the clips of the person who made it');
        const cut = await db.maybe('SELECT * FROM video_cuts WHERE upload_id = $1 AND owner = $2 ORDER BY created_at DESC LIMIT 1', [kimOther, `user:${sam.subject}`]);
        assert.ok(cut && cut.mode === 'trim', 'the viewer clip is queued against this upload');
        // The stored interval is exactly what the form submitted (23:51), not just the mode:
        // the exact persisted shape, no coerced leaves.
        const ranges = typeof cut.ranges === 'string' ? JSON.parse(cut.ranges) : cut.ranges;
        assert.deepStrictEqual(ranges, [[0, 4.8]], 'the stored clip interval is exactly the submitted start/end');
        // A guest gets no forms; the owner keeps Studio, also none. (The panel form itself is video-cut's check.)
        const asGuest = await vreq(t.base, otherPath);
        assert.ok(!asGuest.text.includes('ovv-line-clip'), 'no line clip for a guest');
        const asOwner = await vreq(t.base, `/u/${kimOther}`, { cookie: kimCookie });
        assert.ok(!asOwner.text.includes('ovv-line-clip'), 'no line clip for the owner');
        // The controls are bounded: a 300-line transcript adds at most 200 of them, not 300 tab stops.
        await db.query("UPDATE video_uploads SET duration_seconds = 900 WHERE id = $1", [kimOther]);
        const many = Array.from({ length: 300 }, (_, i) => ({ start: i * 2, end: i * 2 + 1.5, text: `Line ${i} here.` }));
        await db.query('UPDATE video_upload_ai SET segments = $2 WHERE upload_id = $1', [kimOther, JSON.stringify(many)]);
        const long = await vreq(t.base, otherPath, { cookie: samCookie });
        assert.strictEqual(lineForms(long.text).length, 200, 'the per-line clip controls stop at 200');
        // Oversized source (re-check): even a valid short cue gets no button — the POST would refuse the
        // source with 413, by the same shared check (sourceEligible in cut.js).
        assert.strictEqual(t.ctx.videoCuts.sourceEligible({ duration_seconds: 20000 }), false, 'an oversized source is not eligible');
        await db.query('UPDATE video_uploads SET duration_seconds = 20000 WHERE id = $1', [kimOther]);
        const over = await vreq(t.base, otherPath, { cookie: samCookie });
        assert.ok(!over.text.includes('ovv-line-clip'), 'no line clip controls on an oversized source');
        await db.query('UPDATE video_uploads SET duration_seconds = 900 WHERE id = $1', [kimOther]);
        assert.ok((await vreq(t.base, otherPath, { cookie: samCookie })).text.includes('ovv-line-clip'), 'back inside the limit, the controls return');
        // Malformed bounds (23:21): a cue with a blank start is skipped whole -- never timed
        // at zero with a form -- while its well-formed neighbours keep theirs.
        await db.query('UPDATE video_upload_ai SET segments = $2 WHERE upload_id = $1',
            [kimOther, JSON.stringify([
                { start: '', end: 4.8, text: 'Hello stairs world.' },
                { start: true, end: 4.8, text: 'Boolean start line.' },
                { start: [7], end: 9, text: 'Array start line.' },
                { start: 20, end: 24, text: 'The cat descends.' },
                { start: 'abc', end: 30, text: 'Garbled timing line.' },
            ])]);
        const malformed = lineForms((await vreq(t.base, otherPath, { cookie: samCookie })).text);
        assert.deepStrictEqual(malformed.map((m) => [m[2], m[3]]), [['20', '24']], 'blank, non-numeric, boolean and array starts get no clip form, never a coerced second');
        // Unknown duration (23:21): an upload whose length is not (yet) known exposes no
        // line buttons at all -- the trim handler would refuse every one.
        await db.query('UPDATE video_uploads SET duration_seconds = 0 WHERE id = $1', [kimOther]);
        const noDur = await vreq(t.base, otherPath, { cookie: samCookie });
        assert.ok(!noDur.text.includes('ovv-line-clip'), 'no line clip controls while the duration is unknown');
        await db.query('UPDATE video_uploads SET duration_seconds = 900 WHERE id = $1', [kimOther]);
        await db.query('UPDATE video_uploads SET duration_seconds = 300 WHERE id = $1', [kimOther]);
    });

    await check('relative ?t= on an uploaded watch page redirects to the plain second (M54)', async () => {
        const otherPath = `/watch?v=${await watchOf(kimOther)}`;
        const rel = await vreq(t.base, `${otherPath}&t=-5s`);
        assert.strictEqual(rel.status, 302, 'a relative t= redirects instead of rendering');
        assert.strictEqual(rel.headers.location, `${otherPath}&t=295`, 'five seconds before the upload\'s own end (duration 300), the canonical v kept once');
        const followed = await vreq(t.base, rel.headers.location);
        assert.strictEqual(followed.status, 200, 'following the redirect lands on the watch page (no doubled v for /watch to reject)');
        const numeric = await vreq(t.base, `${otherPath}&t=10`);
        assert.strictEqual(numeric.status, 200, 'plain seconds are never redirected');
        const wall = await vreq(t.base, `${otherPath}&t=2026-10-12T09%3A30%3A10Z`);
        assert.strictEqual(wall.status, 200, 'a wall-clock date stays on the plain page (an upload has no stream start)');
        await db.query('UPDATE video_uploads SET duration_seconds = 0 WHERE id = $1', [kimOther]);
        const noDur = await vreq(t.base, `${otherPath}&t=-5s`);
        assert.strictEqual(noDur.status, 200, 'a duration-less upload never redirects');
        await db.query('UPDATE video_uploads SET duration_seconds = 300 WHERE id = $1', [kimOther]);
    });

    await check('relative ?t= on the /u/:id fallback address (no watch id yet) redirects the same way (M63)', async () => {
        const savedWatch = await watchOf(kimOther);
        const savedMedia = (await db.maybe('SELECT media_vod_id FROM video_uploads WHERE id = $1', [kimOther])).media_vod_id;
        const fallback = `/u/${kimOther}`;
        // No watch id and no Media VOD to resolve one from: /u/:id renders here instead of 301ing.
        await db.query('UPDATE video_uploads SET watch_id = NULL, media_vod_id = NULL WHERE id = $1', [kimOther]);
        try {
            const rel = await vreq(t.base, `${fallback}?t=-5s`);
            assert.strictEqual(rel.status, 302, 'a relative t= redirects on the fallback address too');
            assert.strictEqual(rel.headers.location, `${fallback}?t=295`, 'five seconds before the upload\'s own end (duration 300), no v parameter invented');
            const numeric = await vreq(t.base, `${fallback}?t=10`);
            assert.strictEqual(numeric.status, 200, 'plain seconds are never redirected');
            const wall = await vreq(t.base, `${fallback}?t=2026-10-12T09%3A30%3A10Z`);
            assert.strictEqual(wall.status, 200, 'a wall-clock date stays on the plain page (an upload has no stream start)');
            await db.query('UPDATE video_uploads SET duration_seconds = 0 WHERE id = $1', [kimOther]);
            const noDur = await vreq(t.base, `${fallback}?t=-5s`);
            assert.strictEqual(noDur.status, 200, 'a duration-less upload never redirects');
        } finally {
            await db.query('UPDATE video_uploads SET duration_seconds = 300, watch_id = $2, media_vod_id = $3 WHERE id = $1', [kimOther, savedWatch, savedMedia]);
        }
    });

    await check('relative ?t= survives the /u/:id 301 into the watch conversion (M66)', async () => {
        const wid = await watchOf(kimOther);
        const rel = await vreq(t.base, `/u/${kimOther}?t=-5s`);
        assert.strictEqual(rel.status, 302, 'the chain ends in the conversion redirect');
        assert.strictEqual(rel.headers.location, `/watch?v=${wid}&t=295`, 'five seconds before the end, converted once, parameters intact');
        // The first 301 itself must preserve t: the destination page deliberately omits t from
        // its canonical URL, so asserting only the final 200 would pass if the 301 dropped t.
        const isoFirst = await vreq(t.base, `/u/${kimOther}?t=2026-10-12T09%3A30%3A10Z`, { noFollow: true });
        assert.strictEqual(isoFirst.status, 301, 'the numbered ISO address 301s first');
        assert.strictEqual(isoFirst.headers.location, `/watch?v=${wid}&t=2026-10-12T09%3A30%3A10Z`, 'the first 301 preserves the ISO t verbatim');
        const wall = await vreq(t.base, isoFirst.headers.location);
        assert.strictEqual(wall.status, 200, 'a wall-clock date stays plain after the chain too');
        assert.ok(wall.text.includes(`<link rel="canonical" href="https://openvibe.video/watch?v=${wid}">`), 'the ISO chain lands on the plain watch page (canonical carries no t)');
        const secsFirst = await vreq(t.base, `/u/${kimOther}?t=10`, { noFollow: true });
        assert.strictEqual(secsFirst.status, 301, 'the numbered plain-seconds address 301s first');
        assert.strictEqual(secsFirst.headers.location, `/watch?v=${wid}&t=10`, 'the first 301 preserves plain seconds too');
        const secs = await vreq(t.base, secsFirst.headers.location);
        assert.strictEqual(secs.status, 200, 'plain seconds land on the watch page');
    });

    await t.close();
    await live.close();
    done();
})();
