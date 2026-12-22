'use strict';
// MediaHub video publication gating: published_at, the feed publication receipt and the public publication event
// are only written when the current authoritative Shares audience is public and the row is ready and active at the
// write. A stale row snapshot cannot publish, and on PostgreSQL a concurrent narrowing, hiding or removal waits on
// the row locks before the publication decision is made.
const assert = require('assert');
const { testDb } = require('./helpers/db');
const { createStore } = require('../server/db');
const { createUploads } = require('../server/video/uploads');

const idOf = (n) => `vup_${String(n).padStart(26, '0')}`;
const ownerOf = (n) => `usr_${String(n).padStart(26, '0')}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const t = await testDb();
    const db = t.db;
    const s = createStore(db);
    const published = [];
    const uploads = createUploads({
        s,
        media: { vodUpdate: async () => ({ ok: true }) },
        config: { oauth: { clientSecret: 'publication-gate-test' }, videoUploads: { maxBytes: 1e9, quotaBytes: 1e12, perDay: 100 } },
        log: { log() {}, warn() {}, error() {} },
        events: { videoPublished: async (row, at) => { published.push({ id: row.id, at, title: row.title }); } },
        sharing: null,
    });

    const reset = async () => {
        await db.query('DELETE FROM video_uploads');
        await db.query('DELETE FROM video_feed_publications');
        await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video'");
        published.length = 0;
    };
    const insert = async (n, o = {}) => {
        const id = o.id || idOf(n);
        const at = '2026-12-21T10:00:00.000Z';
        await db.query(`INSERT INTO video_uploads (id, watch_id, owner, owner_username, title, description, visibility,
                media_vod_id, content_type, size_bytes, part_size, parts_expected, parts_received, status, state,
                created_at, updated_at, ready_at, published_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, 'video/mp4', 10, 10, 1, 1, $8, $9, $10, $10, $10, NULL)`, [
            id, `wGate${String(n).padStart(6, '0')}`, `user:${ownerOf(n)}`, `maker${n}`, o.title || `Video ${n}`, '',
            o.visibility || 'public', o.status || 'ready', o.state || 'active', at,
        ]);
        if (o.share) {
            await db.query(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience)
                VALUES ('mediahub', 'video', $1, $2::jsonb, $3)`, [id, JSON.stringify({ type: 'user', id: ownerOf(n) }), o.share]);
        }
        return await uploads.byId(id);
    };
    const outcome = async (id) => {
        const row = await s.db.maybe('SELECT published_at, status, state, visibility FROM video_uploads WHERE id = $1', [id]);
        const receipt = await s.db.maybe('SELECT source_id, withdrawn FROM video_feed_publications WHERE source_id = $1', [id]);
        return { publishedAt: row && row.published_at, row, receipt, events: published.filter((e) => e.id === id) };
    };
    const touch = async (id, description = 'changed') => await uploads.update(await uploads.byId(id), { description });

    try {
        // 1. Authoritative Shares audience over the legacy visibility column.
        await reset();
        for (const [n, audience] of [[1, 'link'], [2, 'people'], [3, 'private']]) {
            const id = idOf(n);
            await insert(n, { visibility: 'public', share: audience });
            await touch(id);
            const out = await outcome(id);
            assert.strictEqual(out.publishedAt, null, `${audience} share blocks publication despite legacy visibility public`);
            assert.strictEqual(out.receipt, null, `${audience} share writes no receipt`);
            assert.strictEqual(out.events.length, 0, `${audience} share writes no event`);
        }
        const sharePublic = await insert(4, { visibility: 'private', share: 'public' });
        await touch(sharePublic.id);
        let out = await outcome(sharePublic.id);
        assert.ok(out.publishedAt, 'public share publishes despite legacy visibility private');
        assert.deepStrictEqual(out.receipt, { source_id: sharePublic.id, withdrawn: false });
        assert.strictEqual(out.events.length, 1);
        assert.deepStrictEqual(out.events[0], { id: sharePublic.id, at: out.publishedAt, title: sharePublic.title });

        const noSharePublic = await insert(5, { visibility: 'public' });
        await touch(noSharePublic.id);
        out = await outcome(noSharePublic.id);
        assert.ok(out.publishedAt, 'absent share row falls back to legacy visibility public');
        assert.strictEqual(out.receipt.source_id, noSharePublic.id);
        assert.strictEqual(out.events.length, 1);
        for (const [n, visibility] of [[6, 'unlisted'], [7, 'private']]) {
            const id = idOf(n);
            await insert(n, { visibility });
            await touch(id);
            const blocked = await outcome(id);
            assert.strictEqual(blocked.publishedAt, null, `no share row with visibility ${visibility} never publishes`);
            assert.strictEqual(blocked.receipt, null);
            assert.strictEqual(blocked.events.length, 0);
        }

        // 2. Current ready/active state at the write: no first publication from hidden, removed, processing or failed rows.
        await reset();
        for (const [n, state] of [[10, 'hidden'], [11, 'removed']]) {
            const id = idOf(n);
            await insert(n, { state, share: 'public' });
            await touch(id);
            const blocked = await outcome(id);
            assert.strictEqual(blocked.publishedAt, null, `${state} row never publishes`);
            assert.strictEqual(blocked.receipt, null);
            assert.strictEqual(blocked.events.length, 0);
        }
        for (const [n, status] of [[12, 'processing'], [13, 'failed']]) {
            const id = idOf(n);
            await insert(n, { status, share: 'public' });
            await touch(id);
            const blocked = await outcome(id);
            assert.strictEqual(blocked.publishedAt, null, `${status} row never publishes`);
            assert.strictEqual(blocked.receipt, null);
            assert.strictEqual(blocked.events.length, 0);
        }

        // 3. Stale caller snapshot: state/audience changed after byId but before update's publication check.
        await reset();
        const stale = await insert(20, { share: 'public' });
        const staleRow = await uploads.byId(stale.id);
        await db.query("UPDATE video_uploads SET state = 'hidden' WHERE id = $1", [stale.id]);
        await uploads.update(staleRow, { description: 'stale snapshot' });
        out = await outcome(stale.id);
        assert.strictEqual(out.publishedAt, null, 'stale active snapshot cannot publish a hidden row');
        assert.strictEqual(out.receipt, null);
        assert.strictEqual(out.events.length, 0);

        const staleAudience = await insert(21, { share: 'public' });
        const staleAudienceRow = await uploads.byId(staleAudience.id);
        await db.query("UPDATE shares SET audience = 'private' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [staleAudience.id]);
        await uploads.update(staleAudienceRow, { description: 'stale audience' });
        out = await outcome(staleAudience.id);
        assert.strictEqual(out.publishedAt, null, 'stale public snapshot cannot publish a narrowed share');
        assert.strictEqual(out.receipt, null);
        assert.strictEqual(out.events.length, 0);

        // 4. PostgreSQL overlap: the competing writer waits on the row lock before the publication decision.
        if (t.store === 'postgresql' && typeof t.open === 'function') {
            const other = t.open();
            const overlap = async (firstBody, secondCall, pattern) => {
                let enteredResolve, releaseResolve;
                const entered = new Promise((r) => { enteredResolve = r; });
                const gate = new Promise((r) => { releaseResolve = r; });
                const first = other.tx(async (tx) => await firstBody({ tx, entered: enteredResolve, gate }));
                await Promise.race([entered, first.then(() => { throw new Error('first transaction finished without reaching the hold point'); })]);
                let settled = false;
                const second = secondCall();
                second.then(() => { settled = true; }, () => { settled = true; });
                try {
                    const until = Date.now() + 10_000;
                    for (;;) {
                        const waiting = Number((await db.value(`SELECT COUNT(*)::int FROM pg_stat_activity
                            WHERE datname = current_database() AND pid <> pg_backend_pid()
                              AND wait_event_type = 'Lock' AND query ILIKE $1`, [pattern])) || 0);
                        if (waiting > 0) break;
                        assert.ok(!settled, `the competing write did not wait on the ${pattern} lock`);
                        assert.ok(Date.now() < until, `the competing write never waited on the ${pattern} lock`);
                        await sleep(20);
                    }
                    releaseResolve();
                    return await Promise.allSettled([first, second]);
                } catch (err) {
                    releaseResolve();
                    await Promise.allSettled([first, second]);
                    throw err;
                }
            };

            // Concurrent narrowing on the shares row: the publication waits, then sees link/private and does not publish.
            await reset();
            const narrowed = await insert(30, { share: 'public' });
            let res = await overlap(async ({ tx, entered, gate }) => {
                await tx.maybe("SELECT audience FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1 FOR UPDATE", [narrowed.id]);
                entered();
                await gate;
                await tx.exec("UPDATE shares SET audience = 'link', revision = revision + 1 WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [narrowed.id]);
                await tx.exec("UPDATE video_uploads SET visibility = 'unlisted' WHERE id = $1", [narrowed.id]);
                return 'narrowed';
            }, async () => await touch(narrowed.id, 'racing narrowing'), '%FROM shares%');
            assert.strictEqual(res[0].status, 'fulfilled', String(res[0].reason));
            assert.strictEqual(res[1].status, 'fulfilled', String(res[1].reason));
            out = await outcome(narrowed.id);
            assert.strictEqual(out.publishedAt, null, 'concurrent narrowing prevents the publication');
            assert.strictEqual(out.receipt, null, 'concurrent narrowing writes no receipt');
            assert.strictEqual(out.events.length, 0, 'concurrent narrowing writes no event');

            // Concurrent hiding and removal: the metadata write waits on the uploads row, then sees the new state.
            for (const [n, state] of [[31, 'hidden'], [32, 'removed']]) {
                await reset();
                const row = await insert(n, { share: 'public' });
                res = await overlap(async ({ tx, entered, gate }) => {
                    await tx.maybe('SELECT id FROM video_uploads WHERE id = $1 FOR UPDATE', [row.id]);
                    entered();
                    await gate;
                    await tx.exec('UPDATE video_uploads SET state = $2 WHERE id = $1', [row.id, state]);
                    return state;
                }, async () => await touch(row.id, `racing ${state}`), '%video_uploads%');
                assert.strictEqual(res[0].status, 'fulfilled', String(res[0].reason));
                assert.strictEqual(res[1].status, 'fulfilled', String(res[1].reason));
                out = await outcome(row.id);
                assert.strictEqual(out.publishedAt, null, `concurrent ${state} prevents the publication`);
                assert.strictEqual(out.receipt, null, `concurrent ${state} writes no receipt`);
                assert.strictEqual(out.events.length, 0, `concurrent ${state} writes no event`);
            }
            await other.close();
            process.stdout.write('  PostgreSQL overlap: narrowing, hiding and removal wait on row locks and block publication\n');
        } else {
            process.stdout.write('  PostgreSQL overlap skipped on PGlite (set MEDIAHUB_TEST_STORE=pg for the overlap checks)\n');
        }
        process.stdout.write('\nall passed\n');
    } finally {
        await t.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
