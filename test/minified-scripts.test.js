'use strict';
// Our own browser scripts (public/js) are served minified on every host, as /shared is (server/http/scripts.js):
// smaller than the file, still a script that parses, the same cache rule (?v=<its hash> → immutable), and a script
// that is not there is still a 404.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { boot, check, done } = require('./helpers/boot');
const { assetVersion } = require('../server/video/layout');

function get(base, p, host) {
    const u = new URL(base + p);
    return new Promise((resolve, reject) => {
        http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { host } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject);
    });
}

(async () => {
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video' } });
    try {
        for (const host of ['openvibe.video', 'openvibe.download']) {
            for (const name of ['video-timeline.js', 'video-prefs.js', 'video.js']) {
                await check(`${host}: /js/${name} is minified and still parses`, async () => {
                    const raw = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name));
                    const r = await get(t.base, `/js/${name}?v=${assetVersion(`js/${name}`)}`, host);
                    assert.equal(r.status, 200);
                    assert.match(r.headers['content-type'], /^application\/javascript/);
                    assert.ok(r.body.length < raw.length * 0.8, `${r.body.length} bytes served for a ${raw.length}-byte file`);
                    assert.doesNotThrow(() => new vm.Script(r.body.toString('utf8'), { filename: name }));
                    assert.match(r.headers['cache-control'], /immutable/, 'its own hash keeps the year-long cache');
                });
            }
            await check(`${host}: a stale ?v= is not immutable, and a missing script is a 404`, async () => {
                const stale = await get(t.base, '/js/video-timeline.js?v=0000000000', host);
                assert.equal(stale.status, 200);
                assert.doesNotMatch(stale.headers['cache-control'], /immutable/);
                assert.equal((await get(t.base, '/js/no-such-script.js', host)).status, 404);
            });
        }
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
