'use strict';

// Pics keeps picture visibility and the person's session; Community owns the discussion.
// Calls go through openvibe-sdk/community (12-17, plan 10r step 2: every site's comment threads
// through the one shared client), but the credential is still the person's own token, forwarded as
// pics has always forwarded it — a picture belongs to a person, so an SDK client is built per call
// around that caller's token. Answers keep the { status, body } shape (and the 503 "comments are
// unavailable" mapping) their callers read. A visitor's address is forwarded (X-Forwarded-For) where
// the caller has it, so Community's per-address limits count people, not pics' server address.
const { createClient } = require('openvibe-sdk/core');
const { createCommunityClient } = require('openvibe-sdk/community');

const ORIGIN = 'https://openvibe.community';
const UNAVAILABLE = 'Comments are unavailable right now';
const ADDRESS_RE = /^[0-9A-Fa-f:.]{2,45}$/;   // only an address goes in X-Forwarded-For (the SDK refuses anything else)

function createCommentsClient({ fetchImpl = globalThis.fetch, refOf = (id) => ({ service: 'pics', type: 'picture', id: String(id) }) } = {}) {
    // One SDK client per call: the token differs per person (or is absent, signed out).
    // The person's own token rides these calls: a redirect must never carry it (or the answer) to
    // another origin, as the hand-written client enforced with redirect:'error' (D19 review).
    const noRedirect = (url, init) => fetchImpl(url, { ...init, redirect: 'error' });
    const apiFor = (token) => createCommunityClient(createClient({
        baseUrls: { community: ORIGIN }, autoDiscover: false, retries: 0, fetch: noRedirect,
        // Uploads had 120 s by hand; the SDK's 10 s default would cut them. Reads keep their own
        // 5 s AbortSignal below, so the long deadline only ever binds an upload.
        timeoutMs: 120000,
        getToken: async () => token || null,
    }));
    const opts = (ip, timeoutMs = 5000) => {
        const o = { signal: AbortSignal.timeout(timeoutMs) };
        if (ip && ADDRESS_RE.test(String(ip).trim())) o.forwardedFor = String(ip).trim();
        return o;
    };
    // An SDK call as pics' answer: success at the status Community's own answer carried (201 for a
    // created comment or attachment, 200 otherwise — the statuses the pages check), a refusal with
    // Community's status and words, anything unreachable as 503 "comments are unavailable".
    async function answer(fn, okStatus) {
        try { return { status: okStatus, body: await fn() }; }
        catch (err) {
            const status = Number(err && err.status) || 503;
            if (status === 503) return { status, body: { error: UNAVAILABLE } };
            const detail = (err && (err.detail || err.message)) || UNAVAILABLE;
            return { status, body: { detail, error: detail } };
        }
    }
    const ref = refOf;
    async function thread(api, id, ip) {
        const out = await answer(() => api.comments.resolve(ref(id), opts(ip)), 200);
        if (out.status >= 300) return out;
        const t = out.body && out.body.thread;
        const tid = t && (t.id ?? t.access_id);
        return tid ? { id: tid } : { status: 503, body: { error: UNAVAILABLE } };
    }
    async function read(id, token, query = {}, ip = null) {
        const api = apiFor(token);
        const found = await thread(api, id, ip);
        if (!found.id) return found;
        const q = {};
        if (query.sort === 'new' || query.sort === 'top') q.sort = query.sort;
        if (query.after && /^(?:-?\d{1,12}:)?\d{1,15}$/.test(String(query.after))) q.after = String(query.after);
        if (query.parent && /^\d{1,15}$/.test(String(query.parent))) q.parent = String(query.parent);
        if (query.limit) q.limit = Math.min(Math.max(Number(query.limit) || 30, 1), 100);
        return await answer(() => api.comments.get(found.id, q, opts(ip)), 200);
    }
    async function add(id, token, body, ip = null) {
        const api = apiFor(token);
        const found = await thread(api, id, ip);
        if (!found.id) return found;
        return await answer(() => api.comments.create(found.id, body, opts(ip)), 201);
    }
    async function upload(id, token, buffer, name, mime, ip = null) {
        const api = apiFor(token);
        return await answer(() => api.comments.upload(ref(id), new Blob([buffer], { type: mime || 'application/octet-stream' }),
            { ...opts(ip, 120000), filename: name || 'file' }), 201);
    }
    async function remove(commentId, token, ip = null) {
        const api = apiFor(token);
        return await answer(() => api.comments.delete(commentId, opts(ip)), 200);
    }
    /** Undo the person's own delete, inside Community's two minutes (plan §U.2). → { status, body } */
    async function restore(commentId, token, ip = null) {
        const api = apiFor(token);
        return await answer(() => api.comments.restore(commentId, opts(ip)), 200);
    }
    async function replies(id, token, parent, ip = null) {
        const all = [];
        let after = null;
        while (true) {
            const result = await read(id, token, { parent, after, limit: 100 }, ip);
            if (result.status !== 200) return result;
            all.push(...result.body.comments);
            if (!result.body.next_cursor) return { status: 200, body: { replies: all } };
            if (result.body.next_cursor === after) return { status: 503, body: { error: 'Replies could not be loaded' } };
            after = result.body.next_cursor;
        }
    }
    async function sections(id, token, ip = null) {
        const api = apiFor(token), found = await thread(api, id, ip);
        return found.id ? answer(() => api.comments.sections(found.id, opts(ip)), 200) : found;
    }
    async function react(id, token, value, ip = null) {
        const api = apiFor(token), found = await thread(api, id, ip);
        return found.id ? answer(() => api.comments.reactToSection(found.id, { section_id: 'item', value }, opts(ip)), 200) : found;
    }
    return { read, add, upload, remove, restore, replies, sections, react };
}

module.exports = { createCommentsClient };
