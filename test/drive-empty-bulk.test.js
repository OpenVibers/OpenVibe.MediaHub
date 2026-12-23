'use strict';
/**
 * Plan 83 (PLATFORM-04): an empty drive on openvibe.download offers no bulk action that has nothing to act on, while a
 * full one keeps it and it still works. The bulk action is "Apply to all my existing files" next to the default for
 * new files. It shows when sharing.applyDefault('download') has a target: a file that is not binned or deleted, in any
 * folder. Pictures and videos the drive lists from Pics and Video are not its targets.
 */
const assert = require('assert');
const sharp = require('sharp');
const { boot, check, done } = require('./helpers/boot');
const { SAME, bytes, upload } = require('./helpers/drive');

(async () => {
    const t = await boot();
    const applyBox = /<input type="checkbox" name="apply"/;
    const defaultForm = 'action="/files/share-default"';
    const drive = async (as, path = '/files') => {
        const r = await t.get(path, { as });
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.ok(r.text.includes(defaultForm) && r.text.includes('New files <select name="audience">'), `${path}: the default for new files stays`);
        return r.text;
    };
    try {
        await check('an empty drive keeps the default for new files but offers no apply-to-all', async () => {
            const empty = t.network.addUser('drive-empty');
            const text = await drive(empty);
            assert.ok(text.includes('Your drive is empty'), 'the empty drive');
            assert.ok(!text.includes('Apply to all my existing files'), 'no bulk action with nothing to act on');
            assert.ok(!applyBox.test(text), 'no apply checkbox at all');
            const saved = await t.get('/files/share-default', { as: empty, form: { audience: 'link' }, headers: SAME });
            assert.strictEqual(saved.status, 303, 'the default for new files still saves');
            assert.strictEqual(await t.ctx.sharing.defaultAudience(`user:${empty.subject}`, 'download'), 'link');
        });

        await check('a drive with only binned files, or only Pics items, offers no apply-to-all', async () => {
            const owner = t.network.addUser('drive-binned');
            const made = await upload(t, owner, bytes(300, 'binned'), { name: 'binned.txt' });
            assert.strictEqual(made.status, 201, made.text);
            const id = made.json().file.id;
            assert.ok(applyBox.test(await drive(owner)), 'one live file: the checkbox is there');
            assert.strictEqual((await t.get(`/files/${id}/delete`, { as: owner, form: {}, headers: SAME })).status, 303);
            assert.ok(!applyBox.test(await drive(owner)), 'binned only: nothing for apply-to-all to change');

            const pics = t.network.addUser('drive-pics-only');
            const buffer = await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 90, b: 40 } } }).png().toBuffer();
            const pic = await t.ctx.pics.upload({ requester: `user:${pics.subject}` }, { buffer, name: 'coast.png' }, { audience: 'public' });
            assert.strictEqual(pic.ok, true, JSON.stringify(pic));
            const text = await drive(pics);
            assert.ok(text.includes('OpenVibe.Pics'), 'the picture is listed in the drive');
            assert.ok(!applyBox.test(text), 'a Pics item is not a drive file the bulk action changes');
        });

        await check('a full drive offers apply-to-all, also in an empty folder, and it changes every file', async () => {
            const full = t.network.addUser('drive-full');
            const ids = [];
            for (const n of [1, 2]) {
                const made = await upload(t, full, bytes(310 + n, `full ${n}`), { name: `full-${n}.txt` });
                assert.strictEqual(made.status, 201, made.text);
                ids.push(made.json().file.id);
            }
            const text = await drive(full);
            assert.ok(text.includes('Apply to all my existing files') && applyBox.test(text), 'the bulk action is there');
            // An empty folder is not an empty drive: the bulk action acts on every file, wherever it is.
            const folder = (await t.get('/api/v1/folders', { as: full, json: { name: 'Empty one' }, headers: SAME })).json().folder;
            const inFolder = await drive(full, `/files?folder=${folder.id}`);
            assert.ok(inFolder.includes('This folder is empty'), 'the empty folder');
            assert.ok(applyBox.test(inFolder), 'the bulk action is still there');
            const saved = await t.get('/files/share-default', { as: full, form: { audience: 'private', apply: '1' }, headers: SAME });
            assert.strictEqual(saved.status, 303, saved.text.slice(0, 200));
            for (const id of ids) assert.strictEqual((await t.ctx.sharing.shareOf('download', id)).audience, 'private', 'each file follows');
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
