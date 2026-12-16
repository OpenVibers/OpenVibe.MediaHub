'use strict';
/**
 * A drive file's bytes, streamed from OpenVibe.Media (moved out of server/http/pages.js sendFile, 12-09, so the API's
 * GET /api/v1/files/:id/content answers the same way). A safe type keeps its own Content-Type so the file opens as what
 * it is; everything else (HTML, SVG, XML, scripts) is an opaque blob. It is an attachment either way: nothing here is
 * ever rendered in a page, on this site or anywhere else.
 */
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const rules = require('../drive/rules');
const { isMediaBusy, busyHeaders } = require('./media-busy');

async function sendDriveFile(media, req, res, row) {
    const got = await media.bytes(row.object_id, { range: req.get('range') });
    if (!got.ok) {
        if (isMediaBusy(got)) {
            busyHeaders(res, got);
            return res.status(503).type('text/plain').send('OpenVibe.Media is busy. Try again in a moment.');
        }
        // Media's own words for "there is nothing to send": the file is gone, not our problem to hide.
        const gone = got.status === 404 || got.status === 410 || got.code === 'media.object.deleted' || got.code === 'media.object.not_found';
        const status = gone ? 410 : 502;
        return res.status(status).type('text/plain').send(status === 410
            ? 'The bytes of that file are gone from OpenVibe.Media.'
            : 'OpenVibe.Media did not answer. Try again in a moment.');
    }
    const upstream = got.res;
    res.status(upstream.status === 206 ? 206 : 200);
    res.set({
        'Content-Type': rules.safeContentType(row.content_type) || 'application/octet-stream',
        'Content-Disposition': rules.contentDisposition(row.name),
        'X-Content-Type-Options': 'nosniff',
        // Even a browser that ignored the attachment would run nothing from these bytes.
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Robots-Tag': 'noindex',
        'Cache-Control': 'private, no-store',
    });
    for (const [from, to] of [['content-length', 'Content-Length'], ['content-range', 'Content-Range'], ['accept-ranges', 'Accept-Ranges']]) {
        const v = upstream.headers.get(from);
        if (v) res.set(to, v);
    }
    if (!upstream.body) return res.end();
    try {
        await pipeline(Readable.fromWeb(upstream.body), res);
    } catch {
        res.destroy();      // the reader went away mid-download: nothing to say to anybody
    }
    return undefined;
}

module.exports = { sendDriveFile };
