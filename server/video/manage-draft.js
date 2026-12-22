'use strict';

const { createHash } = require('node:crypto');

// Only render this on an authorized editor panel. Scope by the verified viewer, not the video owner
// or a mutable handle: staff and the owner can both edit the same video in one browser.
function draftScope(req, kind, id) {
    const subject = req.viewer && req.viewer.subject;
    return typeof subject === 'string' && subject
        ? createHash('sha256').update(JSON.stringify(['video-manage-draft', subject, kind, id])).digest('hex') : '';
}

// An acknowledgement identifies one local submit, not a permission or a successful save on its own.
// Only call this with names of fields confirmed by the write; neither draft text nor identity enters the URL.
function draftSavedPath(path, body, fields) {
    const id = body && body.ovv_draft_id;
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) || !fields.length) return path;
    const join = path.includes('?') ? '&' : '?';
    return path + join + new URLSearchParams({ ovv_saved: id, ovv_fields: fields.join(',') });
}

module.exports = { draftScope, draftSavedPath };
