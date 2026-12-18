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

function createAiEdit({ s, media, config, fetchImpl = globalThis.fetch, log = console, sharing = null, indexnow = null }) {
    const url = String(config.ai.internalUrl || '').replace(/\/+$/, '');
    const enabled = Boolean(url && config.oauth.clientSecret && config.ai.videoAnalysis);
    const tokens = enabled ? createServiceTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.ai', fetch: fetchImpl,
    }) : null;

    async function run(input, idempotencyKey, target) {
        const token = await tokens.getToken();
        const res = await fetchImpl(`${url}/api/v1/runs?wait=60000`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ workflow: 'media.analyze', input, target, idempotency_key: idempotencyKey }),
            signal: AbortSignal.timeout(75_000),
        });
        const body = await res.json().catch(() => null);
        // An OpenVibe.AI from before media.analyze could see (12-12) refuses the vision input: the analysis goes on without
        // it (speech, scenes, the overview), and the next attempt asks again. Either service may deploy first.
        if (res.status === 422 && input.vision && /vision/.test(JSON.stringify(body || {}))) {
            const { vision, ...rest } = input;
            return await run(rest, `${idempotencyKey}:no-vision`, target);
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
    const save = (id, patch) => {
        const cols = Object.keys(patch);
        return s.db.query(`UPDATE video_upload_ai SET ${cols.map((c, i) => `${c} = $${i + 3}`).join(', ')}, updated_at = $2 WHERE upload_id = $1`, [id, s.iso(), ...cols.map((c) => patch[c])]);
    };

    /** Tell IndexNow the watch page and its chapter moments now exist (M46) — only while the upload is
     *  effectively public right now (the share row decides; a failed lookup announces nothing, as the page
     *  itself 404s then). Answers true only when every chunk was accepted (or queued), false when
     *  a retryable failure or a non-public moment intervened, 'permanent' on a 4xx refusal: the
     *  caller persists that verdict in announce_state/announce_at, so lost chunks stay resumable
     *  (01:20) and permanent ones back off instead of re-POSTing every sweep (01:44). */
    async function announce(upload, chapters) {
        if (!indexnow || !upload || (!indexnow.ping && !indexnow.pingSoon)) return false;
        try {
            // Eligibility re-read per actual POST (00:59): the transport sends 100 URLs per
            // POST with gaps between, so the check governs each chunk, not the whole
            // announcement. Refreshed after the save (20:53) and again between chunks.
            const publicNow = async () => {
                const freshUpload = await s.db.maybe('SELECT * FROM video_uploads WHERE id = $1', [upload.id]);
                if (!freshUpload || freshUpload.state !== 'active' || freshUpload.status !== 'ready') return null;
                let pub;
                if (sharing && sharing.shareOf) {
                    const share = await sharing.shareOf('video', upload.id).catch(() => undefined);
                    if (share === undefined) return null;
                    pub = share ? share.audience === 'public' : freshUpload.visibility === 'public';
                } else pub = freshUpload.visibility === 'public';
                return pub ? freshUpload : null;
            };
            const base = String(config.video.url || '').replace(/\/+$/, '');
            if (!base) return false;
            const urlsOf = (u) => {
                const at = u.watch_id ? `/watch?v=${u.watch_id}` : `/u/${u.id}`;
                const cut = at.includes('?') ? '&' : '?';
                const urls = [`${base}${at}`];
                for (const c of (chapters || []).slice(0, 200)) {
                    const off = Number(c && (c.offset_seconds != null ? c.offset_seconds : c.start));
                    if (Number.isFinite(off) && off >= 0) urls.push(`${base}${at}${cut}t=${off}`);
                }
                return urls;
            };
            let current = await publicNow();
            if (!current) return false;
            let all = urlsOf(current);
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
                    if (i > 0 || attempt > 0) {
                        current = await publicNow(); if (!current) return false;
                        const rebuilt = urlsOf(current);
                        if (rebuilt.join('\n') !== snapshotKey) {
                            if (++restarts > 2) return false;
                            all = rebuilt;
                            snapshotKey = all.join('\n');
                            restarted = true;
                            break;
                        }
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
            return true;
        } catch { /* announcing is best-effort; the sweep resumes it from announce_state */ return false; }
    }

    /** Resume announcements whose chunks never landed (01:20): each sweep takes the oldest
     *  pending rows (bounded), re-announces from the stored chapters under the same
     *  per-POST eligibility proofs, and persists the outcome -- 'done' only when every
     *  chunk was accepted, otherwise the attempt stamp keeps its place in the queue.
     *  A removed or unfinished upload has nothing to announce and leaves the queue. */
    async function drainAnnouncements() {
        if (!indexnow || !indexnow.enabled) return 0;
        const rows = await s.db.many(`SELECT * FROM video_upload_ai
                                       WHERE status = 'done' AND announce_state = 'pending'
                                         AND (announce_at IS NULL OR announce_at <= $1)
                                       ORDER BY announce_at ASC NULLS FIRST LIMIT 10`, [s.iso()]);
        let sent = 0;
        for (const ai of rows) {
            const upload = await s.db.maybe('SELECT * FROM video_uploads WHERE id = $1', [ai.upload_id]);
            if (!upload || upload.state === 'removed' || upload.status !== 'ready') {
                await save(ai.upload_id, { announce_state: 'done', announce_at: s.iso() });
                continue;
            }
            const announced = await announce(upload, parse(ai.chapters, []));
            if (announced === true) { await save(ai.upload_id, { announce_state: 'done', announce_at: s.iso() }); sent++; }
            else if (announced === 'permanent') await save(ai.upload_id, { announce_state: 'pending', announce_at: later(60) });
            else await save(ai.upload_id, { announce_at: s.iso() });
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
            const saved = await save(ai.upload_id, {
                status: 'done', run_id: r.id || null, error: null, next_at: null, announce_state: 'pending', announce_at: null,
                overview: out.overview && out.overview.text ? (clean(out.overview.text, 1500).trim() || null) : null,
                chapters: JSON.stringify(chapters), segments: JSON.stringify(segments),
                highlights: JSON.stringify(highlightsOf(out.highlights)),
                language: out.transcript.language ? clean(out.transcript.language, 8) : null,
                tags: JSON.stringify((Array.isArray(out.tags) ? out.tags : []).map((t) => clean(t, 40).toLowerCase()).filter(Boolean).slice(0, 12)),
                seen: JSON.stringify((Array.isArray(out.seen) ? out.seen : []).filter((f) => f && Number.isFinite(Number(f.t)) && clean(f.description, 400))
                    .map((f) => ({ t: Number(f.t), description: clean(f.description, 400) })).slice(0, 8)),
            });
            const announced = await announce(upload, chapters);
            if (announced === true) await save(ai.upload_id, { announce_state: 'done', announce_at: s.iso() });
            else if (announced === 'permanent') await save(ai.upload_id, { announce_state: 'pending', announce_at: later(60) });
            return saved;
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
        if (!enabled || sweeping) return 0;
        sweeping = true;
        try {
            await s.db.query(`INSERT INTO video_upload_ai (upload_id, status, updated_at)
                              SELECT u.id, 'queued', $1 FROM video_uploads u LEFT JOIN video_upload_ai a ON a.upload_id = u.id
                               WHERE u.status = 'ready' AND u.state <> 'removed' AND a.upload_id IS NULL
                              ON CONFLICT DO NOTHING`, [s.iso()]);
            await requeueSummaries(s);
            const due = await s.db.many(`SELECT * FROM video_upload_ai WHERE status IN ('queued', 'running') AND (next_at IS NULL OR next_at <= $1)
                                          ORDER BY updated_at LIMIT 2`, [s.iso()]);
            for (const ai of due) await work(ai);
            await drainAnnouncements();
            return due.length;
        } finally { sweeping = false; }
    }

    return {
        enabled, sweep,
        async forUpload(row) {
            const ai = await s.db.maybe('SELECT * FROM video_upload_ai WHERE upload_id = $1', [row.id]);
            return ai ? { ...ai, overview: ai.overview ? (String(ai.overview).trim() || null) : ai.overview, chapters: parse(ai.chapters, []), segments: parse(ai.segments, []), tags: parse(ai.tags, []), seen: parse(ai.seen, []), highlights: parse(ai.highlights, null) } : null;
        },
    };
}

module.exports = { createAiEdit, chaptersOf, highlightsOf, requeueSummaries };
