'use strict';
/**
 * openvibe.video tells search engines about new watch pages (IndexNow, openvibe-shared/indexnow).
 *
 * Live publishes the recordings and clips, and nothing tells this service when one becomes public, so a sweep reads
 * Live's public feed (the newest recordings and clips, signed out) every few minutes. The first read only remembers
 * what is already there; each later read pings the pages it has not seen before: the watch page, its channel page and
 * the sitemap, in one batch. A new recording also announces each chapter moment (M46: /watch?v=...&t=<offset>, the
 * addresses its VideoObject Clip parts already carry). A new clip also announces each chapter moment rebased into its window (M48: the Clip-part addresses its VideoObject carries), resolving the clip and its source fresh -- the feed item itself carries neither -- best-effort per item like a recording's own moments. A restart remembers afresh, so a page published while the process was down reaches the
 * engines through the sitemap instead of a ping. A sweep that cannot read both feeds pings nothing and remembers
 * nothing, so a Live outage never primes the memory with half a feed.
 *
 * Off without a key (INDEXNOW_KEY): start() does nothing and sweep() reads nothing.
 */
const { USERNAME_RE } = require('./live-client');
const { clipChaptersOf, resolveChapters, clipWindowOf } = require('./chapters');

function createVideoIndexNow({ config, live, indexnow, log = console, intervalMs = 10 * 60_000, limit = 50, maxRemembered = 5000, s = null, recheckDelayMs = 0, permanentBackoffMs = 3600_000 }) {
    const base = config.video.url.replace(/\/$/, '');
    const seen = new Set();
    const permBlock = new Map();   // path -> { until, tries }: permanent refusals back off across sweeps (01:44)
    let primed = false;

    // The creator's stored chapter overrides for a recording (M38), the same rows the watch page
    // resolves through -- announcements must not ignore them (20:53).
    async function storedChaptersOf(vodId) {
        if (!s || !s.db || !s.db.maybe) return null;
        // A FAILED read throws (never 'no override'): falling back to the automatic
        // chapters would announce moments the creator's stored chapters withhold.
        // Callers treat a throw as withhold-the-moments. No row / empty is a
        // legitimate 'no override' and still resolves the automatic chapters.
        const row = await s.db.maybe('SELECT chapters FROM video_chapters WHERE vod_id = $1', [Number(vodId)]);
        if (!row) return null;
        const rows = typeof row.chapters === 'string' ? JSON.parse(row.chapters) : row.chapters;
        if (!Array.isArray(rows)) throw new Error('Unexpected stored chapter shape');
        return rows.length ? rows : null;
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
            // A malformed page is a failed read in any state: diffing against half a feed would
            // prime (or announce from) a baseline that never existed (02:05).
            if (pages.some((p) => !p || !Array.isArray(p.items))) {
                log.warn('[Video IndexNow] the feed answer was malformed; remembering nothing');
                return { pinged: 0, skipped: 'feed' };
            }
            const pathOfItem = (it) => {
                const id = Number(it && it.id);
                if (!Number.isSafeInteger(id) || id <= 0) return null;
                return it.watch_id ? `/watch?v=${it.watch_id}` : `${it.kind === 'clip' ? '/c/' : '/v/'}${id}`;
            };
            if (!primed) {
                // The baseline is only ever COMPLETE (02:05): walk every cursor page of both
                // feeds and remember the whole catalog. Any truncation -- a failed or malformed
                // later page, a cursor that never ends -- remembers NOTHING and stays unprimed,
                // so a later healthy sweep still primes silently instead of announcing the
                // pre-existing catalog as new pages.
                const all = [];
                try {
                    for (const type of ['vods', 'clips']) {
                        let page = pages[type === 'vods' ? 0 : 1];
                        for (let hops = 0; ; hops++) {
                            if (!page || !Array.isArray(page.items)) throw new Error('malformed feed page');
                            all.push(...page.items);
                            const next = page.next;
                            if (next == null || next === '') break;
                            if (hops >= 200) throw new Error('feed walk passed 200 pages');
                            page = await live.feed({ type, limit, cursor: next });
                        }
                    }
                } catch (err) {
                    log.warn(`[Video IndexNow] the baseline feed was incomplete, remembering nothing: ${(err && err.message) || err}`);
                    return { pinged: 0, skipped: 'feed' };
                }
                for (const it of all) { const pth = pathOfItem(it); if (pth) seen.add(pth); }
                primed = true;
                return { pinged: 0 };
            }
            const pending = [];
            const addedThisSweep = [];
            let fresh = 0;
            for (const it of pages.flatMap((p) => p.items)) {
                const id = Number(it && it.id);
                if (!Number.isSafeInteger(id) || id <= 0) continue;
                // The page's watch address (YouTube's shape); a feed item without an id yet keeps its numbered page.
                const path = it.watch_id ? `/watch?v=${it.watch_id}` : `${it.kind === 'clip' ? '/c/' : '/v/'}${id}`;
                if (seen.has(path)) continue;
                const blocked = permBlock.get(path);
                if (blocked && Date.now() < blocked.until) continue;
                // Rechecked fresh before either URL (20:53): feed rows are a cached read, and a
                // recording revoked since the feed was cached (or mid-sweep) announces nothing --
                // and is not remembered, so a later re-publication still announces.
                const freshData = it.kind === 'clip' && live.currentClip ? await live.currentClip(id).catch(() => null)
                    : it.kind === 'vod' && live.currentVod ? await live.currentVod(id).catch(() => null) : null;
                const freshItem = freshData && (it.kind === 'clip' ? freshData.clip : freshData.vod);
                if (freshData?._freshProof !== true || !freshItem || freshItem.visibility !== 'public') continue;
                // Fresh clip+source eligibility BEFORE any URL is enqueued (#705): the feed
                // row is a cached read, and the clip's source is not on it at all -- a
                // revoked clip (or a missing/private source) announces nothing, watch page
                // included, and is not remembered here; re-publication still announces later.
                let clipVodId = 0;
                let momentRows = [];
                // An unknown source proves neither a timed link nor its bare page.
                if (it.kind === 'clip') {
                    clipVodId = Number(freshItem.vod_id);
                    if (Number(freshItem.id) !== id || freshItem.auto_generated || !Number.isSafeInteger(clipVodId) || clipVodId <= 0 || !live.currentVod) continue;
                    const sourceData = await live.currentVod(clipVodId).catch(() => null);
                    const sourceVod = sourceData && sourceData.vod;
                    if (sourceData?._freshProof !== true || !sourceVod || Number(sourceVod.id) !== clipVodId || sourceVod.visibility !== 'public') continue;
                    let stored = null;
                    let overrideFailed = false;
                    try { stored = await storedChaptersOf(clipVodId); } catch (err) {
                        overrideFailed = true;
                        log.warn(`[Video IndexNow] the creator chapter override for ${clipVodId} could not be read, withholding its moments: ${(err && err.message) || err}`);
                    }
                    const resolved = overrideFailed ? null : await resolveChapters({ id: String(clipVodId), vod: sourceVod, live, chat: { streamEvents: async () => [] }, own: false, asPerson: null, stored }).catch(() => null);
                    momentRows = overrideFailed ? [] : clipChaptersOf(resolved && resolved.chapters, freshItem).slice(0, 200);
                }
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
                pending.push({ path, itemUrls, kind: it.kind, id, vodId: clipVodId || undefined, channelUrl: u && USERNAME_RE.test(u) ? `${base}/@${u}` : null });
            }
            // Rechecked again right before dispatch (21:39, 23:21, 00:25): the memories read
            // above is a dependent await long enough for the recording to go private
            // mid-sweep. The recheck reads are authority reads (currentVod/currentClip ask
            // Live ?fresh=1): they bypass Live's shared-read cache however warm it is and
            // record no view, so no wait-out-the-window delay is needed (recheckDelayMs
            // remains only as a test seam). Such an item announces nothing now and
            // is not marked seen, so re-publication still announces it on a later sweep.
            if (pending.length && recheckDelayMs > 0) await new Promise((r) => setTimeout(r, recheckDelayMs));
            // Sent one transport POST at a time (00:59): the pinned client sends 100 URLs
            // per POST with a gap between POSTs, so an app-level batch is NOT one send.
            // Every entry is rechecked immediately before EACH of its POST-sized chunks:
            // revoked mid-send -> stop there, unremembered remainder retries next sweep.
            // (?fresh=1 needs corrected Live #1509 deployed; this PR stays held until then.)
            const freshItem = async (cand) => {
                const again = cand.kind === 'clip' && live.currentClip ? await live.currentClip(cand.id).catch(() => null)
                    : cand.kind === 'vod' && live.currentVod ? await live.currentVod(cand.id).catch(() => null) : null;
                return (again?._freshProof === true && (cand.kind === 'clip' ? again.clip : again.vod)) || null;
            };
            const stillPublic = async (cand) => {
                const item = await freshItem(cand);
                return Boolean(item && item.visibility === 'public');
            };
            // The item's CURRENT canonical watch address (01:44): a detail shape carrying
            // watch_id decides (present, or null for the numbered page); without the field
            // the feed path stands. A retired watch ID from the feed must never be submitted
            // once the verified read supersedes it.
            const pathOf = (cand, item) => {
                if (!item || !('watch_id' in item)) return cand.path;
                return item.watch_id ? `/watch?v=${item.watch_id}` : `${cand.kind === 'clip' ? '/c/' : '/v/'}${cand.id}`;
            };
            const canonicalNow = async (cand) => {
                const item = await freshItem(cand);
                return Boolean(item && item.visibility === 'public' && pathOf(cand, item) === cand.path);
            };
            let sentAny = false;
            // One POST's verdict: accepted (the real client's {sent} covers it, a cooldown skip
            // already went out inside the window, a fake's count covers it, or no verdict came
            // back), permanent (a 4xx refusal other than 429 -- retrying the same payload cannot
            // change the answer, so the attempt loop stops there), or retryable.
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
            // Send-time chapter addresses (01:31): a recording's moment URLs are rebuilt from
            // FRESH memories reads around two agreeing public checks, and every later chunk
            // re-proves those exact offsets -- an edit between enrichment and dispatch (or
            // mid-send) moves the URLs or stops the send, never ships the stale offsets.
            // Memories unavailable at send time still announce the bare watch page (the
            // eligibility read already treated moments as best-effort). Clips rebuild
            // their moments from the current clip+source below (#705).
            const memReadOf = (cand) => (cand.kind === 'vod' ? (live.vodMemoriesFresh || live.vodMemories) : null);
            const readOffsets = async (cand) => {
                const memRead = memReadOf(cand);
                if (!memRead) return [];
                const mem = await memRead(cand.id).catch(() => null);
                if (!mem) return null;
                return (Array.isArray(mem.memories) ? mem.memories : []).slice(0, 200)
                    .map((m) => Number(m && m.offset_seconds))
                    .filter((off) => Number.isFinite(off) && off >= 0);
            };
            const offsetsKey = (list) => JSON.stringify(list || []);
            const rowsKey = (rows) => JSON.stringify((rows || []).map((row) => [row.offset_seconds, row.description || '']));
            // Every chapter source fresh (#705): memories, agent steps and the Rundown
            // episode all bypass this client's cache for send-time clip resolution.
            const liveNow = { ...live,
                ...(live.vodMemoriesFresh ? { vodMemories: (vid) => live.vodMemoriesFresh(vid) } : {}),
                ...(live.agentStepsFresh ? { agentSteps: (vid) => live.agentStepsFresh(vid) } : {}),
                ...(live.rundownEpisodeForIndexNow ? { rundownEpisode: (sid, vid) => live.rundownEpisodeForIndexNow(sid, vid) }
                    : live.rundownEpisodeFresh ? { rundownEpisode: (sid) => live.rundownEpisodeFresh(sid) } : {}) };
            // A fresh clip and its fresh source are independently public, and their
            // actual IDs, canonical path, playback window, and authority stamps are
            // carried together. The stamps identify content, not permission.
            const revisionOf = (item) => typeof item.source_revision === 'string' && /^[0-9a-f]{64}$/.test(item.source_revision)
                ? item.source_revision : null;
            const clipPairNow = async (cand) => {
                if (!live.currentClip || !live.currentVod || !cand.vodId) return null;
                const readClip = async () => {
                    const data = await live.currentClip(cand.id).catch(() => null);
                    const clip = data && data.clip;
                    if (data?._freshProof !== true || !clip || Number(clip.id) !== cand.id
                        || clip.visibility !== 'public' || clip.auto_generated || Number(clip.vod_id) !== cand.vodId) return null;
                    const win = clipWindowOf(clip);
                    if (!win) return null;
                    const path = pathOf(cand, clip);
                    const revision = revisionOf(clip);
                    return { clip, path, revision, key: JSON.stringify([cand.id, cand.vodId, path, win.start, win.stop, revision]) };
                };
                const first = await readClip();
                if (!first) return null;
                const sourceData = await live.currentVod(cand.vodId).catch(() => null);
                const sourceVod = sourceData && sourceData.vod;
                if (sourceData?._freshProof !== true || !sourceVod || Number(sourceVod.id) !== cand.vodId || sourceVod.visibility !== 'public') return null;
                // The clip could change while the source authority call waits.
                // Finish on a fresh clip; its stamp, when present, also binds its
                // verified source snapshot inside Live's own detail response.
                const latest = await readClip();
                if (latest?.key !== first.key) return null;
                const sourceRevision = revisionOf(sourceVod);
                const stableKey = JSON.stringify([latest.key, sourceRevision, String(sourceVod.stream_id ?? '')]);
                return { clip: latest.clip, sourceVod, path: latest.path, stableKey, momentsProved: Boolean(latest.revision && sourceRevision) };
            };
            const clipResolveNow = async (cand) => {
                const pair = await clipPairNow(cand);
                if (!pair) return null;
                // No authority stamps (e.g. a replacement being verified): the public
                // page still has independent proof, but its offsets do not.
                if (!pair.momentsProved) return { pair, rows: [], complete: false, bareOnly: true };
                let stored;
                try { stored = await storedChaptersOf(cand.vodId); }
                catch {
                    const fresh = await clipPairNow(cand);
                    return fresh?.stableKey === pair.stableKey ? { pair: fresh, rows: [], complete: false, bareOnly: true } : null;
                }
                const resolved = await resolveChapters({ id: String(cand.vodId), vod: pair.sourceVod, live: liveNow, chat: { streamEvents: async () => [] }, own: false, asPerson: null, stored }).catch(() => null);
                // Re-prove BOTH objects after the last dependent read. A clip with
                // the same canonical URL might have been trimmed, or its source
                // revoked or replaced, during the chapter lookup.
                const fresh = await clipPairNow(cand);
                if (fresh?.stableKey !== pair.stableKey) return null;
                return { pair: fresh, rows: clipChaptersOf(resolved && resolved.chapters, fresh.clip).slice(0, 200),
                    complete: Boolean(resolved && resolved.complete), bareOnly: !resolved };
            };
            const stillSendable = async (cand, approvedKey) => {
                if (cand.kind === 'clip') {
                    const approved = cand.clipProof;
                    if (!approved) return false;
                    if (approved.rows === null) {
                        const now = await clipPairNow(cand);
                        return now?.stableKey === approved.pairKey;
                    }
                    const now = await clipResolveNow(cand);
                    if (!now || now.pair.stableKey !== approved.pairKey) return false;
                    // The creator store can fail only on this last read. The pair
                    // was freshly validated without trusting that store, so only
                    // the independently verified bare page is still sendable.
                    if (now.bareOnly) return 'bare';
                    if (!now.complete) cand.remember = false;
                    return rowsKey(now.rows) === approved.rows;
                }
                if (!await stillPublic(cand)) return false;
                if (approvedKey == null || cand.kind !== 'vod') return canonicalNow(cand);
                const now = await readOffsets(cand);
                if (now === null || offsetsKey(now) !== approvedKey) return false;
                // Public/canonical re-proved after the moments wait (01:44), as in #705.
                return canonicalNow(cand);
            };
            // Approve one recording's send-time URLs: two agreeing fresh memories reads
            // inside public checks. `undefined` = never settled (skip unremembered);
            // `null` approved = moments unavailable, bare watch URL only.
            const approveUrls = async (cand) => {
                if (cand.kind === 'clip') {
                    // Two agreeing chapter resolutions, each inside a matching
                    // clip+source read. A known partial source can supply known rows,
                    // but a failed override supplies NONE and never completes.
                    for (let attempt = 0; attempt < 2; attempt++) {
                        const first = await clipResolveNow(cand);
                        if (!first) continue;
                        const latest = await clipResolveNow(cand);
                        if (!latest || latest.pair.stableKey !== first.pair.stableKey) continue;
                        const bareOnly = first.bareOnly || latest.bareOnly;
                        if (!bareOnly && rowsKey(first.rows) !== rowsKey(latest.rows)) continue;
                        cand.path = latest.pair.path;
                        cand.clipProof = { pairKey: latest.pair.stableKey, rows: bareOnly ? null : rowsKey(latest.rows) };
                        cand.remember = !bareOnly && first.complete && latest.complete;
                        return [`${base}${cand.path}`,
                            ...(!bareOnly ? latest.rows.map((row) => `${base}${cand.path}${cand.path.includes('?') ? '&' : '?'}t=${row.offset_seconds}`) : []),
                            ...(cand.channelUrl ? [cand.channelUrl] : [])];
                    }
                    return undefined;
                }
                let approved = undefined;
                let finalItem = null;
                for (let attempt = 0; attempt < 2 && approved === undefined; attempt++) {
                    if (!await stillPublic(cand)) return undefined;
                    const o1 = await readOffsets(cand);
                    const o2 = o1 === null ? null : await readOffsets(cand);
                    // Final public/canonical read after enrichment (01:44).
                    finalItem = await freshItem(cand);
                    if (!finalItem || finalItem.visibility !== 'public') return undefined;
                    if (o1 === null && o2 === null) approved = null;
                    else if (o1 !== null && o2 !== null && offsetsKey(o2) === offsetsKey(o1)) approved = o1;
                }
                if (approved === undefined) return undefined;
                cand.path = pathOf(cand, finalItem);
                cand.approvedKey = approved === null ? null : offsetsKey(approved);
                return [`${base}${cand.path}`,
                    ...(approved || []).map((off) => `${base}${cand.path}${cand.path.includes('?') ? '&' : '?'}t=${off}`),
                    ...(cand.channelUrl ? [cand.channelUrl] : [])];
            };
            // One transport POST, governed (01:10, 01:31): current eligibility (and, for a
            // recording, the approved chapter offsets) is re-proved before EVERY attempt --
            // first try, later chunk, or retry -- and the client never retries blind inside
            // a call (retries: 0 in server/app.js), so this loop is the only retry there is.
            // A permanent refusal stops the loop at once instead of spending attempts on it.
            const sendChunk = async (cand, chunk, first) => {
                let downgraded = false;
                for (let attempt = 0; attempt < 3; attempt++) {
                    const proof = await stillSendable(cand, cand.approvedKey);
                    if (!proof) return false;
                    if (proof === 'bare') {
                        cand.remember = false;
                        cand.clipProof.rows = null;
                        if (!first) return false; // the already-accepted first chunk included the bare URL
                        downgraded = true;
                        chunk = [`${base}${cand.path}`, ...(cand.channelUrl ? [cand.channelUrl] : [])];
                    }
                    if (!indexnow.ping) { indexnow.pingSoon(chunk); return downgraded ? 'bare' : true; }
                    let verdict = 'retry';
                    try { verdict = sendVerdict(await indexnow.ping(chunk), chunk.length); }
                    catch { verdict = 'retry'; }
                    if (verdict === 'ok') return downgraded ? 'bare' : true;
                    if (verdict === 'permanent') {
                        log.warn(`[Video IndexNow] ping for ${cand.path} permanently refused; not retrying`);
                        return 'permanent';
                    }
                    log.warn(`[Video IndexNow] ping attempt ${attempt + 1} for ${cand.path} was not accepted`);
                }
                return false;
            };
            for (const cand of pending) {
                const feedPath = cand.path;   // before approveUrls canonicalizes it (01:52)
                const finalUrls = await approveUrls(cand);
                if (!finalUrls) continue;
                let allSent = true;
                for (let i = 0; i < finalUrls.length && allSent; i += 100) {
                    const r = await sendChunk(cand, finalUrls.slice(i, i + 100), i === 0);
                    if (r === 'bare') { sentAny = true; break; }
                    if (r === 'permanent') {
                        // Backed off across sweeps (01:44), keyed by BOTH identities (01:52):
                        // the eligibility check sees the feed path, the send proved the
                        // verified one -- either key must find the block next sweep.
                        const prev = permBlock.get(feedPath) || permBlock.get(cand.path);
                        const tries = (prev ? prev.tries : 0) + 1;
                        const delay = Math.min(24 * 3600_000, permanentBackoffMs * 2 ** (tries - 1));
                        const entry = { until: Date.now() + delay, tries };
                        permBlock.set(feedPath, entry);
                        if (cand.path !== feedPath) permBlock.set(cand.path, entry);
                        allSent = false;
                        break;
                    }
                    allSent = r === true;
                    if (allSent) sentAny = true;
                }
                // Remembered only once EVERY chunk was accepted (01:10): a failed or revoked
                // remainder retries whole next sweep instead of stranding its tail.
                if (allSent) {
                    permBlock.delete(feedPath); permBlock.delete(cand.path);
                    // Remembered only when the chapter lookup was complete (#705): an
                    // outage-shortened moment list must not become the final word.
                    if (cand.remember !== false) {
                        seen.add(cand.path); addedThisSweep.push(cand.path);
                        if (feedPath !== cand.path) { seen.add(feedPath); addedThisSweep.push(feedPath); }   // dedupe by verified identity (01:52)
                    }
                    fresh++;
                }
            }
            if (sentAny) {
                const sm = [`${base}/sitemap.xml`];
                if (indexnow.ping) {
                    try { await indexnow.ping(sm); } catch (err) { log.warn(`[Video IndexNow] ping failed: ${(err && err.message) || err}`); }
                } else indexnow.pingSoon(sm);
            }
            // Bounded memory with the active front page protected (10:17): the baseline walk
            // inserts newest first, so insertion-order eviction deleted exactly the URLs every
            // sweep rechecks, and the next sweep re-announced them with no feed change. What
            // this sweep's front pages carry (and what it just announced) is never evicted;
            // the oldest catalog tail goes first. A front page larger than the cap stays whole.
            if (seen.size > maxRemembered) {
                const protectedPaths = new Set(addedThisSweep);
                for (const pg of pages) for (const it of pg.items || []) { const pth = pathOfItem(it); if (pth) protectedPaths.add(pth); }
                const ordered = [...seen];
                for (let i = ordered.length - 1; i >= 0 && seen.size > maxRemembered; i--) {
                    if (!protectedPaths.has(ordered[i])) seen.delete(ordered[i]);
                }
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
