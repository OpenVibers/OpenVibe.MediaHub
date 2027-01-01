'use strict';
// Exercise the two JSON render handlers using only already-selected fictional public rows and a supplied
// training answer. No store, media bytes, real identity, service, or network operation.
const assert = require('node:assert/strict');
const { createPicsApi } = require('../server/pics/api');
const store = require('../server/pics/store');
const gallery = require('../server/pics/gallery');
const row = (id, owner) => ({ id, owner, state: 'active', audience: 'public', listed: true, title: id });
const yes = row('one', 'fixture-yes');
const no = row('two', 'fixture-no');
const unknown = row('three', 'fixture-unknown');
const anon = row('four', 'fixture-anon');
const rows = [yes, no, unknown, anon];
const original = { imageById: store.imageById, browse: gallery.browse, counts: gallery.counts };
let selected = rows, enabled = true, failed = false, decisions = new Set([yes.owner, anon.owner]);
const asked = [];
const ctx = {
    config: { pics: { maxImageBytes: 1024, anonymousMaxImageBytes: 1024 } }, s: {},
    principal: { middleware: (_q, _r, next) => next() },
    limits: { budget: () => (_q, _r, next) => next() },
    pics: { toWire: r => ({ id:r.id, title:r.title }), canSee: () => true, isOwner: () => false },
    sharing: { canView: async () => true },
    picsAiTraining: {
        get enabled() { return enabled; },
        trainable: async owners => { asked.push([...owners]); if (failed) throw Error('fixture read unavailable'); return new Set(owners.filter(o => decisions.has(o))); },
    },
    fetchImpl: () => { throw Error('network forbidden'); },
};
store.imageById = async (_s, id) => rows.find(r => r.id === id);
gallery.browse = async () => ({ rows: selected, sort: 'new', next: 'fixture-next' });
gallery.counts = async () => ({ views: 1 });
const router = createPicsApi(ctx);
const get = (route, id, robots) => new Promise((resolve, reject) => {
    const headers = new Map(robots ? [['x-robots-tag', robots]] : []);
    const response = {
        getHeader(name) { return headers.get(name.toLowerCase()); },
        setHeader(name, value) { headers.set(name.toLowerCase(), value); return this; },
        json(body) { resolve({ body, robots: headers.get('x-robots-tag') }); return this; },
    };
    const layer = router.stack.find(x => x.route?.path === route);
    layer.route.stack.at(-1).handle({ params:{id}, query:{}, principal:{kind:'anonymous'}, viewer:{kind:'anonymous'} }, response, reject);
});
(async () => {
    try {
        const single = await get('/pictures/:id', no.id, 'noindex');
        assert.deepEqual(single.robots, ['noindex', 'noai, noimageai']);
        assert.deepEqual(single.body, { id:no.id, title:no.title, views:1 }, 'JSON unchanged');
        assert.equal((await get('/pictures/:id', yes.id)).robots, undefined);
        assert.equal((await get('/pictures/:id', anon.id)).robots, undefined);
        assert.equal((await get('/pictures/:id', unknown.id)).robots, 'noai, noimageai');
        asked.length = 0;
        const mixed = await get('/gallery');
        assert.equal(mixed.robots, 'noai, noimageai');
        assert.deepEqual(mixed.body.pictures.map(p => p.id), rows.map(p => p.id), 'gallery rows are unchanged');
        assert.equal(mixed.body.next, 'fixture-next');
        assert.equal(asked.length, 1, 'one batch for the selected gallery rows');
        selected = [yes, { ...yes, id:'one-more' }, anon];
        asked.length = 0;
        assert.equal((await get('/gallery')).robots, undefined);
        assert.deepEqual(asked, [[yes.owner, anon.owner]], 'one distinct entry per uploader');
        selected = [yes, anon];
        assert.equal((await get('/gallery')).robots, undefined);
        decisions = new Set([anon.owner]); // a later supplied answer changes the marker without changing the rows
        assert.equal((await get('/gallery')).robots, 'noai, noimageai');
        failed = true;
        assert.equal((await get('/gallery')).robots, 'noai, noimageai', 'a failed fresh read is not a yes');
        failed = false;
        selected = [];
        asked.length = 0;
        assert.equal((await get('/gallery')).robots, undefined);
        assert.equal(asked.length, 0);
        enabled = false;
        selected = rows;
        assert.equal((await get('/pictures/:id', no.id)).robots, undefined);
        assert.equal((await get('/gallery')).robots, undefined);
        assert.equal(asked.length, 0, 'disabled means no reader call');
        console.log('pics-json-training-signals: detail, mixed/allowed/changed/empty gallery, disabled, unchanged JSON');
    } finally {
        Object.assign(store, { imageById:original.imageById });
        Object.assign(gallery, { browse:original.browse, counts:original.counts });
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
