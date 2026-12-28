'use strict';
// A response must already contain the finished shared bar and its icons before any script runs.
const assert = require('node:assert/strict');
const http = require('node:http');
const { boot, check, done } = require('./helpers/boot');
const { finishedNav } = require('./helpers/finished-first-paint-marker');

function videoPage(base, path, cookie, extra = {}) {
    const url = new URL(base + path);
    return new Promise((resolve, reject) => {
        http.get({ hostname: url.hostname, port: url.port, path: url.pathname + url.search,
            headers: { Host: 'openvibe.video', ...(cookie ? { Cookie: cookie } : {}), ...extra } }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}

/** The options the page hands OpenVibeNavbar.init (shell.js prints them as JSON with < escaped). */
function navbarInit(html) {
    const m = /OpenVibeNavbar\.init\((\{[\s\S]*?\})\); OVWebRuntime/.exec(html);
    assert.ok(m, 'page starts the navbar');
    return JSON.parse(m[1]);
}

(async () => {
    const t = await boot();
    const person = t.network.addUser('firstpaint');
    await check('served pages have a finished bar and drawn icons before JavaScript', async () => {
        for (const [path, as] of [['/', null], ['/search', null], ['/search', person]]) {
            const r = await videoPage(t.base, path, as ? t.signIn(as) : null);
            assert.equal(r.status, 200, path);
            const nav = finishedNav(r.text);
            assert.ok(nav, `${path}: server bar can hydrate (title ${r.text.match(/<title>(.*?)<\/title>/)?.[1]}; first nav ${r.text.match(/<nav[^>]*>/)?.[0] || 'none'})`);
            assert.match(nav[1], /class="ov-mark[^\"]*"[^>]*><svg/, `${path}: mark is inline`);
            assert.match(nav[1], /id="openvibe-burger"[^>]*>[\s\S]*?<svg/, `${path}: menu icon is inline`);
            assert.match(nav[1], /class="openvibe-navbar-links"[\s\S]*?<svg/, `${path}: link icons are inline`);
            assert.doesNotMatch(r.text, /<i\b(?=[^>]*data-ov-(?:icon|brand)=)[^>]*>\s*<\/i>/, `${path}: no empty page icon`);
            if (as) assert.match(r.text, /class="openvibe-navbar-avatar"/, 'signed-in avatar is present in response');
        }
    });
    // A preset user makes navbar.js skip /auth/me + /auth/navbar-token, so the preset must bring the token itself:
    // without it the presence dot, the Dock and the bell never mount (navbar.js mountPresence/mountDock/mountNotifications).
    await check('a signed-in first paint hands navbar.js the token its dot, Dock and bell need, on a no-store page only', async () => {
        const cookie = t.signIn(person), token = cookie.slice(cookie.indexOf('=') + 1);
        for (const path of ['/', '/search']) {
            const r = await videoPage(t.base, path, cookie);
            assert.equal(r.status, 200, path);
            assert.equal(r.headers['cache-control'], 'private, no-store', `${path}: the page holding the token is never stored`);
            const init = navbarInit(r.text);
            assert.equal(init.user && init.user.subject_id, person.subject, `${path}: preset user`);
            assert.equal(init.token, token, `${path}: the preset carries the session's access token`);
            assert.equal(init.tokenUrl, '/auth/navbar-token', `${path}: renewal still has the token endpoint`);
        }
        const guest = navbarInit((await videoPage(t.base, '/search')).text);
        assert.equal(guest.user, null, 'a guest gets no preset user');
        assert.equal('token' in guest, false, 'a guest gets no token');
    });
    await check('a signed-in response a cache may keep prints neither the token nor the preset user', async () => {
        // A Bearer request carries no session cookie, so the page goes out public (revalidated): navbar.js reads the
        // session itself, as before the first-paint preset.
        const cookie = t.signIn(person), token = cookie.slice(cookie.indexOf('=') + 1);
        const r = await videoPage(t.base, '/search', null, { Authorization: `Bearer ${token}` });
        assert.equal(r.status, 200);
        assert.doesNotMatch(String(r.headers['cache-control']), /no-store/);
        assert.equal(r.text.includes(token), false, 'the token is nowhere in a cacheable page');
        const init = navbarInit(r.text);
        assert.equal(init.user, null);
        assert.equal('token' in init, false);
        assert.equal(init.sessionUrl, '/auth/me');
        assert.doesNotMatch(finishedNav(r.text)[1], /openvibe-navbar-avatar/, 'no member avatar printed into a cacheable page');
    });
    await t.close();
    done();
})().catch(error => { console.error(error); process.exitCode = 1; });
