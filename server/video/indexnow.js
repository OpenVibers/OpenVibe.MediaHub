'use strict';
/**
 * openvibe.video tells search engines about new watch pages (IndexNow, openvibe-shared/indexnow).
 *
 * Live publishes the recordings and clips, and nothing tells this service when one becomes public, so a sweep reads
 * Live's public feed (the newest recordings and clips, signed out) every few minutes. The first read only remembers
 * what is already there; each later read pings the pages it has not seen before: the watch page, its channel page and
 * the sitemap, in one batch. A new recording also announces each chapter moment (M46: /watch?v=...&t=<offset>, the
 * addresses its VideoObject Clip parts already carry). A clip rebases its verified source chapters into the
 * current clip window (M48). A restart remembers afresh, so a page published while the process was down reaches the
 * engines through the sitemap instead of a ping. A sweep that cannot read both feeds pings nothing and remembers
 * nothing, so a Live outage never primes the memory with half a feed.
 *
 * Off without a key (INDEXNOW_KEY): start() does nothing and sweep() reads nothing.
 */
const { USERNAME_RE } = require('./live-client');
const { clipChaptersOf, resolveChapters, clipWindowOf } = require('./chapters');

const OVERRIDE_UNAVAILABLE = Symbol('creator chapter override unavailable');

