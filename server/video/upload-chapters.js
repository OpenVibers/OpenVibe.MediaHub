'use strict';

/**
 * Effective chapter list for an OpenVibe.Video upload: the creator's saved chapters (video_upload_chapters) when
 * present, else the automatic AI chapters (video_upload_ai). One normalizer shared by the watch page, chapters.vtt,
 * downloads, sitemap moment links and IndexNow announcements so all of them agree after an edit or clear.
 */

/** A finite numeric scalar only -- booleans, arrays and blank strings are never times. */
function finiteScalar(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
    return null;
}
const parseJson = (v, fallback) => {
    if (v == null) return fallback;
    if (typeof v !== 'string') return v;
    try { return JSON.parse(v); } catch { return fallback; }
};

/** A chapter's name as a list says it: its first sentence, at most seven words. */
function chapterName(title, i) {
    const t = String(title || '').replace(/\s+/g, ' ').trim();
    if (!t || /^(highlight|start)$/i.test(t)) return i === 0 ? 'Start' : 'Highlight';
    const first = ((t.match(/^.*?[.!?](?=\s|$)/) || [t])[0]).replace(/[.!?]+$/, '').trim() || t;
    const words = first.split(' ');
    return words.length > 7 ? `${words.slice(0, 7).join(' ')}…` : first;
}

/** The AI's chapters → the rows the chapter list draws ({ offset_seconds, description }); repeated names are numbered. */
function chapterRows(list) {
    const seen = new Map();
    return (Array.isArray(list) ? list : []).filter((c) => c && finiteScalar(c.start) != null).map((c, i) => {
        let name = chapterName(c.title, i);
        const n = (seen.get(name) || 0) + 1;
        seen.set(name, n);
        if (n > 1) name = `${name} (${n})`;
        return { offset_seconds: Math.max(0, Math.floor(finiteScalar(c.start))), description: name };
    });
}

/** Creator-saved upload chapters → sorted rows, or null when none/invalid (rechecked against the current duration). */
function normaliseStoredChapters(list, durationSeconds) {
    const length = Math.max(0, Number(durationSeconds) || 0);
    const parsed = parseJson(list, list);
    const out = (Array.isArray(parsed) ? parsed : []).map((c) => {
        if (!c || typeof c !== 'object') return null;
        const offset = finiteScalar(c.offset_seconds);
        const title = String(c.description == null ? '' : c.description).replace(/\s+/g, ' ').trim().slice(0, 120);
        if (offset == null || offset < 0 || !title) return null;
        const at = Math.floor(offset);
        if (length > 0 && at >= length) return null;
        return { offset_seconds: at, description: title };
    }).filter(Boolean).sort((a, b) => a.offset_seconds - b.offset_seconds);
    return out.length ? out : null;
}

/**
 * One effective chapter list: valid saved chapters first, else valid AI chapters (only when the AI analysis is done).
 * Inputs may be raw JSON values or JSON strings from the database.
 */
function effectiveUploadChapters({ saved = null, ai = null, aiDone = true, durationSeconds = 0 } = {}) {
    const own = normaliseStoredChapters(saved, durationSeconds);
    if (own) return own;
    if (!aiDone) return [];
    return chapterRows(parseJson(ai, null));
}

module.exports = { finiteScalar, chapterName, chapterRows, normaliseStoredChapters, effectiveUploadChapters };
