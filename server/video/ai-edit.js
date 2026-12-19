'use strict';

/**
 * The AI edit of an OpenVibe.Video upload: OpenVibe.AI's media.analyze on the finished video (local speech-to-text with
 * whisper.cpp, scene and loudness signals, highlights and an overview from a local model; never a paid overview here,
 * allow_paid false) and, since 12-12, what the picture shows: a frame of each scene through the vision route Live's
 * stream frames use (vision: true; the owner: uploads should have "all the AI analysis … like our live shit does",
 * a silent video got only measurements). Its results become:
 *   captions   the transcript as WebVTT (/u/:id/captions.vtt), a track on the player
 *   chapters   the highlights in time order, each named by what was said (/u/:id/chapters.vtt and a list)
 *   overview   a short description, labelled as written by AI, which the owner may take as the video's description
 *
 * Media gives AI a signed URL to read (private videos too); AI keeps nothing of the video but the run. One run per
 * attempt, keyed (media-hub.video.analyze:<id>:<attempt>): a run still going after a minute is read again by its id on
 * the next sweeps (GET /api/v1/runs/:id; posting again would carry a new signed URL, which AI refuses under the same
 * key), never started twice. A failure waits and retries (up to 4 attempts).
 *
 *   sweep()          every few minutes: queue ready uploads that have no AI row, then work the due rows (2 at a time)
 *   forUpload(row)   the AI row of an upload, parsed (or null)
 */
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { createHash } = require('crypto');
const { effectiveUploadChapters, normaliseStoredChapters } = require('./upload-chapters');
// AI text is stored as written: describing people is fine (owner, 2026-10-31). The overview is shown, indexed and
// offered as the description.

const MAX_ATTEMPTS = 4;
// Attempts in all for a summary that is more than measurements. 16 since 12-12: the uploads that had only measurements
// (a silent video) get four more tries, now that the analysis also looks at the picture.
const RETRY_SUMMARY = 16;

/**
 * A summary no model wrote (OpenVibe.AI's extractive fallback, "Length analysed: …": the model on the shared node did not
 * answer) is asked for again: 30 minutes after, then 1, 2, 4, 8, 16 hours, then daily, up to RETRY_SUMMARY attempts in
 * all (11-18: the owner's video showed the analyser's measurements; the local models run on the node via Link, so a
 * blip there must not cost a day). The captions and chapters stay until the new run lands. → how many were queued.
 */
async function requeueSummaries(s) {
    const rows = await s.db.many(`SELECT upload_id, attempts, updated_at FROM video_upload_ai
                                   WHERE status = 'done' AND overview LIKE 'Length analysed:%' AND attempts < $1`, [RETRY_SUMMARY]);
    let n = 0;
    for (const r of rows) {
        const wait = Math.min(24 * 60, 30 * 2 ** Math.max(0, Number(r.attempts || 1) - 1)) * 60_000;
        if (Date.parse(r.updated_at) + wait > s.now()) continue;
        await s.db.query("UPDATE video_upload_ai SET status = 'queued', next_at = NULL, updated_at = $1 WHERE upload_id = $2 AND status = 'done'", [s.iso(), r.upload_id]);
        n++;
    }
    return n;
}
const parse = (v, d) => { if (v == null) return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return d; } };
const clean = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

/** Highlights → chapters: in time order, at least 20 s apart, each named by the words said there. */
function chaptersOf(highlights) {
    const list = (Array.isArray(highlights) ? highlights : [])
        .filter((h) => h && Number.isFinite(Number(h.start)))
        .map((h) => ({ start: Math.max(0, Math.round(Number(h.start))), title: clean(h.excerpt, 70) || 'Highlight' }))
        .sort((a, b) => a.start - b.start);
    const out = [];
    for (const c of list) if (!out.length || c.start - out[out.length - 1].start >= 20) out.push(c);
    if (out.length && out[0].start > 0) out.unshift({ start: 0, title: 'Start' });
    return out.slice(0, 30);
}

/** Highlights as the AI cut's reel wants them: start, end and score, in time order (at most 10). */
function highlightsOf(highlights) {
    return (Array.isArray(highlights) ? highlights : [])
        .filter((h) => h && Number.isFinite(Number(h.start)) && Number.isFinite(Number(h.end)) && Number(h.end) > Number(h.start))
        .map((h) => ({ start: Math.max(0, Number(h.start)), end: Number(h.end), score: Number(h.score) || 0, excerpt: clean(h.excerpt, 120) }))
        .sort((a, b) => a.start - b.start)
        .slice(0, 10);
}

/** Canonical capped language tag or null (M35): Intl canonical form, shape-checked -- one
 *  validator end to end; junk never becomes a cache key, a track label, or AI work. The
 *  M32 captions code calls it canonicalLang; both names are the same function. */
function canonicalTag(v) {
    const raw = String(v || '').trim();
    if (!raw || raw.length > 35) return null;
    try {
        const [c] = Intl.getCanonicalLocales(raw);
        return c && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(c) ? c : null;
    } catch { return null; }
}
const canonicalLang = canonicalTag;

/** The transcript revision a translation entry is versioned by: any reanalysis that changes
 *  words, timings OR the source language sent to the translator changes it (02:18 -- a
 *  language-only correction must not reuse translations made from the old source language),
 *  so stale translations miss and idempotency keys rotate. */
