'use strict';
/**
 * openvibe.video tells search engines about new watch pages (IndexNow, openvibe-shared/indexnow).
 *
 * Live publishes the recordings and clips, and nothing tells this service when one becomes public, so a sweep reads
 * Live's public feed (the newest recordings and clips, signed out) every few minutes. The first read only remembers
 * what is already there; each later read pings the pages it has not seen before: the watch page, its channel page and
 * the sitemap, in one batch. A new recording also announces each chapter moment (M46: /watch?v=...&t=<offset>, the
 * addresses its VideoObject Clip parts already carry); clips announce no moments, their VideoObject has no parts. A restart remembers afresh, so a page published while the process was down reaches the
 * engines through the sitemap instead of a ping. A sweep that cannot read both feeds pings nothing and remembers
 * nothing, so a Live outage never primes the memory with half a feed.
 *
 * Off without a key (INDEXNOW_KEY): start() does nothing and sweep() reads nothing.
 */
const { USERNAME_RE } = require('./live-client');

function createVideoIndexNow({ config, live, indexnow, log = console, intervalMs = 10 * 60_000, limit = 50, maxRemembered = 5000, recheckDelayMs = 0 }) {
    const base = config.video.url.replace(/\/$/, '');
    const seen = new Set();
    let primed = false;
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
                // Rechecked fresh before either URL (20:53): feed rows are a cached read, and a
                // recording revoked since the feed was cached (or mid-sweep) announces nothing --
                // and is not remembered, so a later re-publication still announces.
                const freshData = it.kind === 'clip' && live.currentClip ? await live.currentClip(id).catch(() => null)
                    : it.kind === 'vod' && live.currentVod ? await live.currentVod(id).catch(() => null) : null;
                const freshItem = freshData && (it.kind === 'clip' ? freshData.clip : freshData.vod);
                if (!freshItem || freshItem.visibility !== 'public') continue;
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
                pending.push({ path, itemUrls, kind: it.kind, id });
            }
            // Rechecked again right before dispatch (21:39, 23:21, 00:25): the memories read
            // above is a dependent await long enough for the recording to go private
            // mid-sweep. The recheck reads are authority reads (currentVod/currentClip ask
            // Live ?fresh=1): they bypass Live's shared-read cache however warm it is and
            // record no view, so no wait-out-the-window delay is needed (recheckDelayMs
            // remains only as a test seam). Such an item announces nothing now and
            // is not marked seen, so re-publication still announces it on a later sweep.
            if (pending.length && recheckDelayMs > 0) await new Promise((r) => setTimeout(r, recheckDelayMs));
            // Sent in batches of at most ~450 URLs (one transport chunk), and EVERY entry
            // is rechecked immediately before its batch sends (00:49): the transport can
            // delay between chunks, and an item revoked after the collection pass (or
            // after an earlier batch) must not announce from a later one. Sends are
            // immediate ping() calls; pingSoon remains the fallback for older clients.
            // (?fresh=1 needs corrected Live #1509 deployed; against an older Live the
            // reads degrade to its shared cache -- this PR stays held until then.)
            const stillPublic = async (cand) => {
                const again = cand.kind === 'clip' && live.currentClip ? await live.currentClip(cand.id).catch(() => null)
                    : cand.kind === 'vod' && live.currentVod ? await live.currentVod(cand.id).catch(() => null) : null;
                const item = again && (cand.kind === 'clip' ? again.clip : again.vod);
                return Boolean(item && item.visibility === 'public');
            };
            primed = true;
            let batch = [];
            let batchUrlCount = 0;
            let sentAny = false;
            const flush = async (withSitemap) => {
                if (!batch.length) return;
                const entries = batch;
                batch = [];
                batchUrlCount = 0;
                const batchUrls = [];
                for (const cand of entries) {
                    if (!await stillPublic(cand)) continue;
                    seen.add(cand.path);
                    fresh++;
                    batchUrls.push(...cand.itemUrls);
                }
                if (!batchUrls.length && !(withSitemap && sentAny)) return;
                const all = withSitemap ? [...batchUrls, `${base}/sitemap.xml`] : batchUrls;
                sentAny = true;
                if (indexnow.ping) void indexnow.ping(all).catch((err) => log.warn(`[Video IndexNow] ping failed: ${(err && err.message) || err}`));
                else indexnow.pingSoon(all);
            };
            for (const cand of pending) {
                if (batch.length && batchUrlCount + cand.itemUrls.length > 450) await flush(false);
                batch.push(cand);
                batchUrlCount += cand.itemUrls.length;
            }
            await flush(true);
            while (seen.size > maxRemembered) seen.delete(seen.values().next().value);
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
