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
 * are remembered. The send decision is also bound to the chapter revision that produced the URLs (a second
 * fresh resolve must reproduce them -- an independent chapter edit moves no VOD timestamp), eligibility is
 * rechecked before every actual transport POST (chunk or retry), and an item is remembered only once every
 * chunk has been accepted.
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
            // Every chapter source fresh (00:59): memories, agent steps and the Rundown episode
            // all bypass this client's cache for send-time work.
            const liveNow = { ...live,
                ...(live.vodMemoriesFresh ? { vodMemories: (vid) => live.vodMemoriesFresh(vid) } : {}),
                ...(live.agentStepsFresh ? { agentSteps: (vid) => live.agentStepsFresh(vid) } : {}),
                ...(live.rundownEpisodeFresh ? { rundownEpisode: (sid) => live.rundownEpisodeFresh(sid) } : {}) };
            // One send attempt's verdict: the real client answers {sent, status} (sent 0 is a
            // failure; a cooldown skip means the URL already went out inside the window), test
            // fakes answer a count or nothing. An unrecognised shape counts as accepted.
            // One POST's verdict (01:31, as in the recording sweep): accepted, permanent
            // (a 4xx refusal other than 429 -- retrying the same payload cannot change the
            // answer), or retryable.
            const sendVerdict = (r, n) => {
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
            const rowsKey = (rows) => JSON.stringify((rows || []).map((row) => [row.offset_seconds, row.description || '']));
            const offsetsKey = (list) => JSON.stringify(list || []);
            for (const cand of pending) {
                const feedPath = cand.path;   // the feed's address, before validation may canonicalize it (01:52)
                let ok = false;
                let proof = null;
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
                                const resolveNow = async (clipArg, sourceArg) => {
                                    try { return await resolveChapters({ id: String(Number(clipArg.vod_id)), vod: sourceArg, live: liveNow, chat: { streamEvents: async () => [] }, own: false, asPerson: null, stored: await storedChaptersOf(Number(clipArg.vod_id)) }); }
                                    catch { return null; }
                                };
                                // Resolve, then REVALIDATE clip+source+revision (00:59): a trim
                                // or source edit DURING the lookup must not ship offsets from
                                // the pre-lookup window. One retry on the current pair; still
                                // moving -> skip this send unremembered, next sweep retries.
                                // The chapter revision binds too (01:10): the source timestamp
                                // cannot see an independent chapter edit (creator chapters saved
                                // on this service, or memories/agent edits that leave the VOD row
                                // untouched), so a second fresh resolve must reproduce the exact
                                // rows before anything is submitted.
                                let clipNow = clip;
                                let sourceNow = sourceVod;
                                let rowsNow = [];
                                let stable = false;
                                let lookupFailed = false;
                                let completeNow = false;
                                for (let attempt = 0; attempt < 2 && !stable; attempt++) {
                                    const winAt = clipWindowOf(clipNow);
                                    const revAt = String(sourceNow.updated_at || '');
                                    const resolvedNow = await resolveNow(clipNow, sourceNow);
                                    if (!resolvedNow) lookupFailed = true;
                                    completeNow = Boolean(resolvedNow && resolvedNow.complete);
                                    rowsNow = clipChaptersOf(resolvedNow && resolvedNow.chapters, clipNow).slice(0, 200);
                                    const clipCheck = await live.currentClip(cand.id).catch(() => null);
                                    const clip2 = clipCheck && clipCheck.clip;
                                    const srcData2 = clip2 && live.currentVod ? await live.currentVod(Number(clip2.vod_id)).catch(() => null) : null;
                                    const src2 = srcData2 && srcData2.vod;
                                    const win2 = clip2 && clipWindowOf(clip2);
                                    stable = Boolean(clip2 && clip2.visibility === 'public' && !clip2.auto_generated
                                        && Number(clip2.vod_id) === cand.vodId && win2 && winAt && win2.start === winAt.start && win2.stop === winAt.stop
                                        && src2 && src2.visibility === 'public' && String(src2.updated_at || '') === revAt);
                                    if (stable) {
                                        const resolvedAgain = await resolveNow(clipNow, sourceNow);
                                        if (!resolvedAgain) lookupFailed = true;
                                        completeNow = completeNow && Boolean(resolvedAgain && resolvedAgain.complete);
                                        const rowsAgain = clipChaptersOf(resolvedAgain && resolvedAgain.chapters, clipNow).slice(0, 200);
                                        stable = rowsKey(rowsAgain) === rowsKey(rowsNow);
                                        if (stable) rowsNow = rowsAgain;
                                    }
                                    let clipF = null;
                                    let srcF = null;
                                    if (stable) {
                                        // Both revisions hold AT the decision (01:20): the bounds
                                        // are re-proved AFTER the last chapter lookup, so a trim
                                        // during that lookup cannot ship offsets computed from
                                        // the window it replaced.
                                        const clipFinalData = await live.currentClip(cand.id).catch(() => null);
                                        clipF = clipFinalData && clipFinalData.clip;
                                        const srcFinalData = clipF && live.currentVod ? await live.currentVod(Number(clipF.vod_id)).catch(() => null) : null;
                                        srcF = srcFinalData && srcFinalData.vod;
                                        const winF = clipF && clipWindowOf(clipF);
                                        stable = Boolean(clipF && clipF.visibility === 'public' && !clipF.auto_generated
                                            && Number(clipF.vod_id) === cand.vodId && winF && winAt && winF.start === winAt.start && winF.stop === winAt.stop
                                            && srcF && srcF.visibility === 'public' && String(srcF.updated_at || '') === revAt);
                                    }
                                    if (!stable) {
                                        clipNow = clipF || clip2 || clipNow;
                                        sourceNow = srcF || src2 || sourceNow;
                                        rowsNow = [];
                                    }
                                }
                                if (stable) {
                                    // The bare watch URL is independent of chapter enrichment
                                    // (02:05): a chapter-source 503 reads as an empty chapter
                                    // list and must not suppress a confirmed-public clip's page
                                    // announcement. Moments resolved anyway still ride along;
                                    // the item is remembered only when the lookup was COMPLETE
                                    // (no source failed), or the next sweep treats the outage
                                    // list as the final word and never retries for moments.
                                    // The verified clip's own watch address wins (01:31): if
                                    // it gained or changed a watch_id since the feed read,
                                    // the announcement submits the current URL, and the item
                                    // is remembered under it. A detail shape without the
                                    // field at all keeps the feed path.
                                    cand.remember = !lookupFailed && completeNow;
                                    if ('watch_id' in clipNow) cand.path = clipNow.watch_id ? `/watch?v=${clipNow.watch_id}` : `/c/${cand.id}`;
                                    ok = true;
                                    cand.itemUrls = [`${base}${cand.path}`,
                                        ...(rowsNow.length ? rowsNow.map((row) => `${base}${cand.path}${cand.path.includes('?') ? '&' : '?'}t=${row.offset_seconds}`) : []),
                                        ...(cand.channelUrl ? [cand.channelUrl] : [])];
                                    const winNow = clipWindowOf(clipNow);
                                    proof = { rows: rowsKey(rowsNow), winStart: winNow.start, winStop: winNow.stop, revAt: String(sourceNow.updated_at || '') };
                                }
                            }
                        }
                    } else if (live.currentVod) {
                        // VOD send-time (01:10): the moment URLs are rebuilt from a FRESH
                        // memories read and bound to that revision -- the visibility recheck
                        // alone cannot see an independent chapter edit, and the eligibility
                        // offsets may ride this client's cached memories copy. Two agreeing
                        // fresh reads (public around both) are the send decision; an item that
                        // never settles is skipped unremembered for the next sweep.
                        const memRead = live.vodMemoriesFresh || live.vodMemories;
                        const readOffsets = async () => {
                            if (!memRead) return [];
                            const mem = await memRead(cand.id).catch(() => null);
                            if (!mem) return null;
                            return (Array.isArray(mem.memories) ? mem.memories : []).slice(0, 200)
                                .map((m) => Number(m && m.offset_seconds))
                                .filter((off) => Number.isFinite(off) && off >= 0);
                        };
                        let stableV = false;
                        let bareV = false;
                        let offs = [];
                        let finalVod = null;
                        for (let attempt = 0; attempt < 2 && !stableV && !bareV; attempt++) {
                            const d1 = await live.currentVod(cand.id).catch(() => null);
                            if (!(d1 && d1.vod && d1.vod.visibility === 'public')) break;
                            offs = await readOffsets();
                            const offs2 = offs === null ? null : await readOffsets();
                            // The final access check comes AFTER the enrichment reads
                            // (01:31): a revocation landing during the memories wait is
                            // seen before anything is submitted.
                            const dF = await live.currentVod(cand.id).catch(() => null);
                            if (!(dF && dF.vod && dF.vod.visibility === 'public')) break;
                            finalVod = dF.vod;
                            if (offs !== null && offsetsKey(offs2) === offsetsKey(offs)) stableV = true;
                            else if (offs === null && offs2 === null) bareV = true;
                        }
                        if (stableV || bareV) {
                            ok = true;
                            // The verified recording's own watch address (01:31), as for clips.
                            if (finalVod && 'watch_id' in finalVod) cand.path = finalVod.watch_id ? `/watch?v=${finalVod.watch_id}` : `/v/${cand.id}`;
                            // Moments unavailable (both reads failed) still announce the
                            // bare public watch URL -- moments were always best-effort.
                            proof = { offsets: bareV ? null : offsetsKey(offs) };
                            cand.itemUrls = [`${base}${cand.path}`,
                                ...(bareV ? [] : offs.map((off) => `${base}${cand.path}${cand.path.includes('?') ? '&' : '?'}t=${off}`)),
                                ...(cand.channelUrl ? [cand.channelUrl] : [])];
                        }
                    }
                } catch { ok = false; }
                if (!ok) continue;
                // Rechecked before every actual transport send (01:10): clip, source, window
                // and the chapter revision that produced these URLs must all still match the
                // proof the send decision was bound to. A VOD re-proves its fresh memories
                // offsets the same way.
                const recheckSend = async () => {
                    try {
                        if (cand.kind === 'clip') {
                            // Clip+source against the proof, chapters against the proof, then
                            // clip+source AGAIN after the lookup (01:20): both revisions must
                            // hold at the send, and the first chunk takes this check too.
                            const readPair = async () => {
                                const clipData = live.currentClip ? await live.currentClip(cand.id).catch(() => null) : null;
                                const clip = clipData && clipData.clip;
                                if (!clip || clip.visibility !== 'public' || clip.auto_generated || Number(clip.vod_id) !== cand.vodId) return null;
                                const win = clipWindowOf(clip);
                                if (!win || win.start !== proof.winStart || win.stop !== proof.winStop) return null;
                                if ('watch_id' in clip && (clip.watch_id ? `/watch?v=${clip.watch_id}` : `/c/${cand.id}`) !== cand.path) return null;
                                const sourceData = live.currentVod ? await live.currentVod(Number(clip.vod_id)).catch(() => null) : null;
                                const sourceVod = sourceData && sourceData.vod;
                                if (!sourceVod || sourceVod.visibility !== 'public' || String(sourceVod.updated_at || '') !== proof.revAt) return null;
                                return { clip, sourceVod };
                            };
                            const first = await readPair();
                            if (!first) return false;
                            const resolved = await resolveChapters({ id: String(Number(first.clip.vod_id)), vod: first.sourceVod, live: liveNow, chat: { streamEvents: async () => [] }, own: false, asPerson: null, stored: await storedChaptersOf(Number(first.clip.vod_id)) }).catch(() => null);
                            if (rowsKey(clipChaptersOf(resolved && resolved.chapters, first.clip).slice(0, 200)) !== proof.rows) return false;
                            return Boolean(await readPair());
                        }
                        const vodOkNow = async () => {
                            const d = await live.currentVod(cand.id).catch(() => null);
                            const vod = d && d.vod;
                            if (!vod || vod.visibility !== 'public') return false;
                            return !('watch_id' in vod) || (vod.watch_id ? `/watch?v=${vod.watch_id}` : `/v/${cand.id}`) === cand.path;
                        };
                        if (!await vodOkNow()) return false;
                        if (!proof || proof.offsets == null) return true;
                        const memRead = live.vodMemoriesFresh || live.vodMemories;
                        if (!memRead) return offsetsKey([]) === proof.offsets;
                        const mem = await memRead(cand.id).catch(() => null);
                        if (!mem) return false;
                        const offs = (Array.isArray(mem.memories) ? mem.memories : []).slice(0, 200)
                            .map((m) => Number(m && m.offset_seconds)).filter((o) => Number.isFinite(o) && o >= 0);
                        if (offsetsKey(offs) !== proof.offsets) return false;
                        // The public/canonical guard is LAST (01:42): a revocation or
                        // watch-address move during the moments wait is decided here,
                        // after that final await, before this POST goes out.
                        return vodOkNow();
                    } catch { return false; }
                };
                if (!indexnow.ping) {
                    // No immediate-send form on this client: the queued batch is the only send
                    // to govern, and the validation above is its last word. Remembered as before.
                    if (cand.remember !== false) { seen.add(cand.path); if (feedPath !== cand.path) seen.add(feedPath); }
                    fresh++;
                    indexnow.pingSoon(cand.itemUrls);
                    continue;
                }
                // Sent in transport-sized chunks (01:10), each rechecked immediately before it
                // goes out and retried only behind a fresh recheck; the item is remembered only
                // once EVERY chunk has been accepted, so a failed or revoked remainder retries
                // whole on the next sweep instead of stranding its tail.
                const chunks = [];
                for (let i = 0; i < cand.itemUrls.length; i += 100) chunks.push(cand.itemUrls.slice(i, i + 100));
                let allSent = true;
                for (let ci = 0; ci < chunks.length && allSent; ci++) {
                    let sentChunk = false;
                    for (let attempt = 0; attempt < 3 && !sentChunk; attempt++) {
                        // Every attempt takes the final check, the first chunk's first
                        // attempt included (01:20): validation ending is not a send proof.
                        if (!await recheckSend()) { allSent = false; break; }
                        let verdict = 'retry';
                        try { verdict = sendVerdict(await indexnow.ping(chunks[ci]), chunks[ci].length); }
                        catch { verdict = 'retry'; }
                        if (verdict === 'ok') sentChunk = true;
                        else if (verdict === 'permanent') {
                            log.warn(`[Video IndexNow] ping for ${cand.path} permanently refused; not retrying`);
                            break;
                        } else log.warn(`[Video IndexNow] ping attempt ${attempt + 1} for ${cand.path} was not accepted`);
                    }
                    if (!sentChunk) allSent = false;
                }
                if (allSent && cand.remember !== false) { seen.add(cand.path); if (feedPath !== cand.path) seen.add(feedPath); }
                if (allSent) fresh++;
            }
            primed = true;
            while (seen.size > maxRemembered) seen.delete(seen.values().next().value);
            if (fresh > 0) {
                const sm = [`${base}/sitemap.xml`];
                if (indexnow.ping) {
                    try { await indexnow.ping(sm); } catch (err) { log.warn(`[Video IndexNow] ping failed: ${(err && err.message) || err}`); }
                } else indexnow.pingSoon(sm);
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
