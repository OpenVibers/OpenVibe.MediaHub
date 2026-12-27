'use strict';

/**
 * OpenVibe.Video's read-only view of OpenVibe.Live's recordings in OpenVibe.Search: the categories and channels with
 * their counts (Search's facets), and the recordings of one category, newest first. Live writes one Search document per
 * public recording (owner live, type vod, facets category and channel), so these are the same public recordings the
 * watch pages show; Search only returns public, published, indexable documents.
 *
 * Signed out, no credentials, JSON only. Answers are cached five minutes (at most 200), and anything wrong (no Search
 * URL configured, a timeout, a non-2xx, a body that is not JSON) is null: the home hides the sections and a category
 * page says it cannot list right now. It never throws to the pages.
 */
const TIMEOUT_MS = 4000;
const CACHE_TTL_MS = 5 * 60_000;
const SERVE_STALE_MS = 60 * 60_000;
const CACHE_MAX = 200;
const PAGE = 24;

// Live's stream categories (OpenVibe.Live server/ai/ai-analysis.js CATEGORIES), as people read them, with an icon each.
const CATEGORIES = {
    gaming: { label: 'Gaming', icon: 'game', blurb: 'Games played live, from battle royales to sports games.' },
    irl: { label: 'IRL and chatting', icon: 'chat', blurb: 'Talking, cooking and everyday life, on camera.' },
    desktop: { label: 'Desktop and tech', icon: 'computer', blurb: 'Screens shared live: coding, building software and tech.' },
    robot: { label: 'Robots', icon: 'robot', blurb: 'Robots driven, built and tested live.' },
    outdoors: { label: 'Outdoors', icon: 'mountain', blurb: 'Streams from outside: walks, hikes and time in the open air.' },
    travel: { label: 'Travel and driving', icon: 'route', blurb: 'On the road, in the air and out exploring.' },
    building: { label: 'Making and crafts', icon: 'hammer', blurb: 'Building, fixing and making things by hand.' },
    music: { label: 'Music', icon: 'music', blurb: 'Playing, mixing and making music live.' },
    other: { label: 'Everything else', icon: 'shapes', blurb: 'Streams that fit no other shelf.' },
};
const isCategory = (v) => Object.prototype.hasOwnProperty.call(CATEGORIES, String(v || ''));
const USERNAME_RE = /^[A-Za-z0-9_]{1,32}$/;
// What /search looks through: Live's recordings and clips (owner live) and Video's own uploads (owner media-hub), each a
// Search type with its own id shape.
const KINDS = {
    vod: { owner: 'live', type: 'vod', id: /^[1-9]\d{0,15}$/ },
    clip: { owner: 'live', type: 'clip', id: /^[1-9]\d{0,15}$/ },
    video: { owner: 'media-hub', type: 'video', id: /^vup_[0-9A-HJKMNP-TV-Z]{26}$/ },
};
const CURSOR_RE = /^[A-Za-z0-9_-]{1,512}$/;

// Only these generic topics may ever be rendered as public search suggestions. The public trending API can
// also return names, addresses and arbitrary page titles; neither those strings nor raw query logs belong here.
const SAFE_SEARCH_TOPICS = new Set(['gaming', 'games', 'robots', 'robotics', 'music', 'outdoors', 'travel',
    'coding', 'technology', 'crafts', 'cooking', 'building']);
function safeRecentWords(body, now = Date.now()) {
    if (body?.site !== 'openvibe.video' || !Array.isArray(body.trending)) return [];
    const at = typeof body.updated_at === 'string' ? Date.parse(body.updated_at) : NaN;
    if (!Number.isFinite(at) || at > now + 60_000 || now - at > 48 * 60 * 60_000) return [];
    const words = new Set();
    for (const row of body.trending.slice(0, 20)) {
        if (!row || row.suggested || typeof row.query !== 'string' || row.query.length > 32 ||
            !Number.isSafeInteger(row.searches) || row.searches < 5) continue;
        const term = row.query.trim().toLowerCase();
        if (SAFE_SEARCH_TOPICS.has(term)) words.add(term);
        if (words.size === 6) break;
    }
    return [...words]; // canonical vocabulary only; the producer's spelling/count never reaches HTML
}

