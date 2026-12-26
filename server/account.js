'use strict';

/**
 * This service's share of a person's account export and deletion (ADR-033), through openvibe-sdk/account-data.
 *
 *   network.account.export_requested   the person's files, folders, shares, reports and upload counts, playlists, and
 *                                      their OpenVibe.Pics pictures, albums, reports and upload counts, as JSON
 *   network.account.deleted            the same rows erased, and every Media object they held deleted
 *   network.ai_training.changed        a person's AI training switch, kept for Pics (server/pics/ai-training.js) and
 *                                      Video (server/ai-training.js)
 *
 * The events arrive signed on POST /internal/events (loopback only). `apply` is wrapped here for one reason: an
 * erasure has to tell OpenVibe.Media to delete each object, and the object ids only exist *before* the rows are
 * gone — extraErase runs after the tables are erased, so the ids are read on the way in and handed to it.
 *
 * A Media deletion that fails does not fail the erasure: the person's rows are gone here either way, and Media's
 * own retention decides when the bytes go. It is logged, not swallowed silently.
 */
const { createAccountData, createNetworkSender } = require('openvibe-sdk/account-data');
const { parseDelivery } = require('openvibe-sdk/events');

/**
 * The tables that hold a person's own data. `file` names the export file; null leaves a table out of it. Every
 * subject column here stores the requester form (`user:usr_…`), so `value` maps the plain subject Network names.
 */
const AS_REQUESTER = (usr) => `user:${usr}`;
// The order matters: mh_shares and mh_reports cascade from mh_files (the foreign keys), so they are erased first —
// otherwise the rows would be gone by the cascade and the counts would read as nothing was erased.
const TABLES = [
    { table: 'mh_reports', subject: 'reporter', value: AS_REQUESTER, file: 'reports.json' },
    { table: 'mh_shares', subject: 'owner', value: AS_REQUESTER, file: 'shares.json' },
    { table: 'mh_usage', subject: 'owner', value: AS_REQUESTER, file: 'usage.json' },
    { table: 'mh_share_defaults', subject: 'owner', value: AS_REQUESTER, file: 'share-defaults.json' },
    { table: 'mh_content_share_defaults', subject: 'owner', value: AS_REQUESTER, file: 'content-share-defaults.json' },
    // Radio publications refer to drive files. Export and erase them before the file rows cascade.
    { table: 'mh_radio_tracks', subject: 'owner', value: AS_REQUESTER, file: 'radio_tracks.json' },
    { table: 'mh_agent_grants', subject: 'owner', value: AS_REQUESTER, file: 'agent_grants.json' },
    { table: 'mh_files', subject: 'owner', value: AS_REQUESTER, file: 'files.json' },
    { table: 'mh_folders', subject: 'owner', value: AS_REQUESTER, file: 'folders.json' },
    // A playlist's items have no owner column of their own; they are exported with extraExport below and erased
    // by the playlists' ON DELETE CASCADE, so only the playlists table is listed here.
    { table: 'video_playlists', subject: 'owner', value: AS_REQUESTER, file: 'playlists.json' },
    { table: 'video_likes', subject: 'owner', value: AS_REQUESTER, file: 'video_likes.json' },
    // An upload that never finished is this service's own state, not something the person made: it is erased with
    // the account but is not part of the export.
    { table: 'mh_uploads', subject: 'owner', value: AS_REQUESTER, file: null },
    // OpenVibe.Pics (migrations/0006_pics.sql). The reports a person filed go first; the reports other people filed
    // on their pictures, and the album places, cascade with the pictures and albums (exported with extraExport).
    // pics_blocklist is staff's record of what was taken down, not the person's data, so it stays.
    { table: 'pics_reports', subject: 'reporter', value: AS_REQUESTER, file: 'pics_reports.json' },
    { table: 'pics_albums', subject: 'owner', value: AS_REQUESTER, file: 'pics_albums.json' },
    { table: 'pics_images', subject: 'owner', value: AS_REQUESTER, file: 'pics_images.json' },
    { table: 'pics_usage', subject: 'uploader', value: AS_REQUESTER, file: 'pics_usage.json' },
    // A Pics resumable upload that never finished (migrations/0028_pics_gallery.sql) is this service's own state,
    // like mh_uploads: erased with the account, not part of the export. The chunks cascade from it.
    { table: 'pics_uploads', subject: 'owner', value: AS_REQUESTER, file: null },
    // OpenVibe.Video uploads (migrations/0008_video_uploads.sql): the reports a person filed, then their videos (other
    // people's reports on them cascade). The bytes are Media VODs, deleted with extraErase.
    { table: 'video_upload_reports', subject: 'reporter', value: AS_REQUESTER, file: 'video_upload_reports.json' },
    // The AI cuts a person asked for (migrations/0015_video_cuts.sql); the edited copies are uploads of their own.
    { table: 'video_cuts', subject: 'owner', value: AS_REQUESTER, file: 'video_cuts.json' },
    // The chapters a person saved in a watch page's editor (migrations/0040 for recordings, 0045 for uploads), named by
    // updated_by: the owner's own, or staff's edit of someone else's. Erased with the person who saved them (the video
    // falls back to its automatic chapters). The upload rows go before video_uploads, whose deletion cascades to them.
    { table: 'video_chapters', subject: 'updated_by', value: AS_REQUESTER, file: 'video_chapters.json' },
    { table: 'video_upload_chapters', subject: 'updated_by', value: AS_REQUESTER, file: 'video_upload_chapters.json' },
    { table: 'video_uploads', subject: 'owner', value: AS_REQUESTER, file: 'videos.json' },
    // Sync keys (migrations/0011_sync_keys.sql): their names and dates, never the key's hash.
    { table: 'mh_sync_keys', subject: 'owner', value: AS_REQUESTER, file: 'sync_keys.json', columns: ['id', 'name', 'prefix', 'created_at', 'last_used_at', 'revoked_at'] },
];


