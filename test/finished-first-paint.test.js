'use strict';
// A response must already contain the finished shared bar and its icons before any script runs.
const assert = require('node:assert/strict');
const http = require('node:http');
const { boot, check, done } = require('./helpers/boot');

function videoPage(base, path, cookie) {
    const url = new URL(base + path);
    return new Promise((resolve, reject) => {
        http.get({ hostname: url.hostname, port: url.port, path: url.pathname + url.search,
            headers: { Host: 'openvibe.video', ...(cookie ? { Cookie: cookie } : {}) } }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}

(async () => {
    const t = await boot();
    const person = t.network.addUser('firstpaint');
    await check('served pages have a finished bar and drawn icons before JavaScript', async () => {
        for (const [path, as] of [['/', null], ['/search', null], ['/search', person]]) {
            const r = await videoPage(t.base, path, as ? t.signIn(as) : null);
            assert.equal(r.status, 200, path);
            const nav = /<nav class="openvibe-navbar[^\"]*"[^>]*data-ov-hydrate="true"[^>]*>([\s\S]*?)<\/nav>/.exec(r.text);
            assert.ok(nav, `${path}: server bar can hydrate (title ${r.text.match(/<title>(.*?)<\/title>/)?.[1]}; first nav ${r.text.match(/<nav[^>]*>/)?.[0] || 'none'})`);
            assert.match(nav[1], /class="ov-mark[^\"]*"[^>]*><svg/, `${path}: mark is inline`);
            assert.match(nav[1], /id="openvibe-burger"[^>]*>[\s\S]*?<svg/, `${path}: menu icon is inline`);
            assert.match(nav[1], /class="openvibe-navbar-links"[\s\S]*?<svg/, `${path}: link icons are inline`);
            assert.doesNotMatch(r.text, /<i\b(?=[^>]*data-ov-(?:icon|brand)=)[^>]*>\s*<\/i>/, `${path}: no empty page icon`);
            if (as) assert.match(r.text, /class="openvibe-navbar-avatar"/, 'signed-in avatar is present in response');
        }
    });
    await t.close();
    done();
})().catch(error => { console.error(error); process.exitCode = 1; });
