'use strict';

/**
 * OpenVibe.Media: where the bytes live. MediaHub calls Media's object API v2 **server-side only**, with its own
 * Network service token (audience `openvibe.media`), and never hands that token, an upload token or a signed URL
 * to a browser.
 *
 *   init({ size, contentType, name, ownerSubject, multipart, visibility, ownerless })  POST  /api/v2/media-hub/objects
 *   putContent(objectId, buffer)                                PUT   …/objects/:id/content
 *   complete(objectId)                                          POST  …/objects/:id/complete
 *   multipartStatus(objectId, uploadId)                         GET   …/objects/:id/multipart/:uploadId
 *   putPart(objectId, uploadId, n, buffer)                      PUT   …/objects/:id/multipart/:uploadId/parts/:n
 *   completeMultipart(objectId, uploadId)                       POST  …/objects/:id/multipart/:uploadId/complete
 *   abortMultipart(objectId, uploadId)                          DELETE …/objects/:id/multipart/:uploadId
 *   get(objectId)                                               GET   …/objects/:id
 *   downloadUrl(objectId)                                       GET   …/objects/:id/download
 *   bytes(objectId, { range })                                  GET   <signed URL on the Media host>
 *   remove(objectId)                                            DELETE …/objects/:id   (a soft delete in Media)
 *   timeline(objectId, { authorization | anonymous })           GET   /v1/timelines/:objectId (verified snapshot; item 165)
 *
 * OpenVibe.Video uploads use Media's VOD API in the same tenant (/api/v1/media-hub/vods, the media.object.upload grant),
 * which gives an uploaded video what Live's recordings get: probe, thumbnail, seekable file and the HLS timeline.
 *
 *   vodCreate({ title, visibility, ownerSubject })              POST  /api/v1/media-hub/vods
 *   vodChunk(vodId, buffer, contentType)                        POST  …/vods/:id/chunks   (appended in order)
 *   vodComplete(vodId)                                          POST  …/vods/:id/complete (probe, thumbnail; minutes for a big file)
 *   vodGet(vodId) / vodUpdate(vodId, { title, visibility }) / vodDelete(vodId)
 *   vodThumbnail(vodId, jpegBytes)                             POST …/thumbnails/vod/:id (custom cover)
 *
 * Two details worth knowing. Media answers a private object's download with a signed URL on its *public* origin;
 * this client rewrites that URL onto the configured Media host before fetching it, so the bytes are read from the
 * one address MEDIAHUB_MEDIA_URL names and never from a URL a caller supplied. And a Media call never throws for
 * a refusal: it answers { ok: false, status, code, detail } so the caller can show the problem as it came.
 */
const { ids, validate: validateContract } = require('openvibe-contracts');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { headerSafeName } = require('../drive/rules');

/** A user subject as Media wants it in X-OV-Subject: the bare usr_…, or null when it cannot be one. */
function subjectHeader(requester) {
    const parsed = ids.parseSubject(String(requester || ''));
    if (parsed && parsed.type === 'user') return parsed.id;
    const bare = String(requester || '').replace(/^user:/, '');
    return ids.isSubjectId('user', bare) ? bare : null;
}


