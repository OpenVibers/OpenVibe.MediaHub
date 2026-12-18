'use strict';
/**
 * openvibe.video tells search engines about new watch pages (IndexNow, openvibe-shared/indexnow).
 *
 * Live publishes the recordings and clips, and nothing tells this service when one becomes public, so a sweep reads
 * Live's public feed (the newest recordings and clips, signed out) every few minutes. The first read only remembers
 * what is already there; each later read pings the pages it has not seen before: the watch page, its channel page and
 * the sitemap, in one batch. A new clip also announces each chapter moment rebased into its window (M48: the
 * Clip-part addresses its VideoObject carries), resolving the clip and its source fresh — the feed item itself
 * carries neither — best-effort per item like a recording's own moments. A restart remembers afresh, so a page published while the process was down reaches the
 * engines through the sitemap instead of a ping. A sweep that cannot read both feeds pings nothing and remembers
 * nothing, so a Live outage never primes the memory with half a feed. Eligibility is decided twice: a fresh read
 * while the sweep enriches each item, then — after a pause longer than Live's ten-second shared read cache — an
 * authoritative re-read of the clip and its source (or the recording) right before anything is submitted, so a
 * source revoked moments ago is never announced from Live's cached answer. Only items that pass the second read
 * are remembered.
 *
 * Off without a key (INDEXNOW_KEY): start() does nothing and sweep() reads nothing.
 */
const { USERNAME_RE } = require('./live-client');
const { clipChaptersOf, resolveChapters, clipWindowOf } = require('./chapters');

