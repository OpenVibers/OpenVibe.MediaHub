'use strict';

/**
 * OpenVibe.Video's read-only client for OpenVibe.Live's public JSON API. It is signed out, never
 * sends cookies or credentials, and only accepts JSON. A 404 is a missing/private item (null);
 * anything else wrong — a timeout, a non-2xx, a body that is not JSON — becomes a typed error the
 * pages render as a 502.
 *
 * The answers are cached in memory for a minute (details and lists alike), at most 500 entries,
 * oldest dropped. Ids and usernames are validated before any request so a malformed route can never
 * reach Live.
 */
const TIMEOUT_MS = 5000;
const RUNDOWN_STATUS_SCOPE = 'live.episodes.status.read';
const CACHE_TTL_MS = 60_000;
// Live waits on OpenVibe.Media for recordings, and Media can stall for seconds while it remuxes a live stream's DVR
// (production, 10-16: 23 "Live did not answer" in 12 h, at random times). A page then shows the last answer, up to
// this old, instead of "OpenVibe.Live did not answer".
const STALE_MAX_MS = 30 * 60_000;
// An answer past its minute but under this age is served at once while it refreshes behind the page: when the minute ran
// out, the next visitor waited for Live (openvibe.video's home: 0.8–2.3 s to first byte on a miss, 0.15 s on a hit,
// 2026-11-02). One refresh per URL at a time.
const SERVE_STALE_MS = 10 * 60_000;
const CACHE_MAX = 500;
const USERNAME_RE = /^[A-Za-z0-9_]{1,32}$/;
const { retryAfterOf } = require('../http/media-busy');

/**
 * Live said "busy, come back" (429, or 503 with Retry-After: a signing Media refused for now, plan 117): the seconds it
 * asked for in Retry-After (1-60; 5 when a 429 named none, or either named a date). A 503 with no Retry-After is Live
 * down, not a timed refusal, and anything else is broken: null, the "did not answer" page.
 */
function busyWait(res) {
    if (!res || (res.status !== 429 && res.status !== 503)) return null;
    const header = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
    if (res.status === 503 && (header == null || String(header).trim() === '')) return null;
    return Number(retryAfterOf({ retryAfter: header }));
}

/** Positive safe integers (the kind Live uses for VOD and clip ids). */
function isId(v) {
    return /^[1-9]\d*$/.test(String(v)) && Number.isSafeInteger(Number(v)) && Number(v) > 0;
}

/** Live answered an owner call with a 4xx: its status and its own message, shown to the person. */
class LiveRefusedError extends Error {
    constructor(status, message) {
        super(message);
        this.name = 'LiveRefusedError';
        this.status = status;
    }
}

/** Live was down or answered nonsense: the pages turn this into a 502, or a 503 when Live named a wait (retryAfter). */
class LiveUnavailableError extends Error {
    constructor(message, retryAfter = null) {
        super(message);
        this.name = 'LiveUnavailableError';
        this.liveUnavailable = true;
        this.retryAfter = retryAfter;
    }
}

