'use strict';
// Plan 232: an album's append reads its next place only after locking that album in the same transaction.
// Use the Pics service's actual add method (the page and API both use it), on a small in-memory database.
// PGlite has one connection, so the query order is asserted explicitly; distinct positions alone cannot prove a row lock.
const assert = require('node:assert/strict');
const { createDb } = require('openvibe-sdk/db');
const { createStore } = require('../server/db');
const { createPics } = require('../server/pics/service');

(async () => {
    const db = createDb({ pglite: true, service: 'pics-album-position-lock' });
    const s = createStore(db, { now: () => Date.parse('2027-01-01T00:00:00Z') });
    try {
        await db.exec('CREATE TABLE pics_albums (id text PRIMARY KEY, updated_at text NOT NULL)');
        await db.exec('CREATE TABLE pics_images (id text PRIMARY KEY)');
        await db.exec(`CREATE TABLE pics_album_images (album_id text NOT NULL REFERENCES pics_albums(id),
            image_id text NOT NULL REFERENCES pics_images(id), position integer NOT NULL, added_at text NOT NULL,
            PRIMARY KEY (album_id, image_id))`);
        for (const id of ['album-a', 'album-b']) await db.exec('INSERT INTO pics_albums VALUES ($1, $2)', [id, s.iso()]);
        for (const id of ['one', 'two', 'three', 'four']) await db.exec('INSERT INTO pics_images VALUES ($1)', [id]);
        // Row locks and reads must be in the same add transaction, not in a separate preflight transaction.
        const steps = [];
        for (const key of ['maybe', 'value', 'query']) {
            const real = db[key];
            db[key] = async (sql, args) => {
                if (/SELECT\s+id\s+FROM\s+pics_albums\s+WHERE\s+id\s*=\s*\$1\s+FOR UPDATE/i.test(sql)) steps.push(['lock', args[0], db.inTransaction()]);
                if (/max\(position\)/i.test(sql)) steps.push(['position', args[0], db.inTransaction()]);
                if (/INSERT INTO pics_album_images/i.test(sql)) steps.push(['insert', args[0], db.inTransaction()]);
                return real(sql, args);
            };
        }
        const pics = createPics({ s, media: null, config: { pics: { albumImagesMax: 20 }, oauth: {} } });
        const add = (album, image) => pics.addToAlbum({ id: album }, { id: image });
        const read = async (id) => (await db.many('SELECT image_id, position FROM pics_album_images WHERE album_id = $1 ORDER BY position', [id])).map((r) => [r.image_id, r.position]);
        assert.deepEqual(await Promise.all([add('album-a', 'one'), add('album-a', 'two')]), [{ ok: true }, { ok: true }]);
        assert.deepEqual(steps, ['lock', 'position', 'insert', 'lock', 'position', 'insert'].map((step) => [step, 'album-a', true]), 'lock this album before each position read and keep it across the insert');
        const first = await read('album-a');
        assert.deepEqual(first.map((x) => x[1]), [1, 2]);
        assert.deepEqual(first.map((x) => x[0]).sort(), ['one', 'two']);
        steps.length = 0;
        assert.deepEqual(await add('album-a', 'one'), { ok: true });
        assert.deepEqual(await add('album-b', 'three'), { ok: true });
        assert.deepEqual(await add('album-a', 'four'), { ok: true });
        assert.deepEqual(await read('album-a'), [...first, ['four', 3]], 'an already filed picture stays once, and the next picture follows');
        assert.deepEqual(await read('album-b'), [['three', 1]], 'a different album starts at its own first place');
        assert.deepEqual(steps, ['album-a', 'album-b', 'album-a'].flatMap((id) => ['lock', 'position', 'insert'].map((step) => [step, id, true])));
        console.log('pics-album-position-lock: actual add, lock before position and insert, simultaneous adds, repeated picture and separate album: passed');
    } finally {
        await s.close();
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