/** The sharing system's rows (openvibe-sdk/share): jsonb subjects, so the SDK's table map cannot name them. */
async function shareExport(db, subject) {
    const owned = await db.many("SELECT * FROM shares WHERE service = $1 AND owner_subject->>'id' = $2", ['mediahub', subject]);
    const member = await db.many("SELECT * FROM share_members WHERE service = $1 AND subject->>'id' = $2", ['mediahub', subject]);
    const asked = await db.many("SELECT * FROM share_access_requests WHERE service = $1 AND subject->>'id' = $2", ['mediahub', subject]);
    return owned.length || member.length || asked.length ? [{ name: 'uniform-sharing.json', content: { owned, member_of: member, requests: asked } }] : [];
}
async function shareErase(t, subjects) {
    for (const subject of subjects) {
        await t.exec("DELETE FROM share_members WHERE service = $1 AND subject->>'id' = $2", ['mediahub', subject]);
        await t.exec("DELETE FROM share_access_requests WHERE service = $1 AND subject->>'id' = $2", ['mediahub', subject]);
        await t.exec("DELETE FROM share_transfers WHERE service = $1 AND (from_subject->>'id' = $2 OR to_subject->>'id' = $2)", ['mediahub', subject]);
        await t.exec("DELETE FROM shares WHERE service = $1 AND owner_subject->>'id' = $2", ['mediahub', subject]);
    }
}

