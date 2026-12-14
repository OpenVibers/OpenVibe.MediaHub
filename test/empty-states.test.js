'use strict';
/** Owner ask 81: the picture, video and file 404s, empty albums, pictures, playlists and sync keys use the kit. */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video' } });
    const kim = t.network.addUser('media-empty');
    const request = (host, path, { signedIn = false } = {}) => new Promise((resolve, reject) => {
        const target = new URL(t.base);
        const req = http.request({ hostname: target.hostname, port: target.port, path,
            headers: { Host: host, ...(signedIn ? { Cookie: t.signIn(kim) } : {}) } }, (res) => {
            const chunks = [];
            res.on('data', (part) => chunks.push(part));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
    try {
        await check('a picture that does not exist draws the kit empty state', async () => {
            const r = await request('openvibe.pics', '/i/zzzznotapicture');
            assert.strictEqual(r.status, 404);
            assert.ok(r.text.includes('class="ovk-empty"'));
            assert.ok(r.text.includes('No picture here'));
            assert.ok(r.text.includes('Upload a picture'));
            assert.match(r.text, /kit\.css/);
        });
        await check('a video that does not exist draws the shared not-found card', async () => {
            const r = await request('openvibe.video', '/v/zzzznotavideo');
            assert.strictEqual(r.status, 404);
            assert.match(r.text, /<section class="ovk-gone[^"]*"/, 'the shared not-found card (12-13)');
            assert.ok(r.text.includes('No page here'));
            assert.ok(r.text.includes('Open OpenVibe.Video'));
            assert.match(r.text, /kit\.css/);
        });
        await check('an address nothing answers draws the shared not-found card (12-13, the owner: icons, layout)', async () => {
            const r = await request('openvibe.video', '/ov-not-a-page-1213');
            assert.strictEqual(r.status, 404);
            assert.match(r.text, /<section class="ovk-gone[^"]*" aria-labelledby="ovk-gone-h">/, 'kit.gone');
            for (const href of ['/', '/search', '/updates']) assert.match(r.text, new RegExp(`class="ovk-btn[^"]*"[^>]*href="${href.replace(/\//g, '\\/')}"|href="${href.replace(/\//g, '\\/')}"[^>]*class="ovk-btn`), `a way on to ${href}`);
            assert.match(r.text, /kit\.css/);
        });
        await check('a person with no album and no sync key draws the kit empty state', async () => {
            const albums = await request('openvibe.pics', '/albums', { signedIn: true });
            assert.strictEqual(albums.status, 200);
            assert.ok(albums.text.includes('class="ovk-empty"'));
            // UI note #189 (12-08): Create album first; the default for new albums after the list, under its own heading.
            assert.ok(albums.text.indexOf('Sharing for new albums') > albums.text.indexOf('class="ovk-empty"'), 'the default after the list');
            assert.ok(albums.text.includes('<label>Who can open this one <select') && albums.text.includes('<label>New albums start as <select'), 'the two read differently');
            assert.ok(albums.text.includes('No albums yet'));
            // UI note #116 (12-09): the form above is the one way to create an album; the empty state points to it.
            assert.ok(albums.text.includes('Name one above and press Create'));
            assert.ok(!albums.text.includes('Create an album'), 'no second creation button');
            assert.match(albums.text, /kit\.css/);
            // UI note #186 (12-08): an empty video library leads with upload and the empty state; the default for new videos
            // comes after, with no "apply to existing" while there are none.
            const vids = await request('openvibe.video', '/me/videos', { signedIn: true });
            assert.strictEqual(vids.status, 200);
            assert.ok(vids.text.indexOf('Sharing for new videos') > vids.text.indexOf('No videos yet'), 'the default after the empty state');
            assert.ok(vids.text.includes('New videos start as <select') && !vids.text.includes('Apply to all my existing videos'), 'nothing to apply to yet');
            const sync = await request('openvibe.download', '/sync', { signedIn: true });
            assert.strictEqual(sync.status, 200);
            assert.ok(sync.text.includes('class="ovk-empty"'));
            assert.ok(sync.text.includes('No sync keys yet'));
            assert.ok(sync.text.includes('Make a sync key'));
            assert.match(sync.text, /kit\.css/);
        });
        await check('a file that does not exist draws the kit empty state', async () => {
            const r = await request('openvibe.download', '/files/zzzznotafile', { signedIn: true });
            assert.strictEqual(r.status, 404);
            assert.ok(r.text.includes('class="ovk-empty"'));
            assert.ok(r.text.includes('No such file'));
            assert.match(r.text, /kit\.css/);
        });
    } finally { await t.close(); }
    done();
})();
