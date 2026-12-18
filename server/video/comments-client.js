'use strict';

/** Community's thread for a MediaHub upload, addressed through this item's visibility checks.
 * Calls go through openvibe-sdk/community (12-17, plan 10r step 2), with MediaHub's service token
 * (audience openvibe.community), acting for the person (X-OV-Subject) or as staff where the caller
 * says so; the visitor's address is forwarded (X-Forwarded-For) so Community's per-address limits
 * count people. Failures keep this client's CommentError mapping: unreachable or a token failure is
 * 503 "comments are unavailable", any other refusal keeps its status and Community's words. */
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { createClient } = require('openvibe-sdk/core');
const { createCommunityClient } = require('openvibe-sdk/community');

class CommentError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

const UNAVAILABLE = 'Comments are unavailable right now';
const ADDRESS_RE = /^[0-9A-Fa-f:.]{2,45}$/;   // only an address goes in X-Forwarded-For (the SDK refuses anything else)

function createCommentsClient({ config, fetchImpl = globalThis.fetch, refOf = (row) => ({ service: 'media-hub', type: 'video', id: String(row.id), label: String(row.title || 'Video').slice(0, 200) }) } = {}) {
    const origin = (process.env.OV_COMMUNITY_INTERNAL_URL || 'http://127.0.0.1:4200').replace(/\/+$/, '');
    const ref = refOf;
    let tokens = null;
    let api = null;
    function community() {
        if (!api) {
            tokens = createServiceTokenClient({ tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId,
                clientSecret: config.oauth.clientSecret, audience: 'openvibe.community', fetch: fetchImpl });
            api = createCommunityClient(createClient({
                baseUrls: { community: origin }, autoDiscover: false, retries: 0,
                // As the hand-written client: never follow a redirect with the service token, and
                // uploads keep their 120 s (the SDK's 10 s default would cut them; reads keep the
                // per-call 5 s signal in opts()).
                fetch: (url, init) => fetchImpl(url, { ...init, redirect: 'error' }), timeoutMs: 120000,
                getToken: (ctx) => tokens.getToken(ctx),
                invalidateToken: (ctx) => { try { tokens.invalidate(ctx); } catch { /* */ } },
            }));
        }
        return api;
    }
    const opts = ({ subject = null, staff = false, ip = null, timeoutMs = 5000 } = {}) => {
        const o = { signal: AbortSignal.timeout(timeoutMs) };
        if (subject) o.actingSubject = subject;
        if (staff) o.staff = true;
        if (ip && ADDRESS_RE.test(String(ip).trim())) o.forwardedFor = String(ip).trim();
        return o;
    };
    async function call(fn) {
        try { return await fn(community()); }
        catch (err) {
            if (err instanceof CommentError) throw err;
            const status = Number(err && err.status) || 0;
            if (!status) throw new CommentError(503, UNAVAILABLE);
            throw new CommentError(status, (err && (err.detail || err.message)) || UNAVAILABLE);
        }
    }
    async function thread(row, ip) {
        const data = await call((c) => c.comments.resolve(ref(row), opts({ ip })));
        const id = data && data.thread && data.thread.access_id;
        if (!/^cth_[A-Za-z0-9_-]{22}$/.test(String(id || ''))) throw new CommentError(503, UNAVAILABLE);
        return id;
    }
    async function read(row, { subject = null, staff = false, sort = 'top', after = null, parent = null, limit = 30, ip = null } = {}) {
        const id = await thread(row, ip);
        const q = { sort, limit };
        if (after) q.after = after;
        if (parent) q.parent = parent;
        const answer = await call((c) => c.comments.get(id, q, opts({ subject, staff, ip })));
        if (answer.thread && answer.thread.visibility === 'hidden' && !staff) throw new CommentError(404, 'Comments are hidden here');
        return answer;
    }
    async function upload(row, subject, file, ip) {
        return await call((c) => c.comments.upload(ref(row), file,
            { ...opts({ subject, ip, timeoutMs: 120000 }), filename: file.name || 'file' }));
    }
    async function add(row, subject, body, ip) {
        const id = await thread(row, ip);
        return await call((c) => c.comments.create(id, body, opts({ subject, ip })));
    }
    async function remove(row, subject, staff, commentId, ip) {
        const found = await call((c) => c.comments.one(commentId, opts({ subject, staff, ip })));
        const linked = found && found.thread && found.thread.ref;
        const expected = ref(row);
        if (!linked || linked.service !== expected.service || linked.type !== expected.type || linked.id !== expected.id) throw new CommentError(404, 'Comment not found');
        if (!staff && (!found.comment.author || found.comment.author.subject !== subject)) throw new CommentError(403, 'Only the author can remove this comment');
        return await call((c) => c.comments.delete(commentId, opts({ subject, staff, ip })));
    }
    /** Undo the person's own delete, inside Community's two minutes (plan §U.2); Community checks it is theirs. */
    async function restore(subject, commentId, ip) {
        return await call((c) => c.comments.restore(commentId, opts({ subject, ip })));
    }
    return { read, upload, add, remove, restore, CommentError };
}

module.exports = { createCommentsClient, CommentError };
