'use strict';
/**
 * Plan 232: a playlist that mixes an ordinary Video upload with Live's recordings and clips keeps one stable order.
 * Adds sent at the same moment (two tabs, an app beside the page) each take their own place at the end and never pass
 * the item limit; a reorder racing an add loses nothing; rows saved before this change that share a position read in
 * one fixed order on the API and on the playlist page, and the page's move buttons then give them their own places.
 * The clock is frozen, so every add carries the same added_at and only the position (or the tie-break) can order them.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

function vreq(base, path, { method = 'GET', cookie, bearer, json, form } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const h = { Host: 'openvibe.video', 'sec-fetch-site': 'same-origin' };
        if (cookie) h.cookie = cookie;
        if (bearer) h.authorization = `Bearer ${bearer}`;
        let data;
        if (json !== undefined) { data = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; }
        if (form !== undefined) { data = Buffer.from(new URLSearchParams(form).toString()); h['content-type'] = 'application/x-www-form-urlencoded'; }
        if (data) h['content-length'] = data.length;
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

const NOW = Date.parse('2026-12-23T10:00:00.000Z');

(async () => {
    const t = await boot({ now: () => NOW, env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_VIDEO_PLAYLIST_ITEMS_MAX: '4' } });
    const s = t.ctx.s;
    const kim = t.network.addUser('kim');
    const bearer = t.network.userToken(kim);
    const cookie = t.signIn(kim);
    const owner = `user:${kim.subject}`;
    const api = (path, o = {}) => vreq(t.base, `/api/v1/video${path}`, { bearer, ...o });
    const order = async (id) => (await api(`/playlists/${id}`)).json().items.map((x) => [x.kind, x.id, x.position]);
    // Races go straight to the app's own playlists module (the one the page and the API call): HTTP requests through
    // auth rarely overlap on PGlite, direct calls always interleave their reads and writes.
    const pl = t.ctx.playlists;
    const newList = async (title) => (await api('/playlists', { method: 'POST', json: { title, visibility: 'public' } })).json().playlist.id;

    // An ordinary upload, ready and public: it sits in the playlist by its seq (migration 0010).
    const UP = 'vup_01J0000000000000000000000A';
    await s.db.exec(`INSERT INTO video_uploads (id, owner, owner_username, title, description, visibility, content_type, size_bytes, part_size, parts_expected, parts_received, status, state, created_at, updated_at, ready_at, duration_seconds)
                     VALUES ($1, $2, 'kim', 'Uploaded tune', '', 'public', 'video/mp4', 1000, 1000, 1, 1, 'ready', 'active', $3, $3, $3, 14)`, [UP, owner, s.iso()]);
    const seq = Number(await s.db.value('SELECT seq FROM video_uploads WHERE id = $1', [UP]));

    try {
        await check('adds sent at once take their own places, an upload among recordings and clips', async () => {
            const id = await newList('Mixed at once');
            const added = await Promise.all([
                pl.addItem(owner, id, { kind: 'vod', id: 101 }),
                pl.addItem(owner, id, { kind: 'upload', id: seq }),
                pl.addItem(owner, id, { kind: 'clip', id: 201 }),
            ]);
            for (const r of added) assert.ok(r.ok, JSON.stringify(r));
            const got = await order(id);
            assert.deepStrictEqual(got.map((x) => x[2]), [0, 1, 2], JSON.stringify(got));
            assert.deepStrictEqual(got.map((x) => x[0]).sort(), ['clip', 'upload', 'vod']);
        });

        await check('the same upload sent twice at once (a double click) is saved once; the other is a duplicate', async () => {
            const id = await newList('Double click');
            const twice = await Promise.all([pl.addItem(owner, id, { kind: 'upload', id: seq }), pl.addItem(owner, id, { kind: 'upload', id: seq })]);
            assert.deepStrictEqual(twice.map((r) => r.ok || r.code).sort(), ['playlist.item_duplicate', true].sort(), JSON.stringify(twice));
            assert.deepStrictEqual(await order(id), [['upload', seq, 0]]);
        });

        await check('adds sent at once never pass the item limit', async () => {
            const id = await newList('At the limit');
            const added = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => pl.addItem(owner, id, { kind: n % 2 ? 'vod' : 'upload', id: n % 2 ? 300 + n : seq + n })));
            assert.strictEqual(added.filter((r) => r.ok).length, 4, JSON.stringify(added));
            assert.ok(added.filter((r) => !r.ok).every((r) => r.code === 'playlist.items_limit'));
            assert.strictEqual((await order(id)).length, 4);
        });

        await check('a reorder racing an add keeps every item, each in its own place', async () => {
            const id = await newList('Reorder race');
            await api(`/playlists/${id}/items`, { method: 'POST', json: { kind: 'vod', id: 101 } });
            await api(`/playlists/${id}/items`, { method: 'POST', json: { kind: 'upload', id: seq } });
            const [moved, added] = await Promise.all([
                pl.reorder(owner, id, [{ kind: 'upload', id: seq }, { kind: 'vod', id: 101 }]),
                pl.addItem(owner, id, { kind: 'clip', id: 201 }),
            ]);
            assert.ok(added.ok, JSON.stringify(added));
            assert.ok(moved.ok || moved.code === 'playlist.invalid_items', JSON.stringify(moved));
            const got = await order(id);
            assert.strictEqual(new Set(got.map((x) => x[2])).size, 3, JSON.stringify(got));
            assert.deepStrictEqual(got[got.length - 1].slice(0, 2), ['clip', 201]);
        });

        await check('an add answered by the API while a remove lands right after its commit still answers 201 with the item', async () => {
            const id = await newList('Removed at once');
            // The other request (a second tab's Remove) commits between the add's commit and its answer: on PostgreSQL
            // this interleaving happened about once in 30 runs of an add beside a delete. Here it is made to happen.
            const realTx = s.db.tx;
            s.db.tx = async (fn, opts) => {
                s.db.tx = realTx;
                const out = await realTx(fn, opts);
                await s.db.exec("DELETE FROM video_playlist_items WHERE playlist_id = $1 AND kind = 'clip' AND item_id = 909", [id]);
                return out;
            };
            try {
                const res = await api(`/playlists/${id}/items`, { method: 'POST', json: { kind: 'clip', id: 909 } });
                assert.strictEqual(res.status, 201, res.text);
                assert.deepStrictEqual(res.json().item, { kind: 'clip', id: 909, position: 0, added_at: new Date(NOW).toISOString() });
                assert.strictEqual(res.headers.location, `/api/v1/video/playlists/${id}/items/clip/909`);
            } finally { s.db.tx = realTx; }
        });

        await check('rows saved before this change that share a place read in one order, page and API alike', async () => {
            const id = await newList('Old ties');
            // As the old code left them: three adds at once, one position and one added_at between them.
            for (const [kind, itemId] of [['vod', 7], ['upload', seq], ['clip', 3]]) {
                await s.db.exec('INSERT INTO video_playlist_items (playlist_id, kind, item_id, position, added_at) VALUES ($1, $2, $3, 0, $4)', [id, kind, itemId, s.iso()]);
            }
            const want = [['clip', 3], ['upload', seq], ['vod', 7]];
            assert.deepStrictEqual((await order(id)).map((x) => x.slice(0, 2)), want);

            const full = (await vreq(t.base, `/playlists/${id}`, { cookie })).text;
            const pageText = full.slice(full.indexOf('<ol class="ovv-item-list">'));
            const at = (needle) => { const i = pageText.indexOf(needle); assert.ok(i >= 0, needle); return i; };
            assert.ok(at('clip 3') < at('Uploaded tune') && at('Uploaded tune') < at('vod 7'), 'the page lists them in the API order');

            // The page's own move button: the first goes down one, and every item gets a place of its own.
            const moved = await vreq(t.base, `/playlists/${id}/items/clip/3/down`, { method: 'POST', cookie, form: {} });
            assert.strictEqual(moved.status, 303, moved.text);
            assert.deepStrictEqual(await order(id), [['upload', seq, 0], ['clip', 3, 1], ['vod', 7, 2]]);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
