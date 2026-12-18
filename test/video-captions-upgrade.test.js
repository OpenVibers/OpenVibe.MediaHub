'use strict';
/**
 * The caption-translation migrations (0041-0043) land AFTER main's 0040 (00:46): a database
 * that already applied 0040 must upgrade in place -- the new tables/columns arrive, rows
 * written before the upgrade survive, and the caption cache takes rows under the new schema.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');
const { check, done } = require('./helpers/boot');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const NEW = ['0041_video_upload_captions.sql', '0042_video_upload_captions_rev.sql', '0043_video_upload_captions_pending.sql'];
const quiet = { warn() {}, log() {}, info() {} };

(async () => {
    await check('a database at 0040 upgrades in place: caption tables land and uploads survive', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-cap-upgrade-'));
        const pgDir = path.join(root, 'pg');
        const partialDir = path.join(root, 'migrations-partial');
        fs.mkdirSync(partialDir);
        // The partial set stops at 0040 whatever lands after it (0044 included): a database
        // that skipped 0041-0043 but applied a later migration can never upgrade in place.
        for (const f of fs.readdirSync(MIGRATIONS)) {
            if (f.endsWith('.sql') && !NEW.includes(f) && Number.parseInt(f.slice(0, 4), 10) < 41) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(partialDir, f));
        }
        let after;
        try {
            const before = createDb({ pglite: pgDir, service: 'media-hub', log: quiet });
            await before.migrate({ dir: partialDir, log: quiet });
            await before.query(`INSERT INTO video_uploads (id, owner, title, content_type, size_bytes, part_size, parts_expected, created_at, updated_at)
                VALUES ('vup_upgrade1', 'user:usr_upgrade', 'Upgrade me', 'video/mp4', 10, 10, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
            await before.close();

            after = createDb({ pglite: pgDir, service: 'media-hub', log: quiet });
            await after.migrate({ dir: MIGRATIONS, log: quiet });
            const kept = await after.maybe('SELECT title FROM video_uploads WHERE id = $1', ['vup_upgrade1']);
            assert.strictEqual(kept && kept.title, 'Upgrade me', 'the pre-upgrade upload survives the upgrade');
            await after.query(`INSERT INTO video_upload_captions (upload_id, lang, segments, rev, state, created_at)
                VALUES ('vup_upgrade1', 'es', '[]', 'rev1', 'pending', '2026-01-01T00:00:00.000Z')`);
            const cap = await after.maybe('SELECT lang, rev, state FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', ['vup_upgrade1', 'es']);
            assert.strictEqual(cap && cap.lang, 'es', 'the caption table takes rows after the upgrade');
            assert.strictEqual(cap && cap.rev, 'rev1', 'the revision column from 0042 is live');
            assert.strictEqual(cap && cap.state, 'pending', 'the pending-state column from 0043 is live');
        } finally {
            if (after) await after.close().catch(() => {});
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
    done();
})().catch((e) => { console.error(e); process.exit(1); });
