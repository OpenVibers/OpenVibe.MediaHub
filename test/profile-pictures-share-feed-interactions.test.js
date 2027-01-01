'use strict';
const assert = require('assert');
const http = require('http');
const { AsyncResource } = require('async_hooks');
const { boot } = require('./helpers/boot');
const gallery = require('../server/pics/gallery');
const object = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RN';
const ref = { service: 'network', type: 'avatar', id: '71' };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
(async () => {
    let live = true, offline = false, withdrawDuringRead = false, picture, second, writes = [], refs = [];
    let faceLookups = 0, duringFaceLookup = null;
    const realFetch = globalThis.fetch;
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        if (u.pathname.startsWith('/api/v1/profile-pictures')) {
            if (offline) throw new Error('Network unavailable');
            if (opts.method === 'DELETE') {
                writes.push({ path: u.pathname, method: opts.method, headers: opts.headers });
                const token = (new Headers(opts.headers).get('authorization') || '').split('.')[1];
                if (!token || JSON.parse(Buffer.from(token, 'base64url')).subject_id !== picture.subject) return json({ error: 'No public picture' }, 404);
                live = false; return json({ ok: true });
            }
            if (u.pathname === '/api/v1/profile-pictures') return json({ pictures: [...(live && (!u.searchParams.get('by') || u.searchParams.get('by') === picture.subject) ? [picture] : []), ...(!u.searchParams.get('by') ? [second] : [])] });
            faceLookups++;
            if (duringFaceLookup && faceLookups === duringFaceLookup.at) { const { run } = duringFaceLookup; duringFaceLookup = null; run(); }
            return live ? json(picture) : json({ error: 'No public picture' }, 404);
        }
        if (u.pathname.startsWith('/api/v1/me/follows/') || u.pathname.startsWith('/api/v1/follows/')) {
            if (opts.method) writes.push({ path: u.pathname, method: opts.method, headers: opts.headers });
            return json({ following: false });
        }
        if (u.hostname === 'openvibe.community') {
            if (withdrawDuringRead) { live = false; withdrawDuringRead = false; }
            if (u.pathname.endsWith('/resolve')) { refs.push(JSON.parse(opts.body).ref); return json({ thread: { id: 'cth_1234567890123456789012' } }); }
            if (opts.method === 'POST') { writes.push({ path: u.pathname, body: JSON.parse(opts.body), headers: opts.headers }); return json({ ok: true }, u.pathname.endsWith('/comments') ? 201 : 200); }
            if (u.pathname.endsWith('/section-reactions')) return json({ sections: { item: { up: 4, down: 0, mine: 1 } } });
            return json({ thread: { id: 'cth_1234567890123456789012', ref, comment_count: 0 }, comments: [], next_cursor: null, viewer: { can_comment: true } });
        }
        return realFetch(url, opts);
    };
    const t = await boot({ fetchImpl });
    // Fixture hooks on the gallery module faces.js calls: a change lands right after the gallery read, or while the
    // rows are proved public at render time.
    const realBrowse = gallery.browse, realRefs = gallery.publicViewRefs;
    let afterBrowse = null, duringRefs = null;
    gallery.browse = async (s, query) => { const out = await realBrowse(s, query); if (afterBrowse) { const f = afterBrowse; afterBrowse = null; await f(s); } return out; };
    gallery.publicViewRefs = async (s, rows) => { if (duringRefs) { const f = duringRefs; duringRefs = null; await f(); } return realRefs(s, rows); };
    // A write made as another request would make it: outside this page's transaction and async context.
    const elsewhere = AsyncResource.bind((fn) => fn());
    const unlist = (s) => s.db.query(`UPDATE pics_images SET listed = false WHERE slug = 'FaceTag1'`);
    const relist = () => t.ctx.s.db.query(`UPDATE pics_images SET listed = true WHERE slug = 'FaceTag1'`);
    const owner = t.network.addUser('Bula_Mukhi'), reader = t.network.addUser('Reader');
    picture = { object_id: object, url: `https://openvibe.media/o/${object}`, page: `https://openvibe.pics/faces/${object}`, name: 'Bula_Mukhi', subject: owner.subject, at: '2026-12-26T06:00:00Z', ref };
    const secondId = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RP';
    second = { object_id: secondId, url: `https://openvibe.media/o/${secondId}`, page: `https://openvibe.pics/faces/${secondId}`, name: 'Second_Face', subject: reader.subject, at: '2026-12-26T05:00:00Z', ref: { service: 'network', type: 'avatar', id: '72' } };
    // Use the production app and Pics host routing, without reaching any live service.
    const front = http.createServer((req, res) => { req.headers.host = 'openvibe.pics'; t.app(req, res); });
    await new Promise((r) => front.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${front.address().port}`;
    async function get(path, { as, form, same = true } = {}) {
        const headers = {};
        if (as) headers.cookie = t.signIn(as);
        if (same) headers['sec-fetch-site'] = 'same-origin';
        if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
        const r = await fetch(base + path, { method: form ? 'POST' : 'GET', headers, body: form ? new URLSearchParams(form).toString() : undefined, redirect: 'manual' });
        return { status: r.status, headers: r.headers, text: await r.text() };
    }
    try {
        for (const path of ['/', '/new-faces', `/new-faces?by=${owner.subject}`]) {
            const r = await get(path); assert.equal(r.status, 200, r.text.slice(-1000));
            assert.ok(r.text.includes('New faces') && r.text.includes('Bula_Mukhi'));
            assert.ok(r.text.includes(`data-ov-view="network:avatar:71"`));
            assert.match(r.headers.get('cache-control'), /no-store/);
        }
        assert.ok(!(await get(`/new-faces?by=${reader.subject}`)).text.includes('Bula_Mukhi'));
        // faces-redirect: /faces is the list's address too, kept for good, with its query.
        {
            const moved = await get('/faces');
            assert.equal(moved.status, 301, 'faces-redirect: /faces answers, not 404');
            assert.equal(moved.headers.get('location'), '/new-faces');
            assert.equal((await get(`/faces?by=${owner.subject}`)).headers.get('location'), `/new-faces?by=${owner.subject}`, 'faces-redirect: the query goes along');
        }
        assert.match((await get('/')).text, /href="\/"[^>]*>Explore<\/a><a data-ov-nav-link="true" href="\/new-faces"[^>]*>New faces<\/a>/, 'New faces is in the navbar beside Explore');
        let r = await get(`/faces/${object}`, { as: reader });
        assert.equal(r.status, 200, r.text.slice(-1000));
        assert.ok(r.text.includes('Liked · 4'), 'reads the feed item section, never a Pics like counter');
        assert.ok(r.text.includes('data-ov-view-open="network:avatar:71"'), 'the existing Media view reference is unchanged');
        assert.ok(r.text.includes('href="https://openvibe.studio/photo"'), 'no image is passed without a reuse permission');
        assert.ok(!r.text.includes('Remove from both public pages'));
        // face-page: picture and side column, one kind of button for every action, no words about how it is built.
        assert.ok(!r.text.includes('The feed and this page share') && !r.text.includes('is not passed to it'), 'face-page: the builder\'s note is gone');
        assert.ok(r.text.indexOf('class="ovp-face-picture"') < r.text.indexOf('class="ovp-face-side"'), 'face-page: the picture comes first, the rest beside it');
        const acts = r.text.slice(r.text.indexOf('class="ovp-face-actions"'), r.text.indexOf('class="ovp-face-views"'));
        for (const word of ['Liked · 4', 'Follow', 'Share', 'Make one like it']) assert.ok(acts.includes(word), `face-page: ${word} is in the actions`);
        assert.equal((acts.match(/<(?:a|button)[^>]* class="ovk-btn ovk-btn--quiet"/g) || []).length, 4, 'face-page: four actions, all the shared button');
        assert.ok(!/<a href=/.test(acts), 'face-page: no loose links among the actions');
        assert.ok(r.text.includes(`href="https://openvibe.network/u/${owner.subject}">Their channel</a>`), 'face-page: the person\'s channel');
        assert.ok(r.text.includes(`<h1 data-ov-subject="${owner.subject}">Bula_Mukhi</h1>`), 'face-page: the name carries their badges');
        assert.ok(r.text.includes(`data-ov-view-count="network:avatar:71"`), 'face-page: the views');
        assert.ok(r.text.includes('More new faces') && r.text.includes(`href="/faces/${secondId}"`), 'face-page: more new faces below');
        assert.equal((r.text.match(new RegExp(`href="/faces/${object}"`, 'g')) || []).length, 0, 'face-page: the open picture is not in its own grid');
        assert.ok(!r.text.includes('aria-labelledby="more-by"'), 'face-page: no empty More by section');
        assert.ok((await get(`/faces/${object}`, { as: owner })).text.includes('Remove from both public pages'));
        assert.equal((await get(`/faces/${object}/like`, { form: { value: '1' } })).status, 401);
        assert.equal((await get(`/faces/${object}/like`, { as: reader, form: { value: '1' }, same: false })).status, 403);
        assert.equal((await get(`/faces/${object}/like`, { as: reader, form: { value: '1' } })).status, 303);
        const like = writes.find((w) => w.path.endsWith('/section-reactions'));
        assert.deepStrictEqual(like.body, { section_id: 'item', value: 1 });
        const forwarded = new Headers(like.headers).get('authorization');
        assert.ok(forwarded.startsWith('Bearer '));
        assert.equal(JSON.parse(Buffer.from(forwarded.split('.')[1], 'base64url')).subject_id, reader.subject, 'the caller session is forwarded');
        assert.equal((await get(`/faces/${object}/follow`, { as: reader, form: {} })).status, 303);
        assert.ok(writes.some((w) => w.method === 'PUT' && w.path === `/api/v1/me/follows/channel/${owner.subject}`));
        assert.ok(refs.length && refs.every((r) => JSON.stringify(r) === JSON.stringify(ref)), 'every read and write resolves the original feed thread');
        assert.equal(Number((await t.ctx.s.db.one('SELECT count(*) AS n FROM pics_images')).n), 0, 'viewing on Pics creates no second upload or object');
        await require('./helpers/profile-faces-chrome')({ t, object, owner, reader, fetchImpl });
        withdrawDuringRead = true;
        r = await get(`/faces/${object}`, { as: reader });
        assert.equal(r.status, 404, 'a withdrawal while comments load prevents the stale picture being rendered');
        assert.ok(!r.text.includes(`src="${picture.url}"`));
        live = false; const before = writes.length;
        assert.equal((await get(`/faces/${object}`)).status, 404);
        assert.equal((await get(`/faces/${object}/like`, { as: reader, form: { value: '1' } })).status, 404);
        assert.equal(writes.length, before, 'withdrawn pictures cannot mutate the old thread through Pics');
        assert.ok(!(await get('/new-faces')).text.includes('Bula_Mukhi'));
        offline = true;
        assert.ok((await get('/new-faces')).text.includes('could not be loaded'), 'an outage is not an empty gallery');
        assert.ok((await get(`/faces/${object}`)).status >= 500, 'an unavailable authority is not claimed to be absent');
        offline = false; live = true;
        // reader-withdraw: a reader's withdraw goes to Network with the reader's own token, and its refusal is not shown as success.
        const asked = writes.length;
        r = await get(`/faces/${object}/withdraw`, { as: reader, form: {} });
        assert.equal(r.status, 404, 'reader-withdraw: Network refuses a reader and Pics passes the refusal on');
        assert.equal(live, true, 'reader-withdraw: the picture stays public');
        const sent = writes.slice(asked).find((w) => w.method === 'DELETE');
        assert.equal(JSON.parse(Buffer.from(new Headers(sent.headers).get('authorization').split('.')[1], 'base64url')).subject_id, reader.subject, 'reader-withdraw: the reader\'s token, never a service token');
        assert.equal((await get(`/faces/${object}/withdraw`, { as: owner, form: {} })).status, 303);
        assert.equal(live, false);
        assert.ok(writes.some((w) => w.method === 'DELETE' && w.path === `/api/v1/profile-pictures/${object}`));
        // Synthetic public Pics rows only (no bytes, no account data): one by the selected author, tagged #fixture.
        const other = t.network.addUser('Someone_Else');
        const publicPic = async (id, slug, who, tagList) => {
            await t.ctx.s.db.exec(`INSERT INTO pics_images (id, slug, owner, title, object_id, mime_type, ext, width, height, bytes, sha256, source_sha256, dhash, created_at, updated_at, listed, state, audience, tags, published_at, author_name)
                VALUES ($1, $2, $3, $2, $4, 'image/png', 'png', 4, 4, 1, $1, $1, '0123456789abcdef', $5, $5, true, 'active', 'public', $6, $7::timestamptz, $2)`,
            [id, slug, `user:${who.subject}`, `med_${id.slice(4)}`, '2026-12-26T06:00:00.000Z', JSON.stringify(tagList), '2026-12-26T06:00:00.000Z']);
            await t.ctx.s.db.exec(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('mediahub', 'picture', $1, $2, 'public')`,
                [id, JSON.stringify({ kind: 'user', subject: who.subject })]);
        };
        const tagLinks = (text) => [...text.matchAll(/class="ovp-tag" href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
        // author-tag-scope: a tag on a selected author's gallery stays with that author; the home gallery's stays global.
        await publicPic('pic_01J0000000000000000000FACE', 'FaceTag1', owner, ['fixture']);
        live = true;
        r = await get(`/faces/${object}`, { as: reader });
        assert.ok(r.text.includes('More by Bula_Mukhi') && r.text.includes('href="/i/FaceTag1"'), 'face-page: their public pictures below');
        live = false;
        r = await get(`/new-faces?by=${owner.subject}`);
        assert.ok(r.text.includes('FaceTag1'), 'the selected author\'s public picture is listed');
        assert.deepStrictEqual(tagLinks(r.text), [`/new-faces?by=${owner.subject}&tag=fixture`], 'author-tag-scope: the tag link keeps /new-faces and the selected author');
        const tagged = await get(tagLinks(r.text)[0]);
        assert.ok(tagged.text.includes('FaceTag1') && tagged.text.includes('Tagged <b>#fixture</b>'), 'author-tag-scope: following it filters the same author by the tag');
        assert.ok(tagged.text.includes(`href="/new-faces?by=${owner.subject}&amp;sort=new&amp;q="`), 'author-tag-scope: Clear keeps the author');
        assert.deepStrictEqual(tagLinks((await get('/')).text), ['/?tag=fixture'], 'author-tag-scope: the home gallery\'s tag link stays global');
        assert.deepStrictEqual(tagLinks((await get('/?sort=new')).text), ['/?sort=new&tag=fixture'], 'author-tag-scope: the global control keeps only the order');
        // author-sort: an author's gallery opens on New, and a chosen Popular survives a tag, a search and clearing the search.
        const current = (text) => (text.match(/aria-current="page">(\w+)</) || [])[1];
        const searchOf = (text) => { const form = text.match(/<form class="ovp-gallery-search" action="([^"]+)"[\s\S]*?<\/form>/);
            const params = new URLSearchParams([...form[0].matchAll(/<input[^>]*name="(\w+)"[^>]*value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
            return (q) => { params.set('q', q); return `${new URL(form[1], 'https://openvibe.pics').pathname}?${params}`; }; };
        assert.equal(current(r.text), 'New', 'author-sort: no order in the address means New');
        r = await get(`/new-faces?by=${owner.subject}&sort=popular`);
        assert.equal(current(r.text), 'Popular');
        assert.deepStrictEqual(tagLinks(r.text), [`/new-faces?by=${owner.subject}&sort=popular&tag=fixture`], 'author-sort: the tag link names Popular');
        r = await get(tagLinks(r.text)[0]);
        assert.ok(r.text.includes('FaceTag1') && r.text.includes('Tagged <b>#fixture</b>'));
        assert.equal(current(r.text), 'Popular', 'author-sort: Popular survives the tag');
        r = await get(searchOf(r.text)('FaceTag1'));
        assert.ok(r.text.includes('FaceTag1') && r.text.includes('Tagged <b>#fixture</b>'), 'author-sort: the search keeps the author and the tag');
        assert.equal(current(r.text), 'Popular', 'author-sort: Popular survives the search');
        r = await get(searchOf(r.text)('nothing-like-this'));
        assert.equal(current(r.text), 'Popular');
        const emptySearch = r.text.slice(r.text.indexOf('ovp-gallery-empty'), r.text.indexOf('data-gallery-status'));
        const clear = emptySearch.includes('Clear the search') && emptySearch.match(/href="([^"]+)"/);
        assert.ok(clear, 'author-sort: the empty search offers Clear the search');
        const clearUrl = new URL(clear[1].replace(/&amp;/g, '&'), 'https://openvibe.pics');
        assert.equal(clearUrl.pathname + clearUrl.search, `/new-faces?by=${owner.subject}&sort=popular`, 'author-sort: Clear the search keeps the author and Popular');
        const cleared = await get(clearUrl.pathname + clearUrl.search);
        assert.ok(cleared.text.includes('FaceTag1'), 'author-sort: clearing stays with the author');
        assert.equal(current(cleared.text), 'Popular', 'author-sort: Popular survives clearing the search');
        r = await get(searchOf((await get(`/new-faces?by=${owner.subject}`)).text)('FaceTag1'));
        assert.equal(current(r.text), 'New', 'author-sort: a search from the default stays New');
        // author-empty: a selected author with no public Pics while the site has others is not an empty site.
        await publicPic('pic_01J0000000000000000000FAC2', 'OtherPic', other, ['fixture']);
        r = await get(`/new-faces?by=${reader.subject}`);
        assert.equal(r.status, 200);
        assert.ok(!r.text.includes('FaceTag1') && !r.text.includes('OtherPic'), 'author-empty: no other author\'s picture leaks in');
        assert.ok(r.text.includes('No public pictures by them yet'), 'author-empty: the empty state names the selected author');
        assert.ok(!r.text.includes('The gallery is waiting for its first picture'), 'author-empty: not the global empty state');
        const emptyBlock = r.text.slice(r.text.indexOf('ovp-gallery-empty'), r.text.indexOf('data-gallery-status'));
        assert.ok(emptyBlock.length > 0 && !emptyBlock.includes('/mine') && !emptyBlock.includes('Your pictures'), 'author-empty: no call to the visitor\'s own pictures');
        // browse-recheck: a gallery picture unpublished after the gallery read must not render once from that stale snapshot; its thumbnail would refuse at serve time, but its title and slug must not show either.
        live = true;
        afterBrowse = unlist;
        r = await get(`/faces/${object}`, { as: reader });
        assert.equal(r.status, 200, r.text.slice(-1000));
        assert.ok(r.text.includes(`src="${picture.url}"`), 'browse-recheck: an unchanged face still renders');
        assert.ok(!r.text.includes('/i/FaceTag1') && !r.text.includes('aria-labelledby="more-by"'), 'browse-recheck: More by them drops a picture unpublished during the read');
        await relist();
        assert.ok((await get(`/faces/${object}`, { as: reader })).text.includes('href="/i/FaceTag1"'), 'browse-recheck: a still-public picture renders again on the face page');
        afterBrowse = unlist;
        r = await get(`/new-faces?by=${owner.subject}`);
        assert.equal(r.status, 200, r.text.slice(-1000));
        assert.ok(!r.text.includes('/i/FaceTag1'), 'browse-recheck: More public pictures by them drops a picture unpublished during the read');
        await relist();
        assert.ok((await get(`/new-faces?by=${owner.subject}`)).text.includes('href="/i/FaceTag1"'), 'browse-recheck: the author gallery renders it again once public');
        // withdraw-during-gallery-refs: the face withdrawn while the gallery rows are proved public is 404 with no face
        // markup, because Network is asked last; on /new-faces?by= its card is gone and the gallery card stays.
        duringRefs = async () => { live = false; };
        r = await get(`/faces/${object}`, { as: reader });
        assert.equal(live, false, 'withdraw-during-gallery-refs: the withdrawal ran inside the gallery check');
        assert.equal(r.status, 404, 'withdraw-during-gallery-refs: a face withdrawn during the gallery check is not found');
        assert.ok(!r.text.includes(picture.url) && !r.text.includes('Bula_Mukhi') && !r.text.includes('FaceTag1') && !r.text.includes('ovp-face-page'),
            'withdraw-during-gallery-refs: no image URL, name, gallery card or face markup of the withdrawn face');
        live = true;
        duringRefs = async () => { live = false; };
        r = await get(`/new-faces?by=${owner.subject}`);
        assert.equal(live, false, 'withdraw-during-gallery-refs: the withdrawal ran inside the /new-faces gallery check');
        assert.equal(r.status, 200);
        assert.ok(!r.text.includes(`href="/faces/${object}"`) && !r.text.includes(picture.url), 'withdraw-during-gallery-refs: /new-faces shows no card for the withdrawn face');
        assert.ok(r.text.includes('href="/i/FaceTag1"'), 'withdraw-during-gallery-refs: the still-public gallery card stays');
        live = true;
        // held-during-face-lookup: a gallery picture unpublished during the last face lookup waits for the page (its rows
        // are held), so it was public when the face was confirmed; once the unpublish lands, the next page has no card.
        let unpublished = null;
        faceLookups = 0;
        duringFaceLookup = { at: 2, run: () => { unpublished = elsewhere(() => unlist(t.ctx.s)); } };
        r = await get(`/faces/${object}`, { as: reader });
        assert.ok(unpublished, 'held-during-face-lookup: the unpublish started during the last face lookup');
        assert.equal(r.status, 200, 'held-during-face-lookup: an unchanged face is 200');
        assert.ok(r.text.includes('href="/i/FaceTag1"'), 'held-during-face-lookup: the picture public through the last lookup keeps its card');
        await unpublished;
        r = await get(`/faces/${object}`, { as: reader });
        assert.equal(r.status, 200);
        assert.ok(!r.text.includes('FaceTag1') && !r.text.includes('aria-labelledby="more-by"'), 'held-during-face-lookup: after the unpublish lands, no card');
        await relist();
        r = await get(`/new-faces?by=${reader.subject}&tag=fixture`);
        assert.ok(r.text.includes('No public pictures match yet') && r.text.includes(`href="/new-faces?by=${reader.subject}"`), 'author-empty: clearing a search stays with the author');
        process.stdout.write('Pics uses one Media image, the original Community thread and Media view reference; follows, withdrawal and failure states pass\n');
    } finally { gallery.browse = realBrowse; gallery.publicViewRefs = realRefs; await new Promise((r) => front.close(r)); await t.close(); }
})().catch((e) => { process.stderr.write(e.stack + '\n'); process.exit(1); });
