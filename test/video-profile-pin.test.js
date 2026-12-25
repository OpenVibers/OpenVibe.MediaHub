'use strict';
/**
 * Pin to profile (plan 196): the owner of a public recording, clip or upload pins it as the featured item on their
 * openvibe.network page from its watch page, through Network's own setting (GET /api/auth/profile/featured, PUT
 * /api/auth/profile { public_page_featured }), as the person. Off by default; only the owner sees the button; Network's
 * own spelling of the address is sent back; a second press or two at once save one value; unpin never clears another
 * pin; Network down or the item gone from the person's choices saves nothing and never reads as "not pinned".
 *
 *   node test/video-profile-pin.test.js
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { addressesOf, addressKey, createProfilePin } = require('../server/video/profile-pin');

function startLive() {
    const vod = { id: 101, title: 'Kim stream', duration_seconds: 45, created_at: '2026-10-12T10:00:00.000Z', playback_url: 'https://openvibe.media/v/101', file_url: 'https://openvibe.media/v/101', visibility: 'public', username: 'kim', display_name: 'Kim' };
    const clip = { id: 7, title: 'A clip', duration_seconds: 20, created_at: '2026-10-12T10:05:00.000Z', playback_url: 'https://openvibe.media/c/7', file_url: 'https://openvibe.media/c/7', status: 'ready', visibility: 'public', username: 'kim', display_name: 'Kim' };
    const state = { down: false };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        req.resume();
        req.on('end', () => {
            if (state.down) return json(503, { error: 'down' });
            const m = /^\/api\/vods\/(\d+)$/.exec(url.pathname);
            if (m) return Number(m[1]) === 101 ? json(200, { vod, clips: [] }) : json(404, { error: 'not found' });
            const c = /^\/api\/clips\/(\d+)$/.exec(url.pathname);
            if (c) return Number(c[1]) === 7 ? json(200, { clip }) : json(404, { error: 'not found' });
            if (url.pathname === '/api/vods') return json(200, { vods: [vod], hasMore: false });
            if (url.pathname === '/api/clips') return json(200, { clips: [] });
            return json(404, { error: 'not found' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, vod, clip, state })));
}

function vreq(base, p, { method = 'GET', cookie, form, json, body, crossSite = false } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + p);
        const h = { Host: 'openvibe.video' };
        if (cookie) h.cookie = cookie;
        if (method !== 'GET') h['sec-fetch-site'] = crossSite ? 'cross-site' : 'same-origin';
        let data;
        if (form) { data = Buffer.from(new URLSearchParams(form).toString()); h['content-type'] = 'application/x-www-form-urlencoded'; }
        else if (json) { data = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; }
        else if (body) { data = body; h['content-type'] = 'application/octet-stream'; }
        if (data) h['content-length'] = data.length;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

// Network's featured-video setting (OpenVibe.Network#1646), as the person: their subject from the Bearer token.
// cas: Network takes the compare-and-clear (conditional_clear: true on GET; a clear naming public_page_featured_was
// clears only while the pin is still that one, else 409). cas false is #1646 at 1e5484e8: no such field, it is ignored.
// afterRead: Network's own account hub writing the same setting just after a read was answered (run once).
const net = { on: true, down: false, lostReply: false, cas: true, afterRead: null, choices: new Map(), current: new Map(), puts: [], reads: 0, slow: 0 };
const subOf = (headers) => {
    const auth = String((headers && (headers.Authorization || headers.authorization)) || '');
    try { return JSON.parse(Buffer.from(auth.replace(/^Bearer /, '').split('.')[1] || '', 'base64url').toString('utf8')).subject_id || null; } catch { return null; }
};
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function fetchImpl(url, opts = {}) {
    const u = new URL(String(url));
    if (u.pathname === '/api/auth/profile/featured' || u.pathname === '/api/auth/profile') {
        const sub = subOf(opts.headers);
        if (!sub) return reply(401, { error: 'Not signed in' });
        if (net.slow) await new Promise((r) => setTimeout(r, net.slow));
        if (net.down) return reply(503, { error: 'down' });
        if (u.pathname === '/api/auth/profile/featured') {
            net.reads++;
            const answer = net.on ? reply(200, { on: true, current: net.current.get(sub) || null, choices: net.choices.get(sub) || [], conditional_clear: net.cas }) : reply(200, { on: false, current: null, choices: [] });
            const hub = net.afterRead; net.afterRead = null;
            if (hub) hub(sub);
            return answer;
        }
        const body = JSON.parse(opts.body || '{}');
        net.puts.push({ sub, value: body.public_page_featured });
        if (body.public_page_featured === null && net.cas && body.public_page_featured_was !== undefined && (net.current.get(sub) || null) !== body.public_page_featured_was) {
            return reply(409, { error: 'Your featured video changed', current: net.current.get(sub) || null });
        }
        if (body.public_page_featured === null) net.current.delete(sub);
        else if ((net.choices.get(sub) || []).some((c) => c.url === body.public_page_featured)) net.current.set(sub, body.public_page_featured);
        else return reply(400, { error: 'Choose one of your own public videos or clips' });
        return net.lostReply ? reply(504, { error: 'timed out' }) : reply(200, { user: {} });
    }
    return globalThis.fetch(url, opts);
}

(async () => {
    const live = await startLive();
    const t = await boot({ fetchImpl, env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    live.vod.creator_subject_id = kim.subject;
    const kimCookie = t.signIn(kim);
    const samCookie = t.signIn(sam);
    const recording = 'https://openvibe.video/v/101';   // Live's videoUrl for a recording with no watch id
    const other = 'https://openvibe.video/c/7';
    net.choices.set(kim.subject, [{ url: other, kind: 'clip', title: 'A clip' }, { url: recording, kind: 'video', title: 'Recording: Kim stream' }]);
    const pin = (cookie, form, opts) => vreq(t.base, '/watch/pin', { method: 'POST', cookie, form, ...opts });

    await check('each address the feed may hold for an item matches it; another item\'s does not', async () => {
        const vod = addressesOf('https://openvibe.video', { kind: 'vod', id: '101', watchId: 'AbCdEfGhIjK' });
        for (const a of ['https://openvibe.video/v/101', 'https://www.openvibe.video/v/101/', 'https://openvibe.video/watch?v=AbCdEfGhIjK&t=30']) assert.ok(vod.has(addressKey(a)), a);
        for (const a of ['https://openvibe.video/c/101', 'https://openvibe.video/v/1010', 'http://openvibe.video/v/101', 'https://openvibe.video/watch?v=AbCdEfGhIjX', 'not a url']) assert.ok(!vod.has(addressKey(a)), a);
        const up = addressesOf('https://openvibe.video', { kind: 'upload', id: '3', watchId: 'ZyXwVuTsRqP', uploadId: 'med_abc' });
        assert.ok(up.has(addressKey('https://openvibe.video/u/med_abc')) && up.has(addressKey('https://openvibe.video/watch?v=ZyXwVuTsRqP')));
        assert.ok(!up.has(addressKey('https://openvibe.video/v/3')), 'an upload\'s number is not a recording\'s');
    });

    // unpin-keeps-new-pin: one account, two tabs. Tab 1 unpins A and reads "A is pinned"; tab 2 pins B, which completes
    // before tab 1's clear is sent. The older clear must not remove B. Network's reply to tab 1's read is held in transit
    // (its value as read) until tab 2's pin has landed, whenever tab 2 reached Network beside it.
    await check('unpin-keeps-new-pin: an unpin that read A never clears a newer pin B from another tab', async () => {
        const A = 'https://openvibe.video/v/101';
        const B = 'https://openvibe.video/c/7';
        const net2 = { current: A, puts: [], reads: [] };
        let bLanded; const bPut = new Promise((r) => { bLanded = r; });
        const stub = async (url, opts = {}) => {
            if (opts.method === 'PUT') {
                const sent = JSON.parse(opts.body);
                const value = sent.public_page_featured;
                if (value === null && sent.public_page_featured_was !== net2.current) return reply(409, { error: 'changed' });
                net2.puts.push(value); net2.current = value;
                if (value === B) bLanded();
                return reply(200, { user: {} });
            }
            const seen = net2.current;   // read now; the answer may arrive later
            const first = net2.reads.push(seen) === 1;
            if (first) {
                await new Promise((r) => setImmediate(r));   // one turn of the loop, no clock: did tab 2 reach Network too?
                if (net2.reads.length > 1) await bPut;
            }
            return reply(200, { on: true, current: seen, choices: [{ url: A, kind: 'video' }, { url: B, kind: 'clip' }], conditional_clear: true });
        };
        const p = createProfilePin({ config: { networkUrl: 'https://openvibe.network' }, fetchImpl: stub });
        const a = addressesOf('https://openvibe.video', { kind: 'vod', id: '101' });
        const b = addressesOf('https://openvibe.video', { kind: 'clip', id: '7' });
        const [unpinA, pinB] = await Promise.all([p.set('tok', a, false, 'user:kim'), p.set('tok', b, true, 'user:kim')]);
        assert.deepStrictEqual([unpinA, pinB], [{ on: true, pinned: false }, { on: true, pinned: true }]);
        assert.strictEqual(net2.current, B, `B stays pinned (writes: ${JSON.stringify(net2.puts)})`);
        assert.deepStrictEqual(net2.puts, [null, B], 'A cleared first, then B pinned');
        // Another account is never held up by this one's turn.
        let free; const held = new Promise((r) => { free = r; });
        const slow = createProfilePin({ config: { networkUrl: 'https://openvibe.network' }, fetchImpl: async (url, opts = {}) => {
            if (String(opts.headers.Authorization) === 'Bearer slow') await held;
            return opts.method === 'PUT' ? reply(200, { user: {} }) : reply(200, { on: true, current: null, choices: [{ url: A, kind: 'video' }] });
        } });
        const first = slow.set('slow', a, true, 'user:kim');
        assert.deepStrictEqual(await slow.set('fast', a, true, 'user:sam'), { on: true, pinned: true }, 'sam is not queued behind kim');
        free();
        assert.deepStrictEqual(await first, { on: true, pinned: true });
    });

    // cross-surface-unpin: the same account, two surfaces. The watch page unpins A and reads "A is pinned"; the person's
    // account hub on Network pins B right after that read was answered, before the clear arrives. Network is one row and
    // one UPDATE, as in #1646; with the compare-and-clear the UPDATE has "AND public_page_featured = <was>".
    await check('cross-surface-unpin: an unpin never clears a pin B made on Network\'s account hub after its read', async () => {
        const A = 'https://openvibe.video/v/101';
        const B = 'https://openvibe.video/c/7';
        const a = addressesOf('https://openvibe.video', { kind: 'vod', id: '101' });
        const network = (cas) => {
            const row = { current: A, puts: [], hubPinned: false };
            const stub = async (url, opts = {}) => {
                if (opts.method === 'PUT') {
                    const sent = JSON.parse(opts.body);
                    row.puts.push(sent);
                    const cond = cas && sent.public_page_featured_was !== undefined;
                    if (sent.public_page_featured === null) {
                        if (cond && row.current !== sent.public_page_featured_was) return reply(409, { error: 'Your featured video changed' });
                        row.current = null;
                    } else row.current = sent.public_page_featured;
                    return reply(200, { user: {} });
                }
                const answer = reply(200, { on: true, current: row.current, choices: [{ url: A, kind: 'video' }, { url: B, kind: 'clip' }], ...(cas ? { conditional_clear: true } : {}) });
                if (!row.hubPinned) { row.hubPinned = true; row.current = B; }   // the account hub's save lands now
                return answer;
            };
            return { row, p: createProfilePin({ config: { networkUrl: 'https://openvibe.network' }, fetchImpl: stub }) };
        };
        // Network with the compare-and-clear: the clear names A, finds B, changes nothing; the answer is Network's truth.
        const withCas = network(true);
        assert.deepStrictEqual(await withCas.p.set('tok', a, false, 'user:kim'), { on: true, pinned: false }, 'A is not pinned');
        assert.strictEqual(withCas.row.current, B, `B stays pinned (writes: ${JSON.stringify(withCas.row.puts)})`);
        assert.deepStrictEqual(withCas.row.puts, [{ public_page_featured: null, public_page_featured_was: A }], 'one clear, naming the pin it read');
        // Network without it (#1646 at 1e5484e8 ignores the field and clears whatever is there): nothing is sent at all.
        const without = network(false);
        await assert.rejects(without.p.set('tok', a, false, 'user:kim'), (err) => err.status === 428, 'refused, not a blind clear');
        assert.deepStrictEqual(without.row.puts, [], 'no clear sent');
        assert.strictEqual(without.row.current, B, 'B stays pinned');
        // The state says so, so the page offers no unpin it could not do.
        const plain = createProfilePin({ config: { networkUrl: 'https://openvibe.network' }, fetchImpl: async () => reply(200, { on: true, current: A, choices: [{ url: A, kind: 'video' }] }) });
        assert.strictEqual((await plain.state('tok', a)).conditionalClear, false);
        assert.strictEqual((await withCas.p.state('tok', addressesOf('https://openvibe.video', { kind: 'clip', id: '7' }))).conditionalClear, true);
    });

    await check('off by default: no button on the owner\'s page, and both routes are 404', async () => {
        assert.strictEqual(t.ctx.config.video.profilePin, false, 'MEDIAHUB_VIDEO_PROFILE_PIN unset = off');
        const page = await vreq(t.base, '/v/101', { cookie: kimCookie });
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('class="ovv-ownerbar"'), 'the owner bar is there');
        assert.ok(!page.text.includes('data-ovv-pin'), 'no pin button');
        assert.strictEqual((await vreq(t.base, '/watch/pin?kind=vod&id=101', { cookie: kimCookie })).status, 404);
        assert.strictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '1' })).status, 404);
        assert.strictEqual(net.reads + net.puts.length, 0, 'Network was never asked');
    });

    t.ctx.config.video.profilePin = true;

    await check('on: only the owner gets the button, hidden until Network says it may be pinned', async () => {
        const own = await vreq(t.base, '/v/101', { cookie: kimCookie });
        assert.match(own.text, /<button class="ovv-btn ovv-pin" type="button" data-ovv-pin="vod:101" aria-pressed="false"[^>]*hidden>/, 'the owner\'s hidden button');
        assert.ok(!(await vreq(t.base, '/v/101', { cookie: samCookie })).text.includes('data-ovv-pin'), 'not on someone else\'s recording');
        assert.ok(!(await vreq(t.base, '/v/101')).text.includes('data-ovv-pin'), 'not for a guest');
    });

    await check('the owner\'s state comes from Network, matched by any address the item has', async () => {
        const s = await vreq(t.base, '/watch/pin?kind=vod&id=101', { cookie: kimCookie });
        assert.strictEqual(s.status, 200);
        assert.deepStrictEqual(s.json(), { on: true, pinned: false });
        assert.deepStrictEqual((await vreq(t.base, '/watch/pin?kind=vod&id=101', { cookie: samCookie })).json(), { on: false, pinned: false }, 'someone else: no button');
        assert.strictEqual((await pin(samCookie, { kind: 'vod', id: '101', pin: '1' })).status, 404, 'someone else cannot pin it');
        assert.strictEqual((await pin('', { kind: 'vod', id: '101' })).status, 401);
        assert.strictEqual((await pin(kimCookie, { kind: 'vod', id: '101' }, { crossSite: true })).status, 403, 'a post from another site');
        assert.strictEqual((await vreq(t.base, '/watch/pin?kind=nope&id=1', { cookie: kimCookie })).status, 400);
        assert.strictEqual(net.puts.length, 0);
    });

    await check('pin sends Network\'s own address; a second press and two presses at once save one value', async () => {
        const on = await pin(kimCookie, { kind: 'vod', id: '101', pin: '1' });
        assert.strictEqual(on.status, 200, on.text);
        assert.deepStrictEqual(on.json(), { on: true, pinned: true });
        assert.deepStrictEqual(net.puts, [{ sub: kim.subject, value: recording }], 'one save, as kim, of the feed\'s address');
        assert.deepStrictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '1' })).json(), { on: true, pinned: true });
        assert.strictEqual(net.puts.length, 1, 'a second press writes nothing');
        net.current.delete(kim.subject); net.puts.length = 0; net.slow = 30;
        const both = await Promise.all([pin(kimCookie, { kind: 'vod', id: '101', pin: '1' }), pin(kimCookie, { kind: 'vod', id: '101', pin: '1' })]);
        net.slow = 0;
        assert.deepStrictEqual(both.map((x) => x.json()), [{ on: true, pinned: true }, { on: true, pinned: true }]);
        assert.ok(net.puts.every((p) => p.value === recording) && net.current.get(kim.subject) === recording, 'whatever lands is the same one pin');
        assert.deepStrictEqual((await vreq(t.base, '/watch/pin?kind=vod&id=101', { cookie: kimCookie })).json(), { on: true, pinned: true });
    });

    await check('unpin clears only this item\'s pin, never another one', async () => {
        net.current.set(kim.subject, other); net.puts.length = 0;
        assert.deepStrictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '0' })).json(), { on: true, pinned: false });
        assert.strictEqual(net.puts.length, 0, 'the clip pinned elsewhere stays');
        assert.strictEqual(net.current.get(kim.subject), other);
        net.current.set(kim.subject, recording);
        assert.deepStrictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '0' })).json(), { on: true, pinned: false });
        assert.deepStrictEqual(net.puts, [{ sub: kim.subject, value: null }], 'unpinned');
    });

    await check('cross-surface-unpin through the route: a pin made on the account hub after the read stays; without Network\'s compare-and-clear no unpin is offered or sent', async () => {
        net.current.set(kim.subject, recording); net.puts.length = 0;
        net.afterRead = (sub) => net.current.set(sub, other);   // the account hub pins the clip just after the read
        const r = await pin(kimCookie, { kind: 'vod', id: '101', pin: '0' });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.json(), { on: true, pinned: false }, 'the recording is not pinned: Network says so');
        assert.strictEqual(net.current.get(kim.subject), other, 'the newer pin stays');
        assert.deepStrictEqual(net.puts, [{ sub: kim.subject, value: null }], 'one conditional clear, refused by Network');
        // The clear landed but its answer was lost: read back, it is unpinned; a second press writes nothing more.
        net.current.set(kim.subject, recording); net.puts.length = 0; net.lostReply = true;
        try { assert.deepStrictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '0' })).json(), { on: true, pinned: false }, 'Network cleared it'); } finally { net.lostReply = false; }
        assert.deepStrictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '0' })).json(), { on: true, pinned: false });
        assert.strictEqual(net.puts.length, 1, 'the retry wrote nothing');
        assert.strictEqual(net.current.get(kim.subject), undefined);
        net.cas = false; net.current.set(kim.subject, recording); net.puts.length = 0;
        try {
            assert.deepStrictEqual((await vreq(t.base, '/watch/pin?kind=vod&id=101', { cookie: kimCookie })).json(), { on: true, pinned: true, unpin: false }, 'pinned, no unpin here');
            const refused = await pin(kimCookie, { kind: 'vod', id: '101', pin: '0' });
            assert.strictEqual(refused.status, 409);
            assert.match(refused.json().error, /account hub on OpenVibe\.Network/);
            assert.strictEqual(refused.json().unpin, false);
            assert.strictEqual(net.puts.length, 0, 'no blind clear sent');
            assert.strictEqual(net.current.get(kim.subject), recording, 'the pin is as it was');
        } finally { net.cas = true; net.current.delete(kim.subject); net.puts.length = 0; }
    });

    await check('Network down is an error, not "not pinned"; the item gone from the choices or pins off saves nothing', async () => {
        net.puts.length = 0; net.down = true;
        assert.strictEqual((await vreq(t.base, '/watch/pin?kind=vod&id=101', { cookie: kimCookie })).status, 502, 'unknown, so the button stays as it was');
        assert.strictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '1' })).status, 502);
        net.down = false;
        // Made private, or left the feed, after the page was opened: the press reads again and refuses.
        net.choices.set(kim.subject, [{ url: other, kind: 'clip' }]);
        assert.deepStrictEqual((await vreq(t.base, '/watch/pin?kind=vod&id=101', { cookie: kimCookie })).json(), { on: false, pinned: false });
        assert.strictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '1' })).status, 409);
        // Saved, but the answer was lost: read back, it says pinned (and a retry writes nothing more).
        net.choices.set(kim.subject, [{ url: recording, kind: 'video' }]); net.lostReply = true;
        assert.deepStrictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '1' })).json(), { on: true, pinned: true }, 'Network kept it');
        net.lostReply = false;
        assert.deepStrictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '1' })).json(), { on: true, pinned: true });
        assert.strictEqual(net.puts.length, 1, 'the retry wrote nothing');
        net.puts.length = 0; net.current.delete(kim.subject); net.on = false;
        assert.strictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '1' })).status, 409, 'Network\'s pins are off');
        net.on = true;
        assert.strictEqual(net.puts.length, 0, 'nothing was saved');
    });

    await check('a clip: the owner\'s button, and its /c/ address pinned', async () => {
        const page = await vreq(t.base, '/c/7', { cookie: kimCookie });
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('data-ovv-pin="clip:7"'), 'the owner\'s button');
        assert.ok(!(await vreq(t.base, '/c/7', { cookie: samCookie })).text.includes('data-ovv-pin'), 'not for someone else');
        net.choices.set(kim.subject, [{ url: other, kind: 'clip' }]); net.current.delete(kim.subject); net.puts.length = 0;
        assert.deepStrictEqual((await pin(kimCookie, { kind: 'clip', id: '7', pin: '1' })).json(), { on: true, pinned: true });
        assert.deepStrictEqual(net.puts, [{ sub: kim.subject, value: other }]);
    });

    await check('an upload: the owner\'s button, matched by its /watch?v= address', async () => {
        const db = t.ctx.s.db;
        const start = await vreq(t.base, '/api/v1/videos', { method: 'POST', cookie: kimCookie, json: { title: 'Cat', size: 10, content_type: 'video/mp4', name: 'v.mp4', visibility: 'public' } });
        const id = start.json().upload.id;
        await vreq(t.base, `/api/v1/videos/${id}/parts/1`, { method: 'PUT', cookie: kimCookie, body: Buffer.alloc(10, 1) });
        await vreq(t.base, `/api/v1/videos/${id}/complete`, { method: 'POST', cookie: kimCookie });
        let row;
        for (let i = 0; i < 60; i++) { row = await db.maybe('SELECT seq, watch_id, status FROM video_uploads WHERE id = $1', [id]); if (row && row.status === 'ready') break; await new Promise((r) => setTimeout(r, 50)); }
        assert.strictEqual(row.status, 'ready');
        const page = await vreq(t.base, `/watch?v=${row.watch_id}`, { cookie: kimCookie });
        assert.ok(page.text.includes(`data-ovv-pin="upload:${row.seq}"`), 'the owner\'s button');
        assert.ok(!(await vreq(t.base, `/watch?v=${row.watch_id}`, { cookie: samCookie })).text.includes('data-ovv-pin'), 'not for someone else');
        const address = `https://openvibe.video/watch?v=${row.watch_id}`;   // MediaHub's feed-source spelling
        net.choices.set(kim.subject, [{ url: address, kind: 'video' }]); net.puts.length = 0;
        assert.deepStrictEqual((await pin(kimCookie, { kind: 'upload', id: String(row.seq), pin: '1' })).json(), { on: true, pinned: true });
        assert.deepStrictEqual(net.puts, [{ sub: kim.subject, value: address }]);
        assert.strictEqual((await pin(samCookie, { kind: 'upload', id: String(row.seq), pin: '1' })).status, 404, 'not someone else\'s upload');
    });

    // Network's feed is read on a timer, so its choices can still list an item MediaHub or Live already made
    // link-only or private. MediaHub knows now: only a public item is offered or pinned, whatever the feed says.
    await check('an upload made private or link-only while Network\'s feed still lists it: no button, and a press saves nothing', async () => {
        const db = t.ctx.s.db;
        const row = await db.maybe("SELECT id, seq, watch_id FROM video_uploads WHERE owner_username = 'kim' AND status = 'ready' ORDER BY seq DESC LIMIT 1");
        const address = `https://openvibe.video/watch?v=${row.watch_id}`;
        net.choices.set(kim.subject, [{ url: address, kind: 'video' }]); net.current.delete(kim.subject); net.puts.length = 0;
        for (const audience of ['private', 'link']) {
            await db.exec("UPDATE shares SET audience = $1 WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $2", [audience, row.id]);
            await db.exec('UPDATE video_uploads SET visibility = $1 WHERE id = $2', [audience === 'link' ? 'unlisted' : 'private', row.id]);
            assert.deepStrictEqual((await vreq(t.base, `/watch/pin?kind=upload&id=${row.seq}`, { cookie: kimCookie })).json(), { on: false, pinned: false }, audience);
            assert.strictEqual((await pin(kimCookie, { kind: 'upload', id: String(row.seq), pin: '1' })).status, 404, audience);
        }
        // The Shares row decides, even when the legacy column still says public.
        await db.exec("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [row.id]);
        assert.ok(await db.maybe("SELECT 1 AS yes FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1 AND audience = 'link'", [row.id]), 'the upload has its Shares row');
        assert.deepStrictEqual((await vreq(t.base, `/watch/pin?kind=upload&id=${row.seq}`, { cookie: kimCookie })).json(), { on: false, pinned: false }, 'Shares says link-only');
        assert.strictEqual(net.puts.length, 0, 'nothing was pinned');
        await db.exec("UPDATE shares SET audience = 'public' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [row.id]);
        await db.exec("UPDATE video_uploads SET visibility = 'public' WHERE id = $1", [row.id]);
        assert.deepStrictEqual((await vreq(t.base, `/watch/pin?kind=upload&id=${row.seq}`, { cookie: kimCookie })).json(), { on: true, pinned: false }, 'public again');
    });

    await check('a recording or clip Live says is unlisted while Network\'s feed still lists it: no button, and a press saves nothing', async () => {
        net.choices.set(kim.subject, [{ url: recording, kind: 'video' }, { url: other, kind: 'clip' }]); net.current.delete(kim.subject); net.puts.length = 0;
        live.vod.visibility = 'unlisted'; live.clip.visibility = 'unlisted';
        try {
            for (const [kind, id] of [['vod', '101'], ['clip', '7']]) {
                assert.deepStrictEqual((await vreq(t.base, `/watch/pin?kind=${kind}&id=${id}`, { cookie: kimCookie })).json(), { on: false, pinned: false }, kind);
                assert.strictEqual((await pin(kimCookie, { kind, id, pin: '1' })).status, 404, kind);
            }
        } finally { live.vod.visibility = 'public'; live.clip.visibility = 'public'; }
        assert.strictEqual(net.puts.length, 0, 'nothing was pinned');
    });

    await check('Live down is an error, not "not yours": the state is 502 and a press saves nothing', async () => {
        net.choices.set(kim.subject, [{ url: recording, kind: 'video' }]); net.current.set(kim.subject, recording); net.puts.length = 0;
        live.state.down = true;
        try {
            const s = await vreq(t.base, '/watch/pin?kind=vod&id=101', { cookie: kimCookie });
            assert.strictEqual(s.status, 502, s.text);
            assert.strictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '0' })).status, 502);
        } finally { live.state.down = false; }
        assert.strictEqual(net.puts.length, 0);
        assert.strictEqual(net.current.get(kim.subject), recording, 'the pin is as it was');
    });

    await check('a pinned item that fell out of the newest choices still shows as pinned and can be unpinned here', async () => {
        net.choices.set(kim.subject, [{ url: other, kind: 'clip' }]); net.current.set(kim.subject, recording); net.puts.length = 0;
        assert.deepStrictEqual((await vreq(t.base, '/watch/pin?kind=vod&id=101', { cookie: kimCookie })).json(), { on: true, pinned: true });
        assert.deepStrictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '1' })).json(), { on: true, pinned: true });
        assert.strictEqual(net.puts.length, 0, 'already pinned: nothing written');
        assert.deepStrictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '0' })).json(), { on: true, pinned: false });
        assert.deepStrictEqual(net.puts, [{ sub: kim.subject, value: null }], 'unpinned');
        assert.strictEqual((await pin(kimCookie, { kind: 'vod', id: '101', pin: '1' })).status, 409, 'not among the choices: it can not be pinned again');
        net.current.set(kim.subject, other);
        assert.deepStrictEqual((await vreq(t.base, '/watch/pin?kind=vod&id=101', { cookie: kimCookie })).json(), { on: false, pinned: false }, 'another item pinned: no button');
    });

    done();
})().catch((err) => { console.error(err); process.exit(1); });