function createAccount({ db, config, media, log = console, onMediaVodReady = null, aiTraining = null }) {
    /** The object ids of a deletion, read before the rows go (extraErase runs after them). */
    let pendingObjects = [];
    let pendingVods = [];

    const accountData = createAccountData({
        db,
        service: 'media-hub',
        tables: TABLES,
        note: 'OpenVibe.MediaHub: your files, folders, share links, the reports you filed, your upload counts, playlists and video likes, your OpenVibe.Pics pictures and albums, the videos you uploaded to OpenVibe.Video and the chapters you saved on videos. The bytes of your files, pictures and videos live in OpenVibe.Media.',
        extraExport: async (db, subject) => {
            const rows = await db.many(
                `SELECT i.playlist_id, i.kind, i.item_id, i.position, i.added_at
                   FROM video_playlist_items i
                   JOIN video_playlists p ON p.id = i.playlist_id
                  WHERE p.owner = $1
                  ORDER BY i.playlist_id, i.position ASC, i.added_at ASC, i.kind ASC, i.item_id ASC`, [`user:${subject}`]);
            const albumRows = await db.many(
                `SELECT ai.album_id, a.slug AS album_slug, i.slug AS image_slug, ai.position, ai.added_at
                   FROM pics_album_images ai
                   JOIN pics_albums a ON a.id = ai.album_id
                   JOIN pics_images i ON i.id = ai.image_id
                  WHERE a.owner = $1
                  ORDER BY ai.album_id, ai.position ASC`, [`user:${subject}`]);
            return [
                ...(rows.length ? [{ name: 'playlist_items.json', content: rows }] : []),
                ...(albumRows.length ? [{ name: 'pics_album_images.json', content: albumRows }] : []),
                ...await shareExport(db, subject),
            ];
        },
        extraErase: async (t, subjects) => {
            await shareErase(t, subjects);
            const vods = pendingVods;
            pendingVods = [];
            for (const id of vods) {
                const out = await media.vodDelete(id);
                if (!out.ok && out.status !== 404 && out.status !== 410) log.warn(`[MediaHub] account deletion: Media refused to delete VOD ${id}: ${out.status} ${out.code}`);
            }
            const ids = pendingObjects;
            pendingObjects = [];
            for (const id of ids) {
                const out = await media.remove(id);
                if (!out.ok && out.status !== 404 && out.status !== 410) {
                    log.warn(`[MediaHub] account deletion: Media refused to delete ${id}: ${out.status} ${out.code}`);
                }
            }
        },
        log,
    });

    /** The subjects a deletion names, as this service stores them: the account, and any account merged into it. */
    const subjectsOf = (payload) => [payload.subject, ...(Array.isArray(payload.aliases) ? payload.aliases : [])]
        .filter((x) => typeof x === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(x))
        .map((x) => `user:${x}`);

    /** One envelope → an outcome (see openvibe-sdk/account-data); throws so Events redelivers. */
    async function apply(ev, { send }) {
        // Media's ready VODs: a record-only recording OpenRestream made in this tenant becomes its owner's private video
        // (server/video/uploads.js importRecording). Every other VOD is acknowledged and left alone.
        if (ev && ev.event_type === 'media.vod.ready') {
            if (ev.source !== 'media' || !onMediaVodReady) return 'ignored:source';
            const row = await onMediaVodReady(ev.payload && typeof ev.payload === 'object' ? ev.payload : {});
            return row ? 'filed' : 'ignored:not_record_only';
        }
        // A person turned "Use my public posts for AI training" on or off (server/pics/ai-training.js and
        // server/ai-training.js, joined by eachAiTraining): kept at once, the newest revision wins, so a late or repeated
        // delivery changes nothing. No reader on: 'off'.
        if (ev && ev.event_type === 'network.ai_training.changed') {
            if (ev.source !== 'network') return 'ignored:source';
            return aiTraining ? aiTraining.applyEvent(ev) : 'off';
        }
        if (ev && ev.event_type === 'network.account.deleted' && ev.source === 'network') {
            const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
            // Read the media objects first: the erase deletes the rows that name them.
            const subjects = subjectsOf(payload);
            pendingObjects = [
                ...(await db.many('SELECT object_id FROM mh_files WHERE owner = ANY($1::text[])', [subjects])).map((r) => r.object_id),
                ...(await db.many('SELECT object_id, thumb_object_id FROM pics_images WHERE owner = ANY($1::text[])', [subjects])).flatMap((r) => [r.object_id, r.thumb_object_id]),
            ].filter(Boolean);
            pendingVods = (await db.many('SELECT media_vod_id FROM video_uploads WHERE owner = ANY($1::text[]) AND media_vod_id IS NOT NULL', [subjects])).map((r) => Number(r.media_vod_id));
        }
        return await accountData.apply(ev, { send });
    }

    /**
     * POST /internal/events — signed with MEDIAHUB_EVENTS_SECRET, loopback only. It is mounted before any body
     * parser because the signature covers the raw bytes.
     */
    function consumer({ send }) {
        const reply = (res, status, body) => {
            res.statusCode = status;
            res.setHeader('Content-Type', status < 300 ? 'application/json' : 'application/problem+json');
            res.setHeader('Cache-Control', 'no-store');
            res.end(JSON.stringify(body));
        };
        const problem = (res, status, code, detail) => reply(res, status, { type: 'about:blank', title: code, status, code, detail });
        const secrets = (config.events.secrets || []).filter((k) => typeof k === 'string' && k.length >= 32);
        return async function handle(req, res) {
            if (req.method !== 'POST') return problem(res, 405, 'method_not_allowed', 'POST only');
            // Loopback only: a request that came through a proxy is not Network's.
            if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip']) {
                return problem(res, 403, 'media-hub.internal_only', 'internal route');
            }
            if (!secrets.length) return problem(res, 503, 'media-hub.events_disabled', 'no events secret is configured');
            const raw = await new Promise((resolve, reject) => {
                const chunks = [];
                let size = 0;
                req.on('data', (c) => { size += c.length; if (size > 256 * 1024) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
                req.on('end', () => resolve(Buffer.concat(chunks)));
                req.on('error', reject);
            }).catch(() => null);
            if (!raw) return problem(res, 413, 'request.too_large', 'unreadable or oversized body');
            let delivery = null;
            for (const secret of secrets) { delivery = parseDelivery(raw, req.headers, secret, { requireV2: true }); if (delivery) break; }
            if (!delivery || !delivery.event) return problem(res, 401, 'media-hub.bad_signature', 'X-OpenVibe-Signature-V2 does not verify');
            try {
                const outcome = await apply(delivery.event, { send });
                return reply(res, 200, { event_id: delivery.event.event_id, outcome });
            } catch (err) {
                log.warn(`[MediaHub] ${delivery.event.event_type} failed: ${(err && err.message) || err}`);
                return problem(res, 503, 'media-hub.retry', 'not applied; Events will retry');
            }
        };
    }

    return { accountData, apply, consumer, TABLES };
}

/**
 * The Network sender the account events are answered with (our own client-credentials token). Without the OAuth
 * client there is nothing to sign with: every send answers 503, which the consumer turns into "Events will retry"
 * rather than a crash at boot (a development process has no client secret).
 */
function createSender({ config, fetchImpl }) {
    if (!config.oauth.clientSecret) {
        return async () => ({ ok: false, status: 503, json: async () => ({}) });
    }
    return createNetworkSender({
        networkInternalUrl: config.networkInternalUrl,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        fetch: fetchImpl || globalThis.fetch,
    });
}

module.exports = { createAccount, createSender, TABLES };
