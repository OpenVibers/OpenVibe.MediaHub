'use strict';

/**
 * OpenVibe.Video's public site feed (plan 10c, feed coverage v2): the newest public video uploads as feed.item@1
 * cards, served at GET /api/v1/feed/public for OpenVibe.Network's site-feeds reader. Only uploads that are public,
 * ready and active at this read are emitted; hidden, removed, unlisted, private, processing, failed and malformed
 * rows never leave this module, and neither do storage paths, Media ids, reports or internal owner rows.
 *
 * Withdrawals and restoration: every item actually served is recorded in the internal `video_feed_publications`
 * table (upload id only, never content). A later response carries `withdrawn: [{ type: 'video', id }]` for every
 * tracked upload that is no longer public (hidden, removed, unlisted, private, not ready, malformed or missing),
 * including the oldest/newest edge, the last item, an empty feed, rows below the page limit and ETag/304 refreshes.
 * A still-public upload outside the page is active history and is never withdrawn. A republished upload outside the
 * page is returned in `restored` at its first card's timestamp (card_at, kept from the first served body, so a later
 * published_at from the editor never moves an old card above newer ones). A read is not an acknowledgement: Network
 * can lose the response or roll back its write, and a wider reader must not consume a restoration before Network's
 * narrower poll sees it, so the withdrawn receipt is kept while the upload is public and `restored` is repeated
 * whenever the item is outside the current page. Withdrawal wins before serialization and the ETag.
 */
const crypto = require('crypto');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');

const SITE = 'media-hub';
const SITE_NAME = 'Video';
const FALLBACK_ORIGIN = 'https://openvibe.video';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const SCAN_CAP = 400;
const SEND_BUDGET_MS = 5000;
const TYPE = 'video';
const ID_RE = /^vup_[0-9A-HJKMNP-TV-Z]{26}$/;
const WATCH_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const USERNAME_RE = /^[A-Za-z0-9_]{1,32}$/;
const OWNER_RE = /^user:(usr_[0-9A-HJKMNP-TV-Z]{26})$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g;

// The Shares row is authoritative for a video's audience; the legacy visibility column is only a fallback
// when no share row exists (matches the video page's effective audience rule).
const PUBLIC_WHERE = "v.status = 'ready' AND v.state = 'active' AND COALESCE(sh.audience, CASE WHEN v.visibility = 'public' THEN 'public' ELSE v.visibility END) = 'public'";
const SHARE_JOIN = "LEFT JOIN shares sh ON sh.service = 'mediahub' AND sh.kind = 'video' AND sh.resource_id = v.id";
const SELECT_PAGE = `SELECT v.id, v.owner, v.owner_username, v.title, v.description, v.thumbnail_url, v.views, v.watch_id,
           v.published_at, v.ready_at, v.created_at
    FROM video_uploads v ${SHARE_JOIN}
    WHERE ${PUBLIC_WHERE}
    ORDER BY COALESCE(v.published_at, v.ready_at, v.created_at) DESC, v.id DESC LIMIT $1`;
// Prior event publication is durable proof even if its HTTP bookkeeping row is missing, but published_at alone is
// not: migration 0017 set it to COALESCE(ready_at, created_at) on legacy uploads without any event, and announcing
// such an id in `withdrawn` would expose a video that is now link-only or private. Only a published_at that
// maybePublished wrote, on a person's upload whose event was not rejected, counts (migration 0047 also accepts the
// event row itself while the outbox still holds it).
const TRACKED_SELECT = `SELECT source_id, withdrawn, card_at, true AS recorded FROM video_feed_publications
    UNION ALL
    SELECT v.id, false, NULL, false FROM video_uploads v WHERE v.published_at IS NOT NULL
      AND v.published_at IS DISTINCT FROM COALESCE(v.ready_at, v.created_at)
      AND v.owner ~ '^(user:)?usr_'
      AND NOT EXISTS (SELECT 1 FROM video_feed_publications p WHERE p.source_id = v.id)
      AND NOT EXISTS (SELECT 1 FROM event_outbox o WHERE o.rejected_at IS NOT NULL
            AND o.envelope->>'event_type' = 'mediahub.video.published' AND o.envelope->'subject'->>'id' = v.id)
    ORDER BY source_id ASC`;
