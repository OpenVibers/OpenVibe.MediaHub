'use strict';

/** Media 429/5xx (or unreachable) is busy, not a missing file: routes answer 503 with Retry-After and no-store. */
function isMediaBusy(result) {
    if (!result || result.ok) return false;
    return result.status === 429 || result.status >= 500 || result.code === 'media.unreachable';
}

function retryAfterOf(result, fallback = 5) {
    const wait = Number(result && (result.retryAfter != null ? result.retryAfter : result.retry_after));
    const seconds = Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : fallback;
    return String(Math.min(60, Math.max(1, seconds)));
}

/** Set the 503 headers; the caller sends its own plain text or problem+json body. */
function busyHeaders(res, result) {
    res.set({ 'Retry-After': retryAfterOf(result), 'Cache-Control': 'no-store' });
}

module.exports = { isMediaBusy, retryAfterOf, busyHeaders };