function sourceLangOf(ai) {
    // One normalization for the revision hash AND the provider request (02:29):
    // equivalent tags ('en', 'en-US', 'EN') are the same source language.
    return String((ai && ai.language) || 'en').split('-')[0].toLowerCase() || 'en';
}
function transcriptRev(ai) {
    return createHash('sha256').update(JSON.stringify({ segments: (ai && ai.segments) || [], language: sourceLangOf(ai) })).digest('hex').slice(0, 16);
}

function createAiEdit({ s, media, config, fetchImpl = globalThis.fetch, log = console, indexnow = null, events = null }) {
    const url = String(config.ai.internalUrl || '').replace(/\/+$/, '');
    const enabled = Boolean(url && config.oauth.clientSecret && config.ai.videoAnalysis);
    const tokens = enabled ? createServiceTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.ai', fetch: fetchImpl,
    }) : null;

    // A job either is stale (drop it) or hit a transient read failure (keep it pending,
    // 07:07): conflating the two deleted queued work on a database blip.
    const STALE_JOB = Symbol('stale-caption-job');
    const TRANSIENT_JOB = Symbol('transient-caption-job');
    async function run(input, idempotencyKey, target, workflow = 'media.analyze', beforeDispatch = null) {
        const token = await tokens.getToken();
        // Revalidated AFTER the credential wait, immediately before dispatch (07:07):
        // content removed while the token was fetched must still not be sent.
        if (beforeDispatch) {
            const verdict = await beforeDispatch();
            if (verdict === TRANSIENT_JOB) return TRANSIENT_JOB;
            if (verdict !== true) return STALE_JOB;
        }
        const res = await fetchImpl(`${url}/api/v1/runs?wait=60000`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ workflow, input, target, idempotency_key: idempotencyKey }),
            signal: AbortSignal.timeout(75_000),
        });
        const body = await res.json().catch(() => null);
        // An OpenVibe.AI from before media.analyze could see (12-12) refuses the vision input: the analysis goes on without
        // it (speech, scenes, the overview), and the next attempt asks again. Either service may deploy first.
        if (res.status === 422 && input.vision && /vision/.test(JSON.stringify(body || {}))) {
            const { vision, ...rest } = input;
            return await run(rest, `${idempotencyKey}:no-vision`, target, workflow, beforeDispatch);
        }
        if (!res.ok && res.status !== 202) throw new Error(`OpenVibe.AI answered ${res.status}${body && body.code ? ` (${body.code})` : ''}`);
        return body && body.run;
    }

    /** A run this service started, as it is now. */
    async function read(runId) {
        const token = await tokens.getToken();
        const res = await fetchImpl(`${url}/api/v1/runs/${encodeURIComponent(runId)}`, {
            headers: { Accept: 'application/json', Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) throw new Error(`OpenVibe.AI answered ${res.status}${body && body.code ? ` (${body.code})` : ''}`);
        return body && body.run;
    }

    const later = (minutes) => new Date(s.now() + minutes * 60_000).toISOString();
    const save = (id, patch, db = s.db) => {
        const cols = Object.keys(patch);
        return db.query(`UPDATE video_upload_ai SET ${cols.map((c, i) => `${c} = $${i + 3}`).join(', ')}, updated_at = $2 WHERE upload_id = $1`, [id, s.iso(), ...cols.map((c) => patch[c])]);
    };

    // Use one database snapshot for effective audience, canonical address and chapters.
    // Sharing owns the audience when a share row exists; legacy uploads use their visibility.
    // The same proof is checked atomically when recording that the acknowledged set is done.
    const announceUpload = `video_uploads u LEFT JOIN shares sh
        ON sh.service = 'mediahub' AND sh.kind = 'video' AND sh.resource_id = u.id`;
    const canAnnounce = () => Boolean(indexnow && indexnow.enabled && (indexnow.ping || indexnow.pingSoon));
    const chapterOffset = (c) => {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
        const off = c.offset_seconds ?? c.start;
        return typeof off === 'number' && Number.isFinite(off) && off >= 0 ? off : null;
    };
    const chaptersArrayValid = (raw) => Array.isArray(raw) && raw.every((c) => chapterOffset(c) !== null);
    async function announcementProof(id) {
        // Same effective chapter list as the watch page, sitemap and chapters.vtt: creator-saved chapters first,
        // else the finished AI analysis. A verified public upload with zero chapters still proves the bare watch
        // URL; malformed chapter data fails closed. The public audience is checked in this same read.
        const row = await s.db.maybe(`SELECT a.chapters, c.chapters AS saved_chapters, u.watch_id, u.duration_seconds,
            a.status AS ai_status, u.visibility AS legacy_visibility,
            u.status AS upload_status, u.state AS upload_state, sh.audience AS share_audience
            FROM ${announceUpload}
            LEFT JOIN video_upload_chapters c ON c.upload_id = u.id
            LEFT JOIN video_upload_ai a ON a.upload_id = u.id
            WHERE u.id = $1`, [id]);
        if (!row) return null;
        if (row.upload_status !== 'ready' || row.upload_state !== 'active') return null;
        const audience = row.share_audience != null ? row.share_audience : row.legacy_visibility;
        if (audience !== 'public') return null;
        const own = normaliseStoredChapters(row.saved_chapters, row.duration_seconds);
        let chapters = [], raw = [], source = 'none';
        if (own) {
            raw = parse(row.saved_chapters, null);
            if (!Array.isArray(raw)) return null;
            chapters = own;
            source = 'saved';
        } else {
            const rawAi = parse(row.chapters, null);
            if (row.chapters != null && !chaptersArrayValid(rawAi)) return null;
            if (row.ai_status === 'done') {
                if (!Array.isArray(rawAi)) return null;
                chapters = effectiveUploadChapters({ saved: null, ai: rawAi, aiDone: true, durationSeconds: row.duration_seconds });
                raw = rawAi;
                source = 'ai';
            }
        }
        if (chapters.some((c) => chapterOffset(c) === null)) return null;
        return { chapters, rawChapters: raw, source, watchId: row.watch_id, duration: row.duration_seconds };
    }
    async function markAnnounced(id, generation, proof) {
        const iso = s.iso();
        const rawJson = JSON.stringify(proof.rawChapters);
        return s.db.tx(async (db) => {
            // Take the optional legacy AI lock first (analysis commits AI before its queue row).
            // Its presence/status is NOT a precondition to completing a creator announcement.
            const ai = proof.source !== 'none'
                ? await db.maybe('SELECT status FROM video_upload_ai WHERE upload_id = $1 FOR UPDATE', [id]) : null;
            let queued;
            if (proof.source === 'saved') {
                queued = await db.maybe(`UPDATE video_upload_announce q SET state = 'done', next_at = NULL, updated_at = $2
                    FROM video_uploads u
                    JOIN video_upload_chapters c ON c.upload_id = u.id
                    LEFT JOIN shares sh ON sh.service = 'mediahub' AND sh.kind = 'video' AND sh.resource_id = u.id
                    WHERE q.upload_id = $1 AND u.id = q.upload_id AND q.generation = $5 AND q.state = 'pending'
                      AND u.state = 'active' AND u.status = 'ready' AND COALESCE(sh.audience, u.visibility) = 'public'
                      AND c.chapters = $3::jsonb AND u.watch_id IS NOT DISTINCT FROM $4
                      AND u.duration_seconds IS NOT DISTINCT FROM $6 RETURNING q.upload_id`,
                [id, iso, rawJson, proof.watchId, generation, proof.duration]);
            } else if (proof.source === 'ai') {
                queued = await db.maybe(`UPDATE video_upload_announce q SET state = 'done', next_at = NULL, updated_at = $2
                    FROM video_uploads u
                    JOIN video_upload_ai a ON a.upload_id = u.id
                    LEFT JOIN shares sh ON sh.service = 'mediahub' AND sh.kind = 'video' AND sh.resource_id = u.id
                    WHERE q.upload_id = $1 AND u.id = q.upload_id AND q.generation = $5 AND q.state = 'pending'
                      AND u.state = 'active' AND u.status = 'ready' AND COALESCE(sh.audience, u.visibility) = 'public'
                      AND a.status = 'done' AND a.chapters = $3::jsonb
                      AND NOT EXISTS (SELECT 1 FROM video_upload_chapters c WHERE c.upload_id = u.id)
                      AND u.watch_id IS NOT DISTINCT FROM $4 AND u.duration_seconds IS NOT DISTINCT FROM $6
                    RETURNING q.upload_id`, [id, iso, rawJson, proof.watchId, generation, proof.duration]);
            } else {
                queued = await db.maybe(`UPDATE video_upload_announce q SET state = 'done', next_at = NULL, updated_at = $2
                    FROM video_uploads u
                    LEFT JOIN shares sh ON sh.service = 'mediahub' AND sh.kind = 'video' AND sh.resource_id = u.id
                    WHERE q.upload_id = $1 AND u.id = q.upload_id AND q.generation = $4 AND q.state = 'pending'
                      AND u.state = 'active' AND u.status = 'ready' AND COALESCE(sh.audience, u.visibility) = 'public'
                      AND u.watch_id IS NOT DISTINCT FROM $3 AND u.duration_seconds IS NOT DISTINCT FROM $5
                      AND NOT EXISTS (SELECT 1 FROM video_upload_chapters c WHERE c.upload_id = u.id)
                      AND NOT EXISTS (SELECT 1 FROM video_upload_ai a WHERE a.upload_id = u.id AND a.status = 'done')
                    RETURNING q.upload_id`, [id, iso, proof.watchId, generation, proof.duration]);
            }
            if (!queued) return false;
            if (ai && ai.status === 'done') {
                await db.query("UPDATE video_upload_ai SET announce_state = 'done', announce_at = $2, updated_at = $2 WHERE upload_id = $1", [id, iso]);
            }
            return true;
        });
    }

    /** Enqueue inside the caller's state transaction (no network call here). */
    async function enqueueAnnouncement(id, db = s.db) {
        await db.query(`INSERT INTO video_upload_announce (upload_id, state, attempts, next_at, updated_at)
            VALUES ($1, 'pending', 0, NULL, $2)
            ON CONFLICT (upload_id) DO UPDATE SET state = 'pending', attempts = 0, next_at = NULL,
                generation = video_upload_announce.generation + 1, updated_at = EXCLUDED.updated_at`,
        [id, s.iso()]);
    }

    async function scheduleAnnounceRetry(id, generation, nextAt, { permanent = false } = {}) {
        const iso = s.iso();
        await s.db.tx(async (db) => {
            const ai = await db.maybe('SELECT status FROM video_upload_ai WHERE upload_id = $1 FOR UPDATE', [id]);
            const row = await db.maybe(`UPDATE video_upload_announce SET next_at = $2, attempts = attempts + 1, updated_at = $3
                WHERE upload_id = $1 AND generation = $4 AND state = 'pending' RETURNING upload_id`, [id, nextAt, iso, generation]);
            if (!row || !ai || ai.status !== 'done') return;
            if (permanent) {
                await db.query("UPDATE video_upload_ai SET announce_state = 'pending', announce_at = $2, updated_at = $2 WHERE upload_id = $1", [id, nextAt]);
            } else {
                await db.query('UPDATE video_upload_ai SET announce_at = $2 WHERE upload_id = $1', [id, nextAt]);
            }
        }).catch(() => {}); // The generation stays pending when the retry stamp cannot be written.
    }

    /** Announce only the proved current public watch page and chapter URLs. Failed reads,
     *  changed snapshots and unsent chunks stay pending; a permanent refusal backs off. */
    async function announce(id, generation) {
        if (!canAnnounce()) return false;
        try {
            const base = String(config.video.url || '').replace(/\/+$/, '');
            if (!base) return false;
            const urlsOf = (proof) => {
                const at = proof.watchId ? `/watch?v=${proof.watchId}` : `/u/${id}`;
                const cut = at.includes('?') ? '&' : '?';
                return [`${base}${at}`, ...proof.chapters.slice(0, 200).map((c) => `${base}${at}${cut}t=${chapterOffset(c)}`)];
            };
            let proof = await announcementProof(id);
            if (!proof) return false;
            let all = urlsOf(proof);
            let snapshotKey = all.join('\n');
            // One POST's verdict: accepted (the real client's {sent} covers it, a cooldown
            // skip already went out inside the window, a fake's count covers it, or no
            // verdict came back), permanent (4xx other than 429: stop, the sweep backs the
            // row off instead of re-POSTing it every few minutes), or retryable.
            const verdictOf = (r, n) => {
                if (typeof r === 'number') return r >= n ? 'ok' : 'retry';
                if (r && typeof r === 'object') {
                    if (typeof r.sent === 'number') {
                        if (r.sent >= n || r.skipped === 'cooldown') return 'ok';
                        const st = Number(r.status);
                        return Number.isFinite(st) && st >= 400 && st < 500 && st !== 429 ? 'permanent' : 'retry';
                    }
                    return 'ok';
                }
                return 'ok';
            };
            let restarts = 0;
            for (let i = 0; i < all.length; i += 100) {
                let sent = false;
                let permanent = false;
                let restarted = false;
                for (let attempt = 0; attempt < 3 && !sent && !permanent && !restarted; attempt++) {
                    // Re-proved before every actual POST (01:10). The URLs are rebuilt from
                    // that fresh row (01:44), but if the rebuilt list differs from the
                    // snapshot this announce started with, the announce RESTARTS from chunk
                    // zero on the new list (01:52) -- resuming at the old offset into a
                    // changed URL/chapter set would skip or repeat the wrong slice. The
                    // client itself never retries blind (retries: 0 in server/app.js).
                    proof = await announcementProof(id);
                    if (!proof) return false;
                    const rebuilt = urlsOf(proof);
                    if (rebuilt.join('\n') !== snapshotKey) {
                        if (i > 0) {
                            if (++restarts > 2) return false;
                            all = rebuilt;
                            snapshotKey = all.join('\n');
                            restarted = true;
                            break;
                        }
                        all = rebuilt;
                        snapshotKey = all.join('\n');
                    }
                    const chunk = all.slice(i, i + 100);
                    if (indexnow.ping) {
                        let verdict = 'retry';
                        try { verdict = verdictOf(await indexnow.ping(chunk), chunk.length); }
                        catch { verdict = 'retry'; }
                        if (verdict === 'ok') sent = true;
                        else if (verdict === 'permanent') permanent = true;
                        else log.warn('[Video IndexNow] ping attempt was not accepted');
                    } else { indexnow.pingSoon(chunk); sent = true; }
                }
                if (restarted) { i = -100; continue; }
                if (permanent) return 'permanent';
                if (!sent) return false;
            }
            return await markAnnounced(id, generation, proof);
        } catch { /* The durable queue keeps the generation pending. */ return false; }
    }

    /** Creator chapter edits/clears: queue durably (independent of AI rows) and return without waiting on IndexNow. */
    async function announceChapters(id, db = s.db) {
        if (!canAnnounce()) return false;
        await enqueueAnnouncement(id, db);
        return true;
    }

    /** Resume queued announcements whose chunks never landed: each sweep takes the oldest due rows
     *  (bounded), re-announces from the stored effective chapters under the same per-POST eligibility
     *  proofs, and persists the outcome -- done only when the sent version is still current. */
    async function drainAnnouncements() {
        if (!canAnnounce()) return 0;
        let rows = [];
        try {
            rows = await s.db.many(`SELECT upload_id, generation FROM video_upload_announce
                                    WHERE state = 'pending' AND (next_at IS NULL OR next_at <= $1)
                                    ORDER BY attempts ASC, next_at ASC NULLS FIRST, updated_at ASC LIMIT 10`, [s.iso()]) || [];
        } catch { return 0; }
        let sent = 0;
        for (const row of rows) {
            const id = row.upload_id;
            const upload = await s.db.maybe('SELECT * FROM video_uploads WHERE id = $1', [id]);
            if (!upload || upload.state === 'removed' || upload.status !== 'ready') {
                await s.db.query(`UPDATE video_upload_announce q SET state = 'done', next_at = NULL, updated_at = $2
                    WHERE q.upload_id = $1 AND q.generation = $3 AND q.state = 'pending'
                      AND NOT EXISTS (SELECT 1 FROM video_uploads u WHERE u.id = q.upload_id AND u.state <> 'removed' AND u.status = 'ready')`,
                [id, s.iso(), row.generation]).catch(() => {});
                continue;
            }
            const announced = await announce(id, row.generation);
            if (announced === true) sent++;
            else if (announced === 'permanent') await scheduleAnnounceRetry(id, row.generation, later(60), { permanent: true });
            else await scheduleAnnounceRetry(id, row.generation, s.iso());
        }
        return sent;
    }

    async function work(ai) {
        const upload = await s.db.maybe('SELECT * FROM video_uploads WHERE id = $1', [ai.upload_id]);
        if (!upload || upload.state === 'removed' || upload.status !== 'ready') return save(ai.upload_id, { status: 'failed', error: 'The video is gone.', next_at: null });
        // A run still going is read again by its id; a new attempt starts a run under a new key.
        const joining = ai.status === 'running' && Boolean(ai.run_id);
        const attempt = ai.status === 'running' ? ai.attempts : ai.attempts + 1;
        if (ai.status !== 'running') await save(ai.upload_id, { status: 'running', attempts: attempt, next_at: later(15) });
        try {
            let r;
            if (joining) r = await read(ai.run_id);
            else {
                const signed = await media.vodSignedUrl(upload.media_vod_id, 6 * 3600);
                if (!signed.ok || !signed.data || !signed.data.url) throw new Error(`Media gave no readable URL (${signed.code || signed.status})`);
                r = await run({ media_url: signed.data.url, language: 'auto', allow_paid: false, vision: true }, `media-hub.video.analyze:${upload.id}:${attempt}`, { service: 'media-hub', type: 'video', id: upload.id });
            }
            // Still going after the minute's wait: look again on the next sweep or two (an analysis takes a few minutes).
            if (r && (r.status === 'queued' || r.status === 'running')) return save(ai.upload_id, { run_id: r.id || null, next_at: later(2) });
            const out = r && r.status === 'succeeded' && r.output;
            if (!out || !out.transcript || !Array.isArray(out.transcript.segments)) throw new Error((r && r.error && (r.error.code || r.error.detail)) || (r && r.status) || 'no result');
            const segments = out.transcript.segments.filter((x) => x && Number.isFinite(Number(x.start)) && Number.isFinite(Number(x.end)) && clean(x.text, 500))
                .map((x) => ({ start: Number(x.start), end: Number(x.end), text: clean(x.text, 500) })).slice(0, 5000);
            const chapters = chaptersOf(out.highlights);
            const patch = {
                status: 'done', run_id: r.id || null, error: null, next_at: null, announce_state: 'pending', announce_at: null,
                overview: out.overview && out.overview.text ? (clean(out.overview.text, 1500).trim() || null) : null,
                chapters: JSON.stringify(chapters), segments: JSON.stringify(segments),
                highlights: JSON.stringify(highlightsOf(out.highlights)),
                language: out.transcript.language ? clean(out.transcript.language, 8) : null,
                tags: JSON.stringify((Array.isArray(out.tags) ? out.tags : []).map((t) => clean(t, 40).toLowerCase()).filter(Boolean).slice(0, 12)),
                seen: JSON.stringify((Array.isArray(out.seen) ? out.seen : []).filter((f) => f && Number.isFinite(Number(f.t)) && clean(f.description, 400))
                    .map((f) => ({ t: Number(f.t), description: clean(f.description, 400) })).slice(0, 8)),
            };
            try {
                return await s.db.tx(async (db) => {
                    const saved = await save(ai.upload_id, patch, db);
                    await announceChapters(ai.upload_id, db);
                    // plan-ai-activity-1217: one counts-only ai.activity event for a public ready upload whose
                    // AI analysis just landed (never private/members work; no title, words, owner or media id).
                    if (events) {
                        const vis = await db.maybe(`SELECT u.visibility, sh.audience AS share_audience FROM video_uploads u
                            LEFT JOIN shares sh ON sh.service = 'mediahub' AND sh.kind = 'video' AND sh.resource_id = u.id
                            WHERE u.id = $1`, [ai.upload_id]);
                        const audience = vis ? (vis.share_audience != null ? vis.share_audience : vis.visibility) : null;
                        if (audience === 'public') {
                            await events.emit({
                                event_type: 'ai.activity', version: 1,
                                actor: { type: 'service', id: 'media-hub' }, subject: { type: 'video', id: String(ai.upload_id) },
                                visibility: 'internal', priority: 'low',
                                payload: { kind: 'ai_run', site: 'media', at: new Date(Math.floor(s.now() / 60000) * 60000).toISOString(), counts: { actions: 1 }, actor: null },
                            });
                        }
                    }
                    return saved;
                });
            } catch (err) {
                // The finished analysis and queue entry both rolled back. Retry storing the same run
                // rather than consuming an AI attempt (including on the last allowed attempt).
                log.warn(`[OpenVibe.Video] could not store AI edit of ${ai.upload_id}:`, err.message);
                return await save(ai.upload_id, { run_id: r.id || ai.run_id || null, next_at: later(2) }).catch(() => null);
            }
        } catch (err) {
            log.warn(`[OpenVibe.Video] AI edit of ${ai.upload_id} (attempt ${attempt}):`, err.message);
            // Asked again only for a model's summary (the first run's was the analyser's facts): a failure keeps what that
            // run made (captions, chapters) and waits for the next day's ask.
            if (ai.segments != null && /^Length analysed:/.test(String(ai.overview || ''))) return save(ai.upload_id, { status: 'done', error: clean(err.message, 300), next_at: null });
            const done = attempt >= MAX_ATTEMPTS;
            return save(ai.upload_id, { status: done ? 'failed' : 'queued', error: clean(err.message, 300), next_at: done ? null : later(2 ** attempt * 5) });
        }
    }

    let sweeping = false;
    async function sweep() {
        if (sweeping) return 0;
        sweeping = true;
        try {
            let due = [];
            if (enabled) {
                await s.db.query(`INSERT INTO video_upload_ai (upload_id, status, updated_at)
                                  SELECT u.id, 'queued', $1 FROM video_uploads u LEFT JOIN video_upload_ai a ON a.upload_id = u.id
                                   WHERE u.status = 'ready' AND u.state <> 'removed' AND a.upload_id IS NULL
                                  ON CONFLICT DO NOTHING`, [s.iso()]);
                await requeueSummaries(s);
                due = await s.db.many(`SELECT * FROM video_upload_ai WHERE status IN ('queued', 'running') AND (next_at IS NULL OR next_at <= $1)
                                       ORDER BY updated_at LIMIT 2`, [s.iso()]);
                for (const ai of due) await work(ai);
            }
            // Upload announcements have their own durable queue and drain even when AI is off.
            await drainAnnouncements();
            if (enabled) await drainTranslations().catch(() => {});
            return due.length;
        } finally { sweeping = false; }
    }

    /**
     * Caption translations for one upload (M32): the cached per-language segments.
     * A web GET NEVER spends AI budget synchronously (Review 7): a cache miss serves null
     * (callers 404 in that language) and, when mayQueue is set (a signed-in, may-see ask),
     * enqueues a pending row the ai-edit sweep drains boundedly (drainTranslations).
     * Entries are versioned by transcript revision (Review 6): only state='done' rows at the
     * current revision serve. The caller has already applied the upload's visibility gate.
     */
    /** Ready segments, [] when this ask queued the job (mayQueue), or null when no job was queued. */
    async function translationsFor(row, ai, lang, opts = {}) {
        const canon = canonicalLang(lang);
        if (!canon) return null;
        // The authoritative revision is computed INSIDE this call, from the stored AI row
        // (01:44) -- never from the caller's snapshot: a slow ask carrying an old transcript
        // revision must neither overwrite a newer pending job nor claim queued for a
        // revision that is no longer current. No stored row, no job.
        // One snapshot for revision + cache row (02:29): separate reads could pair a
        // fresh AI revision with a caption row read before a reanalysis committed
        // (or the reverse) and acknowledge obsolete work. REPEATABLE READ holds both
        // reads to the same instant.
        let rev;
        try {
            const snap = await s.db.tx(async (t) => {
                const cur = await t.maybe('SELECT segments, language FROM video_upload_ai WHERE upload_id = $1', [row.id]);
                if (!cur) return null;
                const r = transcriptRev({ segments: parse(cur.segments, []), language: cur.language });
                const hit = await t.maybe("SELECT segments FROM video_upload_captions WHERE upload_id = $1 AND lang = $2 AND rev = $3 AND state = 'done'", [row.id, canon, r]);
                return { rev: r, hit };
            }, { isolation: 'repeatable read' });
            if (!snap) return null;
            rev = snap.rev;
            if (snap.hit) return parse(snap.hit.segments, []);
        } catch { return null; }
        if (!enabled || !opts.mayQueue || !ai || !Array.isArray(ai.segments) || !ai.segments.length) return null;
        try {
            // Locked recheck through the write (01:52, hardened 02:08): the AI row is
            // taken FOR UPDATE and its revision recomputed under the lock, so a newer
            // analysis (whose UPDATE waits on this lock, or already landed) can never
            // be overtaken by this older ask -- on real PostgreSQL the INSERT..SELECT
            // stamp check alone lost that race after the conflict wait, replacing the
            // newer pending revision. A changed revision aborts the job (rejected);
            // the next ask re-reads the current revision.
            const queued = await s.db.tx(async (t) => {
                const locked = await t.maybe('SELECT segments, language, updated_at FROM video_upload_ai WHERE upload_id = $1 FOR UPDATE', [row.id]);
                if (!locked) return false;
                if (transcriptRev({ segments: parse(locked.segments, []), language: locked.language }) !== rev) return false;
                await t.query(
                    `INSERT INTO video_upload_captions (upload_id, lang, rev, segments, created_at, state)
                     VALUES ($1, $2, $3, '[]', $4, 'pending')
                     ON CONFLICT (upload_id, lang) DO UPDATE SET rev = EXCLUDED.rev, segments = '[]', created_at = EXCLUDED.created_at, state = 'pending'
                     WHERE video_upload_captions.rev <> EXCLUDED.rev`,
                    [row.id, canon, rev, s.iso()],
                );
                return true;
            });
            if (!queued) return null;
        } catch { return null; /* the queue did not take the job: say so, never claim queued */ }
        // Report only what the write actually left behind (01:44): pending at the current
        // revision is queued, done at it is ready, anything else is rejected -- a lost race
        // against a newer revision must not surface as a successful queueing.
        try {
            // Bound to the CURRENT AI revision in ONE snapshot with the caption row
            // (02:18, hardened 02:29): a reanalysis landing between the enqueue and
            // this read makes the queued row stale work -- report rejected, never
            // queued/ready for a revision that is no longer current.
            const snap = await s.db.tx(async (t) => {
                const nowRow = await t.maybe('SELECT segments, language FROM video_upload_ai WHERE upload_id = $1', [row.id]);
                const left = await t.maybe('SELECT segments, state, rev FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [row.id, canon]);
                return { nowRow, left };
            }, { isolation: 'repeatable read' });
            if (!snap.nowRow || transcriptRev({ segments: parse(snap.nowRow.segments, []), language: snap.nowRow.language }) !== rev) return null;
            const left = snap.left;
            if (!left || left.rev !== rev) return null;
            if (left.state === 'done') return parse(left.segments, []);
            return left.state === 'pending' ? [] : null;
        } catch { return null; }
    }

    /** Translate one upload's segments into lang through ai.translate (chunked at the
     *  workflow's 120 texts per call), versioned by transcript revision. Null on any
     *  refusal or mismatched reply. Only the sweep's drain calls this — never a web GET. */
    async function translateChunked(uploadId, ai, canon, rev, stillCurrent = null) {
        const sourceLang = sourceLangOf(ai);
        const segs = ((ai && ai.segments) || []).filter((x) => x && Number.isFinite(Number(x.start)) && Number.isFinite(Number(x.end)) && Number(x.end) > Number(x.start) && typeof x.text === 'string' && x.text.trim());
        if (!segs.length) return null;
        const out = segs.map((x) => ({ start: Number(x.start), end: Number(x.end), text: x.text }));
        try {
            for (let i = 0; i < out.length; i += 120) {
                // Recheck immediately before EVERY dispatch (05:46): while an earlier
                // chunk ran, the upload may have been removed or the transcript
                // reanalysed -- the old transcript must not be sent on.
                const cur = stillCurrent ? await stillCurrent() : true;
                if (cur === TRANSIENT_JOB) return TRANSIENT_JOB;
                if (!cur) return STALE_JOB;
                const chunk = out.slice(i, i + 120);
                const r = await run(
                    { object_id: `video-upload:${uploadId}`, lang: canon, source_lang: sourceLang, texts: chunk.map((x) => x.text) },
                    `media-hub.captions.translate:${uploadId}:${canon}:${rev}:${Math.floor(i / 120)}`,
                    { service: 'media-hub', type: 'video', id: uploadId },
                    'ai.translate',
                    stillCurrent ? () => stillCurrent() : null,
                );
                if (r === STALE_JOB) return STALE_JOB;
                if (r === TRANSIENT_JOB) return TRANSIENT_JOB;
                const translations = r && r.output && r.output.translations;
                if (!Array.isArray(translations) || translations.length !== chunk.length) return null;
                chunk.forEach((x, j) => { x.translation = String(translations[j]); });
            }
        } catch (e) {
            log.warn(`[video-ai] captions translate ${uploadId}/${canon}: ${e && e.message}`);
            return null;
        }
        return out;
    }

    /** Drain up to 2 pending caption translations (bounded AI spend per sweep tick).
     *  Before spending, authority is RECHECKED (Review 8): the upload must still be ready
     *  and not removed and its AI row still done — a removed upload's queue row is dropped.
     *  The prerequisites are filtered in the SELECT itself (21:53): rows whose upload is not
     *  ready or whose AI row is not done yet never occupy the bounded selection, so they
     *  cannot starve the rows behind them tick after tick; they are picked up once their
     *  prerequisites hold. A pending row whose transcript revision moved on (reanalysis) is
     *  dropped stale, and completion/deletion are conditional on the SAME revision the spend
     *  was for. A failed translation stays pending for the next tick. Returns how many landed. */
    // Bounded retries per pending row (20:53), in-process: two always-failing translations must
    // not starve every row behind them tick after tick. Keyed by upload|lang|rev; process restart
    // resets the count, which only ever grants a few extra tries, never unbounded spend per tick.
    const translateAttempts = new Map();
    async function drainTranslations() {
        if (!enabled) return 0;
        let rows = [];
        try {
            rows = await s.db.many(`SELECT c.upload_id, c.lang, c.rev, a.segments AS ai_segments, a.language, u.status AS upload_status, u.state AS upload_state, a.status AS ai_status
                FROM video_upload_captions c
                JOIN video_upload_ai a ON a.upload_id = c.upload_id
                JOIN video_uploads u ON u.id = c.upload_id
                WHERE c.state = 'pending' AND u.state <> 'removed' AND u.status = 'ready' AND a.status = 'done' ORDER BY c.created_at ASC LIMIT 2`) || [];
        } catch { return 0; }
        const dropPending = (r) => s.db.query("DELETE FROM video_upload_captions WHERE upload_id = $1 AND lang = $2 AND rev = $3 AND state = 'pending'", [r.upload_id, r.lang, r.rev]).catch(() => {});
        // One snapshot, current authorization + revision (05:46): upload still ready
        // and not removed, AI row still done at the job's revision, caption row
        // still pending at that revision. Any doubt fails closed.
        const stillCurrent = async (r) => {
            try {
                const snap = await s.db.tx(async (t) => {
                    const up = await t.maybe('SELECT status, state FROM video_uploads WHERE id = $1', [r.upload_id]);
                    const aiRow = await t.maybe('SELECT segments, language, status FROM video_upload_ai WHERE upload_id = $1', [r.upload_id]);
                    const cap = await t.maybe('SELECT rev, state FROM video_upload_captions WHERE upload_id = $1 AND lang = $2', [r.upload_id, r.lang]);
                    return { up, aiRow, cap };
                }, { isolation: 'repeatable read' });
                if (!snap.up || snap.up.state === 'removed' || snap.up.status !== 'ready') return false;
                if (!snap.aiRow || snap.aiRow.status !== 'done') return false;
                if (transcriptRev({ segments: parse(snap.aiRow.segments, []), language: snap.aiRow.language }) !== r.rev) return false;
                return !!(snap.cap && snap.cap.rev === r.rev && snap.cap.state === 'pending');
            } catch { return TRANSIENT_JOB; }
        };
        let done = 0;
        for (const r of rows) {
            if (r.upload_state === 'removed' || r.upload_status !== 'ready') { await dropPending(r); continue; }
            if (r.ai_status !== 'done') continue;
            const ai = { segments: parse(r.ai_segments, []), language: r.language };
            if (transcriptRev(ai) !== r.rev) { await dropPending(r); continue; }
            const out = await translateChunked(r.upload_id, ai, String(r.lang), r.rev, () => stillCurrent(r));
            if (out === STALE_JOB) { await dropPending(r); continue; }
            if (out === TRANSIENT_JOB) continue;   // read failed transiently: still pending next tick (07:07)
            if (!out) {
                const attemptKey = `${r.upload_id}|${r.lang}|${r.rev}`;
                const tries = (translateAttempts.get(attemptKey) || 0) + 1;
                if (tries >= 3) { translateAttempts.delete(attemptKey); await dropPending(r); }
                else {
                    translateAttempts.set(attemptKey, tries);
                    if (translateAttempts.size > 1000) translateAttempts.delete(translateAttempts.keys().next().value);
                }
                continue;
            }
            translateAttempts.delete(`${r.upload_id}|${r.lang}|${r.rev}`);
            await s.db.query("UPDATE video_upload_captions SET segments = $4, state = 'done' WHERE upload_id = $1 AND lang = $2 AND rev = $3 AND state = 'pending'", [r.upload_id, r.lang, r.rev, JSON.stringify(out)]).catch(() => {});
            done++;
        }
        return done;
    }

    /** Languages with a cached translation for this upload at its CURRENT transcript revision
     *  (for the watch page's tracks): a stale-revision entry is never advertised. */
    async function captionLangs(uploadId, ai) {
        try {
            const rows = ai
                ? await s.db.many("SELECT lang FROM video_upload_captions WHERE upload_id = $1 AND rev = $2 AND state = 'done' ORDER BY lang ASC", [uploadId, transcriptRev(ai)])
                : await s.db.many("SELECT lang FROM video_upload_captions WHERE upload_id = $1 AND state = 'done' ORDER BY lang ASC", [uploadId]);
            return (rows || []).map((r) => String(r.lang)).filter(Boolean);
        } catch { return []; }
    }

    /**
     * Languages AI has stored captions for one Media object (M35): the read-only langs
     * probe behind MediaHub's VOD translation tracks. Returns [{ lang, source_lang }]
     * canonicalized; [] on any failure (AI off, unreachable, refused) — source-only page.
     */
    async function objectCaptionLangs(objectId, viewerToken = null) {
        if (!enabled || !objectId) return [];
        try {
            // As the viewer when one is signed in (AI accepts a person and checks readability as
            // them, so restricted items probe for their owner/members); the service token otherwise.
            const token = viewerToken || await tokens.getToken();
            const res = await fetchImpl(`${url}/v1/audio/captions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify({ object_id: objectId, lang: 'en', kind: 'captions' }),
                signal: AbortSignal.timeout(5000),
            });
            if (!res.ok) return [];
            const body = await res.json().catch(() => null);
            const langs = body && Array.isArray(body.langs) ? body.langs : [];
            const seen = new Set();
            const out = [];
            for (const e of langs) {
                const lang = canonicalTag(e && e.lang);
                if (!lang || seen.has(lang)) continue;
                seen.add(lang);
                // Keep auto unknown (06:26): an unparseable declared source (auto) stays
                // null -- falling back to the entry's own base promoted a Spanish
                // translation (source_lang auto) over the verified French source.
                out.push({ lang, source_lang: canonicalTag(e && e.source_lang) });
            }
            return out;
        } catch { return []; }
    }

    return {
        enabled, sweep, announceChapters, drainAnnouncements, enqueueAnnouncement,
        translationsFor, drainTranslations, captionLangs, canonicalLang, transcriptRev,
        objectCaptionLangs, canonicalTag,
        async forUpload(row) {
            const ai = await s.db.maybe('SELECT * FROM video_upload_ai WHERE upload_id = $1', [row.id]);
            return ai ? { ...ai, overview: ai.overview ? (String(ai.overview).trim() || null) : ai.overview, chapters: parse(ai.chapters, []), segments: parse(ai.segments, []), tags: parse(ai.tags, []), seen: parse(ai.seen, []), highlights: parse(ai.highlights, null) } : null;
        },
    };
}

module.exports = { createAiEdit, chaptersOf, highlightsOf, requeueSummaries };
