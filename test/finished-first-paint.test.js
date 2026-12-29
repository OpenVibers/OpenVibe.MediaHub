'use strict';
// A response must already contain the finished shared bar and its icons before any script runs.
const assert = require('node:assert/strict');
const http = require('node:http');
const { boot, check, done } = require('./helpers/boot');
const { finishedNav } = require('./helpers/finished-first-paint-marker');

function videoPage(base, path, cookie, extra = {}, host = 'openvibe.video') {
    const url = new URL(base + path);
    return new Promise((resolve, reject) => {
        http.get({ hostname: url.hostname, port: url.port, path: url.pathname + url.search,
            headers: { Host: host, ...(cookie ? { Cookie: cookie } : {}), ...extra } }, res => {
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

/** Set-Cookie lines as name → { value, path } (a cleared cookie has an empty value). */
function setCookies(res) {
    const out = {};
    for (const line of [].concat(res.headers['set-cookie'] || [])) {
        const [pair, ...attrs] = line.split(';');
        const at = pair.indexOf('=');
        const p = attrs.map(a => a.trim()).find(a => /^path=/i.test(a));
        out[pair.slice(0, at).trim()] = { value: pair.slice(at + 1), path: p ? p.slice(5) : '/' };
    }
    return out;
}

/**
 * A real sign-in on `host`: /auth/login, Network's code, /auth/callback. Returns the Cookie header a browser then sends
 * to that host's pages (the non-empty cookies the callback wrote with Path=/) and the callback's Set-Cookie.
 */
async function signInThroughCallback(t, user, host) {
    const login = await videoPage(t.base, '/auth/login?next=/', null, {}, host);
    assert.equal(login.status, 302, `${host}: login redirects to Network`);
    const loc = new URL(login.headers.location);
    const flow = Object.entries(setCookies(login)).map(([k, c]) => `${k}=${c.value}`).join('; ');
    const code = t.network.issueCode(user, loc.searchParams.get('code_challenge'));
    const cb = await videoPage(t.base, `/auth/callback?code=${code}&state=${loc.searchParams.get('state')}`, flow, {}, host);
    assert.equal(cb.status, 302, `${host}: callback finishes (${cb.text.slice(0, 200)})`);
    const set = setCookies(cb);
    const page = Object.entries(set).filter(([, c]) => c.value && c.path === '/').map(([k, c]) => `${k}=${c.value}`).join('; ');
    return { set, cookie: page };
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
    // The production session: /auth/callback writes ov_token and clears media-hub_at, so a browser's next page brings
    // ov_token alone. That page is private, no-store and paints the member bar (avatar, token, profile colour) at once.
    const colored = t.network.addUser('firstpaint-color', { profile_color: '#aa3366' });
    await check('a callback-issued ov_token session paints the member bar on a private, no-store page', async () => {
        const { set, cookie } = await signInThroughCallback(t, colored, 'openvibe.video');
        assert.ok(set.ov_token && set.ov_token.value, 'the callback writes ov_token');
        assert.equal(set['media-hub_at'] && set['media-hub_at'].value, '', 'the callback clears the legacy access cookie');
        assert.doesNotMatch(cookie, /media-hub_/, 'the browser keeps no legacy cookie');
        const token = set.ov_token.value;
        for (const path of ['/', '/search', '/', '/search']) {
            const r = await videoPage(t.base, path, cookie);
            assert.equal(r.status, 200, path);
            assert.equal(r.headers['cache-control'], 'private, no-store', `${path}: the ov_token page is never stored`);
            const nav = finishedNav(r.text);
            assert.ok(nav, `${path}: finished bar`);
            assert.match(nav[1], /class="openvibe-navbar-avatar"/, `${path}: the member avatar is printed`);
            assert.doesNotMatch(nav[1], /id="openvibe-login-btn"/, `${path}: no Sign in on the first paint`);
            const init = navbarInit(r.text);
            assert.equal(init.user && init.user.subject_id, colored.subject, `${path}: preset user`);
            assert.equal(init.token, token, `${path}: the preset carries the ov_token session`);
            assert.equal(init.user.profile_color, '#aa3366', `${path}: the initials keep the member's own colour`);
            assert.match(r.text, /Signed in as <strong[^>]*>firstpaint-color<\/strong>/, `${path}: the no-JavaScript bar names them`);
        }
        // Pics' pages make the same cache decision from the same cookie list: "Your pictures" is that person's own list.
        const pics = await signInThroughCallback(t, colored, 'openvibe.pics');
        const p = await videoPage(t.base, '/mine', pics.cookie, {}, 'openvibe.pics');
        assert.equal(p.status, 200, `pics /mine (${p.headers.location || ''})`);
        assert.equal(p.headers['cache-control'], 'private, no-store', 'a Pics page for an ov_token session is never stored');
        // Signed out, the same pages stay public (revalidated) with the guest bar.
        const guest = await videoPage(t.base, '/');
        assert.equal(guest.headers['cache-control'], 'public, max-age=0, must-revalidate');
        assert.equal(navbarInit(guest.text).user, null);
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
        // Nor their name: the no-JavaScript account bar of a public page offers Sign in.
        assert.doesNotMatch(r.text, /Signed in as/, 'no display name in a cacheable page');
        assert.match(r.text, /href="\/auth\/login\?next=%2Fsearch"[^>]*>Sign in with OpenVibe</, 'the public page offers Sign in');
    });
    await t.close();
    done();
})().catch(error => { console.error(error); process.exitCode = 1; });