const TL_OBJECT_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const TL_MARKER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TL_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const TL_MARKER_KINDS = new Set(['highlight', 'chapter', 'restart']);
const TL_CHAPTER_BADGES = new Set(['device', 'scene', 'app', 'topic', 'speaker', 'raid', 'brb', 'restart', 'network', 'away']);
const TL_RANGE_SOURCES = new Set(['ram', 'disk', 'archive']);
const TL_MAX_RANGES = 256;
const TL_MAX_GAPS = 256;
const TL_MAX_MARKERS = 512;
const TL_MAX_TIMELINE_ITEMS = 4096;
const TL_MAX = Number.MAX_SAFE_INTEGER;
const tlRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const tlOffset = (value) => Number.isSafeInteger(value) && value >= 0 && value <= TL_MAX;
const tlRevision = (value) => Number.isSafeInteger(value) && value >= 1 && value <= TL_MAX;
const tlIso = (value) => typeof value === 'string' && TL_ISO.test(value);
function tlExact(value, required, optional = []) {
    if (!tlRecord(value)) return false;
    const allowed = new Set([...required, ...optional]);
    return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.has(key));
}
function tlWallPair(value) {
    const hasFrom = Object.hasOwn(value, 'from');
    const hasTo = Object.hasOwn(value, 'to');
    if (hasFrom !== hasTo) return false;
    return !hasFrom || (tlIso(value.from) && tlIso(value.to));
}
function tlValidRange(r) {
    return tlExact(r, ['from_ms', 'to_ms', 'sources'], ['from', 'to'])
        && tlOffset(r.from_ms) && tlOffset(r.to_ms) && r.from_ms < r.to_ms && tlWallPair(r)
        && Array.isArray(r.sources) && r.sources.length >= 1 && r.sources.length <= TL_RANGE_SOURCES.size
        && new Set(r.sources).size === r.sources.length && r.sources.every((x) => TL_RANGE_SOURCES.has(x));
}
function tlValidGap(g) {
    return tlExact(g, ['from_ms', 'to_ms', 'reason'], ['from', 'to'])
        && tlOffset(g.from_ms) && tlOffset(g.to_ms) && g.from_ms < g.to_ms && tlWallPair(g)
        && (g.reason === 'restart' || g.reason === 'unavailable');
}
function tlValidMarker(m) {
    return tlExact(m, ['id', 'at_ms', 'kind'], ['at']) && typeof m.id === 'string' && TL_MARKER_ID.test(m.id)
        && tlOffset(m.at_ms) && TL_MARKER_KINDS.has(m.kind) && (!Object.hasOwn(m, 'at') || tlIso(m.at));
}
function tlFrameAssetUrl(value, object) {
    return typeof value === 'string' && value.startsWith(`/v1/frames/${object}/assets/`)
        && /^\/v1\/frames\/med_[0-9A-HJKMNP-TV-Z]{26}\/assets\/[A-Za-z0-9_-]{1,128}\.(?:jpg|jpeg|webp|avif)$/.test(value);
}
function tlValidFrames(frames, object) {
    if (!tlRecord(frames) || !['ready', 'pending', 'unavailable'].includes(frames.status)) return false;
    if (frames.status !== 'ready') return tlExact(frames, ['status']);
    if (!tlExact(frames, ['status', 'max_distance_ms', 'sheets', 'recent', 'frame_url_template'])
        || !Number.isSafeInteger(frames.max_distance_ms) || frames.max_distance_ms < 1 || frames.max_distance_ms > 30000
        || !Array.isArray(frames.sheets) || frames.sheets.length > 64
        || !Array.isArray(frames.recent) || frames.recent.length > 64
        || frames.sheets.length + frames.recent.length < 1
        || frames.frame_url_template !== `/v1/frames/${object}/image?at_ms={at_ms}`) return false;
    for (const sheet of frames.sheets) {
        if (!tlExact(sheet, ['url', 'from_ms', 'to_ms', 'cols', 'rows', 'tile_w', 'tile_h', 'tiles'])
            || !tlFrameAssetUrl(sheet.url, object)
            || !tlOffset(sheet.from_ms) || !tlOffset(sheet.to_ms) || sheet.from_ms >= sheet.to_ms
            || !Number.isSafeInteger(sheet.cols) || sheet.cols < 1 || sheet.cols > 16
            || !Number.isSafeInteger(sheet.rows) || sheet.rows < 1 || sheet.rows > 16
            || !Number.isSafeInteger(sheet.tile_w) || sheet.tile_w < 1 || sheet.tile_w > 160
            || !Number.isSafeInteger(sheet.tile_h) || sheet.tile_h < 1 || sheet.tile_h > 160
            || !Array.isArray(sheet.tiles) || sheet.tiles.length < 1 || sheet.tiles.length > 256) return false;
        const seen = new Set(); let prev = -1;
        for (const tile of sheet.tiles) {
            if (!tlExact(tile, ['index', 'at_ms']) || !Number.isSafeInteger(tile.index) || tile.index < 0 || tile.index >= sheet.cols * sheet.rows
                || seen.has(tile.index) || !tlOffset(tile.at_ms) || tile.at_ms < sheet.from_ms || tile.at_ms >= sheet.to_ms
                || tile.at_ms < prev) return false;
            seen.add(tile.index); prev = tile.at_ms;
        }
    }
    let prevRecent = -1;
    for (const recent of frames.recent) {
        if (!tlExact(recent, ['at_ms', 'url']) || !tlOffset(recent.at_ms) || recent.at_ms <= prevRecent || !tlFrameAssetUrl(recent.url, object)) return false;
        prevRecent = recent.at_ms;
    }
    return true;
}
function tlValidChapterItem(it) {
    return tlExact(it, ['id', 'from_ms', 'to_ms', 'title', 'badges', 'event_ids', 'playback'])
        && typeof it.id === 'string' && TL_MARKER_ID.test(it.id)
        && tlOffset(it.from_ms) && tlOffset(it.to_ms) && it.from_ms < it.to_ms
        && typeof it.title === 'string' && it.title.length >= 1 && it.title.length <= 160
        && Array.isArray(it.badges) && it.badges.length <= 8 && new Set(it.badges).size === it.badges.length
        && it.badges.every((b) => TL_CHAPTER_BADGES.has(b))
        && Array.isArray(it.event_ids) && it.event_ids.length <= 64
        && it.event_ids.every((id) => typeof id === 'string' && /^evt_[0-9A-HJKMNP-TV-Z]{26}$/.test(id))
        && (it.playback === null || (tlExact(it.playback, ['from_ms', 'to_ms']) && tlOffset(it.playback.from_ms)
            && tlOffset(it.playback.to_ms) && it.playback.from_ms < it.playback.to_ms));
}
function tlValidChapters(chapters) {
    if (!tlRecord(chapters)) return false;
    if (chapters.status === 'pending' || chapters.status === 'unavailable') return tlExact(chapters, ['status']);
    return chapters.status === 'ready' && tlExact(chapters, ['status', 'revision', 'items'])
        && tlRevision(chapters.revision) && Array.isArray(chapters.items) && chapters.items.length <= 256
        && chapters.items.every(tlValidChapterItem);
}
function tlTimelineItemCount(data) {
    let items = data.ranges.length + data.gaps.length + data.markers.length;
    if (Object.hasOwn(data, 'chapters') && data.chapters.status === 'ready') {
        for (const item of data.chapters.items) items += 1 + item.badges.length + item.event_ids.length;
    }
    if (Object.hasOwn(data, 'frames') && data.frames.status === 'ready') {
        items += data.frames.sheets.length + data.frames.recent.length;
        for (const sheet of data.frames.sheets) items += sheet.tiles.length;
    }
    return items;
}
function validTimelineSnapshot(data, object) {
    if (!tlExact(data, ['object_id', 'started_at', 'snapshot_at', 'revision', 'live_edge_at', 'ranges', 'gaps', 'markers', 'hls', 'thumbnails', 'live_edge_ms'], ['frames', 'chapters'])) return false;
    if (data.object_id !== object || !tlRevision(data.revision)) return false;
    if (!(data.started_at === null || tlIso(data.started_at)) || !tlIso(data.snapshot_at)) return false;
    if (!(data.live_edge_at === null || tlIso(data.live_edge_at))) return false;
    if (!(data.live_edge_ms === null || tlOffset(data.live_edge_ms))) return false;
    if (!Array.isArray(data.ranges) || data.ranges.length > TL_MAX_RANGES || !data.ranges.every(tlValidRange)) return false;
    if (!Array.isArray(data.gaps) || data.gaps.length > TL_MAX_GAPS || !data.gaps.every(tlValidGap)) return false;
    if (!Array.isArray(data.markers) || data.markers.length > TL_MAX_MARKERS || !data.markers.every(tlValidMarker)) return false;
    if (!(data.hls === null || (tlExact(data.hls, ['url']) && typeof data.hls.url === 'string' && /^https:\/\/\S+$/.test(data.hls.url)))) return false;
    if (!(data.thumbnails === null || (tlExact(data.thumbnails, ['vtt_url', 'interval_seconds'])
        && typeof data.thumbnails.vtt_url === 'string' && /^https:\/\/\S+$/.test(data.thumbnails.vtt_url)
        && typeof data.thumbnails.interval_seconds === 'number' && Number.isFinite(data.thumbnails.interval_seconds)
        && data.thumbnails.interval_seconds >= 5 && data.thumbnails.interval_seconds <= 10))) return false;
    if (Object.hasOwn(data, 'frames') && !tlValidFrames(data.frames, object)) return false;
    if (Object.hasOwn(data, 'chapters') && !tlValidChapters(data.chapters)) return false;
    if (tlTimelineItemCount(data) > TL_MAX_TIMELINE_ITEMS) return false;
    return true;
}

