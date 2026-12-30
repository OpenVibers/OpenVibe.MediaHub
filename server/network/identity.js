'use strict';

/**
 * Resolving the OpenVibe usernames a person names on a share link to canonical subjects, through
 * OpenVibe.Network's identity.subject.resolve (network/identity/internal-routes.js):
 *
 *   GET {OV_NETWORK_INTERNAL_URL}/internal/identity/resolve?username=<name>   (any case; the person's current name)
 *
 * A service token with audience openvibe.network and scope identity.subject.resolve is required, so it only runs
 * where the OAuth client is configured. A name Network does not know (404) is unresolved, and a share naming it is
 * refused: an allow-list holds subjects only. Matching on a typed name would hand the link to whoever registers that
 * name later, or takes it after a rename.
 */
const { serviceAuth } = require('openvibe-contracts');

function createIdentity({ config, fetchImpl = globalThis.fetch, log = console }) {
    const configured = Boolean(config.oauth.clientSecret);
    const tokens = configured ? serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network',
        scope: 'identity.subject.resolve',
        fetchImpl,
    }) : null;

    /**
     * One username → { status: 'found', id, display_name? } | { status: 'unknown' } (Network answered 404) | { status: 'error' } (not
     * configured, or Network could not be asked). Only 'unknown' says nobody has the name.
     */
    async function lookup(username) {
        if (!tokens) return { status: 'error' };
        try {
            const res = await fetchImpl(
                `${config.networkInternalUrl}/internal/identity/resolve?username=${encodeURIComponent(username)}`,
                { headers: { Accept: 'application/json', ...(await tokens.authHeaders()) }, signal: AbortSignal.timeout(5000) });
            if (res.status === 401 && tokens.invalidate) tokens.invalidate();
            if (res.status === 404) return { status: 'unknown' };
            if (!res.ok) {
                log.warn(`[MediaHub] identity.resolve answered ${res.status} for @${username.slice(0, 40)}`);
                return { status: 'error' };
            }
            const data = await res.json().catch(() => null);
            const id = data && data.subject && data.subject.id;
            return typeof id === 'string' && id.startsWith('usr_') ? { status: 'found', id, ...(typeof data.display_name === 'string' ? { display_name: data.display_name } : {}) } : { status: 'error' };
        } catch (err) {
            log.warn('[MediaHub] identity.resolve failed:', (err && err.message) || '');
            return { status: 'error' };
        }
    }

    /** One username → its subject, or null when Network does not know it (or cannot be asked). */
    async function resolveUsername(username) {
        const r = await lookup(username);
        return r.status === 'found' ? r.id : null;
    }

    /**
     * names → { subjects: ['usr_…'], names: ['kim'], unresolved: ['kim'] }.
     * `names` keeps every typed username (shown to the owner, never matched); `unresolved` is what Network could not
     * turn into a subject, and the caller refuses a share that names any.
     */
    async function resolveUsernames(list) {
        const names = [];
        const subjects = [];
        const unresolved = [];
        for (const name of list) {
            // Sequential on purpose: a share names a handful of people, and one call each keeps the token client simple.
            const subject = await resolveUsername(name);
            if (subject) subjects.push(subject);
            else unresolved.push(name);
            names.push(name);
        }
        return { subjects: [...new Set(subjects)], names: [...new Set(names)], unresolved };
    }

    // A page that shows a person's name (a drive share page) must not wait on Network for every view: one answer
    // per name is kept (found 10 min, else 1 min), parallel views share one request, and a page waits at most
    // `waitMs` in all for it. Past that it renders with the username; the answer still lands in the cache.
    const NAME_CACHE_MAX = 2000;
    const names = new Map(); // lowercased username → { at, ttl, result }
    const pending = new Map(); // lowercased username → { since, promise }
    function remember(key, result) {
        const prev = names.get(key);
        // A failed read does not replace what Network last said; it only holds off the next try for a minute.
        const kept = result.status === 'error' && prev && prev.result.status === 'found' ? prev.result : result;
        names.delete(key);
        names.set(key, { at: Date.now(), ttl: kept.status === 'found' && result.status === 'found' ? 600_000 : 60_000, result: kept });
        while (names.size > NAME_CACHE_MAX) names.delete(names.keys().next().value);
    }
    /** One username → the lookup result (cached), or null when Network has not answered within the wait. */
    async function cachedLookup(username, { waitMs = 500 } = {}) {
        const key = String(username || '').toLowerCase();
        if (!key) return null;
        const hit = names.get(key);
        if (hit && Date.now() - hit.at < hit.ttl) return hit.result;
        let p = pending.get(key);
        if (!p) {
            p = { since: Date.now(), promise: lookup(username).catch(() => ({ status: 'error' })).then((r) => { remember(key, r); return r; }).finally(() => pending.delete(key)) };
            pending.set(key, p);
        }
        const left = p.since + waitMs - Date.now();
        if (left <= 0) return hit ? hit.result : null;
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), left); if (timer.unref) timer.unref(); });
        try {
            return (await Promise.race([p.promise, late])) || (hit ? hit.result : null);
        } finally { clearTimeout(timer); }
    }

    return { configured, lookup, cachedLookup, resolveUsername, resolveUsernames };
}

module.exports = { createIdentity };