// One authoritative read of every candidate id (this page's snapshot plus tracked rows) decides eligibility
// for new, tracked and restored uploads together before anything is emitted or recorded.
const ELIGIBLE_ROWS = `SELECT v.id, v.owner, v.owner_username, v.title, v.description, v.thumbnail_url, v.views, v.watch_id,
           v.published_at, v.ready_at, v.created_at
    FROM video_uploads v ${SHARE_JOIN}
    WHERE v.id = ANY($1::text[]) AND ${PUBLIC_WHERE}`;
// Match the event writer and Shares: lock Shared audience before the upload. Audience changes also
// update the upload in the same transaction, including a legacy upload acquiring its first Shares row.
const LOCK_SHARES = `SELECT resource_id FROM shares WHERE service = 'mediahub' AND kind = 'video'
    AND resource_id = ANY($1::text[]) ORDER BY resource_id FOR SHARE`;
const LOCK_UPLOADS = 'SELECT id FROM video_uploads WHERE id = ANY($1::text[]) ORDER BY id FOR SHARE';
const WRITE_RECEIPTS_SQL = `INSERT INTO video_feed_publications (source_id, withdrawn, card_at)
    SELECT source_id, withdrawn, card_at FROM unnest($1::text[], $2::boolean[], $3::text[]) AS sent(source_id, withdrawn, card_at)
    ORDER BY source_id ON CONFLICT (source_id) DO UPDATE SET withdrawn = true
    WHERE EXCLUDED.withdrawn AND NOT video_feed_publications.withdrawn`;
const RESPONSE_GONE = Symbol('feed response closed before delivery');

/** Plain one-line text: HTML blocks and tags, control and bidi characters out, whitespace collapsed, length bounded. */
function cleanText(value, max) {
    let s = String(value == null ? '' : value);
    s = s.replace(/<!--[\s\S]*?-->/g, ' ');
    s = s.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
    s = s.replace(/<[^>]*>/g, ' ');
    s = s.replace(/[<>]/g, '');
    s = s.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
    return s.slice(0, max).trim();
}

function isoOf(...values) {
    for (const value of values) {
        const t = Date.parse(String(value == null ? '' : value));
        if (Number.isFinite(t)) return new Date(t).toISOString();
    }
    return null;
}

function httpsUrl(value, base) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return null;
    try {
        const u = new URL(raw, base);
        return u.protocol === 'https:' ? u.href : null;
    } catch { return null; }
}

/** One public upload row → one feed card, or null when it is malformed. */
function feedItemOf(row, { origin = FALLBACK_ORIGIN, mediaUrl = FALLBACK_ORIGIN } = {}) {
    if (!row || typeof row !== 'object' || !ID_RE.test(String(row.id || ''))) return null;
    const at = isoOf(row.published_at, row.ready_at, row.created_at);
    if (!at) return null;
    const title = cleanText(row.title, 300) || 'Video';
    const description = cleanText(row.description, 480);
    const watchId = WATCH_ID_RE.test(String(row.watch_id || '')) ? String(row.watch_id) : null;
    const path = watchId ? `/watch?v=${watchId}` : `/u/${encodeURIComponent(row.id)}`;
    const actor = {};
    const owner = OWNER_RE.exec(String(row.owner || ''));
    if (owner) actor.subject = owner[1];
    const username = cleanText(row.owner_username, 80);
    if (username && USERNAME_RE.test(username)) actor.name = username;
    const picture = httpsUrl(row.thumbnail_url, mediaUrl);
    const views = Number(row.views);
    return {
        id: String(row.id),
        type: TYPE,
        kind: 'video',
        title,
        ...(description ? { text: description } : {}),
        url: `${origin}${path}`,
        at,
        ...(picture ? { picture } : {}),
        ...(actor.subject || actor.name ? { actor } : {}),
        ...(Number.isSafeInteger(views) && views > 0 ? { counts: { views } } : {}),
    };
}

