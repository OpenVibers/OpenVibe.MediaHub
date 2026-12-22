'use strict';

/**
 * One chapter resolver for a recording, shared by the watch page, /v/:id/chapters.vtt and the chapter downloads so
 * all three always list the same chapters. Sources that already exist: AI moments (or an agent recording's started
 * steps) from Live, the stream's Rundown topic chapters, and Task AA's broadcast timeline events from Chat. A
 * missing or failing source is skipped. No new chapter engine: picking boundaries and writing titles stays with the
 * AI desk and the future chapter engine.
 */

/** A UTC timestamp: chat uses 'YYYY-MM-DD HH:MM:SS'; Live's stream times may be ISO. Returns seconds or NaN. */
function utcSeconds(v) {
    if (v == null) return NaN;
    const s = String(v).trim();
    if (!s) return NaN;
    const iso = /[TtZz]/.test(s) ? s : `${s.replace(' ', 'T')}Z`;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t / 1000 : NaN;
}

function moments(list) {
    if (!Array.isArray(list)) return [];
    return list.map((m) => {
        if (!m || typeof m !== 'object') return null;
        const offset = Number(m.offset_seconds);
        return Number.isFinite(offset) ? { offset_seconds: offset, description: String(m.description == null ? '' : m.description) } : null;
    }).filter(Boolean).sort((a, b) => a.offset_seconds - b.offset_seconds);
}