function createMediaClient({ config, fetchImpl = globalThis.fetch, log = console, now = () => Date.now() }) {
    const media = config.media;
    const base = () => `${media.url}/api/v2/${encodeURIComponent(media.app)}/objects`;
    const enabled = Boolean(config.oauth.clientSecret);
    let tokens;
    const SIGNED_TTL_S = 3600; // Media's longest signed URL
    const URLS_KEPT_MAX = 20000;
    const urlsKept = new Map(); // object id -> { url, expires_at, until }
    const urlsAsked = new Map(); // object id -> the call in flight

    function tokenClient() {
        if (!tokens) tokens = createServiceTokenClient({
            tokenUrl: `${config.networkInternalUrl}/oauth/token`,
            clientId: config.oauth.clientId,
            clientSecret: config.oauth.clientSecret,
            audience: 'openvibe.media',
            fetch: fetchImpl,
        });
        return tokens;
    }

    /** One JSON call. Never throws for a Media refusal; throws only when Media cannot be reached at all. */
    async function call(path, { method = 'GET', body, json, headers = {}, raw = false, root = null, timeoutMs = null, redirect = null, serviceAuth = true } = {}) {
        const hasAuthorization = Boolean(headers && headers.Authorization);
        if (serviceAuth && !enabled && !hasAuthorization) return { ok: false, status: 503, code: 'media.not_configured', detail: 'OV_OAUTH_CLIENT_SECRET is not set' };
        let token = null;
        if (serviceAuth && !hasAuthorization) {
            try {
                token = await tokenClient().getToken();
            } catch {
                log.warn('[MediaHub] Media service token unavailable');
                return { ok: false, status: 502, code: 'media.unreachable', detail: 'OpenVibe.Network could not issue a Media token' };
            }
        }
        // A caller-supplied Authorization (a viewer's token) rides as-is; a call with serviceAuth: false never borrows it.
        const h = { Accept: 'application/json', ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
        let payload = body;
        if (json !== undefined) { payload = JSON.stringify(json); h['Content-Type'] = 'application/json'; }
        let res;
        try {
            res = await fetchImpl(`${root || base()}${path}`, { method, headers: h, body: payload, signal: AbortSignal.timeout(timeoutMs || media.timeoutMs), ...(redirect ? { redirect } : {}) });
        } catch (err) {
            log.warn('[MediaHub] Media did not answer:', (err && err.name) || '', (err && err.message) || '');
            return { ok: false, status: 502, code: 'media.unreachable', detail: 'OpenVibe.Media did not answer' };
        }
        if (raw) return { ok: res.ok, status: res.status, res };
        const data = await res.json().catch(() => null);
        if (!res.ok) {
            const p = (data && (data.problem || data)) || {};
            const wait = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
            const waitBody = Number(p.retry_after_seconds != null ? p.retry_after_seconds : p.retryAfter);
            const retryAfter = Number.isFinite(wait) && wait > 0 ? Math.min(60, Math.ceil(wait))
                : Number.isFinite(waitBody) && waitBody > 0 ? Math.min(60, Math.ceil(waitBody)) : null;
            return { ok: false, status: res.status, code: p.code || `media.http_${res.status}`, detail: p.detail || 'OpenVibe.Media refused the request',
                ...(retryAfter ? { retryAfter } : {}) };
        }
        const type = res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-type') || '') : '';
        return { ok: true, status: res.status, data, contentType: type.split(';')[0].trim().toLowerCase() };
    }

    async function askDownload(objectId) {
        const r = await call(`/${encodeURIComponent(objectId)}/download?format=json&ttl=${SIGNED_TTL_S}`);
        if (!r.ok) return r;
        const url = r.data && r.data.url;
        if (!url) return { ok: false, status: 502, code: 'media.no_url', detail: 'OpenVibe.Media gave no download URL' };
        let rewritten;
        try {
            const u = new URL(url);
            rewritten = `${media.url}/o/${encodeURIComponent(objectId)}${u.search}`;
        } catch {
            return { ok: false, status: 502, code: 'media.no_url', detail: 'OpenVibe.Media gave an unusable download URL' };
        }
        return { ok: true, status: 200, url: rewritten, expires_at: (r.data && r.data.expires_at) || null };
    }

    function keepUrl(key, out) {
        const exp = out.expires_at ? Date.parse(out.expires_at) : NaN;
        const until = Number.isFinite(exp) ? exp - 60_000 : now() + 10 * 60_000;
        if (until <= now()) return;
        if (urlsKept.size >= URLS_KEPT_MAX) urlsKept.delete(urlsKept.keys().next().value);
        urlsKept.set(key, { url: out.url, expires_at: out.expires_at || null, until });
    }

    function invalidateUrl(objectId) {
        const key = String(objectId);
        urlsKept.delete(key);
        urlsAsked.delete(key);
    }

    const vods = () => `${media.url}/api/v1/${encodeURIComponent(media.app)}/vods`;
    const watch = () => `${media.url}/api/v1/${encodeURIComponent(media.app)}/watch`;
    const thumbnails = () => `${media.url}/api/v1/${encodeURIComponent(media.app)}/thumbnails`;
    const VOD_EXT = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/x-matroska': 'mkv' };

    return {
        enabled,

        /**
         * A VOD row for an upload. Media's user_id is an app-local number (Live's users), so the uploader's usr_… subject
         * goes in the VOD's meta instead; MediaHub's own row is what says whose it is.
         */
        vodCreate: ({ title, visibility = 'public', ownerSubject }) => call('', {
            root: vods(), method: 'POST',
            json: { title: String(title || 'Video').slice(0, 300), visibility: ['public', 'unlisted', 'private'].includes(visibility) ? visibility : 'private', meta: { source: 'openvibe.video upload', owner_subject: subjectHeader(ownerSubject) } },
        }),
        /** One part of the file, appended to the VOD's file in the order sent (segment 1: one continuous file). */
        vodChunk(vodId, buffer, contentType) {
            const form = new FormData();
            form.append('segmentId', '1');
            form.append('chunk', new Blob([buffer], { type: contentType }), `part.${VOD_EXT[contentType] || 'mp4'}`);
            return call(`/${Number(vodId)}/chunks`, { root: vods(), method: 'POST', body: form, timeoutMs: 120_000 });
        },
        /** Close the file: Media remuxes, probes, makes the thumbnail and announces it. A big file takes minutes. */
        vodComplete: (vodId) => call(`/${Number(vodId)}/complete`, { root: vods(), method: 'POST', json: {}, timeoutMs: 30 * 60_000 }),
        vodGet: (vodId) => call(`/${Number(vodId)}`, { root: vods() }),
        /**
         * A person's own real numbers for one item: Media's /api/v1/views/counts?…&real=1 with their own Network token
         * as the Bearer (never MediaHub's service token). Null when Media refuses, is down or has no real numbers.
         */
        async viewerRealCounts(kind, id, token) {
            if (!token || !['vod', 'clip'].includes(kind) || !/^\d{1,15}$/.test(String(id || ''))) return null;
            const u = new URL(`${media.url}/api/v1/views/counts`);
            u.searchParams.set('service', 'media'); u.searchParams.set('kind', kind); u.searchParams.set('id', String(id)); u.searchParams.set('real', '1');
            try {
                const res = await fetchImpl(u.href, { headers: { Accept: 'application/json', Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2500) });
                if (!res || !res.ok) return null;
                const data = await res.json().catch(() => null);
                const real = data && data.counts && data.counts.real;
                return real && typeof real === 'object' ? real : null;
            } catch { return null; }
        },
        /**
         * Which VOD or clip a watch id names ({ kind: 'vod' | 'clip', id }), the id openvibe.video addresses a page
         * by. One id space across Media's VODs and clips; a 404 means no row holds it. The caller then reads the item
         * through its own scoped read, exactly as it did by the numeric id.
         */
        watchResolve: (watchId) => call(`/${encodeURIComponent(String(watchId || ''))}`, { root: watch() }),
        /** A signed URL to read the VOD's file for `ttlS` seconds (private ones too): what OpenVibe.AI reads it through. */
        vodSignedUrl: (vodId, ttlS = 3600) => call(`/${Number(vodId)}/signed-url?ttl=${Number(ttlS)}`, { root: vods() }),
        /** The captions track Media serves for a VOD in one language, as WebVTT text (M35 proxy read).
         *  With a viewer token it rides as the viewer (Media authorizes the audience itself). */
        async vodCaptionsText(vodId, lang, token = null) {
            const headers = { Accept: 'text/vtt' };
            if (token) headers.Authorization = `Bearer ${token}`;
            const r = await call(`/v/${encodeURIComponent(vodId)}/captions.vtt?lang=${encodeURIComponent(lang)}`, { root: media.url, raw: true, headers }).catch(() => null);
            if (!r || !r.ok || !r.res) return null;
            return await r.res.text().catch(() => null);
        },
        /** The captions track Media serves for a clip in one language, as WebVTT text (M37). */
        async clipCaptionsText(clipId, lang, token = null) {
            const headers = { Accept: 'text/vtt' };
            if (token) headers.Authorization = `Bearer ${token}`;
            const r = await call(`/c/${encodeURIComponent(clipId)}/captions.vtt?lang=${encodeURIComponent(lang)}`, { root: media.url, raw: true, headers }).catch(() => null);
            if (!r || !r.ok || !r.res) return null;
            return await r.res.text().catch(() => null);
        },
        /** The track WITH its revision proof (00:49): { text, revision } -- revision is ONLY
         *  the explicit x-ov-caption-rev response header (the source revision the track was
         *  generated against); a generic ETag is not a source revision and never counts.
         *  Callers gating delivery on revision must refuse when it is missing or stale. */
        async clipCaptionsTrack(clipId, lang, token = null) {
            const headers = { Accept: 'text/vtt' };
            if (token) headers.Authorization = `Bearer ${token}`;
            const r = await call(`/c/${encodeURIComponent(clipId)}/captions.vtt?lang=${encodeURIComponent(lang)}`, { root: media.url, raw: true, headers }).catch(() => null);
            if (!r || !r.ok || !r.res) return null;
            const text = await r.res.text().catch(() => null);
            if (!text) return null;
            const hdrs = r.res.headers;
            const get = (n) => (hdrs && typeof hdrs.get === 'function' ? String(hdrs.get(n) || '') : '');
            const revision = get('x-ov-caption-rev') || null;
            return { text, revision: revision || null };
        },
        vodUpdate: (vodId, patch) => call(`/${Number(vodId)}`, { root: vods(), method: 'PUT', json: patch }),
        vodDelete: (vodId) => call(`/${Number(vodId)}`, { root: vods(), method: 'DELETE' }),
        /** A custom JPEG cover for a VOD, through Media's own thumbnail route (the app credential, owner checked here). */
        vodThumbnail(vodId, jpeg) {
            const form = new FormData();
            form.append('thumbnail', new Blob([jpeg], { type: 'image/jpeg' }), 'cover.jpg');
            return call(`/vod/${Number(vodId)}`, { root: thumbnails(), method: 'POST', body: form, timeoutMs: 60_000 });
        },

        /** Start an object. Media gives it back `uploading` until its bytes arrive and it is completed. */
        async init({ size, contentType, name, ownerSubject, multipart = false, partSize = null, visibility = 'private', ownerless = false, metadata = null }) {
            // A drive file always belongs to a person. A picture uploaded signed out (Pics, `ownerless`) is the
            // service's own object, with no subject on it.
            const subject = subjectHeader(ownerSubject);
            if (!subject && !ownerless) return { ok: false, status: 400, code: 'file.bad_owner', detail: 'a file belongs to a person with a canonical subject' };
            return await call('', {
                method: 'POST',
                headers: subject ? { 'X-OV-Subject': subject } : {},
                json: {
                    kind: 'file', visibility: ['private', 'unlisted', 'public'].includes(visibility) ? visibility : 'private', size_bytes: size,
                    // Media only needs a label: the real name (any script) is MediaHub's, and Media's own download
                    // header takes a filename as is, so it gets the printable-ASCII rendering.
                    mime_type: contentType || null, filename: headerSafeName(name), multipart: multipart === true,
                    ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
                    ...(multipart && partSize ? { part_size: partSize } : {}),
                },
            });
        },

        /** The bytes of a single-part upload (exactly `size` bytes). */
        async putContent(objectId, buffer) {
            return await call(`/${encodeURIComponent(objectId)}/content`, {
                method: 'PUT', body: buffer,
                headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buffer.length) },
            });
        },

        complete: (objectId) => call(`/${encodeURIComponent(objectId)}/complete`, { method: 'POST', json: {} }),

        /** A fresh multipart session for an object created without one (or whose session expired). */
        multipartStart: (objectId, { size, partSize }) => call(`/${encodeURIComponent(objectId)}/multipart`, { method: 'POST', json: { size_bytes: size, part_size: partSize } }),

        multipartStatus: (objectId, uploadId) => call(`/${encodeURIComponent(objectId)}/multipart/${encodeURIComponent(uploadId)}`),

        putPart: (objectId, uploadId, n, buffer) => call(`/${encodeURIComponent(objectId)}/multipart/${encodeURIComponent(uploadId)}/parts/${Number(n)}`, {
            method: 'PUT', body: buffer,
            headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buffer.length) },
        }),

        completeMultipart: (objectId, uploadId) => call(`/${encodeURIComponent(objectId)}/multipart/${encodeURIComponent(uploadId)}/complete`, { method: 'POST', json: {} }),

        abortMultipart: (objectId, uploadId) => call(`/${encodeURIComponent(objectId)}/multipart/${encodeURIComponent(uploadId)}`, { method: 'DELETE' }),

        // A fresh ownership read goes straight to the configured authenticated tenant route, not a cached object or redirect.
        get: (objectId, { fresh = false } = {}) => call(`/${encodeURIComponent(objectId)}`, fresh
            ? { headers: { 'Cache-Control': 'no-cache, no-store' }, timeoutMs: 1500, redirect: 'error' } : undefined),

        /**
         * Turn a stored picture a quarter (or half) clockwise, as the person who owns it. `operationId`
         * (Idempotency-Key) and `ifMatch` (the picture content_hash this click was made on) let Media
         * tell a retry of the same click from a new click: Pics sends both from its saved row.
         */
        rotate: (objectId, { subject, degrees = 90, operationId = null, ifMatch = null } = {}) => {
            const headers = {};
            if (subjectHeader(subject)) headers['X-OV-Subject'] = subjectHeader(subject);
            if (operationId != null) headers['Idempotency-Key'] = String(operationId);
            if (ifMatch != null) headers['If-Match'] = String(ifMatch);
            return call(`/${encodeURIComponent(objectId)}/rotate`, {
                method: 'POST',
                headers,
                json: { degrees },
            });
        },

        remove: (objectId) => { invalidateUrl(objectId); return call(`/${encodeURIComponent(objectId)}`, { method: 'DELETE' }); },

        /**
         * One canonical Media object's verified timeline snapshot (GET /v1/timelines/:objectId):
         * ranges, gaps, markers, live edge, optional HLS and thumbnails. Callers choose exactly one mode:
         * a supported Network person token in `authorization` (as `Bearer …`), or explicit anonymous
         * public mode (`{ anonymous: true }` / `{ public: true }`) which sends no Authorization at all.
         * MediaHub's own service token is never used here: it lacks media.timeline.read and cannot
         * authorize private reads without a forwarded owner anyway. A Connect delegated token is not
         * supported by Media's timeline route (it does not enable delegation). Blank or malformed viewer
         * auth is rejected locally instead of falling back to service credentials. The snapshot must be
         * a 200 JSON response for this exact canonical object id that passes media.timeline@1 (including
         * nested ranges and timing); anything else answers media.bad_timeline. Redirects are refused.
         */
        async timeline(objectId, options = {}) {
            if (typeof objectId !== 'string' || !/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(objectId)) {
                return { ok: false, status: 400, code: 'media.invalid_object', detail: 'a canonical Media object id (med_…) is required' };
            }
            if (!options || typeof options !== 'object' || Array.isArray(options)) {
                return { ok: false, status: 400, code: 'media.invalid_auth', detail: 'timeline expects a person token or { anonymous: true }' };
            }
            const { authorization = null, anonymous, public: publicMode, mode } = options;
            if ((anonymous !== undefined && typeof anonymous !== 'boolean')
                || (publicMode !== undefined && typeof publicMode !== 'boolean')
                || (mode !== undefined && mode !== 'public' && mode !== 'anonymous')) {
                return { ok: false, status: 400, code: 'media.invalid_auth', detail: 'timeline mode must be { anonymous: true }, { public: true } or a person token' };
            }
            const wantsAnonymous = anonymous === true || publicMode === true || mode === 'public' || mode === 'anonymous';
            const hasAuthorization = authorization !== null && authorization !== undefined;
            let bearer = null;
            if (hasAuthorization) {
                if (typeof authorization !== 'string') {
                    return { ok: false, status: 400, code: 'media.invalid_auth', detail: 'timeline authorization must be a Bearer person token' };
                }
                if (!/^Bearer [A-Za-z0-9._~+/\-]+={0,2}$/i.test(authorization)) {
                    return { ok: false, status: 400, code: 'media.invalid_auth', detail: 'timeline authorization must be a non-blank Bearer person token' };
                }
                bearer = authorization;
            }
            if (hasAuthorization && wantsAnonymous) {
                return { ok: false, status: 400, code: 'media.invalid_auth', detail: 'timeline takes a person token or anonymous public mode, not both' };
            }
            if (!hasAuthorization && !wantsAnonymous) {
                return { ok: false, status: 400, code: 'media.auth_required', detail: 'timeline requires a person token (Bearer …) or explicit { anonymous: true } public mode' };
            }
            const id = objectId;
            const root = String(media.url || '').replace(/\/+$/, '');
            if (!root) return { ok: false, status: 503, code: 'media.not_configured', detail: 'MEDIAHUB_MEDIA_URL is not set' };
            const out = await call(`/v1/timelines/${encodeURIComponent(id)}`, {
                root, headers: bearer ? { Authorization: bearer } : {}, serviceAuth: false, redirect: 'error',
            });
            if (!out.ok) return out;
            const bad = { ok: false, status: 502, code: 'media.bad_timeline', detail: 'OpenVibe.Media gave an invalid timeline snapshot' };
            if (out.status !== 200) return bad;
            const d = out.data;
            if (!d || typeof d !== 'object' || Array.isArray(d) || d.object_id !== id) return bad;
            if (!validateContract('media.timeline@1', d).valid) return bad;
            if (out.contentType !== 'application/json' || !validTimelineSnapshot(d, id)) return bad;
            return out;
        },

        /**
         * Media's short-lived signed URL for an object's bytes, rewritten onto the configured Media host.
         * The signature covers the object id and the expiry, not the host, so the bytes are read from
         * MEDIAHUB_MEDIA_URL — the only host this service fetches bytes from.
         *
         * A signed URL is kept until a minute before its expires_at (12-16: asking for a new one on every
         * picture request spent Media's 120-reads-a-minute allowance and got 429), and concurrent lookups
         * for the same object share one call.
         */
        async downloadUrl(objectId) {
            const key = String(objectId);
            const kept = urlsKept.get(key);
            if (kept && kept.until > now()) return { ok: true, status: 200, url: kept.url, expires_at: kept.expires_at };
            if (kept) urlsKept.delete(key);
            let asking = urlsAsked.get(key);
            if (!asking) {
                asking = askDownload(key)
                    .then((out) => { if (out.ok) keepUrl(key, out); return out; })
                    .finally(() => urlsAsked.delete(key));
                urlsAsked.set(key, asking);
            }
            return await asking;
        },

        /**
         * The object's bytes, streamed. `range` (a Range header value) is passed through, so a browser can
         * resume a download; the caller answers 206 from the upstream status and Content-Range. `variant`
         * ({ w, fmt }) asks Media for a resized image instead (its signed variants of a private object).
         */
        async bytes(objectId, { range = null, variant = null } = {}) {
            const signed = await this.downloadUrl(objectId);
            if (!signed.ok) return signed;
            const url = variant ? `${signed.url}&w=${encodeURIComponent(variant.w)}&fmt=${encodeURIComponent(variant.fmt || 'webp')}` : signed.url;
            try {
                const res = await fetchImpl(url, {
                    headers: { ...(range ? { Range: String(range) } : {}) },
                    redirect: 'follow',   // Media may hand the read to its own storage provider; that is Media's choice
                    signal: AbortSignal.timeout(media.timeoutMs),
                });
                if (res.status === 429 || res.status >= 500) {
                    const wait = Number(res.headers.get('retry-after'));
                    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
                    return { ok: false, status: res.status, code: res.status === 429 ? 'media.busy' : 'media.unavailable',
                        detail: 'OpenVibe.Media is busy', ...(Number.isFinite(wait) && wait > 0 ? { retryAfter: Math.min(60, Math.ceil(wait)) } : {}) };
                }
                if (!(res.ok || res.status === 206)) {
                    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
                    return { ok: false, status: res.status, code: `media.http_${res.status}`, detail: 'OpenVibe.Media could not serve the bytes' };
                }
                return { ok: true, status: res.status, res };
            } catch (err) {
                log.warn('[MediaHub] Media bytes fetch failed:', (err && err.message) || '');
                return { ok: false, status: 502, code: 'media.unreachable', detail: 'OpenVibe.Media did not answer' };
            }
        },
    };
}

module.exports = { createMediaClient, subjectHeader };
