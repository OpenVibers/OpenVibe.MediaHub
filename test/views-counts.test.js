'use strict';
/**
 * MediaHub's pictures and files take their view numbers from Media's one store (12-17, M12), under the
 * object ref the Network feed records them by (media:object:<object_id>): the public number replaces the
 * local one where Media answers, the owner's own items get the real side (never anyone else's), and a
 * Media that does not answer leaves every count as it was.
 *
 *   node test/views-counts.test.js
 */
const assert = require('assert');
const { createMediaViews } = require('../server/views/media-views');

(async () => {
    const calls = { token: [], counts: [] };
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(String(url));
        if (u.pathname === '/oauth/token') {
            calls.token.push(String(opts.body || ''));
            return { ok: true, status: 200, json: async () => ({ access_token: 'svc_media_token', token_type: 'Bearer', expires_in: 3600 }) };
        }
        if (u.hostname === 'media.test' && u.pathname === '/api/v1/views/counts') {
            calls.counts.push({ refs: JSON.parse(u.searchParams.get('refs') || '[]'), real: u.searchParams.get('real') === '1', auth: String((opts.headers || {}).Authorization || '') });
            const refs = JSON.parse(u.searchParams.get('refs'));
            const counts = {};
            for (const r of refs) {
                if (r.id === 'obj1') counts['media:object:obj1'] = u.searchParams.get('real') === '1'
                    ? { views: 42, real: { watched: 9, people: 4 } } : { views: 42 };
                if (r.id === 'obj2') counts['media:object:obj2'] = { views: 3 };
            }
            return { ok: true, status: 200, json: async () => ({ counts }) };
        }
        throw new Error(url);
    };
    const config = { media: { url: 'https://media.test' }, networkInternalUrl: 'https://network.test', oauth: { clientId: 'media-hub', clientSecret: 'shh' } };
    const mediaViews = createMediaViews({ config, fetchImpl });
    const owner = 'usr_01M9PEV4SRA6K394AM27781Q4X';
    const pic = { object_id: 'obj1', owner: `user:${owner}`, views: 7 };
    const other = { object_id: 'obj2', owner: 'user:usr_01M9PEV4SRA6K394AM27781Q4Y', views: 5 };
    const noRef = { owner, views: 2 };

    assert.deepStrictEqual(mediaViews.itemRef(pic), { service: 'media', kind: 'object', id: 'obj1' });
    assert.strictEqual(mediaViews.itemRef(noRef), null);
    assert.strictEqual(mediaViews.ownerSubjectOf(pic), owner);
    assert.strictEqual(mediaViews.ownerSubjectOf({ owner }), owner, 'a bare subject reads the same as the requester form');

    await mediaViews.decorate([pic, other, noRef], owner);
    assert.strictEqual(pic.views, 42, 'the public number replaces the local one where Media answers');
    assert.strictEqual(other.views, 3);
    assert.strictEqual(noRef.views, 2, 'no object ref, no Media call for that row');
    assert.deepStrictEqual(pic.views_real, { watched: 9, people: 4 }, "the owner's own item carries the real side");
    assert.strictEqual(other.views_real, undefined, 'another person item never carries real numbers');
    const realCalls = calls.counts.filter((c) => c.real);
    assert.strictEqual(realCalls.length, 1, 'one real call, for the owner row only');
    assert.deepStrictEqual(realCalls[0].refs, [{ service: 'media', kind: 'object', id: 'obj1' }]);
    assert.strictEqual(realCalls[0].auth, 'Bearer ' + 'svc_media_token', 'with Community Media service token');
    assert.ok(calls.counts.filter((c) => !c.real).every((c) => !c.auth), 'public reads carry no token');

    const stranger = { object_id: 'obj1', owner: `user:${owner}`, views: 7 };
    await mediaViews.decorate([stranger], 'usr_01M9PEV4SRA6K394AM27781Q4Y');
    assert.strictEqual(stranger.views_real, undefined, 'signed in as someone else: no real side');

    const noAuth = createMediaViews({ config: { ...config, oauth: { clientId: 'media-hub' } }, fetchImpl });
    const before = calls.counts.length;
    const unconfigured = { object_id: 'obj1', owner: `user:${owner}`, views: 7 };
    await noAuth.decorate([unconfigured], owner);
    assert.strictEqual(unconfigured.views, 42, 'public reads need no credentials');
    assert.strictEqual(unconfigured.views_real, undefined, 'but the real side needs the service token');
    assert.ok(calls.counts.slice(before).every((c) => !c.real), 'no real call is made without credentials');

    // The wiring: recordings and the sheet hooks on every surface.
    const fs = require('fs');
    const path = require('path');
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.ok(read('public/js/pics.js').includes('OpenVibeViews') && read('public/js/pics.js').includes('countEl'), 'pics.js records the open and opens the sheet');
    assert.ok(read('public/js/upload.js').includes('data-ov-view-count'), 'the drive script records file opens and opens the sheet');
    assert.ok(read('public/js/video.js').includes('countEl'), 'the video script opens the creator sheet');
    assert.ok(read('server/pics/pages.js').includes('data-ov-view-count'), 'the picture page carries the owner count element');
    assert.ok(read('server/pics/gallery.js').includes('data-ov-view="media:object:'), 'gallery cards record impressions');
    assert.ok(read('server/drive/ui.js').includes('data-ov-view="media:object:'), 'drive file cards record impressions');
    assert.ok(read('server/http/pages.js').includes('data-ov-view-count'), 'the file page carries the owner count element');
    assert.ok(read('server/video/pages.js').includes('data-ov-view-count'), 'watch facts carry the owner count element');

    // Exercise both exact browser entry points, including the order of Pics' deferred assets.
    const vm = require('node:vm');
    const mount = (asset, cssClass, deferredTracker, ref) => {
        const opens = [];
        const events = new Map();
        const tracker = { open: (ref) => opens.push(JSON.stringify(ref)) };
        const node = { getAttribute: () => ref, querySelector: () => null };
        const document = {
            readyState: 'interactive',
            addEventListener: (name, fn) => events.set(name, fn),
            querySelectorAll: () => [],
            querySelector: (selector) => ref && selector.split(/, */).includes(`.${cssClass}[data-ov-page-open]`) ? node : null,
        };
        const window = deferredTracker ? {} : { OpenVibeViews: tracker };
        vm.runInNewContext(read('public/js/' + asset), { document, window, navigator: {} });
        if (deferredTracker) {
            assert.deepEqual(opens, [], 'the page script starts before the tracker');
            window.OpenVibeViews = tracker;
            events.get('DOMContentLoaded')?.();
        }
        return opens.map(JSON.parse);
    };
    const ref = { service: 'media', kind: 'object', id: 'object-1' };
    assert.deepEqual(mount('pics.js', 'ovp-picture', true, 'media:object:object-1'), [ref]);
    assert.deepEqual(mount('upload.js', 'fv-visitor', false, 'media:object:object-1'), [ref]);
    assert.deepEqual(mount('upload.js', 'fv-visitor', false, null), [], 'private/link-only visitor markup never opens a view');

    console.log('views-counts: ok');
})().catch((e) => { console.error(e); process.exit(1); });
