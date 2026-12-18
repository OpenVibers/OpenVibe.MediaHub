'use strict';

/**
 * View numbers for MediaHub's own items (pictures, drive files) from OpenVibe.Media's one view store
 * (12-17, M12). A picture or file is Media's object ref (media:object:<object_id>) — the same ref the
 * Network feed records and reads under — whatever site's page names it. The public number replaces the
 * item's local count when Media answers it; the owner's own items also get the real side from ?real=1
 * with MediaHub's service token (audience openvibe.media), at most 12 refs a page, never cached, and
 * only when the viewer is the item's owner. Other people's items never carry real numbers, and a Media
 * that does not answer leaves every count as it was.
 */
const { serviceAuth } = require('openvibe-contracts');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const TIMEOUT_MS = 1500;
const REAL_REF_LIMIT = 12;
const CHUNK = 50;

function createMediaViews({ config, fetchImpl = globalThis.fetch }) {
    const base = String((config.media && config.media.url) || '').replace(/\/+$/, '');
    const tokens = config.oauth && config.oauth.clientSecret
        ? serviceAuth.createTokenClient({
            tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
            audience: 'openvibe.media', scope: 'media.object.read', fetchImpl,
        })
        : null;

    const itemRef = (row) => (row && row.object_id ? { service: 'media', kind: 'object', id: String(row.object_id) } : null);
    /** The owner's person subject, from either stored form ('user:usr_…' requester or a bare subject). */
    const ownerSubjectOf = (row) => {
        const s = String((row && row.owner) || '').replace(/^user:/, '');
        return SUBJECT_RE.test(s) ? s : null;
    };
    const keyOf = (ref) => `${ref.service}:${ref.kind}:${ref.id}`;

    async function requestJson(path, { real = false } = {}) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
        try {
            const headers = { Accept: 'application/json' };
            if (real) {
                if (!tokens) return null;
                try { Object.assign(headers, await tokens.authHeaders()); } catch { return null; }
            }
            const res = await fetchImpl(`${base}${path}`, { headers, signal: ctrl.signal, redirect: 'error' });
            if (!res || !res.ok) return null;
            return await res.json().catch(() => null);
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    /** Media's counts for refs (chunked at Media's own batch size), keyed `${service}:${kind}:${id}`. */
    async function counts(refs, { real = false } = {}) {
        const clean = (refs || []).filter((r) => r && r.service && r.kind && r.id != null && String(r.id) !== '');
        const out = new Map();
        if (!clean.length || !base) return out;
        for (let i = 0; i < clean.length; i += CHUNK) {
            const part = clean.slice(i, i + CHUNK);
            const qs = new URLSearchParams({ refs: JSON.stringify(part), ...(real ? { real: '1' } : {}) });
            const data = await requestJson(`/api/v1/views/counts?${qs.toString()}`, { real });
            for (const [k, v] of Object.entries((data && data.counts) || {})) out.set(k, v);
        }
        return out;
    }

    /**
     * Put Media's numbers on rows that carry their own (pictures, files): row.views becomes Media's public
     * views where it answered one (a local count stands where Media has none), and the owner's own rows get
     * row.views_real. Returns the rows.
     */
    async function decorate(rows, viewerSubject) {
        const list = (rows || []).filter(Boolean);
        if (!list.length || !base) return list;
        const refOf = new Map();
        const refs = [];
        for (const row of list) {
            const ref = itemRef(row);
            if (!ref || refOf.has(row)) continue;
            refOf.set(row, ref);
            refs.push(ref);
        }
        if (!refs.length) return list;
        const pub = await counts(refs);
        for (const row of list) {
            const ref = refOf.get(row);
            const c = ref && pub.get(keyOf(ref));
            if (c && c.views != null && Number.isFinite(Number(c.views))) row.views = Number(c.views);
        }
        if (viewerSubject && SUBJECT_RE.test(viewerSubject)) {
            const own = list.filter((row) => refOf.has(row) && ownerSubjectOf(row) === viewerSubject).slice(0, REAL_REF_LIMIT);
            if (own.length) {
                const real = await counts(own.map((row) => refOf.get(row)), { real: true });
                for (const row of own) {
                    const r = real.get(keyOf(refOf.get(row)));
                    if (r && r.real && typeof r.real === 'object') row.views_real = r.real;
                }
            }
        }
        return list;
    }

    return { decorate, itemRef, ownerSubjectOf, counts };
}

module.exports = { createMediaViews };