function createLiveClient({ config, fetchImpl = globalThis.fetch, log = console } = {}) {
    const cache = new Map();   // url → { at, value }
    // (freshness proof rides on each fresh response itself, below -- never a shared marker)

    // An anonymous Rundown 404 can mean hidden, missing, or denied. Only Live's
    // protected status route can certify normal absence for a source recording.
    let rundownStatusTokens;
    async function provedRundownAbsent(streamId, vodId) {
        const oauth = config.oauth;
        if (!isId(vodId) || !config.networkInternalUrl || oauth?.clientId !== 'media-hub' || !oauth.clientSecret) return false;
        try {
            const origin = new URL(config.video.liveUrl);
            // Never attach the service token to the public Live hostname, a proxy
            // redirect, or a URL containing userinfo. This route is host-local only.
            if (!['http:', 'https:'].includes(origin.protocol)
                || !['127.0.0.1', '[::1]'].includes(origin.hostname)
                || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) return false;
            if (!rundownStatusTokens) {
                const { createServiceTokenClient } = require('openvibe-sdk/auth');
                rundownStatusTokens = createServiceTokenClient({
                    tokenUrl: String(config.networkInternalUrl).replace(/\/+$/, '') + '/oauth/token',
                    clientId: oauth.clientId, clientSecret: oauth.clientSecret,
                    audience: 'openvibe.live', scope: RUNDOWN_STATUS_SCOPE,
                    fetch: (url, init) => fetchImpl(url, { ...init, redirect: 'error', credentials: 'omit' }),
                });
            }
            const endpoint = new URL('/internal/rundown/episodes/' + streamId + '/status', origin);
            endpoint.searchParams.set('vod_id', String(vodId));
            const token = await rundownStatusTokens.getToken();
            const res = await fetchImpl(endpoint.href, {
                method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer ' + token },
                redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            if (res.status === 401) rundownStatusTokens.invalidate();
            if (res.status !== 200) return false;
            const body = await res.json();
            return Boolean(body && body.reason === 'no_episode' && Object.keys(body).length === 1);
        } catch {
            return false; // unavailable, unparseable or denied is not an absence proof
        }
    }

    function hit(key) {
        const entry = cache.get(key);
        if (!entry) return undefined;
        if (Date.now() - entry.at < CACHE_TTL_MS) {
            cache.delete(key);
            cache.set(key, entry);   // touch: this entry is now the most recent
            return entry.value;
        }
        // Expired entries stay (until STALE_MAX_MS) as the answer for when Live does not answer.
        return undefined;
    }

    /** The last good answer for `key`, if not older than STALE_MAX_MS: shown instead of an error page. */
    function stale(key) {
        const entry = cache.get(key);
        if (!entry || Date.now() - entry.at >= STALE_MAX_MS) return undefined;
        return entry.value;
    }
    function unavailable(url, why, wait = null) {
        const old = stale(url);
        if (old !== undefined) {
            log.warn('[OpenVibe.Video] Live did not answer; serving its last answer', why);
            return old;
        }
        log.warn('[OpenVibe.Video] Live did not answer', why);
        throw new LiveUnavailableError('OpenVibe.Live did not answer; try again in a minute.', wait);
    }

    function remember(key, value) {
        cache.delete(key);
        cache.set(key, { at: Date.now(), value });
        if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
        return value;
    }

    // One public read per URL, even on a cold miss. Dropping the entry detaches old readers: their
    // response can still finish, but it must not overwrite or remove a replacement after an owner edit.
    const inFlight = new Map();
    function sharedLoad(url) {
        const current = inFlight.get(url);
        if (current) return current;
        const request = load(url, { isCurrent: () => inFlight.get(url) === request }).finally(() => {
            if (inFlight.get(url) === request) inFlight.delete(url);
        });
        inFlight.set(url, request);
        return request;
    }

    function invalidate(affected) {
        for (const key of cache.keys()) if (affected(key)) cache.delete(key);
        for (const key of inFlight.keys()) if (affected(key)) inFlight.delete(key);
        for (const key of nowInFlight.keys()) if (affected(key)) nowInFlight.delete(key);
    }

    // A display read made now (?fresh=1, past this client's cache and Live's): what every chapter surface resolves from
    // (chapters.js currentChapterSources). Callers asking for one URL at once share one request, its answer becomes the
    // ordinary cache's, and when Live fails (a timeout, a 5xx, not JSON) it is the last good answer, as for the ordinary
    // read, never "no chapters". A 404 is a definitive miss: it drops the old answer. Dropping the in-flight entry
    // (invalidate) detaches a reader, so its answer cannot overwrite a replacement after an owner edit.
    const nowInFlight = new Map();
    function nowLoad(path) {
        const url = `${config.video.liveUrl}${path}`;
        const current = nowInFlight.get(url);
        if (current) return current;
        const isCurrent = () => nowInFlight.get(url) === request;
        const request = load(`${url}${path.includes('?') ? '&' : '?'}fresh=1`, { fresh: true }).then((body) => {
            if (body === null) { if (isCurrent()) cache.delete(url); return null; }
            // A display answer, not an authority one: the copy kept and returned carries no freshness proof.
            const value = body && typeof body === 'object' ? structuredClone(body) : body;
            return isCurrent() ? remember(url, value) : value;
        }, (err) => unavailable(url, err && err.message, err && err.retryAfter != null ? err.retryAfter : null)).finally(() => {
            if (nowInFlight.get(url) === request) nowInFlight.delete(url);
        });
        nowInFlight.set(url, request);
        return request;
    }

    async function getJson(path, { fresh = false, requireProof = false } = {}) {
        // Authority reads use an exact fresh request and carry only its proof. Never
        // consult the public result cache / in-flight map, even on a cold burst.
        const url = `${config.video.liveUrl}${path}${fresh ? `${path.includes('?') ? '&' : '?'}fresh=1` : ''}`;
        if (fresh) return load(url, { fresh: true, requireProof });
        const cached = hit(url);
        if (cached !== undefined) return cached;
        const entry = cache.get(url);
        if (entry && Date.now() - entry.at < SERVE_STALE_MS) {
            if (!inFlight.has(url)) sharedLoad(url).catch(() => {});
            return entry.value;
        }
        return sharedLoad(url);
    }

    async function load(url, { fresh = false, requireProof = false, isCurrent = null } = {}) {
        let res;
        try {
            res = await fetchImpl(url, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                credentials: 'omit',
                cache: 'no-store',
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
        } catch (err) {
            if (fresh) throw new LiveUnavailableError('OpenVibe.Live did not answer; try again in a minute.');
            return unavailable(url, err && err.name);
        }

        const freshProof = fresh && res.headers && typeof res.headers.get === 'function'
            ? String(res.headers.get('x-ov-fresh-read') || '') === '1' : false;
        if (res.status === 404) {
            // A definitive miss is not an outage. Stop serving the old value; never cache a negative answer.
            if (!fresh && isCurrent?.()) cache.delete(url);
            return null;
        }
        if (!res.ok) {
            if (fresh) throw new LiveUnavailableError(`OpenVibe.Live answered ${res.status}; try again in a minute.`, busyWait(res));
            return unavailable(url, `HTTP ${res.status}`, busyWait(res));
        }
        // Some fresh reads (comments and replies) request no caching, not a media
        // authority proof. Require the producer marker only on authority methods.
        if (requireProof && !freshProof) throw new LiveUnavailableError('OpenVibe.Live answered a fresh read without its proof header; try again in a minute.');

        let body;
        try {
            body = await res.json();
        } catch {
            if (fresh) throw new LiveUnavailableError('OpenVibe.Live did not answer with JSON.');
            return unavailable(url, 'not JSON');
        }
        if (fresh && body && typeof body === 'object') {
            // Explicit per-response freshness proof (00:58): this exact response came down
            // the authority path. Non-enumerable: the body is otherwise untouched.
            Object.defineProperty(body, '_freshProof', { value: freshProof === true, enumerable: false });
        }
        return !fresh && isCurrent?.() ? remember(url, body) : body;
    }

    /**
     * A call made AS the signed-in person (their Network token as a Bearer; Live checks the issuer and decides what
     * they may do), never cached. 2xx → the JSON body; a 4xx → LiveRefusedError carrying Live's status and message
     * (a 401 lets the caller refresh the session and try once more); anything else → LiveUnavailableError.
     */
    async function asPerson(token, method, path, body, { viewerIp = null } = {}) {
        let res;
        try {
            res = await fetchImpl(`${config.video.liveUrl}${path}`, {
                method,
                headers: {
                    Accept: 'application/json', Authorization: `Bearer ${token}`, ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
                    // Live limits clip-making per address too; every call from here comes from this server, so the
                    // person's own address is passed (Live reads the first X-Forwarded-For entry).
                    ...(viewerIp ? { 'X-Forwarded-For': viewerIp } : {}),
                },
                body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
                credentials: 'omit',
                cache: 'no-store',
                signal: AbortSignal.timeout(body instanceof FormData ? 120_000 : TIMEOUT_MS * 2),
            });
        } catch (err) {
            log.warn('[OpenVibe.Video] Live did not answer an owner call', err && err.name);
            throw new LiveUnavailableError('OpenVibe.Live did not answer; try again in a minute.');
        }
        const freshProofP = path.includes('fresh=1') && res.headers && typeof res.headers.get === 'function'
            ? String(res.headers.get('x-ov-fresh-read') || '') === '1' : false;
        const data = await res.json().catch(() => null);
        if (path.includes('fresh=1') && data && typeof data === 'object') {
            Object.defineProperty(data, '_freshProof', { value: freshProofP === true, enumerable: false });
        }
        if (res.ok) return data || {};
        // A read Live rate-limited says nothing about the item: "try again", never "not yours" or "gone". (A refused
        // write keeps Live's own 429 words, such as making clips too fast.)
        if (res.status === 429 && method === 'GET') throw new LiveUnavailableError('OpenVibe.Live is busy; try again in a moment.', busyWait(res));
        if (res.status >= 400 && res.status < 500) {
            throw new LiveRefusedError(res.status, (data && typeof data.error === 'string' && data.error.slice(0, 200)) || 'OpenVibe.Live refused that.');
        }
        throw new LiveUnavailableError('OpenVibe.Live did not answer; try again in a minute.', busyWait(res));
    }

    /** After an owner's change: drop the cached reads of this item and every cached list, so pages show it at once. */
    function forget(kind, id) {
        const one = `${config.video.liveUrl}/api/${kind === 'clip' ? 'clips' : 'vods'}/${id}`;
        invalidate((key) => key === one || key.startsWith(`${one}/`) || key.includes('/api/vods?') || key.includes('/api/clips?') || key.includes('/api/content/feed?'));
    }

    /** Only this item's cached read (a clip still being cut is read afresh until it is ready). */
    function forgetItem(kind, id) {
        const one = `${config.video.liveUrl}/api/${kind === 'clip' ? 'clips' : 'vods'}/${id}`;
        cache.delete(one);
        inFlight.delete(one);
    }

    return {
        /** Every background refresh in flight has finished (tests). */
        settled: () => Promise.allSettled([...inFlight.values()]),
        forgetItem,
        /** The person's own view of one item (a private one they own or may moderate included); null when Live says 404. */
        async vodAs(token, id) {
            // Authenticated authority read (00:46): ?fresh=1 as the person -- Live bypasses
            // its shared-read cache, records no view, and still applies the person's access.
            try { return await asPerson(token, 'GET', `/api/vods/${id}?fresh=1`); } catch (err) { if (err.status === 404) return null; throw err; }
        },
        async clipAs(token, id) {
            try { return await asPerson(token, 'GET', `/api/clips/${id}?fresh=1`); } catch (err) { if (err.status === 404) return null; throw err; }
        },
        /** A private recording's moments, as its owner (the public read answers 404 for it). */
        async vodMemoriesAs(token, id) {
            try { return await asPerson(token, 'GET', `/api/vods/${id}/memories`); } catch (err) { if (err.status === 404) return null; throw err; }
        },
        /**
         * Where the file of a recording or clip downloads from: { url } (OpenVibe.Media's bytes as an attachment named
         * `name`), null when Live has no such item. As the person for a private item of theirs (a signed URL).
         */
        downloadUrl(kind, id, name) {
            return getJson(`/api/${kind === 'clip' ? 'clips' : 'vods'}/${id}/download-url?name=${encodeURIComponent(String(name || ''))}`);
        },
        async downloadUrlAs(token, kind, id, name) {
            try { return await asPerson(token, 'GET', `/api/${kind === 'clip' ? 'clips' : 'vods'}/${id}/download-url?name=${encodeURIComponent(String(name || ''))}`); } catch (err) { if (err.status === 404) return null; throw err; }
        },
        updateVod: (token, id, fields) => asPerson(token, 'PUT', `/api/vods/${id}`, fields),
        deleteVod: (token, id) => asPerson(token, 'DELETE', `/api/vods/${id}`),
        setClipTitle: (token, id, title) => asPerson(token, 'PUT', `/api/clips/${id}/title`, { title }),
        setClipVisibility: (token, id, visibility) => asPerson(token, 'PUT', `/api/clips/${id}/visibility`, { visibility }),
        setClipLabels: (token, id, labels) => asPerson(token, 'PUT', `/api/clips/${id}/labels`, { labels }),
        deleteClip: (token, id) => asPerson(token, 'DELETE', `/api/clips/${id}`),
        /** A clip of a recording, cut by Media: { vod_id, start_time, end_time, title } → { clip } (Live's rules and limits). */
        createClip: (token, fields, viewerIp) => asPerson(token, 'POST', '/api/vods/clips', fields, { viewerIp }),
        forget,
        feed({ type, limit, cursor = null, sort = null, window = null, fresh = false }) {
            const qs = new URLSearchParams({ type, limit: String(limit) });
            // Live's feed pages by an opaque cursor (its `next`); only a plain token is passed on.
            if (cursor && /^[A-Za-z0-9_-]{1,200}$/.test(String(cursor))) qs.set('cursor', String(cursor));
            // Most watched: Live's Top order (views) over a window of a week, a month or all time.
            if (sort === 'top') {
                qs.set('sort', 'top');
                if (['week', 'month', 'all'].includes(window)) qs.set('window', window);
            }
            return getJson(`/api/content/feed?${qs.toString()}`, { fresh });
        },
        /** Who is live on OpenVibe.Live right now: { streams: [...] } (public fields only), null when Live has none. */
        liveNow({ fresh = false } = {}) {
            return getJson('/api/streams', { fresh });
        },
        /** How many public recordings and clips Live holds: { vods, clips }, each a number or null when unknown. */
        async totals() {
            const [v, c] = await Promise.all([
                getJson('/api/vods?limit=1').catch(() => null),
                getJson('/api/clips?limit=1').catch(() => null),
            ]);
            const n = (x) => (x && Number.isSafeInteger(Number(x.total)) && Number(x.total) > 0 ? Number(x.total) : null);
            return { vods: n(v), clips: n(c) };
        },
        vodsByUser(username, { limit, offset = 0 }) {
            const qs = new URLSearchParams({ username, limit: String(limit), offset: String(offset) });
            return getJson(`/api/vods?${qs.toString()}`);
        },
        /** Live's public recordings or clips, newest first, by offset (the home's pages: every one of them, 12-12). */
        list(type, { limit, offset = 0 }) {
            const qs = new URLSearchParams({ limit: String(limit), offset: String(Math.max(0, Number(offset) || 0)) });
            return getJson(`/api/${type === 'clips' ? 'clips' : 'vods'}?${qs.toString()}`);
        },
        clipsByUser(username, { limit }) {
            const qs = new URLSearchParams({ username, limit: String(limit) });
            return getJson(`/api/clips?${qs.toString()}`);
        },
        vod(id) {
            return getJson(`/api/vods/${id}`);
        },
        /** One detail read at serve time (re-check 10:57): an authority read (?fresh=1 -- bypasses Live's
         *  shared-read cache and records no view), never this client's stale-revalidate cache, so a warmed
         *  public answer cannot outlive the item going private. Null when Live says 404. */
        currentVod(id) {
            return getJson(`/api/vods/${id}`, { fresh: true });
        },
        currentClip(id) {
            return getJson(`/api/clips/${id}`, { fresh: true });
        },
        vodMemories(id) {
            return getJson(`/api/vods/${id}/memories`);
        },
        /** Authority read of a recording's moments (?fresh=1): bypasses the shared-read cache, so
         *  two reads around an edit actually differ (IndexNow's send-time approval, 10:17). The
         *  sitemap's serve-time chapter rebuild reads current chapters the same way. */
        vodMemoriesFresh(id) {
            return getJson(`/api/vods/${id}/memories`, { fresh: true, requireProof: true });
        },
        /** A stream's Rundown episode (its chapters come from topic shifts), or null when there is none. */
        rundownEpisode(streamId) {
            return isId(streamId) ? getJson(`/api/rundown/e/${streamId}`) : Promise.resolve(null);
        },
        /** Authority read of the Rundown episode (?fresh=1): the sitemap's serve-time chapter
         *  rebuild must not emit this client's cached episode after the producer moved a topic. */
        rundownEpisodeFresh(streamId) {
            return isId(streamId) ? getJson(`/api/rundown/e/${streamId}`, { fresh: true, requireProof: true }) : Promise.resolve(null);
        },
        async rundownEpisodeForIndexNow(streamId, vodId) {
            if (!isId(streamId)) return null;
            const answer = await getJson(`/api/rundown/e/${streamId}`, { fresh: true });
            // Public segments may be live before a draft episode publishes.
            // They supply no chapter list, so they must not complete the sweep.
            const episode = answer?.episode;
            if (answer?._freshProof === true && episode?.type === 'episode' && isId(episode.stream_id) && String(episode.stream_id) === String(streamId)) return answer;
            if (answer !== null || !await provedRundownAbsent(streamId, vodId)) return null;
            const empty = { episode: null, segments: [] };
            Object.defineProperty(empty, '_freshProof', { value: true });
            return empty;
        },
        agentSteps(id) {
            return getJson(`/api/vods/${id}/agent-steps`);
        },
        /** Authority read of an agent recording's steps (?fresh=1): step offsets update in
         *  place, so the sitemap warm path reads past the cache (02:05). */
        agentStepsFresh(id) {
            return getJson(`/api/vods/${id}/agent-steps`, { fresh: true, requireProof: true });
        },
        agentStepsAs: (token, id) => asPerson(token, 'GET', `/api/vods/${id}/agent-steps`),
        /** The chapter sources read now (nowLoad: ?fresh=1, one request per URL at a time): what the watch and clip
         *  pages, chapters.vtt and the chapter downloads all resolve from (chapters.js currentChapterSources), so no one
         *  of them lists a cached source beside another's refreshed one. Display reads: unlike the *Fresh authority
         *  reads they do not require the proof header. Live down serves the last good answer, as the ordinary read. */
        vodMemoriesNow(id) {
            return nowLoad(`/api/vods/${id}/memories`);
        },
        agentStepsNow(id) {
            return nowLoad(`/api/vods/${id}/agent-steps`);
        },
        rundownEpisodeNow(streamId) {
            return isId(streamId) ? nowLoad(`/api/rundown/e/${streamId}`) : Promise.resolve(null);
        },
        /** What was heard in a VOD, as caption cues in its own time ("[laughter]"; Live's sound-captions.js), or null.
         *  `{ fit: 'speech' }` asks Live to move each cue into a silence between the spoken lines (Live#1745). */
        vodSounds(id, { fit = null } = {}) {
            return getJson(`/api/vods/${id}/sounds${fit === 'speech' ? '?fit=speech' : ''}`);
        },
        /** A stream's recording parts (Live's history: a broadcaster who reconnected is recorded in parts), or null. */
        streamHistory(streamId) {
            return isId(streamId) ? getJson(`/api/streams/${streamId}/history`) : Promise.resolve(null);
        },
        clip(id) {
            return getJson(`/api/clips/${id}`);
        },
        comments(kind, id, { sort = 'top', after = null } = {}) {
            const q = new URLSearchParams({ inline: '1', sort });
            if (after) q.set('after', after);
            return getJson(`/api/comments/${kind}/${id}?${q}`, { fresh: true });
        },
        commentsAs(token, kind, id, opts = {}) {
            const q = new URLSearchParams({ inline: '1', sort: opts.sort || 'top' });
            if (opts.after) q.set('after', opts.after);
            return asPerson(token, 'GET', `/api/comments/${kind}/${id}?${q}`);
        },
        commentReplies(token, commentId) {
            const path = `/api/comments/${commentId}/replies`;
            return token ? asPerson(token, 'GET', path) : getJson(path, { fresh: true });
        },
        postComment(token, kind, id, body, viewerIp) {
            return asPerson(token, 'POST', `/api/comments/${kind}/${id}`, body, { viewerIp });
        },
        uploadCommentFile(token, kind, id, file, viewerIp) {
            const form = new FormData();
            form.set('file', file, file.name || 'file');
            return asPerson(token, 'POST', `/api/comments/${kind}/${id}/attachments`, form, { viewerIp });
        },
        deleteComment(token, commentId, viewerIp) {
            return asPerson(token, 'DELETE', `/api/comments/${commentId}`, null, { viewerIp });
        },
        /** Undo the person's own delete, inside Community's two minutes (plan §U.2), through Live. */
        restoreComment(token, commentId, viewerIp) {
            return asPerson(token, 'POST', `/api/comments/${commentId}/restore`, null, { viewerIp });
        },
        commentsPage(kind, id, query = {}) {
            const qs = new URLSearchParams();
            if (query.sort === 'old') qs.set('sort', 'old');
            if (query.offset != null) qs.set('offset', String(query.offset));
            if (query.limit != null) qs.set('limit', String(query.limit));
            return getJson(`/api/comments/${kind}/${id}${qs.size ? `?${qs}` : ''}`);
        },
        commentsPageAs(token, kind, id, query = {}) {
            const qs = new URLSearchParams();
            if (query.sort === 'old') qs.set('sort', 'old');
            if (query.offset != null) qs.set('offset', String(query.offset));
            if (query.limit != null) qs.set('limit', String(query.limit));
            return asPerson(token, 'GET', `/api/comments/${kind}/${id}${qs.size ? `?${qs}` : ''}`);
        },
        async postCommentAs(token, kind, id, body) {
            const out = await asPerson(token, 'POST', `/api/comments/${kind}/${id}`, body);
            invalidate((key) => key.includes(`/api/comments/${kind}/${id}`));
            return out;
        },
        uploadCommentAttachmentAs(token, kind, id, buffer, name, mime) {
            const form = new FormData();
            form.set('file', new Blob([buffer], { type: mime || 'application/octet-stream' }), name || 'file');
            return asPerson(token, 'POST', `/api/comments/${kind}/${id}/attachments`, form);
        },
        isId,
        isUsername: (u) => USERNAME_RE.test(String(u || '')),
    };
}

module.exports = { createLiveClient, LiveUnavailableError, LiveRefusedError, isId, USERNAME_RE };