function createVideoIndexNow({ config, live, indexnow, log = console, intervalMs = 10 * 60_000, limit = 50, maxRemembered = 5000, s = null, recheckDelayMs = 0, permanentBackoffMs = 3600_000 }) {
    const base = config.video.url.replace(/\/$/, '');
    const seen = new Set();
    const permBlock = new Map();   // path -> { until, tries }: permanent refusals back off across sweeps (01:44)
    let primed = false;

    // The creator's stored chapter overrides for a recording (M38), the same rows the watch page
    // resolves through -- announcements must not ignore them (20:53).
    async function storedChaptersOf(vodId) {
        if (typeof s?.db?.maybe !== 'function') return OVERRIDE_UNAVAILABLE;
        try {
            const row = await s.db.maybe('SELECT chapters FROM video_chapters WHERE vod_id = $1', [Number(vodId)]);
            if (!row) return null;
            const rows = typeof row.chapters === 'string' ? JSON.parse(row.chapters) : row.chapters;
            if (!Array.isArray(rows)) return OVERRIDE_UNAVAILABLE;
            return rows.length ? rows : null;
        } catch { return OVERRIDE_UNAVAILABLE; }
    }

    async function resolveClipChapters(vodId, vod, client) {
        const stored = await storedChaptersOf(vodId);
        if (stored === OVERRIDE_UNAVAILABLE) return OVERRIDE_UNAVAILABLE;
        return resolveChapters({ id: String(vodId), vod, live: client, chat: { streamEvents: async () => [] },
            own: false, asPerson: null, stored }).catch(() => null);
    }
    // Main's shared Live client marks an unproven fresh response on that response only. Discard
    // it on the clip announcement path without changing the handling of existing watch pages.
    const proved = (value) => value && typeof value === 'object' && value._freshProof !== false ? value : null;
    const currentClip = (id) => live.currentClip ? live.currentClip(id).then(proved).catch(() => null) : Promise.resolve(null);
    const currentSource = (id) => live.currentVod ? live.currentVod(id).then(proved).catch(() => null) : Promise.resolve(null);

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
                const freshData = it.kind === 'clip' ? await currentClip(id)
                    : it.kind === 'vod' && live.currentVod ? await live.currentVod(id).catch(() => null) : null;
                const freshItem = freshData && (it.kind === 'clip' ? freshData.clip : freshData.vod);
                if (!freshItem || freshItem.visibility !== 'public') continue;
                let vodId = 0;
                let overrideUnavailable = false;
                if (it.kind === 'clip') {
                    vodId = Number(freshItem.vod_id);
                    if (freshItem.auto_generated || !Number.isSafeInteger(vodId) || vodId <= 0 || !live.currentVod) continue;
                    const sourceNow = await currentSource(vodId);
                    if (sourceNow?.vod?.visibility !== 'public') continue;
                    const resolved = await resolveClipChapters(vodId, sourceNow.vod, live);
                    overrideUnavailable = resolved === OVERRIDE_UNAVAILABLE;
                }
                const itemUrls = [`${base}${path}`];
                if (it.kind === 'vod' && live.vodMemories) {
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
                pending.push({ path, itemUrls, kind: it.kind, id, vodId, overrideUnavailable, channelUrl: u && USERNAME_RE.test(u) ? `${base}/@${u}` : null });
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
                const again = cand.kind === 'clip' && live.currentClip ? await currentClip(cand.id)
                    : cand.kind === 'vod' && live.currentVod ? await live.currentVod(cand.id).catch(() => null) : null;
                return (again && (cand.kind === 'clip' ? again.clip : again.vod)) || null;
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
            // eligibility read already treated moments as best-effort). Clips independently
            // re-prove both public items, the clip window and the resolved chapter rows.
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
            // Every chapter source fresh (00:59): memories, agent steps and the Rundown episode
            // all bypass this client's cache for send-time work.
            const liveNow = { ...live,
                ...(live.vodMemoriesFresh ? { vodMemories: async (vid) => proved(await live.vodMemoriesFresh(vid)) } : {}),
                ...(live.agentStepsFresh ? { agentSteps: async (vid) => proved(await live.agentStepsFresh(vid)) } : {}),
                ...(live.rundownEpisodeForIndexNow ? { rundownEpisode: (sid, vid) => live.rundownEpisodeForIndexNow(sid, vid) }
                    : live.rundownEpisodeFresh ? { rundownEpisode: (sid, vid) => live.rundownEpisodeFresh(sid, vid) } : {}) };
            const rowsKey = (rows) => JSON.stringify((rows || []).map((row) => [row.offset_seconds, row.description || '']));
            const stillSendable = async (cand, approvedKey) => {
                if (cand.kind === 'clip') {
                    const proof = cand.clipProof;
                    // Clip+source against the proof, chapters against the proof, then
                    // clip+source AGAIN after the lookup (01:20): both revisions must
                    // hold at the send, and the first chunk takes this check too.
                    const readPair = async () => {
                        const clipData = await currentClip(cand.id);
                        const clip = clipData && clipData.clip;
                        if (!clip || clip.visibility !== 'public' || clip.auto_generated || Number(clip.vod_id) !== cand.vodId) return null;
                        const win = clipWindowOf(clip);
                        if (!win || win.start !== proof.winStart || win.stop !== proof.winStop) return null;
                        if ('watch_id' in clip && (clip.watch_id ? `/watch?v=${clip.watch_id}` : `/c/${cand.id}`) !== cand.path) return null;
                        const sourceData = await currentSource(Number(clip.vod_id));
                        const sourceVod = sourceData && sourceData.vod;
                        if (!sourceVod || sourceVod.visibility !== 'public' || String(sourceVod.updated_at || '') !== proof.revAt) return null;
                        return { clip, sourceVod };
                    };
                    const first = await readPair();
                    if (!first) return false;
                    if (proof.rows === null) return Boolean(await readPair()); // independently re-proved bare clip only
                    const resolved = await resolveClipChapters(Number(first.clip.vod_id), first.sourceVod, liveNow);
                    if (resolved === OVERRIDE_UNAVAILABLE) return await readPair() ? OVERRIDE_UNAVAILABLE : false;
                    if (rowsKey(clipChaptersOf(resolved && resolved.chapters, first.clip).slice(0, 200)) !== proof.rows) return false;
                    return Boolean(await readPair());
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
                    const clipData = await currentClip(cand.id);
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
                        const sourceData = await currentSource(Number(clip.vod_id));
                        const sourceVod = sourceData && sourceData.vod;
                        if (sourceVod && sourceVod.visibility === 'public') {
                            // An override may still exist during an outage. Do not use automatic
                            // chapters or finish this item on any indeterminate override read.
                            let overrideUnavailable = cand.overrideUnavailable;
                            const resolveNow = async (clipArg, sourceArg) => {
                                if (overrideUnavailable) return null;
                                const resolved = await resolveClipChapters(Number(clipArg.vod_id), sourceArg, liveNow);
                                if (resolved === OVERRIDE_UNAVAILABLE) {
                                    overrideUnavailable = true;
                                    return null;
                                }
                                return resolved;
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
                                const clipCheck = await currentClip(cand.id);
                                const clip2 = clipCheck && clipCheck.clip;
                                const srcData2 = clip2 ? await currentSource(Number(clip2.vod_id)) : null;
                                const src2 = srcData2 && srcData2.vod;
                                const win2 = clip2 && clipWindowOf(clip2);
                                stable = Boolean(clip2 && clip2.visibility === 'public' && !clip2.auto_generated
                                    && Number(clip2.vod_id) === cand.vodId && win2 && winAt && win2.start === winAt.start && win2.stop === winAt.stop
                                    && src2 && src2.visibility === 'public' && String(src2.updated_at || '') === revAt);
                                if (stable && !overrideUnavailable) {
                                    const resolvedAgain = await resolveNow(clipNow, sourceNow);
                                    if (!resolvedAgain) lookupFailed = true;
                                    completeNow = completeNow && Boolean(resolvedAgain && resolvedAgain.complete);
                                    if (overrideUnavailable) rowsNow = []; // the public pair can still prove the bare page
                                    else {
                                        const rowsAgain = clipChaptersOf(resolvedAgain && resolvedAgain.chapters, clipNow).slice(0, 200);
                                        stable = rowsKey(rowsAgain) === rowsKey(rowsNow);
                                        if (stable) rowsNow = rowsAgain;
                                    }
                                }
                                let clipF = null;
                                let srcF = null;
                                if (stable) {
                                    // Both revisions hold AT the decision (01:20): the bounds
                                    // are re-proved AFTER the last chapter lookup, so a trim
                                    // during that lookup cannot ship offsets computed from
                                    // the window it replaced.
                                    const clipFinalData = await currentClip(cand.id);
                                    clipF = clipFinalData && clipFinalData.clip;
                                    const srcFinalData = clipF ? await currentSource(Number(clipF.vod_id)) : null;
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
                                cand.remember = !overrideUnavailable && !lookupFailed && completeNow;
                                if ('watch_id' in clipNow) cand.path = clipNow.watch_id ? `/watch?v=${clipNow.watch_id}` : `/c/${cand.id}`;
                                const urls = [`${base}${cand.path}`,
                                    ...(rowsNow.length ? rowsNow.map((row) => `${base}${cand.path}${cand.path.includes('?') ? '&' : '?'}t=${row.offset_seconds}`) : []),
                                    ...(cand.channelUrl ? [cand.channelUrl] : [])];
                                const winNow = clipWindowOf(clipNow);
                                cand.clipProof = { rows: overrideUnavailable ? null : rowsKey(rowsNow), winStart: winNow.start,
                                    winStop: winNow.stop, revAt: String(sourceNow.updated_at || '') };
                                return urls;
                            }
                        }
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
                let bare = false;
                for (let attempt = 0; attempt < 3; attempt++) {
                    const proof = cand.kind === 'clip' ? await stillSendable(cand, cand.approvedKey).catch(() => false)
                        : await stillSendable(cand, cand.approvedKey);
                    if (!proof) return false;
                    if (proof === OVERRIDE_UNAVAILABLE) {
                        // The bare public page can still be announced; no time links while its creator override
                        // cannot be determined. Later chunks already followed an accepted watch-page POST.
                        cand.remember = false;
                        cand.clipProof.rows = null;
                        if (!first) return false;
                        bare = true;
                        chunk = [`${base}${cand.path}`, ...(cand.channelUrl ? [cand.channelUrl] : [])];
                    }
                    if (!indexnow.ping) { indexnow.pingSoon(chunk); return bare ? 'bare' : true; }
                    let verdict = 'retry';
                    try { verdict = sendVerdict(await indexnow.ping(chunk), chunk.length); }
                    catch { verdict = 'retry'; }
                    if (verdict === 'ok') return bare ? 'bare' : true;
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
                const finalUrls = cand.kind === 'clip' ? await approveUrls(cand).catch(() => undefined) : await approveUrls(cand);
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
                    if (cand.remember !== false) {
                        seen.add(cand.path); addedThisSweep.push(cand.path);
                        if (feedPath !== cand.path) { seen.add(feedPath); addedThisSweep.push(feedPath); }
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