function createVideoIndexNow({ config, live, indexnow, log = console, intervalMs = 10 * 60_000, limit = 50, maxRemembered = 5000, s = null, recheckDelayMs = 10_500 }) {
    const base = config.video.url.replace(/\/$/, '');
    const seen = new Set();
    let primed = false;

    // The creator's stored chapter overrides for a recording (M38), the same rows the watch page
    // resolves through -- announcements must not ignore them (20:53).
    async function storedChaptersOf(vodId) {
        if (!s || !s.db || !s.db.maybe) return null;
        try {
            const row = await s.db.maybe('SELECT chapters FROM video_chapters WHERE vod_id = $1', [Number(vodId)]);
            if (!row) return null;
            const rows = typeof row.chapters === 'string' ? JSON.parse(row.chapters) : row.chapters;
            return Array.isArray(rows) && rows.length ? rows : null;
        } catch { return null; }
    }
    let running = false;
    let timer = null;

    async function sweep() {
        if (!indexnow || !indexnow.enabled || running) return { pinged: 0 };
        running = true;
        try {
            let pages;
            try {
                pages = await Promise.all(['vods', 'clips'].map((type) => live.feed({ type, limit })));
            } catch (err) {
                log.warn(`[Video IndexNow] the feed could not be read: ${(err && err.message) || err}`);
                return { pinged: 0, skipped: 'feed' };
            }
            const pending = [];
            let fresh = 0;
            for (const it of pages.flatMap((p) => (p && Array.isArray(p.items) ? p.items : []))) {
                const id = Number(it && it.id);
                if (!Number.isSafeInteger(id) || id <= 0) continue;
                // The page's watch address (YouTube's shape); a feed item without an id yet keeps its numbered page.
                const path = it.watch_id ? `/watch?v=${it.watch_id}` : `${it.kind === 'clip' ? '/c/' : '/v/'}${id}`;
                if (seen.has(path)) continue;
                if (!primed) { seen.add(path); continue; }
                // Fresh eligibility BEFORE any URL is enqueued (20:53): feed rows are cached reads;
                // a revoked clip/recording (or a missing source) announces nothing, watch page
                // included, and is not remembered -- re-publication still announces later.
                let eligible = false;
                let vodId = 0;
                let momentRows = [];
                try {
                    if (it.kind === 'clip') {
                        const clipData = live.currentClip ? await live.currentClip(id).catch(() => null) : null;
                        const clip = clipData && clipData.clip;
                        vodId = clip && Number(clip.vod_id);
                        if (clip && clip.visibility === 'public' && !clip.auto_generated && Number.isSafeInteger(vodId) && vodId > 0 && live.currentVod) {
                            const sourceData = await live.currentVod(vodId).catch(() => null);
                            const sourceVod = sourceData && sourceData.vod;
                            if (sourceVod && sourceVod.visibility === 'public') {
                                eligible = true;
                                const resolved = await resolveChapters({ id: String(vodId), vod: sourceVod, live, chat: { streamEvents: async () => [] }, own: false, asPerson: null, stored: await storedChaptersOf(vodId) }).catch(() => null);
                                momentRows = clipChaptersOf(resolved && resolved.chapters, clip).slice(0, 200);
                            }
                        }
                    } else if (live.currentVod) {
                        const vodData = await live.currentVod(id).catch(() => null);
                        eligible = Boolean(vodData && vodData.vod && vodData.vod.visibility === 'public');
                    }
                } catch { eligible = false; }
                if (!eligible) continue;
                const itemUrls = [`${base}${path}`];
                if (it.kind === 'clip') {
                    for (const row of momentRows) itemUrls.push(`${base}${path}${path.includes('?') ? '&' : '?'}t=${row.offset_seconds}`);
                } else if (it.kind === 'vod' && live.vodMemories) {
                    try {
                        const mem = await live.vodMemories(id);
                        for (const m of (mem && Array.isArray(mem.memories) ? mem.memories : []).slice(0, 200)) {
                            const off = Number(m && m.offset_seconds);
                            if (Number.isFinite(off) && off >= 0) itemUrls.push(`${base}${path}${path.includes('?') ? '&' : '?'}t=${off}`);
                        }
                    } catch { /* moments are best-effort; the watch page announcement above stands */ }
                }
                const u = it.channel && it.channel.username;
                if (u && USERNAME_RE.test(u)) itemUrls.push(`${base}/@${u}`);
                pending.push({ path, itemUrls, kind: it.kind, id, vodId, hadMoments: momentRows.length > 0, channelUrl: u && USERNAME_RE.test(u) ? `${base}/@${u}` : null });
            }
            // Authoritative re-read before submitting (21:38): the eligibility reads above are fresh to
            // MediaHub but Live may answer them from its ten-second shared cache, so a source revoked
            // just before the sweep could still look public. Wait out that window, re-read the clip and
            // its source (or the recording) fresh, and submit only what is still public right now.
            // Items that fail here are not remembered, so re-publication announces on a later sweep.
            if (pending.length && recheckDelayMs > 0) await new Promise((r) => setTimeout(r, recheckDelayMs));
            for (const cand of pending) {
                let ok = false;
                try {
                    if (cand.kind === 'clip') {
                        const clipData = live.currentClip ? await live.currentClip(cand.id).catch(() => null) : null;
                        const clip = clipData && clipData.clip;
                        // The send-time validation reads the CURRENT clip, source and window
                        // (23:21): the clip must still point at the recording eligibility read
                        // (a re-pointed clip's moments belong to another source), its playback
                        // window must still resolve, and that source must still be public.
                        // The moment URLs are REBUILT from that final window AND the final
                        // source chapters together (00:23): a same-source trim and a chapter
                        // edit during the wait both move the offsets, and mixing either half
                        // from eligibility time points at the wrong moments. An empty
                        // recompute skips this send unremembered; the next sweep retries.
                        if (clip && clip.visibility === 'public' && !clip.auto_generated && live.currentVod
                            && Number(clip.vod_id) === cand.vodId && clipWindowOf(clip)) {
                            const sourceData = await live.currentVod(Number(clip.vod_id)).catch(() => null);
                            const sourceVod = sourceData && sourceData.vod;
                            if (sourceVod && sourceVod.visibility === 'public') {
                                // Every chapter source fresh (00:59): memories, agent steps and
                                // the Rundown episode all bypass this client's cache here.
                                const liveNow = { ...live,
                                    ...(live.vodMemoriesFresh ? { vodMemories: (vid) => live.vodMemoriesFresh(vid) } : {}),
                                    ...(live.agentStepsFresh ? { agentSteps: (vid) => live.agentStepsFresh(vid) } : {}),
                                    ...(live.rundownEpisodeFresh ? { rundownEpisode: (sid) => live.rundownEpisodeFresh(sid) } : {}) };
                                // Resolve, then REVALIDATE clip+source+revision (00:59): a trim
                                // or source edit DURING the lookup must not ship offsets from
                                // the pre-lookup window. One retry on the current pair; still
                                // moving -> skip this send unremembered, next sweep retries.
                                let clipNow = clip;
                                let sourceNow = sourceVod;
                                let rowsNow = [];
                                let stable = false;
                                for (let attempt = 0; attempt < 2 && !stable; attempt++) {
                                    const winAt = clipWindowOf(clipNow);
                                    const revAt = String(sourceNow.updated_at || '');
                                    const resolvedNow = await resolveChapters({ id: String(Number(clipNow.vod_id)), vod: sourceNow, live: liveNow, chat: { streamEvents: async () => [] }, own: false, asPerson: null, stored: await storedChaptersOf(Number(clipNow.vod_id)) }).catch(() => null);
                                    rowsNow = clipChaptersOf(resolvedNow && resolvedNow.chapters, clipNow).slice(0, 200);
                                    const clipCheck = await live.currentClip(cand.id).catch(() => null);
                                    const clip2 = clipCheck && clipCheck.clip;
                                    const srcData2 = clip2 && live.currentVod ? await live.currentVod(Number(clip2.vod_id)).catch(() => null) : null;
                                    const src2 = srcData2 && srcData2.vod;
                                    const win2 = clip2 && clipWindowOf(clip2);
                                    stable = Boolean(clip2 && clip2.visibility === 'public' && !clip2.auto_generated
                                        && Number(clip2.vod_id) === cand.vodId && win2 && winAt && win2.start === winAt.start && win2.stop === winAt.stop
                                        && src2 && src2.visibility === 'public' && String(src2.updated_at || '') === revAt);
                                    if (!stable) { clipNow = clip2 || clipNow; sourceNow = src2 || sourceNow; rowsNow = []; }
                                }
                                if (stable && rowsNow.length) {
                                    ok = true;
                                    cand.itemUrls = [`${base}${cand.path}`,
                                        ...rowsNow.map((row) => `${base}${cand.path}${cand.path.includes('?') ? '&' : '?'}t=${row.offset_seconds}`),
                                        ...(cand.channelUrl ? [cand.channelUrl] : [])];
                                } else if (stable && !cand.hadMoments) {
                                    // No moments at eligibility either: the page URL alone is
                                    // the announcement, and it did not move.
                                    ok = true;
                                }
                            }
                        }
                    } else if (live.currentVod) {
                        const vodData = await live.currentVod(cand.id).catch(() => null);
                        ok = Boolean(vodData && vodData.vod && vodData.vod.visibility === 'public');
                    }
                } catch { ok = false; }
                if (!ok) continue;
                seen.add(cand.path);
                fresh++;
                // Sent NOW, per entry (00:49): the validation above is the last word before
                // this send -- no queue entry, no transport chunks straddling a later
                // revocation. The sitemap rides its own final ping below.
                if (indexnow.ping) void indexnow.ping(cand.itemUrls).catch((err) => log.warn(`[Video IndexNow] ping failed: ${(err && err.message) || err}`));
                else indexnow.pingSoon(cand.itemUrls);
            }
            primed = true;
            while (seen.size > maxRemembered) seen.delete(seen.values().next().value);
            if (fresh > 0) {
                const sm = [`${base}/sitemap.xml`];
                if (indexnow.ping) void indexnow.ping(sm).catch((err) => log.warn(`[Video IndexNow] ping failed: ${(err && err.message) || err}`));
                else indexnow.pingSoon(sm);
            }
            return { pinged: fresh };
        } finally { running = false; }
    }

    function start() {
        if (!indexnow || !indexnow.enabled || timer) return false;
        const tick = () => { sweep().catch((err) => log.warn(`[Video IndexNow] sweep failed: ${(err && err.message) || err}`)); };
        tick();
        timer = setInterval(tick, intervalMs);
        if (timer.unref) timer.unref();
        return true;
    }

    function stop() {
        if (timer) clearInterval(timer);
        timer = null;
    }

    return { sweep, start, stop };
}

module.exports = { createVideoIndexNow };
