'use strict';
/**
 * Ask 37 (owner 12-20): on a recording's (and a clip's) watch page its owner changes who can see it right there, from
 * the Public/Unlisted/Private chip beside the title, and Delete asks first ("You can't undo this."). Nobody else sees
 * either. The chip saves only the visibility, on OpenVibe.Live's own routes as the person, so Live's owner check
 * decides; a refusal or a Live that did not answer is "not saved", never a quiet success.
 *
 *   node test/watch-owner-visibility.test.js
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const claimsOf = (auth) => {
    const tok = String(auth || '').replace(/^Bearer\s+/, '');
    try { return JSON.parse(Buffer.from(tok.split('.')[1] || '', 'base64url').toString('utf8')) || {}; } catch { return {}; }
};

function startLive() {
    const vods = {
        101: { id: 101, title: 'Kim stream', description: 'First', duration_seconds: 45, created_at: '2026-10-12T10:00:00.000Z', playback_url: 'https://openvibe.media/v/101', visibility: 'public', username: 'kim', display_name: 'Kim' },
        103: { id: 103, title: 'Kim private', description: '', duration_seconds: 20, created_at: '2026-10-12T09:00:00.000Z', playback_url: 'https://openvibe.media/v/103', visibility: 'private', username: 'kim', display_name: 'Kim' },
    };
    const clips = {
        201: { id: 201, vod_id: 101, title: 'Kim clip', start_time: 5, end_time: 15, duration_seconds: 10, playback_url: 'https://openvibe.media/c/201', visibility: 'public', username: 'kim', display_name: 'Kim' },
        // Sam clipped Kim's stream: Sam made it (and names it), Kim's channel decides who can see it.
        202: { id: 202, vod_id: 101, title: 'Sam clip of Kim', start_time: 20, end_time: 30, duration_seconds: 10, playback_url: 'https://openvibe.media/c/202', visibility: 'public', username: 'sam', display_name: 'Sam', source_streamer_username: 'kim' },
        // Sam's clip with no channel at all: then its maker decides.
        203: { id: 203, title: 'Sam standalone', duration_seconds: 10, playback_url: 'https://openvibe.media/c/203', visibility: 'public', username: 'sam', display_name: 'Sam' },
    };
    // Live's rules (OpenVibe.Live media-proxy): a recording's owner changes it (vods.js PUT /:id); a clip's title is its
    // maker's or its channel's (clips.js PUT /:id/title), its visibility the channel owner's, or the maker's only when
    // the clip has no channel (clips.js PUT /:id/visibility). The channel is found through the stream or the recording.
    const channelOf = (clip) => clip.source_streamer_username || (clip.vod_id && vods[clip.vod_id] ? vods[clip.vod_id].username : null);
    const calls = [];
    let down = false;
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const claims = claimsOf(req.headers.authorization);
        const who = claims.username || null;
        const fresh = url.searchParams.get('fresh') === '1';
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json', ...(fresh ? { 'Cache-Control': 'no-store', 'x-ov-fresh-read': '1' } : {}) }); res.end(JSON.stringify(body)); };
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : null;
            if (req.method !== 'GET') calls.push({ method: req.method, path: url.pathname, who, body });
            const m = /^\/api\/(vods|clips)\/(\d+)(\/visibility|\/title)?$/.exec(url.pathname);
            if (m) {
                const store = m[1] === 'vods' ? vods : clips;
                const item = store[m[2]];
                if (!item) return json(404, { error: 'not found' });
                const owns = item.creator_subject_id ? claims.subject_id === item.creator_subject_id : Boolean(who && who === item.username);
                const channel = m[1] === 'clips' ? channelOf(item) : null;
                if (req.method === 'GET') {
                    if (item.visibility === 'private' && !owns && !(channel && who === channel)) return json(404, { error: 'not found' });
                    return json(200, m[1] === 'vods' ? { vod: item, clips: [] } : { clip: item });
                }
                if (down) return json(503, { error: 'busy' });
                if (!who) return json(401, { error: 'Authentication required' });
                if (m[3] === '/title') {
                    if (!owns && who !== channel) return json(403, { error: 'Not authorized to edit this clip' });
                    Object.assign(item, { title: body.title });
                    return json(200, { message: 'Clip title updated', title: body.title });
                }
                const may = m[1] === 'vods' ? owns : (channel ? who === channel : owns);
                if (!may) return json(403, { error: m[1] === 'vods' ? 'Not authorized' : 'Only the streamer can change clip visibility' });
                Object.assign(item, { visibility: body.visibility });
                return json(200, m[1] === 'vods' ? { vod: item } : { message: 'ok' });
            }
            if (url.pathname === '/api/vods') return json(200, { vods: Object.values(vods).filter((v) => v.visibility === 'public'), hasMore: false });
            if (url.pathname === '/api/clips') return json(200, { clips: Object.values(clips).filter((c) => c.visibility === 'public') });
            return json(404, { error: 'not found' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, vods, clips, calls, down: (v) => { down = v; }, close: () => new Promise((r) => server.close(r)) })));
}

function vreq(base, p, { method = 'GET', cookie, form, same = true } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + p);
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

const chipOf = (text) => {
    const m = /<details class="ovv-pop ovv-vis-menu" data-ovv-menu>[\s\S]*?<\/details>/.exec(text);
    return m ? m[0] : null;
};
const staticOf = (text) => {
    const m = /<span class="ovv-vis-static"[^>]*>[\s\S]*?<\/span><\/span>/.exec(text);
    return m ? m[0] : null;
};
const writes = (live, path) => live.calls.filter((c) => c.method === 'PUT' && c.path === path);

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    // Live and the private page's gate key the owner on the account (subject), not the name.
    live.vods[103].creator_subject_id = kim.subject;
    const kimCookie = t.signIn(kim);
    const samCookie = t.signIn(sam);

    await check('the owner sees the chip as a menu of three choices beside the title, the current one marked', async () => {
        const page = await vreq(t.base, '/v/101', { cookie: kimCookie });
        assert.strictEqual(page.status, 200);
        const chip = chipOf(page.text);
        assert.ok(chip, 'the chip opens its own menu');
        assert.ok(/<div class="ovv-title-line">[\s\S]*?<div class="ovv-ownerbar"[^>]*aria-label="Your recording"[\s\S]*?ovv-vis-menu[\s\S]*?ovv-btn--edit[\s\S]*?ovv-deleter/.test(page.text), 'chip, Edit and Delete on the title row, in order');
        assert.ok(/<summary class="ovv-vis-link" title="Change who can see it" aria-label="Who can see it: Public\. Change"><span class="ovv-vis-badge ovv-vis-badge--public"/.test(chip), 'the summary is the Public chip');
        assert.ok(/<form class="ovv-vis-picks" method="post" action="\/v\/101\/visibility">/.test(chip), 'one form to the recording');
        assert.deepStrictEqual([...chip.matchAll(/name="visibility" value="(\w+)" aria-pressed="(true|false)"/g)].map((x) => `${x[1]}:${x[2]}`), ['public:true', 'unlisted:false', 'private:false']);
        assert.ok(/Nobody can watch it again\. You can't undo this\./.test(page.text), 'Delete asks first, in plain words');
    });

    await check('another signed-in person and a guest see no chip menu, no Edit, no Delete', async () => {
        for (const [who, cookie] of [['sam', samCookie], ['guest', undefined]]) {
            const page = await vreq(t.base, '/v/101', { cookie });
            assert.strictEqual(page.status, 200, who);
            assert.ok(!page.text.includes('ovv-vis-menu') && !page.text.includes('/v/101/visibility'), `${who}: no visibility menu`);
            assert.ok(!page.text.includes('ovv-btn--edit') && !page.text.includes('ovv-deleter'), `${who}: no Edit or Delete`);
        }
    });

    await check('the owner picks Unlisted: one PUT on Live with only the visibility, back to the page, and it shows', async () => {
        const r = await vreq(t.base, '/v/101/visibility', { method: 'POST', cookie: kimCookie, form: { visibility: 'unlisted' } });
        assert.strictEqual(r.status, 303);
        assert.strictEqual(r.headers.location, '/v/101?saved=1');
        const sent = writes(live, '/api/vods/101');
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(sent[0].body, { visibility: 'unlisted' }, 'title and description are left alone');
        assert.strictEqual(sent[0].who, 'kim', 'as the person, so Live checks the owner');
        const page = await vreq(t.base, '/v/101?saved=1', { cookie: kimCookie });
        assert.ok(/ovv-vis-badge--unlisted/.test(chipOf(page.text)), 'the cached read was dropped: the chip says Unlisted');
        assert.ok(/name="visibility" value="unlisted" aria-pressed="true"/.test(page.text));
    });

    await check('the same choice sent twice at once ends in that one state', async () => {
        const before = writes(live, '/api/vods/101').length;
        const both = await Promise.all([1, 2].map(() => vreq(t.base, '/v/101/visibility', { method: 'POST', cookie: kimCookie, form: { visibility: 'public' } })));
        assert.deepStrictEqual(both.map((r) => r.status), [303, 303]);
        assert.strictEqual(writes(live, '/api/vods/101').length, before + 2);
        assert.strictEqual(live.vods[101].visibility, 'public');
    });

    await check('another person and a guest cannot change it; Live refuses them and nothing moves', async () => {
        const r = await vreq(t.base, '/v/101/visibility', { method: 'POST', cookie: samCookie, form: { visibility: 'private' } });
        assert.strictEqual(r.status, 403, 'Live’s refusal is shown');
        assert.ok(/That was not saved/.test(r.text));
        assert.strictEqual(live.vods[101].visibility, 'public');
        const before = live.calls.length;
        const g = await vreq(t.base, '/v/101/visibility', { method: 'POST', form: { visibility: 'private' } });
        assert.ok(g.status === 303 || g.status === 401, `a guest is sent to sign in (${g.status})`);
        assert.notStrictEqual(g.headers.location, '/v/101?saved=1');
        assert.strictEqual(live.calls.length, before, 'a guest never reaches Live');
        assert.strictEqual(live.vods[101].visibility, 'public');
    });

    await check('a wrong value, another site, or a Live that does not answer: not saved', async () => {
        const before = live.calls.length;
        let r = await vreq(t.base, '/v/101/visibility', { method: 'POST', cookie: kimCookie, form: { visibility: 'everyone' } });
        assert.strictEqual(r.status, 422);
        r = await vreq(t.base, '/v/101/visibility', { method: 'POST', cookie: kimCookie, form: { visibility: 'private' }, same: false });
        assert.strictEqual(r.status, 403, 'a form from another site is refused');
        assert.strictEqual(live.calls.length, before, 'neither reached Live');
        live.down(true);
        r = await vreq(t.base, '/v/101/visibility', { method: 'POST', cookie: kimCookie, form: { visibility: 'private' } });
        live.down(false);
        assert.strictEqual(r.status, 502, 'a failed write is never a saved one');
        assert.ok(/That was not saved/.test(r.text));
        assert.strictEqual(live.vods[101].visibility, 'public');
    });

    await check('a private recording: only its owner sees it, with Private marked, and can make it public from the chip', async () => {
        assert.strictEqual((await vreq(t.base, '/v/103')).status, 404, 'a guest gets nothing');
        assert.strictEqual((await vreq(t.base, '/v/103', { cookie: samCookie })).status, 404, 'another person gets nothing');
        const mine = await vreq(t.base, '/v/103', { cookie: kimCookie });
        assert.strictEqual(mine.status, 200);
        const chip = chipOf(mine.text);
        assert.ok(chip && /ovv-vis-badge--private/.test(chip) && /value="private" aria-pressed="true"/.test(chip), 'Private is marked');
        const r = await vreq(t.base, '/v/103/visibility', { method: 'POST', cookie: kimCookie, form: { visibility: 'public' } });
        assert.strictEqual(r.status, 303);
        assert.strictEqual(live.vods[103].visibility, 'public');
        assert.strictEqual((await vreq(t.base, '/v/103')).status, 200, 'now a guest can watch it');
    });

    await check('a clip: the same chip, saved on Live’s clip visibility route', async () => {
        const mine = await vreq(t.base, '/c/201', { cookie: kimCookie });
        assert.ok(/action="\/c\/201\/visibility"/.test(chipOf(mine.text) || ''), 'the clip has the chip menu');
        const other = await vreq(t.base, '/c/201', { cookie: samCookie });
        assert.ok(!other.text.includes('ovv-vis-menu'), 'not for someone else');
        const r = await vreq(t.base, '/c/201/visibility', { method: 'POST', cookie: kimCookie, form: { visibility: 'unlisted' } });
        assert.strictEqual(r.status, 303);
        assert.strictEqual(r.headers.location, '/c/201?saved=1');
        assert.deepStrictEqual(writes(live, '/api/clips/201/visibility').map((c) => c.body), [{ visibility: 'unlisted' }]);
        assert.strictEqual(live.clips[201].visibility, 'unlisted');
    });

    await check('a clip of someone else’s stream: its maker sees a plain badge, not a menu Live would refuse, and keeps Edit', async () => {
        // Kim's stream; Sam made the clip. On its numbered and its canonical watch page alike.
        const resolve = t.ctx.media.watchResolve;
        t.ctx.media.watchResolve = async (w) => (w === 'samclip2020' ? { ok: true, data: { kind: 'clip', id: 202 } } : resolve(w));
        try {
            for (const p of ['/c/202', '/watch?v=samclip2020']) {
                // With a watch id the numbered page moves to the canonical one, so the id is there only for that read.
                if (p.startsWith('/watch')) live.clips[202].watch_id = 'samclip2020'; else delete live.clips[202].watch_id;
                const page = await vreq(t.base, p, { cookie: samCookie });
                assert.strictEqual(page.status, 200, p);
                assert.ok(/<div class="ovv-ownerbar"[^>]*aria-label="Your clip"/.test(page.text), `${p}: the maker still has the owner bar`);
                assert.ok(!page.text.includes('ovv-vis-menu') && !page.text.includes('/c/202/visibility'), `${p}: no visibility menu for the maker`);
                const badge = staticOf(page.text);
                assert.ok(badge && /ovv-vis-badge--public/.test(badge) && /aria-label="Who can see it: Public"/.test(badge), `${p}: a plain Public badge`);
                assert.ok(!/<(a|button|summary|form)\b/.test(badge), `${p}: the badge is not a control`);
                assert.ok(/class="ovv-btn ovv-btn--edit"/.test(page.text) && /<form class="ovv-owner-form" method="post" action="\/c\/202\/manage">/.test(page.text), `${p}: Edit (the title) stays`);
            }
        } finally { t.ctx.media.watchResolve = resolve; delete live.clips[202].watch_id; }
        // The streamer decides: Kim gets the menu on Sam's clip of her stream.
        const kims = await vreq(t.base, '/c/202', { cookie: kimCookie });
        assert.ok(/action="\/c\/202\/visibility"/.test(chipOf(kims.text) || ''), 'the channel owner has the menu');
        assert.ok(!staticOf(kims.text), 'and no static badge');
    });

    await check('the maker of someone else’s clip still renames it; keeping the visibility is not refused', async () => {
        const r = await vreq(t.base, '/c/202/manage', { method: 'POST', cookie: samCookie, form: { title: 'Sam named it', visibility: 'public' } });
        assert.strictEqual(r.status, 303, 'saved');
        assert.ok(/^\/c\/202\?saved=1/.test(r.headers.location));
        assert.strictEqual(live.clips[202].title, 'Sam named it');
        assert.deepStrictEqual(writes(live, '/api/clips/202/visibility'), [], 'no visibility write for an unchanged choice');
    });

    await check('a maker who still posts a visibility choice is refused by Live and told so; the streamer’s choice stands', async () => {
        for (const v of ['public', 'private']) {
            const r = await vreq(t.base, '/c/202/visibility', { method: 'POST', cookie: samCookie, form: { visibility: v } });
            assert.strictEqual(r.status, 403, v);
            assert.ok(/That was not saved/.test(r.text) && /Only the streamer can change clip visibility/.test(r.text), v);
        }
        assert.strictEqual(live.clips[202].visibility, 'public');
        const r = await vreq(t.base, '/c/202/visibility', { method: 'POST', cookie: kimCookie, form: { visibility: 'unlisted' } });
        assert.strictEqual(r.status, 303, 'the streamer may');
        assert.strictEqual(live.clips[202].visibility, 'unlisted');
        const sams = await vreq(t.base, '/c/202', { cookie: samCookie });
        assert.ok(/ovv-vis-badge--unlisted/.test(staticOf(sams.text) || ''), 'the maker’s badge shows the streamer’s choice');
    });

    // The twin of the chip: the Edit panel made the same choice and still offered the maker three visibility radios
    // that Live refuses after the title was saved. It now gives them what the chip does: the state, no choice.
    await check('the Edit panel agrees with the chip: the maker of someone else’s clip gets no visibility choice, and saving the title keeps the streamer’s', async () => {
        const formOf = (text) => (/<form class="ovv-owner-form" method="post" action="\/c\/202\/manage">[\s\S]*?<\/form>/.exec(text) || [''])[0];
        const kims = formOf((await vreq(t.base, '/c/202', { cookie: kimCookie })).text);
        assert.ok(/<input type="radio" name="visibility"/.test(kims), 'the streamer still chooses in Edit');
        const page = await vreq(t.base, '/c/202', { cookie: samCookie });
        const form = formOf(page.text);
        assert.ok(form, 'the maker keeps the Edit form');
        assert.ok(!/name="visibility"/.test(form), 'no visibility choice the maker cannot make');
        assert.ok(/class="ovv-fine ovv-vis-fixed">Who can see it: Unlisted\. The streamer chooses/.test(form), 'it says what it is and who chooses');
        assert.ok(!/who can see it, labels/.test(page.text.slice(page.text.indexOf('id="manage"'))), 'the panel does not promise it');
        // Kim changes it while Sam's page is open; Sam then saves a new title with the form as the page sent it.
        live.clips[202].visibility = 'private';
        const fields = {};
        for (const m of form.matchAll(/<input\b([^>]*)>/g)) {
            const a = m[1];
            const name = (/\bname="([^"]*)"/.exec(a) || [])[1];
            const type = (/\btype="([^"]*)"/.exec(a) || [])[1];
            if (!name || ((type === 'checkbox' || type === 'radio') && !/\bchecked\b/.test(a))) continue;
            fields[name] = (/\bvalue="([^"]*)"/.exec(a) || [])[1] || '';
        }
        fields.title = 'Sam named it again';
        const before = writes(live, '/api/clips/202/visibility').length;
        const r = await vreq(t.base, '/c/202/manage', { method: 'POST', cookie: samCookie, form: fields });
        assert.strictEqual(r.status, 303, 'saved, not refused');
        assert.ok(/^\/c\/202\?saved=1/.test(r.headers.location));
        assert.strictEqual(live.clips[202].title, 'Sam named it again');
        assert.strictEqual(writes(live, '/api/clips/202/visibility').length, before, 'no visibility write at all');
        assert.strictEqual(live.clips[202].visibility, 'private', 'the streamer’s later choice stands');
        // A recording's form still needs its visibility: that field is not optional there.
        const v = await vreq(t.base, '/v/101/manage', { method: 'POST', cookie: kimCookie, form: { title: 'Kim stream', description: 'First' } });
        assert.strictEqual(v.status, 422);
        live.clips[202].visibility = 'unlisted';
    });

    await check('a clip with no channel: its maker has the menu and Live lets them', async () => {
        const page = await vreq(t.base, '/c/203', { cookie: samCookie });
        assert.ok(/action="\/c\/203\/visibility"/.test(chipOf(page.text) || ''), 'the menu');
        const r = await vreq(t.base, '/c/203/visibility', { method: 'POST', cookie: samCookie, form: { visibility: 'unlisted' } });
        assert.strictEqual(r.status, 303);
        assert.strictEqual(live.clips[203].visibility, 'unlisted');
    });

    await check('the current choice sent again saves the same value; a late submit after a delete is a 404, not Saved', async () => {
        const again = await vreq(t.base, '/c/203/visibility', { method: 'POST', cookie: samCookie, form: { visibility: 'unlisted' } });
        assert.strictEqual(again.status, 303);
        assert.strictEqual(again.headers.location, '/c/203?saved=1');
        assert.strictEqual(live.clips[203].visibility, 'unlisted');
        delete live.clips[203];
        const late = await vreq(t.base, '/c/203/visibility', { method: 'POST', cookie: samCookie, form: { visibility: 'public' } });
        assert.strictEqual(late.status, 404);
        assert.ok(/That was not saved/.test(late.text));
        assert.ok(!late.headers.location, 'never sent on to Saved');
    });

    await done();
    await live.close();
})().catch(async (e) => { console.error(e); process.exit(1); });
