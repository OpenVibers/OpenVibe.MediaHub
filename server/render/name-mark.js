'use strict';

// 12-16, the owner: "users are still missing their hats/equips/name effects and other shit they have setup in their
// network inventory account … that needs to applies to user's names everywhere across all sites". A name element
// carries its person's Network subject when it has a valid one, else the username for openvibe-shared items.js to
// resolve. AI, relayed, system, anonymous and invalid names stay unmarked.
const { raw } = require('./html');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const USERNAME_RE = /^[A-Za-z0-9_.-]{1,40}$/;

function subjectOf(p) {
    if (!p || p.is_ai || p.is_relay || p.is_system || p.origin === 'ai') return null;
    const s = p.subject || p.subject_id || p.owner_subject || p.author_subject || null;
    return SUBJECT_RE.test(String(s || '')) ? String(s) : null;
}

function usernameOf(p) {
    if (!p || p.is_ai || p.is_relay || p.is_system || p.origin === 'ai' || p.is_anon) return null;
    const u = String(p.username || '');
    return USERNAME_RE.test(u) ? u : null;
}

/** The attribute string a visible name element carries (` data-ov-subject="usr_…"` or ` data-ov-user="name"`), or ''. */
function nameAttr(p) {
    const s = subjectOf(p);
    if (s) return ` data-ov-subject="${s}"`;
    const u = usernameOf(p);
    return u ? ` data-ov-user="${u}"` : '';
}

/** The same attribute ready to interpolate in an html tagged template (empty when unmarked). */
function markAttr(p) {
    const a = nameAttr(p);
    return a ? raw(a) : '';
}

/**
 * The spelling an @handle is shown in: the display name only when it is the same handle in other capitals (Network's
 * own rule), else the username. Live's display_name fields are free text: "@Bob" must never stand for /@alice.
 */
function handleSpelling(username, displayName) {
    const u = String(username || '');
    return typeof displayName === 'string' && USERNAME_RE.test(displayName) && displayName.toLowerCase() === u.toLowerCase() ? displayName : u;
}

module.exports = { nameAttr, markAttr, subjectOf, usernameOf, handleSpelling, SUBJECT_RE, USERNAME_RE };