const MAX_CHAPTERS = 12;
/** A moment's chapter title: what was seen (Live appends ' — heard: "…"', which the transcript already has). */
function chapterTitle(description) {
    const seen = String(description || '').split(/\s+[—–-]\s+heard:/)[0].trim().replace(/[.\s]+$/, '');
    if (seen.length <= 90) return seen;
    const cut = seen.slice(0, 90);
    return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 50))}…`;
}

/**
 * The AI moments as chapters: the first one, then one at least a twelfth of the stream later, at most twelve. A moment
 * with nothing seen to title it (only what was heard), or past the video's end (a stream's moments read for one part of
 * it, before Live kept parts), is no chapter: VOD 6026 listed "0:16" with no title and 41:16 in a 32-minute video.
 */
function chapters(mems, durationSeconds) {
    const length = Math.max(0, Number(durationSeconds) || 0);
    const gap = length / MAX_CHAPTERS;
    const out = [];
    for (const m of mems) {
        if (out.length >= MAX_CHAPTERS) break;
        if (length && m.offset_seconds >= length) break;
        const title = chapterTitle(m.description);
        if (!title) continue;
        if (out.length && m.offset_seconds - out[out.length - 1].offset_seconds < gap) continue;
        out.push({ offset_seconds: m.offset_seconds, description: title });
    }
    return out;
}

/** The short title of a Task AA broadcast event (Chat's GET /api/chat/:streamId/events). */
const EVENT_DEVICES = { desktop: 'desktop', phone: 'phone', tablet: 'tablet' };
const EVENT_ORIENTATIONS = { portrait: 'portrait', landscape: 'landscape' };
const EVENT_SOURCES = { camera: 'Camera', screen: 'screen share', audio: 'Audio', app: 'App' };
function streamEventTitle(ev) {
    if (!ev || typeof ev !== 'object') return null;
    const pick = (map, v) => (typeof v === 'string' && map[v]) || null;
    if (ev.kind === 'device') {
        const to = pick(EVENT_DEVICES, ev.device);
        if (!to) return null;
        const from = pick(EVENT_DEVICES, ev.from_device);
        const ori = pick(EVENT_ORIENTATIONS, ev.orientation);
        return `${from ? `Switched ${from} → ${to}` : `Switched to ${to}`}${ori ? ` · ${ori}` : ''}`;
    }
    if (ev.kind === 'orientation') {
        const ori = pick(EVENT_ORIENTATIONS, ev.orientation);
        return ori ? `Turned ${ori}` : null;
    }
    if (ev.kind === 'source') {
        const from = pick(EVENT_SOURCES, ev.from_source);
        const to = pick(EVENT_SOURCES, ev.to_source);
        return from && to ? `${from} → ${to}` : null;
    }
    if (ev.kind === 'reconnect') {
        const gap = Number(ev.gap_s);
        return Number.isFinite(gap) && gap > 0 ? `Back after ${Math.round(gap)} s` : null;
    }
    return null;
}

/** A joined recording's parts (Live's recording.parts, the same whole-recording check the chat
 * replay maps through): each part's stream offset, its length and where it starts in the video,
 * the gaps between parts left out. Null for a single-part recording; a joined recording yields
 * only its verified parts (possibly none), so a second in an unverified part has no video moment
 * and never falls back to single-part math (re-check 16:23). */
// The one strict numeric validator (03:59): only a finite number or a nonblank numeric
// string counts -- false, [] and blank would otherwise coerce to a fake zero timing.
function strictNum(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
    if (typeof v === 'string') {
        const t = v.trim();
        if (!t) return NaN;
        const n = +t;
        return Number.isFinite(n) ? n : NaN;
    }
    return NaN;
}

function joinedPartsOf(vod) {
    const rec = vod && vod.recording;
    if (!rec || !rec.joined || String(rec.vod_id) !== String(vod.id)) return null;
    // Known joined (re-check 16:50): a missing or non-array parts list is zero verified parts,
    // never a single-part fallback. The one validator chapters and the chat replay both map through.
    const raw = Array.isArray(rec.parts) ? rec.parts : [];
    // The shared strict validator (20:53): blank reads as NaN, never 0; negative timings are not
    // verified parts. Chapters and the chat replay both map through this one harness.
    return raw
        .filter((p) => p && Number.isFinite(strictNum(p.stream_offset_sec)) && strictNum(p.stream_offset_sec) >= 0 && Number.isFinite(strictNum(p.start_sec)) && strictNum(p.start_sec) >= 0 && Number.isFinite(strictNum(p.duration_sec)) && strictNum(p.duration_sec) > 0)
        .map((p) => ({ streamOffset: strictNum(p.stream_offset_sec), startSec: strictNum(p.start_sec), duration: strictNum(p.duration_sec) }))
        .sort((a, b) => a.streamOffset - b.streamOffset);
}

/** A stream-time second as this recording's own time (part 2 of a stream starts later in its stream).
 * On a joined recording the second is placed through its part, so a boundary after a gap lands at
 * its video moment and one inside a gap has no moment (null). */
function streamToVodSeconds(vod, sec) {
    const n = strictNum(sec);
    if (!Number.isFinite(n)) return null;
    const parts = joinedPartsOf(vod);
    if (parts) {
        const hit = parts.find((p) => n >= p.streamOffset && n < p.streamOffset + p.duration);
        if (!hit) return null;
        // Keep the mapped offset INSIDE the verified part (04:07): rounding 301.8 in a
        // part ending at 302 must not land on the exclusive end itself.
        const endExcl = hit.startSec + hit.duration;
        // Fractional offset carried exactly (05:26): a marker inside a sub-second
        // part (10.4-10.6s) keeps its true place through merge and VTT -- display
        // rounds, placement never does. The float-equality edge still never lands
        // on the exclusive end itself.
        const v = hit.startSec + n - hit.streamOffset;
        return v >= endExcl ? endExcl - 0.001 : v;
    }
    const off = Number(vod && vod.stream_offset_sec);
    return Math.round(n - (Number.isFinite(off) && off > 0 ? off : 0));
}

/** A stream's Rundown chapters (topic changes from the desk) in this recording's time. */
function rundownChaptersOf(episode, vod) {
    const ep = episode && episode.episode && typeof episode.episode === 'object' ? episode.episode : episode;
    const list = ep && Array.isArray(ep.chapters) ? ep.chapters : [];
    return list.map((c) => {
        if (!c || typeof c !== 'object') return null;
        const window = Number(vod && vod.duration_seconds);
        const offset = streamToVodSeconds(vod, c.sec);
        const title = String(c.title == null ? '' : c.title).replace(/\s+/g, ' ').trim().slice(0, 120);
        if (offset == null || offset < 0 || !title) return null;
        if (Number.isFinite(window) && window > 0 && offset >= window) return null;
        return { offset_seconds: offset, description: title };
    }).filter(Boolean);
}

/** Task AA broadcast timeline events (Chat's /events) as chapter rows in this recording's time. */
function eventChaptersOf(events, vod) {
    if (!Array.isArray(events)) return [];
    const start = utcSeconds(vod && vod.stream_started_at);
    if (!Number.isFinite(start)) return [];
    const duration = Number(vod && vod.duration_seconds);
    const out = [];
    for (const ev of events) {
        const title = streamEventTitle(ev);
        if (!title) continue;
        const at = utcSeconds(ev.timestamp);
        if (!Number.isFinite(at)) continue;
        const offset = streamToVodSeconds(vod, at - start);
        if (offset == null || offset < 0) continue;
        if (Number.isFinite(duration) && duration > 0 && offset >= duration) continue;
        out.push({ offset_seconds: offset, description: title });
    }
    return out.sort((a, b) => a.offset_seconds - b.offset_seconds);
}

const CHAPTER_SOURCE_GAP = 10;
const MAX_MERGED_CHAPTERS = 24;
/** Where each chapter row came from ('own', 'ai', 'rundown', 'events'), kept beside the row rather than on it so the
 *  rows every caller exports (chapters.json, the VTT, JSON-LD) keep their two fields. */
const ROW_SOURCE = new WeakMap();
const CHAPTER_SOURCES = ['own', 'ai', 'rundown', 'events'];
function withSource(row, source) {
    if (source) ROW_SOURCE.set(row, source);
    return row;
}
function sourceOfRow(row) {
    return row && typeof row === 'object' ? ROW_SOURCE.get(row) || null : null;
}
/** How many of these exact rows came from each source: after the merge's dedupe and 24-row cap and a clip's window,
 *  so a label names only what is really in the list (a Rundown topic folded into an AI moment is not credited). */
function chapterSourceCounts(rows) {
    const counts = { own: 0, ai: 0, rundown: 0, events: 0 };
    for (const row of Array.isArray(rows) ? rows : []) {
        const source = sourceOfRow(row);
        if (source) counts[source] += 1;
    }
    return counts;
}
/**
 * Read chapters from the sources the stream already has: AI moments (or agent steps), the Rundown's topic chapters
 * and Task AA's broadcast events. A moment within ten seconds of a chapter already kept (AI first, then Rundown,
 * then events) is the same chapter; at most 24 are shown, spread across a long stream.
 */
function mergeChapters({ ai = [], rundown = [], events = [], durationSeconds = 0 } = {}) {
    const length = Math.max(0, Number(durationSeconds) || 0);
    const normalize = (list, priority) => (Array.isArray(list) ? list : []).map((c) => {
        if (!c || typeof c !== 'object') return null;
        const offset = Number(c.offset_seconds);
        const title = String(c.description == null ? '' : c.description).replace(/\s+/g, ' ').trim().slice(0, 120);
        if (!Number.isFinite(offset) || offset < 0 || !title) return null;
        if (length > 0 && offset >= length) return null;
        return { offset_seconds: offset, description: title, priority };
    }).filter(Boolean);
    const candidates = [...normalize(ai, 0), ...normalize(rundown, 1), ...normalize(events, 2)];
    const picked = [];
    for (const c of candidates) {
        if (picked.some((p) => Math.abs(p.offset_seconds - c.offset_seconds) < CHAPTER_SOURCE_GAP)) continue;
        picked.push(c);
    }
    picked.sort((a, b) => a.offset_seconds - b.offset_seconds || a.priority - b.priority);
    const capped = picked.length > MAX_MERGED_CHAPTERS
        ? Array.from({ length: MAX_MERGED_CHAPTERS }, (_, i) => picked[Math.round(i * (picked.length - 1) / (MAX_MERGED_CHAPTERS - 1))])
        : picked;
    return capped.map(({ offset_seconds, description, priority }) => withSource({ offset_seconds, description }, CHAPTER_SOURCES[priority + 1]));
}

function chapterSourceNote({ ai = 0, rundown = 0, events = 0, own = 0 } = {}) {
    if (own) return 'From your chapters';
    const parts = [];
    if (ai) parts.push('AI moments');
    if (rundown) parts.push('Rundown topics');
    if (events) parts.push('stream events');
    return parts.length ? `From ${parts.join(', ')}` : '';
}

/**
 * The chapter sources as they are now, for every place a viewer meets a recording's chapters: the watch and clip pages
 * (their list, the "From ..." note and the Download menu's chapters row), chapters.vtt and the chapter downloads. These
 * are separate requests, so with the ordinary cached reads one could serve a warm answer (an AI moment cached at 0:08)
 * while the next read a refreshed one (a Rundown topic at 0:15 that replaced it), and the menu would name a source the
 * track and the export no longer have. Every source here is read past this server's caches (Live's ?fresh=1 reads, a
 * fresh Chat read), so all of them resolve from the current sources. A reader a client lacks is left as it is.
 */
function currentChapterSources(live, chat) {
    const has = (name) => live && typeof live[name] === 'function';
    const liveNow = live ? { ...live,
        ...(has('vodMemoriesNow') ? { vodMemories: (vid) => live.vodMemoriesNow(vid) } : {}),
        ...(has('agentStepsNow') ? { agentSteps: (vid) => live.agentStepsNow(vid) } : {}),
        ...(has('rundownEpisodeNow') ? { rundownEpisode: (sid) => live.rundownEpisodeNow(sid) } : {}) } : live;
    const chatNow = chat && typeof chat.streamEventsFresh === 'function' ? { ...chat, streamEvents: (sid) => chat.streamEventsFresh(sid) } : chat;
    return { live: liveNow, chat: chatNow };
}

/**
 * Resolve a recording's chapters once for the watch page, chapters.vtt and the downloads.
 * `own` reads a private recording's AI state as the signed-in owner through `asPerson` (the caller's SSO wrapper);
 * a public recording reads Live signed out. Every source fails soft to [].
 */
async function resolveChapters({ id, vod, live, chat, own = false, asPerson = null, stored = null }) {
    // The creator's own chapters (M38) replace the automatic merge everywhere this resolver
    // is used (watch page, seek bar, chapters.vtt, downloads); re-normalized defensively.
    const mine = normalizeStored(stored, vod && vod.duration_seconds);
    if (mine) return { chapters: mine, counts: { own: mine.length }, complete: true };
    const vid = String(id != null ? id : (vod && vod.id));
    const run = (pub, priv) => {
        const call = own && asPerson
            ? Promise.resolve().then(() => asPerson((token) => priv(token)))
            : Promise.resolve().then(pub);
        return call.catch(() => null);
    };
    const sid = vod && vod.stream_id;
    const [m, agent, rundown, events] = await Promise.all([
        run(() => live.vodMemories(vid), (token) => live.vodMemoriesAs(token, vid)),
        run(() => live.agentSteps(vid), (token) => live.agentStepsAs(token, vid)),
        (typeof live.isId === 'function' && live.isId(sid) ? Promise.resolve().then(() => live.rundownEpisode(sid, vid)) : Promise.resolve(null)).catch(() => null),
        Promise.resolve().then(() => chat.streamEvents(sid)).catch(() => null),
    ]);
    // Fallback on USABLE results (05:27): an empty (or all-completed) steps
    // response yields no moments and must not shadow recovered AI memories.
    // Usable means a started step with a finite scalar offset inside the recording
    // and a title (05:45): boolean/array offsets and past-the-end rows contribute
    // nothing, to the merge or to completeness.
    const scalarOffset = (v) => {
        if (typeof v === 'number') return Number.isFinite(v) ? v : null;
        if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); return Number.isFinite(n) ? n : null; }
        return null;
    };
    const stepLength = Math.max(0, Number(vod && vod.duration_seconds) || 0);
    const stepMoments = (agent && Array.isArray(agent.steps))
        ? agent.steps.filter((s) => {
            if (!s || s.status !== 'started') return false;
            const off = scalarOffset(s.offset_seconds);
            return off != null && off >= 0 && (stepLength === 0 || off < stepLength) && String(s.title || '').trim() !== '';
        }).map((s) => ({ offset_seconds: scalarOffset(s.offset_seconds), description: String(s.title || '').slice(0, 120) }))
        : [];
    let ai = stepMoments;
    if (!ai.length) {
        try { ai = chapters(moments(m && m.memories), vod && vod.duration_seconds); } catch { ai = []; }
    }
    const rundownRows = rundownChaptersOf(rundown, vod);
    const eventRows = eventChaptersOf(events && events.events, vod);
    const merged = mergeChapters({ ai, rundown: rundownRows, events: eventRows, durationSeconds: vod && vod.duration_seconds });
    // Lookup completeness (02:05, 03:48): a chapter source answering 503 reads null,
    // exactly like a source with nothing stored. A DOWN source beside an empty-but-
    // answering one still leaves the empty list unproven -- memories down + agent steps
    // empty is an outage shape, not "no chapters" -- so while any configured source
    // failed and nothing was found, the lookup stays incomplete and retryable. (A client
    // with no memories method at all has no source to fail: complete.) Callers announcing
    // from this list (IndexNow) send the bare page URL either way but retry for moments
    // only while incomplete.
    // Completeness (04:07, 05:45): every CONFIGURED source must have answered --
    // a down source reads null exactly like a source with nothing stored, so an
    // empty AI/events result beside a Rundown outage is unproven, never complete.
    // A source with no stream to read (no valid stream id) is not configured and
    // cannot fail a lookup. The AI source is proven by memories answering, by
    // usable agent steps contributing, or by the only AI source available
    // answering; memories down beside empty steps answers nothing. Known moments
    // publish now either way; incomplete only keeps the item retryable.
    const memoriesConfigured = typeof (live && (own && asPerson ? live.vodMemoriesAs : live.vodMemories)) === 'function';
    const agentConfigured = typeof (live && (own && asPerson ? live.agentStepsAs : live.agentSteps)) === 'function';
    const streamConfigured = typeof (live && live.isId) === 'function' && live.isId(sid);
    const rundownFailed = streamConfigured && typeof live.rundownEpisode === 'function' && rundown == null;
    const eventsFailed = streamConfigured && chat && typeof chat.streamEvents === 'function' && events == null;
    const agentContributed = stepMoments.length > 0;
    const aiProven = (memoriesConfigured && m != null) || agentContributed
        || (!memoriesConfigured && agentConfigured && agent != null)
        || (!memoriesConfigured && !agentConfigured);
    const complete = aiProven && !rundownFailed && !eventsFailed;
    // Counts are of the rows kept (after the dedupe and the cap), not of what each source offered.
    return { chapters: merged, counts: chapterSourceCounts(merged), complete };
}

/** A creator's stored chapters, re-checked ({ offset_seconds, description }[]) or null (M38). */
function normalizeStored(rows, durationSeconds) {
    if (!Array.isArray(rows)) return null;
    const length = Math.max(0, Number(durationSeconds) || 0);
    const out = rows.map((c) => ({
        offset_seconds: Math.round(Number(c && c.offset_seconds)),
        description: String((c && c.description) || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    })).filter((c) => Number.isFinite(c.offset_seconds) && c.offset_seconds >= 0 && c.description && (length === 0 || c.offset_seconds < length));
    out.sort((a, b) => a.offset_seconds - b.offset_seconds);
    for (const c of out) withSource(c, 'own');
    return out.length ? out : null;
}

/** The one playback window of a clip (re-check 10:57): [start, stop) in the source recording's time.
 *  end_time and the duration are both candidates and the earlier stop wins when they disagree, so chapter
 *  selection and the VTT renderer bound cues by the same window (the last cue keeps a positive length
 *  inside the clip even when duration is missing or fields disagree). Null when unmappable. */
function clipWindowOf(clip) {
    if (!clip || clip.start_time == null || clip.start_time === '') return null;
    const start = Number(clip.start_time);
    if (!Number.isFinite(start) || start < 0) return null;
    const stops = [];
    const end = Number(clip.end_time);
    if (Number.isFinite(end) && end > start) stops.push(end);
    const dur = Number(clip.duration_seconds != null ? clip.duration_seconds : clip.duration);
    if (Number.isFinite(dur) && dur > 0) stops.push(start + dur);
    if (!stops.length) return null;
    const stop = Math.min(...stops);
    return stop > start ? { start, stop } : null;
}

/** A recording's chapters inside one clip's window, rebased to clip time (M39): the chapter covering
 *  the clip's start opens it at 0; chapters starting inside the window follow. [] when unmappable. */
function clipChaptersOf(list, clip) {
    if (!Array.isArray(list) || !clip) return [];
    const win = clipWindowOf(clip);
    if (!win) return [];
    const { start, stop } = win;
    // Each kept row keeps its source (chapterSourceCounts), so the clip's label names only what is inside its window.
    const rows = list.map((c) => withSource({ offset_seconds: Number(c && c.offset_seconds), description: String((c && c.description) || '') }, sourceOfRow(c)))
        .filter((c) => Number.isFinite(c.offset_seconds) && c.description)
        .sort((a, b) => a.offset_seconds - b.offset_seconds);
    const covering = [...rows].reverse().find((c) => c.offset_seconds <= start);
    const out = [];
    if (covering) out.push(withSource({ offset_seconds: 0, description: covering.description }, sourceOfRow(covering)));
    for (const c of rows) {
        // Fractional offsets stay fractional (M39 fix): rounding collided cues and could reach past
        // the clip end; the VTT renderer formats milliseconds exactly.
        if (c.offset_seconds > start && c.offset_seconds < stop) out.push(withSource({ offset_seconds: c.offset_seconds - start, description: c.description }, sourceOfRow(c)));
    }
    return out;
}

/**
 * A clip's chapter moments, resolved fresh (M50): the clip and its source must both be listed-public
 * right now (fail closed), then the shared resolver's rows rebased into the clip window — the same
 * rows its watch page lists. Used where only an id is at hand (the sitemap; the sweep's own copy
 * lands with its branch). Returns [] on any doubt.
 */
async function clipMomentRows(live, clipId, deadline = 0, storedOf = null) {
    // Between-step deadline checks (re-check): a caller on a clock (the sitemap's cold build) passes
    // one; work already in flight stops at the next step instead of running its whole chain out.
    const stale = () => deadline && Date.now() >= deadline;
    const noMoment = { rows: [], thumbnail_url: null, preview_url: null, username: null, vod_id: null };
    try {
        const clipData = await live.currentClip(clipId);
        const clip = clipData && clipData.clip;
        const vodId = clip && Number(clip.vod_id);
        if (!clip || clip.visibility !== 'public' || clip.auto_generated || !Number.isSafeInteger(vodId) || vodId <= 0) return noMoment;
        if (stale()) return noMoment;
        const sourceData = await live.currentVod(vodId);
        const sourceVod = sourceData && sourceData.vod;
        if (!sourceVod || sourceVod.visibility !== 'public') return noMoment;
        if (stale()) return noMoment;
        // Creator-saved chapters are the current chapter source too (00:58): a clip whose
        // source carries ONLY creator chapters must still seed bounded moment candidates
        // at build, or serve-time rebuilds have no check entry to rebuild from.
        const stored = storedOf ? await storedOf(vodId).catch(() => null) : null;
        if (stale()) return noMoment;
        const resolved = await resolveChapters({ id: String(vodId), vod: sourceVod, live, chat: { streamEvents: async () => [] }, own: false, asPerson: null, stored }).catch(() => null);
        if (stale()) return noMoment;
        // Thumbnail, preview and uploader ride along from this fresh read (re-check): a caller must
        // never fall back to the cached catalog copy of the clip, which can be minutes stale.
        return { rows: clipChaptersOf(resolved && resolved.chapters, clip), thumbnail_url: clip.thumbnail_url || null, preview_url: clip.preview_url || null, username: clip.username || null, vod_id: vodId, window: clipWindowOf(clip) };
    } catch { return noMoment; }
}

/**
 * A watch page's ?t= in wall-clock or relative form (plan-dvr §1) as a media offset in seconds, or null
 * when it is plain seconds already (today's path, untouched) or cannot be converted here: -90s counts
 * back from the item's duration; an ISO time counts from the stream's start (plus baseOffset, a clip's
 * start inside its source). Anything unparseable or out of range is null — the plain page, never an error.
 */
function seekOffset(t, startedAt, durationSeconds, baseOffset = 0, parts = null) {
    if (t == null || String(t).trim() === '') return null;
    const raw = String(t).trim();
    if (/^\d+(?:\.\d+)?$/.test(raw)) return null;
    const rel = /^-((?:\d+(?:\.\d+)?))s$/.exec(raw);
    if (rel) {
        // The duration is already item-relative (a clip's duration counts from the clip's own start),
        // so baseOffset plays no part here: -5s is five seconds before this item's end, wherever in
        // its source the item begins.
        const d = Number(durationSeconds);
        if (!Number.isFinite(d) || d <= 0) return null;
        return Math.min(d, Math.max(0, Math.round((d - Number(rel[1])) * 1000) / 1000));
    }
    if (!startedAt) return null;
    const when = utcSeconds(raw);
    const from = utcSeconds(startedAt);
    if (!Number.isFinite(when) || !Number.isFinite(from)) return null;
    let off = (when - from) - (Number(baseOffset) || 0);
    if (Array.isArray(parts) && !parts.length) return null;   // joined, zero verified parts: no honest wall-clock map
    if (Array.isArray(parts)) {
        // Joined playback (20:41): wall-clock maps through the verified parts, not a flat stream
        // start -- a flat start is wrong by the accumulated gaps and part offsets. A wall time
        // inside a gap has no video position: plain page.
        const streamSec = when - from;
        const part = parts.find((pt) => streamSec >= pt.streamOffset && streamSec < pt.streamOffset + pt.duration);
        if (!part) return null;
        off = part.start + (streamSec - part.streamOffset) - (Number(baseOffset) || 0);
    }
    const d = Number(durationSeconds);
    if (off < 0 || (Number.isFinite(d) && d > 0 && off > d)) return null;   // outside the playable window: plain page, no redirect
    return Math.round(off * 1000) / 1000;
}

/** Redirect a convertible wall-clock/relative ?t= to its numeric offset (other params preserved). */
function seekRedirect(req, res, path, offset) {
    if (offset == null) return false;
    const q = new URLSearchParams(req.query);
    // The path may already carry a parameter (a canonical /watch?v=<id> page): it stays once,
    // from the path, never duplicated out of req.query (a doubled v reads as one bad id).
    const qi = path.indexOf('?');
    if (qi >= 0) for (const k of new URLSearchParams(path.slice(qi + 1)).keys()) q.delete(k);
    q.set('t', String(offset));
    res.redirect(302, `${path}${path.includes('?') ? '&' : '?'}${q.toString()}`);
    return true;
}

module.exports = {
    moments, chapterTitle, chapters, streamEventTitle, rundownChaptersOf, eventChaptersOf,
    mergeChapters, chapterSourceNote, chapterSourceCounts, currentChapterSources, resolveChapters, normalizeStored, clipChaptersOf, clipWindowOf, clipMomentRows,
    utcSeconds, seekOffset, seekRedirect, joinedPartsOf, streamToVodSeconds,
};
