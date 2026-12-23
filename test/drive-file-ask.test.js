'use strict';
/**
 * Ask your agent on every file page (plan 122): the owner's file page, the page a visitor sees for a file shared with
 * them, and a one-file share link each carry exactly one chip, and what the chip puts in the Dock's box is the file's
 * name, kind and size only — never a link, the share's address, the folder, the owner or a date. A drop's page
 * (/d/<slug>, a file uploaded without an account) carries one too, and none while it is suspended.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { SAME, bytes, upload, share } = require('./helpers/drive');

/** Every Ask your agent chip on a page, and what each one would put in the box (the attribute, unescaped). */
function chips(text) {
    const tags = text.match(/<button[^>]*data-ov-ask[^>]*>/g) || [];
    const unescape = (v) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    return tags.map((tag) => ({ tag, text: unescape((/data-ov-ask="([^"]*)"/.exec(tag) || [])[1] || '') }));
}

/** One chip, the shared kit's, with exactly this text. */
function oneChip(r, want, where) {
    assert.strictEqual(r.status, 200, `${where}: ${r.text.slice(0, 200)}`);
    const found = chips(r.text);
    assert.strictEqual(found.length, 1, `${where}: one Ask your agent chip, found ${found.length}: ${found.map((c) => c.tag).join(' | ')}`);
    assert.ok(found[0].tag.includes('class="ovk-ask ovk-btn'), `${where}: the shared kit chip`);
    assert.strictEqual(found[0].text, want, `${where}: only the name, kind and size`);
    assert.ok(r.text.includes('kit.css'), `${where}: the kit's stylesheet draws it (44 px on touch)`);
    return found[0];
}

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');

    const folder = (await t.get('/api/v1/folders', { as: kim, headers: SAME, json: { name: 'Taxes 2026' } })).json().folder;
    const doc = (await upload(t, kim, bytes(50, 'ask'), { name: 'notes.txt', contentType: 'text/plain', folder: folder.id })).json().file;
    const pic = (await upload(t, kim, bytes(2048, 'pic'), { name: 'beach.png', contentType: 'image/png' })).json().file;
    const slug = (await share(t, kim, { file_id: doc.id, hours: 24 })).json().share.slug;
    const leaks = [doc.id, pic.id, slug, 'Taxes 2026', 'kim', 'http', '/files/', '/s/', 'Added', 'expires'];
    const noLeak = (chip, where) => {
        for (const bit of leaks) assert.ok(!chip.text.includes(bit), `${where}: the chip does not carry “${bit}”: ${chip.text}`);
    };

    await check('the owner\'s file page: one chip, about my file, name, kind and size only', async () => {
        noLeak(oneChip(await t.get(`/files/${doc.id}`, { as: kim }), 'About my file “notes.txt” (Document, 50 B): ', 'a document'), 'a document');
        noLeak(oneChip(await t.get(`/files/${pic.id}`, { as: kim }), 'About my file “beach.png” (Image, 2.0 KB): ', 'a picture'), 'a picture');
    });

    await check('a visitor\'s file page: one chip too, about this file, for a signed-in person and a guest', async () => {
        for (const [who, as] of [['signed in', sam], ['signed out', undefined]]) {
            const r = await t.get(`/files/${doc.id}`, as ? { as } : {});
            assert.ok(r.text.includes('class="fv-visitor"'), `${who}: the visitor's page, not the owner's`);
            noLeak(oneChip(r, 'About this file “notes.txt” (Document, 50 B): ', `visitor ${who}`), `visitor ${who}`);
        }
    });

    await check('a one-file share link: one chip, without the link, the owner or when it expires', async () => {
        noLeak(oneChip(await t.get(`/s/${slug}`, { as: sam }), 'About this file “notes.txt” (Document, 50 B): ', 'share page'), 'share page');
        noLeak(oneChip(await t.get(`/s/${slug}`, { as: kim }), 'About my file “notes.txt” (Document, 50 B): ', 'own share page'), 'own share page');
    });

    await t.close();

    // A drop (a file uploaded without an account, off by default) has its own file page, /d/<slug>, in the same router.
    const d = await boot({ env: { MEDIAHUB_DOWNLOAD_ANONYMOUS: '1' } });
    await check('a drop\'s file page: one chip, about this file, without the link or when it came; none once suspended', async () => {
        const started = await d.get('/api/v1/drops', { json: { name: 'holiday.bin', size: 50, content_type: 'application/octet-stream' } });
        assert.strictEqual(started.status, 201, started.text);
        const { upload: up, token } = started.json();
        assert.strictEqual((await d.get(`/api/v1/drops/${up.id}/parts/1`, { method: 'PUT', body: bytes(50, 'drop'), headers: { 'content-type': 'application/octet-stream', 'x-drop-token': token } })).status, 200);
        const completed = await d.get(`/api/v1/drops/${up.id}/complete`, { json: {}, headers: { 'x-drop-token': token } });
        assert.strictEqual(completed.status, 201, completed.text);
        const dropSlug = completed.json().drop.slug;
        const bob = d.network.addUser('bob');
        for (const [who, as] of [['signed out', undefined], ['signed in', bob]]) {
            const chip = oneChip(await d.get(`/d/${dropSlug}`, as ? { as } : {}), 'About this file “holiday.bin” (File, 50 B): ', `drop ${who}`);
            for (const bit of [dropSlug, 'http', '/d/', 'Uploaded']) assert.ok(!chip.text.includes(bit), `drop ${who}: the chip does not carry “${bit}”: ${chip.text}`);
        }
        assert.strictEqual((await d.get(`/d/${dropSlug}/report`, { form: { reason: 'illegal', note: 'x' }, headers: SAME })).status, 200);
        const held = await d.get(`/d/${dropSlug}`);
        assert.ok(held.text.includes('suspended'), 'the drop is suspended');
        assert.strictEqual(chips(held.text).length, 0, 'a suspended drop offers no download and no chip');
    });
    await d.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
