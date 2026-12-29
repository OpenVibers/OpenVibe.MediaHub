'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseHTML } = require('linkedom');
const { finishedNav } = require('./helpers/finished-first-paint-marker');
const { OWN_LINKS, publicPage } = require('./helpers/finished-first-paint-fixture');
for (const [url, active] of [['/', ['/']], ['/search', ['/search']], ['/docs', []]]) {
    test(url + ' public first paint uses the actual keyed marker', () => {
        const html = publicPage(url), { document: d } = parseHTML(html);
        const nav = finishedNav(html);
        assert.ok(nav, 'server bar has a keyed hydration marker');
        assert.equal(d.querySelectorAll('#navbar-mount').length, 1);
        const mount = d.querySelector('#navbar-mount'), bar = mount.querySelector('nav[data-ov-hydrate]');
        assert.equal(mount.querySelectorAll('nav[data-ov-hydrate]').length, 1);
        assert.match(nav[1], /class="ov-mark[^"]*"[^>]*><svg/);
        assert.match(nav[1], /id="openvibe-burger"[^>]*>[\s\S]*?<svg/);
        assert.ok(bar.querySelector('.openvibe-navbar-links svg'), 'link icons drawn');
        assert.ok(bar.querySelector('#openvibe-login-btn svg'), 'reserved account control drawn');
        assert.deepEqual([...new Set([...bar.querySelectorAll('a.active')].map(a => a.getAttribute('href')))], active);
        assert.ok(d.querySelector('#fixture-main [data-ov-icon="play"] svg'), 'ordinary page icon drawn');
        const fallback = [...mount.querySelectorAll('noscript nav a')].map(a => a.getAttribute('href'));
        for (const href of OWN_LINKS) assert.equal(fallback.filter(x => x === href).length, href === '/' ? 2 : 1, 'no-JS link ' + href);
    });
}
test('real marker repeats for the same public decision and changes for another route', () => {
    const key = html => parseHTML(html).document.querySelector('nav[data-ov-hydrate]')?.getAttribute('data-ov-hydrate');
    const home = publicPage('/'), search = publicPage('/search'), a = key(home), b = key(search);
    assert.ok(finishedNav(home) && finishedNav(search));
    assert.equal(a, key(publicPage('/')));
    assert.notEqual(a, b);
    for (const attr of ['', ' data-ov-hydrate=""', ' data-ov-hydrate="true"', ' data-ov-hydrate="notkey"', ' data-x-data-ov-hydrate="' + a + '"']) {
        const changed = home.replace(' data-ov-hydrate="' + a + '"', attr);
        assert.equal(finishedNav(changed), null, 'rejects ' + attr);
    }
});
test('marker shape rejects missing, empty, old literal, malformed or unrelated attributes', () => {
    for (const attr of ['', ' data-ov-hydrate=""', ' data-ov-hydrate="true"', ' data-ov-hydrate="notkey"', ' data-ov-hydrate="abc-0"', ' data-x-data-ov-hydrate="abc-1"']) {
        assert.equal(finishedNav('<nav class="openvibe-navbar"' + attr + '>Public fixture</nav>'), null, attr);
    }
    // A valid-shaped value is not proof of runtime reuse.
    assert.ok(finishedNav('<nav class="openvibe-navbar" data-ov-hydrate="abc-1">Public fixture</nav>'));
});
// An inert, made-up token: three base64url parts (the shape layout.js accepts), signed by nobody.
const FIXTURE_TOKEN = 'fixture-header.fixture-payload.fixture-signature';
const navbarInit = html => JSON.parse(/OpenVibeNavbar\.init\((\{[\s\S]*?\})\); OVWebRuntime/.exec(html)[1]);
test('avatar slot is printed with the token navbar.js needs, only for a response that may hold it', () => {
    const viewer = { kind: 'user', subject: 'fixture-subject', username: 'fixture', displayName: 'Fixture', avatarUrl: null, token: FIXTURE_TOKEN };
    const html = publicPage('/search', viewer, { sessionInPage: true }), nav = finishedNav(html);
    assert.ok(nav);
    const { document: d } = parseHTML(html);
    assert.ok(d.querySelector('nav[data-ov-hydrate] .openvibe-navbar-avatar'));
    assert.equal(d.querySelector('nav[data-ov-hydrate] #openvibe-login-btn'), null);
    // A preset user skips navbar.js's session read; the token rides with it or the dot, Dock and bell never mount.
    const init = navbarInit(html);
    assert.equal(init.user.subject_id, 'fixture-subject');
    assert.equal(init.token, FIXTURE_TOKEN);
    assert.ok(parseHTML(publicPage('/search')).document.querySelector('nav[data-ov-hydrate] #openvibe-login-btn'), 'guest control is distinct');
});
test('a cacheable or tokenless signed-in render prints the guest bar and lets navbar.js read the session', () => {
    const viewer = { kind: 'user', subject: 'fixture-subject', username: 'fixture', displayName: 'Fixture', avatarUrl: null, token: FIXTURE_TOKEN };
    for (const [label, who, opts] of [
        ['cacheable response', viewer, {}],
        ['no token', { ...viewer, token: null }, { sessionInPage: true }],
        ['not a JWT', { ...viewer, token: 'a</script><script>x' }, { sessionInPage: true }],
    ]) {
        const html = publicPage('/search', who, opts), init = navbarInit(html);
        assert.equal(init.user, null, label);
        assert.equal('token' in init, false, label);
        assert.equal(init.sessionUrl, '/auth/me', label);
        assert.equal(init.tokenUrl, '/auth/navbar-token', label);
        assert.equal(html.includes(FIXTURE_TOKEN), false, label);
        assert.ok(parseHTML(html).document.querySelector('nav[data-ov-hydrate] #openvibe-login-btn'), label + ': guest bar');
    }
});
test('prior-good public body, canonical and destinations survive either shell', () => {
    const { document: d } = parseHTML(publicPage('/search'));
    assert.equal(d.querySelector('#fixture-main').textContent.trim(), 'Public fixture');
    assert.equal(d.querySelector('link[rel=canonical]').getAttribute('href'), 'https://openvibe.video/search');
    const links = [...d.querySelectorAll('#navbar-mount a')].map(a => a.getAttribute('href'));
    for (const href of OWN_LINKS) assert.ok(links.includes(href), 'preserved ' + href);
});
