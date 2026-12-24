'use strict';
/**
 * GET /api/v1/files/duplicate?sha256= (plan 154: the uploader's duplicate route offers the person's real existing
 * item, without conflating files with who can see them). The answer names only the caller's own live file with
 * those bytes: never somebody else's (shared publicly or not), never one in the bin or deleted, never a row without
 * a sha256 (files stored before Media gave one). It carries no audience or share. A failed lookup is an error, not
 * "no duplicate". A sync key may ask for its owner.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { SAME, bytes, sha256, upload, share } = require('./helpers/drive');

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');

    const put = async (as, data, name, o = {}) => {
        const res = await upload(t, as, data, { name, contentType: 'text/plain', ...o });
        assert.ok(res.status === 200 || res.status === 201, res.text);
        return res.json().file;
    };
    const ask = (as, sha, o = {}) => t.get(`/api/v1/files/duplicate?sha256=${encodeURIComponent(sha)}`, { as, ...o });

    const report = bytes(900, 'quarterly report');
    const reportSha = sha256(report);

    await check('the same bytes again name the person\'s own file, and nothing about who sees it', async () => {
        const first = await put(kim, report, 'report.txt');
        await share(t, kim, { file_id: first.id, hours: 24 });
        const res = await ask(kim, reportSha);
        assert.strictEqual(res.status, 200, res.text);
        const body = res.json();
        assert.strictEqual(body.duplicate, true);
        assert.strictEqual(body.file.id, first.id);
        assert.strictEqual(body.file.name, 'report.txt');
        assert.strictEqual(body.file.sha256, reportSha);
        assert.strictEqual(body.links.page, `/files/${first.id}`);
        assert.deepStrictEqual(Object.keys(body).sort(), ['duplicate', 'file', 'links'], 'no shares or audience in the answer');
        assert.ok(!('audience' in body.file) && !('shares' in body.file));
        assert.strictEqual(res.headers.get('cache-control'), 'no-store');

        assert.strictEqual((await ask(kim, reportSha.toUpperCase())).json().file.id, first.id, 'any case of hex');

        // Uploading again stays allowed: two copies, and the newest is the one named.
        const second = await put(kim, report, 'report copy.txt');
        assert.strictEqual((await ask(kim, reportSha)).json().file.id, second.id, 'the newest copy');
        assert.strictEqual((await t.get(`/api/v1/files/${second.id}`, { as: kim, method: 'DELETE', headers: SAME })).status, 204);
        assert.strictEqual((await ask(kim, reportSha)).json().file.id, first.id, 'with that one binned, the older one');
    });

    await check('nobody else\'s file is ever named, not even one shared with everyone', async () => {
        assert.deepStrictEqual((await ask(sam, reportSha)).json(), { duplicate: false });
        const own = await put(sam, report, 'sams.txt');
        assert.strictEqual((await ask(sam, reportSha)).json().file.id, own.id, 'sam gets his own copy');
        assert.notStrictEqual((await ask(kim, reportSha)).json().file.id, own.id, 'and kim still gets hers');
    });

    await check('a binned or deleted file is not offered; a restored one is again', async () => {
        const data = bytes(700, 'binned bytes');
        const file = await put(kim, data, 'binned.txt');
        assert.strictEqual((await ask(kim, sha256(data))).json().duplicate, true);
        assert.strictEqual((await t.get(`/api/v1/files/${file.id}`, { as: kim, method: 'DELETE', headers: SAME })).status, 204);
        assert.deepStrictEqual((await ask(kim, sha256(data))).json(), { duplicate: false }, 'in the bin: upload as new');
        assert.strictEqual((await t.get(`/api/v1/files/${file.id}/restore`, { as: kim, json: {}, headers: SAME })).status, 200);
        assert.strictEqual((await ask(kim, sha256(data))).json().file.id, file.id, 'restored: offered again');
        await t.get(`/api/v1/files/${file.id}`, { as: kim, method: 'DELETE', headers: SAME });
        assert.strictEqual((await t.get(`/api/v1/files/${file.id}?forever=1`, { as: kim, method: 'DELETE', headers: SAME })).status, 204);
        assert.deepStrictEqual((await ask(kim, sha256(data))).json(), { duplicate: false }, 'deleted forever: gone');
    });

    await check('a file stored before Media gave a sha256 never matches', async () => {
        const data = bytes(500, 'older row');
        const file = await put(kim, data, 'old.txt');
        await t.ctx.s.db.exec('UPDATE mh_files SET sha256 = NULL WHERE id = $1', [file.id]);
        assert.deepStrictEqual((await ask(kim, sha256(data))).json(), { duplicate: false });
    });

    await check('a bad digest is 422, a signed-out caller 401, a failed lookup an error and not "no duplicate"', async () => {
        for (const bad of ['', 'abc', `${reportSha}0`, reportSha.replace(/^./, 'g')]) {
            const res = await ask(kim, bad);
            assert.strictEqual(res.status, 422, bad);
            assert.strictEqual(res.json().code, 'file.hash_invalid');
        }
        assert.strictEqual((await ask(null, reportSha)).status, 401);

        const db = t.ctx.s.db;
        const real = db.maybe;
        db.maybe = function (sql, ...rest) {
            if (/sha256 = \$2/.test(String(sql))) return Promise.reject(new Error('database went away'));
            return real.call(this, sql, ...rest);
        };
        try {
            const res = await ask(kim, reportSha);
            assert.ok(res.status >= 500, `a failed lookup answers ${res.status}: ${res.text}`);
            assert.ok(!/"duplicate"\s*:\s*false/.test(res.text), 'never "no duplicate"');
        } finally { db.maybe = real; }
    });

    await check('a sync key asks for its owner and gets only the owner\'s files', async () => {
        const made = await t.get('/sync/keys', { as: kim, form: { name: 'dup-test' }, headers: SAME });
        const key = (/ovdl_[A-Za-z0-9_-]{43}/.exec(made.text) || [])[0];
        assert.ok(key, 'a sync key is made');
        const res = await ask(null, reportSha, { bearer: key });
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual(res.json().duplicate, true);
        assert.ok(res.json().file.name.startsWith('report'), 'kim\'s file, not sam\'s');
    });

    await t.close();
    done();
})();