function createSearchReads({ config, fetchImpl = globalThis.fetch, log = console, db = null } = {}) {
    const base = String((config.search && config.search.url) || '').replace(/\/+$/, '');
    const cache = new Map();   // url → { at, value }

    const shelfQuery = new URLSearchParams({ q: '', owner: 'live', type: 'vod', facets: 'category,channel', limit: '1' });
    const shelfUrl = `${base}/api/v1/search?${shelfQuery}`;
    const countsOf = (rows) => Object.keys(CATEGORIES).flatMap(value => {
        const count = Number(rows.find(row => row && row.value === value)?.count);
        return Number.isSafeInteger(count) && count > 0 ? [{ value, count }] : [];
    });
    const shelfOf = (counts) => ({ categories: counts.map(({ value: slug, count }) => ({ slug, ...CATEGORIES[slug], count })) });
    let lastShelf = null, storedRead = null, lastObserved = -1;
    // Refreshes store only fixed category names and counts. An outage never replaces the last answer; [] does.
    function keepShelf(rows, started) {
        if (started < lastObserved) return;
        const counts = countsOf(rows);
        lastObserved = started;
        lastShelf = shelfOf(counts);
        if (db) db.exec(`INSERT INTO video_home_category_snapshot (singleton, categories, observed_at)
            VALUES (true, $1::jsonb, $2) ON CONFLICT (singleton) DO UPDATE
            SET categories=EXCLUDED.categories, observed_at=EXCLUDED.observed_at
            WHERE video_home_category_snapshot.observed_at <= EXCLUDED.observed_at`, [JSON.stringify(counts), started])
            .catch(() => {}); // the in-memory answer is still good if the store is unavailable
    }
    function knownShelf() {
        if (lastShelf || !db || !base) return Promise.resolve(lastShelf);
        if (!storedRead) storedRead = db.one('SELECT categories, observed_at FROM video_home_category_snapshot WHERE singleton')
            .then(row => {
                if (row && Array.isArray(row.categories) && Number(row.observed_at) > lastObserved) {
                    lastObserved = Number(row.observed_at);
                    lastShelf = shelfOf(countsOf(row.categories));
                }
                return lastShelf;
            }).catch(() => lastShelf).finally(() => { storedRead = null; });
        return storedRead;
    }

    // An answer past its five minutes but under an hour is served at once and refreshed behind the page, one refresh per
    // URL: the next visitor no longer waits for Search (Video's home at 0.25-0.96 s at the origin on a miss, 11-02).
    const refreshing = new Map();
    async function getJson(qs) {
        if (!base) return null;
        const url = `${base}/api/v1/search?${qs.toString()}`;
        const entry = cache.get(url);
        if (entry && Date.now() - entry.at < CACHE_TTL_MS) return entry.value;
        if (entry && Date.now() - entry.at < SERVE_STALE_MS) {
            if (!refreshing.has(url)) refreshing.set(url, load(url, entry).finally(() => refreshing.delete(url)));
            return entry.value;
        }
        if (url === shelfUrl) {
            if (!refreshing.has(url)) refreshing.set(url, load(url, entry).finally(() => refreshing.delete(url)));
            return refreshing.get(url);
        }
        return load(url, entry);
    }

    async function load(url, entry) {
        const started = Date.now();
        try {
            const res = await fetchImpl(url, {
                method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', cache: 'no-store',
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const body = await res.json();
            if (url === shelfUrl) {
                if (!Array.isArray(body?.facets?.category)) return entry?.value || null;
                keepShelf(body.facets.category, started);
            }
            cache.delete(url);
            cache.set(url, { at: Date.now(), value: body });
            if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
            return body;
        } catch (err) {
            log.warn('[OpenVibe.Video] Search did not answer', err && err.message ? err.message.slice(0, 120) : err);
            // The last answer, however old, beats an empty shelf.
            return entry ? entry.value : null;
        }
    }

    const facetList = (list) => (Array.isArray(list) ? list : [])
        .map((x) => ({ value: String((x && x.value) || ''), count: Number(x && x.count) || 0 }))
        .filter((x) => x.value && x.count > 0);

    /** Search results of one kind → the items a card needs (ids checked against the kind's shape). */
    const itemsOf = (results, kind) => (Array.isArray(results) ? results : [])
        .filter((x) => x && x.type === KINDS[kind].type && KINDS[kind].id.test(String(x.id)))
        .map((x) => ({
            kind,
            id: kind === 'video' ? String(x.id) : Number(x.id),
            title: String(x.title || '').slice(0, 300),
            channel: x.facets && USERNAME_RE.test(String(x.facets.channel || '')) ? String(x.facets.channel) : null,
            duration_seconds: x.facets && Number.isFinite(Number(x.facets.duration_seconds)) ? Number(x.facets.duration_seconds) : null,
            published_at: x.published_at || null,
        }));

    return {
        /** Every background refresh in flight has finished (tests). */
        settled: () => Promise.all([...refreshing.values()]),
        enabled: Boolean(base),
        knownShelf,
        KINDS,
        /**
         * Words across one kind: Live's recordings (optionally of one category), its clips, or Video's uploads, best
         * match first. → { items, next, categories: [{ slug, label, icon, count }] (recordings only) } or null (no
         * words, an unknown kind, or Search unreadable).
         */
        async search(q, { kind = 'vod', category = null, cursor = null, limit = PAGE } = {}) {
            const text = String(q || '').replace(/\s+/g, ' ').trim().slice(0, 200);
            const k = KINDS[kind];
            if (!text || !k) return null;
            const qs = new URLSearchParams({ q: text, owner: k.owner, type: k.type, limit: String(Math.min(Math.max(1, limit), PAGE)) });
            if (kind === 'vod') {
                qs.set('facets', 'category');
                if (isCategory(category)) qs.set('facet.category', category);
            }
            if (cursor && CURSOR_RE.test(String(cursor))) qs.set('cursor', String(cursor));
            const body = await getJson(qs);
            if (!body || !Array.isArray(body.results)) return null;
            const categories = kind === 'vod' && body.facets ? facetList(body.facets.category).filter((x) => isCategory(x.value))
                .map((x) => ({ slug: x.value, ...CATEGORIES[x.value], count: x.count })) : [];
            const next = typeof body.next_cursor === 'string' && CURSOR_RE.test(body.next_cursor) ? body.next_cursor : null;
            return { items: itemsOf(body.results, kind), next, categories };
        },
        /** { categories: [{ slug, label, icon, blurb, count }], channels: [{ username, count }] } or null. */
        async recentPublicWords() {
            if (!base) return [];
            try {
                // Public thresholded aggregate only; no per-person history, raw query log, token or tracking beacon.
                const qs = new URLSearchParams({ site: 'openvibe.video', limit: '20' });
                const res = await fetchImpl(`${base}/api/v1/trending?${qs}`, {
                    method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', cache: 'no-store',
                    signal: AbortSignal.timeout(1500),
                });
                return res.ok ? safeRecentWords(await res.json()) : [];
            } catch { return []; }
        },
        async shelves() {
            const body = await getJson(shelfQuery);
            if (!body || !body.facets) return null;
            const categories = facetList(body.facets.category).filter((x) => isCategory(x.value))
                .map((x) => ({ slug: x.value, ...CATEGORIES[x.value], count: x.count }));
            const channels = facetList(body.facets.channel).filter((x) => USERNAME_RE.test(x.value))
                .map((x) => ({ username: x.value, count: x.count }));
            return { categories, channels };
        },
        /** One page of a category's recordings: { items: [{ id, title, channel, duration_seconds, published_at }], next } or null. */
        async category(slug, cursor = null) {
            if (!isCategory(slug)) return null;
            const qs = new URLSearchParams({ q: '', owner: 'live', type: 'vod', 'facet.category': slug, limit: String(PAGE) });
            if (cursor && /^[A-Za-z0-9_-]{1,512}$/.test(String(cursor))) qs.set('cursor', String(cursor));
            const body = await getJson(qs);
            if (!body || !Array.isArray(body.results)) return null;
            const items = body.results
                .filter((x) => x && x.type === 'vod' && /^[1-9]\d{0,15}$/.test(String(x.id)))
                .map((x) => ({
                    id: Number(x.id),
                    title: String(x.title || '').slice(0, 300),
                    channel: x.facets && USERNAME_RE.test(String(x.facets.channel || '')) ? String(x.facets.channel) : null,
                    duration_seconds: x.facets && Number.isFinite(Number(x.facets.duration_seconds)) ? Number(x.facets.duration_seconds) : null,
                    published_at: x.published_at || null,
                }));
            const next = typeof body.next_cursor === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(body.next_cursor) ? body.next_cursor : null;
            return { items, next };
        },
    };
}

module.exports = { createSearchReads, CATEGORIES, isCategory, KINDS, safeRecentWords };