function clampLimit(value) {
    const asked = Number.parseInt(String(value == null ? DEFAULT_LIMIT : value), 10);
    return Number.isFinite(asked) ? Math.min(MAX_LIMIT, Math.max(1, asked)) : DEFAULT_LIMIT;
}

function sortItems(items) {
    items.sort((a, b) => (Date.parse(b.at) - Date.parse(a.at)) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    return items;
}

/** The newest public uploads, bounded (the shared source clamps to 1..100 too). */
async function list(s, { origin, mediaUrl, limit = DEFAULT_LIMIT } = {}) {
    const n = clampLimit(limit);
    const rows = await s.db.many(SELECT_PAGE, [Math.min(SCAN_CAP, n * 4)]);
    const items = [];
    for (const row of Array.isArray(rows) ? rows : []) {
        const item = feedItemOf(row, { origin, mediaUrl });
        if (item) items.push(item);
    }
    return sortItems(items).slice(0, n);
}

function asRows(rows) {
    return Array.isArray(rows) ? rows : [];
}

/** Snapshot the public page and reconcile previously published uploads; only the HTTP body path may record it. */
async function serve(s, { origin = FALLBACK_ORIGIN, mediaUrl = FALLBACK_ORIGIN, limit = DEFAULT_LIMIT, reply, witness = false } = {}) {
    if (!s || !s.db || typeof s.tx !== 'function' || typeof s.db.many !== 'function' || typeof s.db.query !== 'function') {
        throw new TypeError('serve: store s.tx, s.db.many and s.db.query are required');
    }
    const n = clampLimit(limit);
    // The snapshot reads run before any transaction or lock: a slow read stalls no writer, and a read that
    // fails here fails the poll before any withdrawn receipt can be written from it. Nothing read here is
    // served: the transaction below re-reads eligibility under lock and alone decides the answer.
    const pageRows = await s.db.many(SELECT_PAGE, [Math.min(SCAN_CAP, n * 4)]);
    const found = [];
    for (const row of Array.isArray(pageRows) ? pageRows : []) {
        const item = feedItemOf(row, { origin, mediaUrl });
        if (item) found.push(item);
    }
    sortItems(found);
    const snapshotIds = found.map((item) => item.id);

    const tracked = await s.db.many(TRACKED_SELECT);
    const trackedIds = (Array.isArray(tracked) ? tracked : [])
        .map((tr) => String(tr && tr.source_id))
        .filter((id) => ID_RE.test(id));

    // Re-read every candidate id (this page's snapshot and all tracked rows) in one authoritative statement.
    // A page-snapshot row that became private/removed is not kept by the earlier snapshot, while eligible tied
    // and aged history is still ordered consistently.
    const candidateIds = [...new Set([...snapshotIds, ...trackedIds])];
    const recorded = new Set(tracked.filter(row => row.recorded).map(row => row.source_id));
    // The first served card's time wins over a later published_at (an upload made public through Sharing is
    // first served at ready_at; the editor sets published_at only when it is republished after a withdrawal).
    const cardAt = new Map();
    for (const tr of tracked) {
        const at = tr && tr.card_at != null ? isoOf(tr.card_at) : null;
        if (at) cardAt.set(String(tr.source_id), at);
    }
    const first = new Set(witness ? snapshotIds.filter(id => !recorded.has(id)) : []);
    return await s.tx(async () => {
        if (first.size) {
            // Only this bounded set can acquire a first HTTP receipt. Do not lock the entire feed history.
            await s.db.many(LOCK_SHARES, [[...first]]);
            await s.db.many(LOCK_UPLOADS, [[...first]]);
        }
        const eligibleRows = [];
        if (candidateIds.length) eligibleRows.push(...asRows(await s.db.many(ELIGIBLE_ROWS, [candidateIds])));
        // An id this poll expected to be public (in the snapshot, or tracked with an active receipt) but the
        // locked read omitted is confirmed by a fresh read in the same transaction before it can be withdrawn:
        // one transiently empty read must not empty the feed or write withdrawn receipts. A real removal is
        // missing from the confirming read too and is withdrawn as before.
        const readIds = new Set(eligibleRows.map((row) => String(row && row.id)));
        const expected = new Set([...snapshotIds, ...(Array.isArray(tracked) ? tracked : [])
            .filter((tr) => tr && tr.withdrawn !== true).map((tr) => String(tr.source_id))]);
        const omitted = candidateIds.filter((id) => expected.has(id) && !readIds.has(id));
        if (omitted.length) {
            for (const row of asRows(await s.db.many(ELIGIBLE_ROWS, [omitted]))) {
                const id = String(row && row.id);
                if (readIds.has(id) || !omitted.includes(id)) continue;
                readIds.add(id);
                eligibleRows.push(row);
            }
        }
        const eligible = [];
        for (const row of eligibleRows) {
            const firstAt = row && cardAt.get(String(row.id));
            const item = feedItemOf(firstAt ? { ...row, published_at: firstAt } : row, { origin, mediaUrl });
            if (item) eligible.push(item);
        }
        sortItems(eligible);
        const eligibleById = new Map(eligible.map((item) => [item.id, item]));
        const page = eligible.slice(0, n);
        const itemIds = new Set(page.map((item) => item.id));

        const withdrawn = [];
        const restored = [];
        for (const tr of Array.isArray(tracked) ? tracked : []) {
            const id = String(tr && tr.source_id);
            if (!ID_RE.test(id)) continue;
            if (!eligibleById.has(id)) {
                withdrawn.push({ id, type: TYPE });
            } else if (!itemIds.has(id) && tr.withdrawn === true) {
                // The upload is public again outside this response's page; replay it at its original publication time.
                restored.push(eligibleById.get(id));
            }
        }
        withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
        const withdrawnKeys = new Set(withdrawn.map((w) => `${w.type}:${w.id}`));
        const items = [];
        const seen = new Set();
        for (const item of page) {
            const key = `${item.type}:${item.id}`;
            if (withdrawnKeys.has(key) || seen.has(key)) continue;
            seen.add(key);
            items.push(item);
        }
        sortItems(items);
        const restoredItems = [];
        const restoredSeen = new Set();
        for (const item of restored) {
            const key = `${item.type}:${item.id}`;
            if (withdrawnKeys.has(key) || seen.has(key) || restoredSeen.has(key)) continue;
            restoredSeen.add(key);
            restoredItems.push(item);
        }
        sortItems(restoredItems);

        const out = { items, withdrawn, restored: restoredItems };
        if (reply) await reply(out, async (body) => {
            const wasWithdrawn = new Set(tracked.filter(row => row.withdrawn === true).map(row => row.source_id));
            const active = body.items.filter(item => first.has(item.id));
            const removed = body.withdrawn.filter(item => !wasWithdrawn.has(item.id)).map(item => item.id);
            if (active.length || removed.length) {
                await s.db.query(WRITE_RECEIPTS_SQL, [[...active.map(item => item.id), ...removed], [
                    ...active.map(() => false), ...removed.map(() => true),
                ], [...active.map(item => item.at), ...removed.map(() => null)]]);
            }
        });
        return out;
    });
}

function canReply(res) {
    return !res.headersSent && !res.writableEnded && !res.destroyed;
}

// Stage the receipts first so database errors can still return 503; keep the transaction open
// until Node has finished sending the 200 body. A disconnect before finish rolls back.
function sendBody(res, body) {
    return new Promise((resolve, reject) => {
        const settle = (error) => {
            clearTimeout(timer);
            res.off('finish', finish);
            res.off('close', close);
            res.off('error', settle);
            if (error) reject(error); else resolve();
        };
        const finish = () => settle();
        const close = () => settle(RESPONSE_GONE);
        // A stalled socket must not hold upload/Sharing locks indefinitely.
        const timer = setTimeout(() => { close(); res.destroy(); }, SEND_BUDGET_MS);
        timer.unref();
        res.once('finish', finish);
        res.once('close', close);
        res.once('error', settle);
        try { res.status(200).send(body); }
        catch (err) { settle(err); }
    });
}

function representation(out, origin, limit) {
    const wseen = new Set();
    const withdrawn = [];
    for (const w of Array.isArray(out && out.withdrawn) ? out.withdrawn : []) {
        if (!w || w.type !== TYPE || !ID_RE.test(String(w.id || ''))) continue;
        const key = `${w.type}:${w.id}`;
        if (wseen.has(key)) continue;
        wseen.add(key);
        withdrawn.push({ id: String(w.id), type: TYPE });
    }
    withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
    const withdrawnKeys = new Set(withdrawn.map((w) => `${w.type}:${w.id}`));
    const seen = new Set();
    const items = [];
    for (const x of Array.isArray(out && out.items) ? out.items : []) {
        const it = normaliseItem(x, { origin });
        if (!it) continue;
        const key = `${it.type}:${it.id}`;
        if (withdrawnKeys.has(key) || seen.has(key)) continue;
        seen.add(key);
        items.push(it);
        if (items.length >= limit) break;
    }
    sortItems(items);
    const restored = [];
    const rseen = new Set();
    for (const x of Array.isArray(out && out.restored) ? out.restored : []) {
        const it = normaliseItem(x, { origin });
        if (!it) continue;
        const key = `${it.type}:${it.id}`;
        if (withdrawnKeys.has(key) || seen.has(key) || rseen.has(key)) continue;
        rseen.add(key);
        restored.push(it);
    }
    sortItems(restored);
    return { site: SITE, site_name: cleanText(SITE_NAME, 40) || SITE, items, withdrawn, restored };
}

/** HTTP handler for GET /api/v1/feed/public: public items + explicit withdrawals/restored, ETag/304, CORS and 503. */
function createVideoFeedHandler({ s, config = {}, log = console, now } = {}) {
    if (!s || !s.db) throw new TypeError('createVideoFeedHandler: store is required');
    const origin = /^https:\/\//.test(String(config.video && config.video.url || ''))
        ? String(config.video.url).replace(/\/+$/, '') : FALLBACK_ORIGIN;
    const mediaUrl = /^https:\/\//.test(String(config.media && config.media.publicUrl || ''))
        ? String(config.media.publicUrl).replace(/\/+$/, '') : origin;
    return async function videoFeedHandler(req, res) {
        res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        const limit = clampLimit(req.query && req.query.limit);
        const witness = req.method === 'GET';
        try {
            await serve(s, { origin, mediaUrl, limit, witness, reply: async (out, record) => {
                if (!canReply(res)) throw RESPONSE_GONE;
                const body = representation(out, origin, limit);
                const json = JSON.stringify(body);
                const tag = `"${crypto.createHash('sha1').update(json).digest('base64url').slice(0, 27)}"`;
                // Express's GET/HEAD freshness check handles lists, wildcard and weak validators,
                // and is the same check res.send would use to emit a bodyless 304 on its own.
                res.set('ETag', tag);
                const notModified = req.fresh;
                res.removeHeader('ETag');
                const sendHeaders = () => res.set({ 'Cache-Control': 'public, no-cache', ETag: tag });
                if (notModified) return sendHeaders().status(304).end();
                const generated = typeof now === 'function' ? new Date(Number(now()) || Date.now()).toISOString()
                    : (typeof s.iso === 'function' ? s.iso() : new Date().toISOString());
                const wire = `${json.slice(0, -1)},"generated_at":"${generated}"}`;
                if (!witness) return sendHeaders().status(200).send(wire);
                await record(body);
                if (!canReply(res)) throw RESPONSE_GONE;
                sendHeaders();
                await sendBody(res, wire);
            } });
        } catch (err) {
            if (err === RESPONSE_GONE) return;
            if (log && log.warn) log.warn(`[feed-source] ${SITE}: ${err && err.message}`);
            if (!canReply(res)) return;
            res.set('Cache-Control', 'no-store');
            return res.status(503).send(JSON.stringify({ error: 'The list is not available right now', code: 'feed.unavailable' }));
        }
    };
}

module.exports = { createVideoFeedHandler, feedItemOf, serve, list, cleanText, SITE, SITE_NAME, FALLBACK_ORIGIN, FEED_PATH };
