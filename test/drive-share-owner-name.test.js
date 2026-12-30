'use strict';
/**
 * A drive share page names its owner with Network's display spelling (@Kim for /@kim), but only when it is the same
 * handle in other capitals. Network is asked once per name, not once per view, and a slow Network never holds the
 * page: it answers with the username and the spelling arrives for the next view.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { bytes, upload, share } = require('./helpers/drive');

(async () => {
    // Network's identity.subject.resolve, answered here so each name's display spelling and timing are the test's.
    const answers = new Map(); // lowercased username → { display_name, hold? }
    const asked = [];
    let inFlight = 0;
    let t;
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(String(url));
        if (u.pathname !== '/internal/identity/resolve') return fetch(url, init);
        const name = String(u.searchParams.get('username')).toLowerCase();
        asked.push(name);
        const a = answers.get(name);
        inFlight++;
        try {
            if (a && a.hold) {
                await new Promise((resolve, reject) => {
                    a.hold.then(resolve);
                    if (init.signal) init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
                });
            }
        } finally { inFlight--; }
        return new Response(JSON.stringify({ subject: { type: 'user', id: a.subject }, username: name, display_name: a.display_name }),
            { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    t = await boot({ fetchImpl });
    const sharePage = async (user, displayName, extra = {}) => {
        const u = t.network.addUser(user);
        answers.set(user.toLowerCase(), { subject: u.subject, display_name: displayName, ...extra });
        const file = (await upload(t, u, bytes(64, user), { name: `${user}.txt`, contentType: 'text/plain' })).json().file;
        const made = await share(t, u, { file_id: file.id, public: true, hours: 24 });
        assert.strictEqual(made.status, 201, made.text);
        return `/s/${made.json().share.slug}`;
    };
    const ownerOf = (text) => (text.match(/Shared publicly by <span[^>]*>(@[^<]*)<\/span>/) || [])[1];
    try {
        await check('the owner shows in display spelling, and Network is asked once for many views', async () => {
            const p = await sharePage('kim', 'Kim');
            const first = await t.get(p);
            assert.strictEqual(first.status, 200, first.text.slice(0, 200));
            assert.strictEqual(ownerOf(first.text), '@Kim');
            assert.match(first.text, /<title>[^<]*shared by Kim/);
            assert.ok(first.text.includes('data-ov-user="kim"'), 'the mark keeps the lowercase handle');
            for (let i = 0; i < 3; i++) assert.strictEqual(ownerOf((await t.get(p)).text), '@Kim');
            assert.strictEqual(asked.filter((n) => n === 'kim').length, 1, 'one Network lookup for four views');
        });

        await check('a display name that is not the handle never follows the @', async () => {
            const p = await sharePage('alice', 'Bob');
            const page = await t.get(p);
            assert.strictEqual(page.status, 200);
            assert.strictEqual(ownerOf(page.text), '@alice', '"@Bob" must not stand for alice');
            assert.ok(!page.text.includes('Bob'), 'the other name shows nowhere');
        });

        await check('a slow Network does not hold the page; its answer serves the next view', async () => {
            let release;
            const hold = new Promise((r) => { release = r; });
            const p = await sharePage('slowpoke', 'SlowPoke', { hold });
            const page = await t.get(p);
            assert.strictEqual(page.status, 200);
            assert.strictEqual(ownerOf(page.text), '@slowpoke', 'the username while Network has not answered');
            assert.strictEqual(inFlight, 1, 'the page answered while the Network request was still open');
            release();
            // Joins the same open request (no second ask) and resolves once its answer is cached.
            await t.ctx.identity.cachedLookup('slowpoke', { waitMs: 60_000 });
            assert.strictEqual(ownerOf((await t.get(p)).text), '@SlowPoke');
            assert.strictEqual(asked.filter((n) => n === 'slowpoke').length, 1, 'one Network lookup');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
