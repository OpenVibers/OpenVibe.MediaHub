'use strict';
/**
 * Views on everything (the owner, 12-25): in My files, a file shared with Everyone says how many times it was seen,
 * beside its time. The card carries the ref Media counts it under (media:object:<object_id>, the same one its page and
 * the Network feed use) and openvibe-shared's count place, with Media's number written on it by the server. A private
 * or link-only file carries neither; a Media that cannot answer leaves the place empty (never a 0); a share taken back
 * while Media answered leaves the card with neither.
 *
 *   node test/drive-view-counts.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { bytes, upload } = require('./helpers/drive');

/** The one card of a file in the list, by its object ref or its name. */
function cardOf(text, name) {
    const at = text.indexOf(`data-name="${name}"`);
    assert.ok(at !== -1, `the list shows ${name}`);
    const start = text.lastIndexOf('<li', at);
    return text.slice(start, text.indexOf('</li>', at));
}

(async () => {
    const t = await boot();
    const owner = t.network.addUser('views_lister');
    const fileOf = async (name, audience) => {
        const r = await upload(t, owner, bytes(90, name), { name, audience });
        assert.strictEqual(r.status, 201, r.text);
        return t.ctx.store.getFile(t.ctx.s, r.json().file.id);
    };
    const shown = await fileOf('views-public.bin', 'public');
    const mine = await fileOf('views-private.bin', 'private');
    const linked = await fileOf('views-link.bin', 'link');
    const asked = [];
    const answer = (views) => async (refs) => {
        asked.push(...refs.map((r) => `${r.service}:${r.kind}:${r.id}`));
        return Object.fromEntries(refs.map((r) => [`${r.service}:${r.kind}:${r.id}`, { views }]));
    };

    try {
        await check('a public file card carries its ref and its number beside the time', async () => {
            t.media.state.viewCounts = answer(1234);
            const list = await t.get('/files', { as: owner });
            assert.strictEqual(list.status, 200);
            const card = cardOf(list.text, 'views-public.bin');
            assert.ok(card.includes(`data-ov-view="media:object:${shown.object_id}"`), 'the impression ref');
            assert.match(card, /<span class="dr-meta"><span>[^<]+<\/span><span><time[^>]*>[^<]*<\/time><\/span><span data-ov-view-count data-ov-views="1234"><\/span>/,
                'the count place, with the server\'s number, right after the time');
            assert.match(list.text, /\/shared\/ov-views\.js\?v=/, 'the shared script that draws the eye');
            assert.deepStrictEqual(asked, [`media:object:${shown.object_id}`], 'only the public file is asked for');
        });

        await check('a private or link-only file says nothing and is not counted', async () => {
            t.media.state.viewCounts = answer(5);
            const list = await t.get('/files', { as: owner });
            for (const [row, name] of [[mine, 'views-private.bin'], [linked, 'views-link.bin']]) {
                const card = cardOf(list.text, name);
                assert.ok(!card.includes('data-ov-view'), `${name}: no ref and no count place`);
                assert.ok(!/\bviews?</.test(card), `${name}: no number`);
                assert.ok(!list.text.includes(`media:object:${row.object_id}`), `${name}: its object is named nowhere`);
            }
        });

        await check('the number is Media\'s; one Media does not know leaves the place for the browser to ask, never a 0', async () => {
            t.media.state.viewCounts = answer(1);
            assert.match(cardOf((await t.get('/files', { as: owner })).text, 'views-public.bin'), /data-ov-views="1"><\/span>/);
            t.media.state.viewCounts = async () => ({});
            const unknown = cardOf((await t.get('/files', { as: owner })).text, 'views-public.bin');
            assert.ok(unknown.includes(`data-ov-view="media:object:${shown.object_id}"`));
            assert.ok(unknown.includes('<span data-ov-view-count></span>') && !unknown.includes('data-ov-views='), 'empty, for the shared script to fill');
            t.media.state.down = true;
            try {
                const down = await t.get('/files', { as: owner });
                assert.strictEqual(down.status, 200, 'a Media that is down never breaks the list');
                const card = cardOf(down.text, 'views-public.bin');
                assert.ok(card.includes('<span data-ov-view-count></span>') && !/\b0 views/.test(card));
            } finally { t.media.state.down = false; }
        });

        await check('a share made private while Media answered leaves neither the ref nor the number', async () => {
            t.media.state.viewCounts = async (refs) => {
                await t.ctx.sharing.setAudience({ subject: owner.subject }, 'download', shown.id, 'private');
                return answer(47)(refs);
            };
            const list = await t.get('/files', { as: owner });
            const card = cardOf(list.text, 'views-public.bin');
            assert.ok(!card.includes('data-ov-view'), 'no ref, no count place');
            assert.ok(!/data-ov-views|47 views/.test(card), 'no number');
        });
    } finally {
        t.media.state.viewCounts = null;
    }
    done();
})();
