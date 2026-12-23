'use strict';
// The drive on Shared's transfer engine (12-12; the owner: "make our systems across .pics .download .video and all other
// file inputs … use a modular shared system"): the drive pages ask for ov-transfer.js (only when the pinned Shared has
// it), and upload.js sends through OVTransfer.parts: three parts at once, retried, resumed from the parts the drive says
// are missing; without the engine, one part after another as before.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// The layout: a Shared file the pin does not have is left out, never a thrown page.
const { renderPage } = require('../server/render/layout');
const page = (o) => { const p = renderPage({ title: 't', body: '', config: { baseUrl: 'https://openvibe.download' }, ...o }); return typeof p === 'string' ? p : JSON.stringify(p); };
assert.doesNotThrow(() => page({ sharedScripts: ['no-such-file.js'], scripts: ['js/upload.js'] }));
assert.ok(!page({ sharedScripts: ['no-such-file.js'] }).includes('no-such-file.js'), 'an unknown Shared file is left out');
assert.match(page({ sharedScripts: ['ov-upload.js'], scripts: ['js/upload.js'] }), /\/shared\/ov-upload\.js\?v=[^"]+"[^>]*defer><\/script>[\s\S]*js\/upload\.js/, 'a known one comes, before the page script');

// A page may ask for more than one Shared script; the engine still runs before the page script.
assert.match(page({ sharedScripts: ['ov-transfer.js', 'ov-views.js'], scripts: ['js/upload.js'] }),
    /\/shared\/ov-transfer\.js\?v=[^"]+"[^>]*defer><\/script>[\s\S]*\/shared\/ov-views\.js\?v=[^"]+"[^>]*defer><\/script>[\s\S]*\/js\/upload\.js\?v=[^"]+"[^>]*defer>/);

// upload.js: the engine when it is there, the old chain otherwise; the engine's contract met.
const js = read('public/js/upload.js');
assert.match(js, /if \(window\.OVTransfer && window\.OVTransfer\.parts\) return sendWithTransfer\(/);
const a = js.indexOf('function uploadStatus(');
const b = js.indexOf('/** Upload one file into a folder', a);
const calls = [];
const ctx = {
    window: {
        OVTransfer: {
            parts: (o) => o,
            send: (files, opts) => { calls.push({ files, opts }); return { done: Promise.resolve('done') }; },
        },
    },
    request: (url, o) => { calls.push({ url, o }); return Promise.resolve({ upload: { id: 'u1' }, file: { id: 'f1' } }); },
    // The resume check (uploadStatus) reads the status code itself: 404 is "start again", any other failure stops.
    fetch: (url) => { calls.push({ url }); return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ upload: { id: 'u1', status: 'open', missing: [2] } }) }); },
    JSON, encodeURIComponent, Math, Promise,
};
vm.createContext(ctx);
vm.runInContext(js.slice(a, b), ctx);
(async () => {
    const seen = [];
    const out = await ctx.sendWithTransfer({ name: 'a.bin', size: 30, type: '' }, 'fld_1', null, 'public', (s, t) => seen.push([s, t]));
    assert.strictEqual(out, 'done');
    const { opts } = calls[0];
    assert.strictEqual(opts.concurrency, 3);
    assert.strictEqual(opts.resumeKey, 'drive:fld_1:a.bin');
    const ad = opts.adapter;
    assert.strictEqual(ad.part('u1', 2), '/api/v1/uploads/u1/parts/2');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(await ad.start())), { id: 'u1' }, 'start answers the upload');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(await ad.status('u1'))), { id: 'u1', status: 'open', missing: [2] }, 'status answers what is missing');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(await ad.finish('u1'))), { id: 'f1' }, 'finish answers the stored file');
    opts.onProgress({ phase: 'sending', done: 5, total: 10 });
    assert.deepStrictEqual(seen[0], [25, 30], 'a resumed file counts what was already there');
    console.log('drive-transfer: the drive sends through Shared\'s transfer engine when it is there');
})().catch((e) => { console.error(e); process.exit(1); });
