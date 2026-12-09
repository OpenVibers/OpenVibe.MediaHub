'use strict';
/**
 * A person's membership, read from OpenVibe.Billing (the owner's decision of 12-07 §10: Plus $4.99 gives 100 GB of
 * storage, Pro $10 gives 250 GB). Billing keeps it as an entitlement of kind 'membership' whose scope is the plan
 * (GET /api/v1/entitlements/:subject, billing.entitlement.check: a Network grant to service:media-hub). One read a
 * minute a person; anything unreadable (no OAuth client, Billing down, an answer it cannot parse) is no membership, so
 * the free storage still holds and nothing is taken away by an outage.
 *
 *   planOf(owner) → 'plus' | 'pro' | null       owner is the drive's 'user:usr_…', or a bare usr_ id
 */
const { serviceAuth } = require('openvibe-contracts');

const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const PLANS = new Set(['plus', 'pro']);

function createMembership({ config, fetchImpl = globalThis.fetch, log = console, now = Date.now, ttlMs = 60_000 }) {
    const configured = Boolean(config.oauth && config.oauth.clientSecret);
    const tokens = configured ? serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.billing',
        scope: 'billing.entitlement.check',
        fetchImpl,
    }) : null;
    const base = String(config.billingInternalUrl || 'http://127.0.0.1:4600').replace(/\/+$/, '');
    const cache = new Map();

    async function read(subject) {
        const res = await fetchImpl(`${base}/api/v1/entitlements/${encodeURIComponent(subject)}`, {
            headers: { Accept: 'application/json', ...(await tokens.authHeaders()) }, signal: AbortSignal.timeout(3000),
        });
        if (res.status === 401 && tokens.invalidate) tokens.invalidate();
        if (!res.ok) {
            if (res.status !== 404) log.warn(`[MediaHub] Billing's entitlements answered ${res.status}; storage stays the free amount`);
            return null;
        }
        const body = await res.json();
        const m = (body && Array.isArray(body.entitlements) ? body.entitlements : [])
            .find((e) => e && e.kind === 'membership' && e.active !== false);
        return m && PLANS.has(String(m.scope)) ? String(m.scope) : null;
    }

    async function planOf(owner) {
        const subject = String(owner || '').replace(/^user:/, '');
        if (!tokens || !SUBJECT.test(subject)) return null;
        const hit = cache.get(subject);
        if (hit && hit.until > now()) return hit.plan;
        let plan = null;
        try { plan = await read(subject); } catch (err) {
            log.warn(`[MediaHub] Billing's entitlements could not be read (${String((err && err.message) || err).slice(0, 120)}); storage stays the free amount`);
        }
        if (cache.size > 5000) cache.clear();
        cache.set(subject, { plan, until: now() + ttlMs });
        return plan;
    }

    return { planOf };
}

module.exports = { createMembership };
