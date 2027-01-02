'use strict';

// A second view of Network's public picture, not another Pics upload. Network is
// consulted for every page and action; Community and Media receive its exact ref.
const { createClient } = require('openvibe-sdk/core');
const { html, raw } = require('../render/html');
const { asyncRouter } = require('../http/router');
const { createCommentsClient } = require('./comments-client');
const { renderThread } = require('openvibe-shared/thread');
const { multipart, readCommentForm } = require('../comments/form');
const { shareButton } = require('../render/html');
const { markAttr } = require('../render/name-mark');
const gallery = require('./gallery');
const ID = /^med_[0-9A-Za-z]{26}$/;
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const viewRef = (p) => `network:avatar:${p.ref.id}`;
const editor = 'https://openvibe.studio/photo';
const LOCK_SHARES = "SELECT resource_id FROM shares WHERE service = 'mediahub' AND kind = 'picture' AND resource_id = ANY($1::text[]) ORDER BY resource_id FOR SHARE";
const LOCK_PICTURES = 'SELECT id FROM pics_images WHERE id = ANY($1::text[]) ORDER BY id FOR SHARE';

function createFaces(ctx, { page, sameSite, signedIn, mustSignIn, budgeted, notFound }) {
    const fetchImpl = ctx.fetchImpl || globalThis.fetch;
    const network = (token) => createClient({ baseUrls: { network: ctx.config.networkInternalUrl }, autoDiscover: false,
        retries: 0, timeoutMs: 4000, fetch: (url, init) => fetchImpl(url, { ...init, redirect: 'error' }), getToken: async () => token || null });
    const call = (path, token, opts = {}) => network(token).json({ service: 'network', path, ...opts });
    const comments = createCommentsClient({ fetchImpl, refOf: (id) => ({ service: 'network', type: 'avatar', id: String(id) }) });
    const r = asyncRouter();
    function valid(p) {
        return p && ID.test(p.object_id) && SUBJECT.test(p.subject) && typeof p.name === 'string'
            && p.url === `https://openvibe.media/o/${p.object_id}` && p.ref?.service === 'network' && p.ref?.type === 'avatar'
            && /^(?:med_[0-9A-Za-z]{26}|[0-9]{1,15})$/.test(p.ref.id);
    }
    async function list(by = '') {
        try {
            const out = await call('/api/v1/profile-pictures', null, { query: by ? { by } : undefined });
            return (out.pictures || []).filter(valid);
        } catch { return null; }
    }
    async function picture(id) {
        if (!ID.test(String(id))) return null;
        try { const p = await call(`/api/v1/profile-pictures/${id}`); return valid(p) ? p : null; }
        catch (err) { if (err.status === 404) return null; throw err; }
    }
    // Gallery rows read earlier in a request, and the Network answer the page is about. Network cannot be held, so it
    // is asked last; the rows are checked against PUBLIC first and their share and picture rows stay locked (FOR
    // SHARE, in the order Sharing writes them) until that answer is in. A face withdrawn during the check is then
    // seen by `last`, and a picture unpublished during `last` waits for this page, so what renders was public at
    // once. Rows that cannot be confirmed (the database failed) are left out; an error from `last` is its own.
    async function heldPublic(rows, last) {
        if (rows?.length) {
            let failed = null;
            try {
                return await ctx.s.tx(async () => {
                    failed = null;
                    const ids = rows.map((row) => row.id);
                    await ctx.s.db.many(LOCK_SHARES, [ids]);
                    await ctx.s.db.many(LOCK_PICTURES, [ids]);
                    const refs = await gallery.publicViewRefs(ctx.s, rows);
                    const kept = rows.filter((row) => refs.has(row.id)).map((row) => ({ ...row, public_view_ref: refs.get(row.id) }));
                    try { return { rows: kept, answer: await last() }; } catch (err) { failed = err; throw err; }
                });
            } catch (err) { if (failed) throw failed; }
        }
        return { rows: [], answer: await last() };
    }
    const login = (back, label, cls = 'ovp-btn') => html`<a class="${cls}" href="/auth/login?next=${encodeURIComponent(back)}">${label}</a>`;
    const follow = (req, p) => req.viewer?.subject === p.subject ? '' : signedIn(req)
        ? html`<form method="post" action="/faces/${p.object_id}/follow"><button class="ovp-btn" type="submit">Follow</button></form>`
        : login(`/faces/${p.object_id}`, 'Follow');
    const faceCards = (req, pictures) => html`<div class="ovp-faces">${pictures.map((p) => html`<article class="ovp-face" data-ov-view="${viewRef(p)}" data-ov-view-creator="${p.subject}">
<a href="/faces/${p.object_id}"><img src="${p.url}?w=640&amp;fmt=webp" width="320" height="320" loading="lazy" alt="${p.name}'s profile picture"></a>
<div class="ovp-face-name"><a href="/new-faces?by=${p.subject}"${markAttr(p)}>${p.name}</a>${follow(req, p)}</div><span data-ov-view-count></span></article>`)}</div>`;
    function renderList(req, pictures, trainingFiltered = false) {
        return html`<section class="ovp-section" aria-labelledby="new-faces"><div class="ovp-section-head"><h2 id="new-faces">New faces</h2><a href="/new-faces">See all</a></div>
<p class="muted">New public profile pictures. One picture and one conversation, here and in the feed.</p>
${pictures === null ? html`<p>New faces could not be loaded. <a href="/new-faces">Try again</a>.</p>` : pictures.length ? faceCards(req, pictures) : html`<p>${trainingFiltered ? 'No profile pictures for this Markdown copy.' : 'No new public profile pictures yet.'}</p>`}</section>`;
    }
    async function homeRows() { return (await list())?.slice(0, 8) ?? null; }
    async function home(req) { return renderList(req, await homeRows()); }
    r.use(['/new-faces', '/faces'], (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
    // The list lives at /new-faces; /faces (what a picture's address suggests) sends people there for good.
    r.get('/faces', (req, res) => {
        const at = req.originalUrl.indexOf('?');
        res.redirect(301, `/new-faces${at < 0 ? '' : req.originalUrl.slice(at)}`);
    });
    r.get('/new-faces', async (req, res) => {
        const by = String(req.query.by || '');
        if (by && !SUBJECT.test(by)) return notFound(req, res);
        const more = by ? await gallery.browse(ctx.s, { ...req.query, by }) : null;
        let pictures;
        if (more) ({ rows: more.rows, answer: pictures } = await heldPublic(more.rows, () => list(by)));
        else pictures = await list(by);
        return page(req, res, { title: by ? 'More by them' : 'New faces', train: false,
            sharedScripts: ['ov-views.js'], body: html`${renderList(req, pictures)}${more ? html`<h2>More public pictures by them</h2>${raw(gallery.render(ctx.pics, more))}` : ''}` });
    });
    r.get('/faces/:id', async (req, res) => {
        let p = await picture(req.params.id);
        if (!p) return notFound(req, res);
        const token = req.viewer?.token;
        const [discussion, reactions, followed, theirs] = await Promise.all([
            comments.read(p.ref.id, token, { sort: req.query.sort, after: req.query.after }, req.ip),
            comments.sections(p.ref.id, token, req.ip),
            signedIn(req) ? call(`/api/v1/follows/channel/${p.subject}`, token).catch(() => null) : null,
            gallery.browse(ctx.s, { by: p.subject, sort: 'new', limit: 6 }).catch(() => null),
        ]);
        const counts = reactions.body?.sections?.item;
        const liked = counts?.mine === 1;
        const owner = req.viewer?.subject === p.subject;
        const staff = signedIn(req) && ctx.pics.isStaff(req.viewer);
        const base = `/faces/${p.object_id}`;
        const expandedId = /^\d{1,15}$/.test(String(req.query.replies || '')) ? String(req.query.replies) : null;
        const belongs = expandedId && discussion.body?.comments?.some((c) => String(c.id) === expandedId);
        const more = belongs ? await comments.replies(p.ref.id, token, expandedId, req.ip) : null;
        // Do not render a public snapshot withdrawn while the other services answered: the face and "More new
        // faces" are asked last (inside the gallery lock when there are rows), so neither shows a withdrawn face.
        let newest;
        const recheck = async () => {
            const [face, faces] = await Promise.all([picture(req.params.id), list()]);
            newest = faces;
            return face;
        };
        if (theirs) ({ rows: theirs.rows, answer: p } = await heldPublic(theirs.rows, recheck));
        else p = await recheck();
        if (!p) return notFound(req, res);
        const others = (newest || []).filter((f) => f.object_id !== p.object_id).slice(0, 8);
        const btn = 'ovk-btn ovk-btn--quiet';
        const undoId = signedIn(req) && /^\d{1,15}$/.test(String(req.query.deleted || '')) ? String(req.query.deleted) : null;
        const undo = undoId ? html`<form method="post" action="${base}/comments/restore" role="status"><input type="hidden" name="comment_id" value="${undoId}"><span>Comment deleted.</span><button class="ovp-btn" type="submit">Undo</button><small>You can bring it back for two minutes.</small></form>` : '';
        const thread = discussion.status === 200 ? renderThread({ answer: discussion.body, base,
            remove: `${base}/comments/delete`, replyId: req.query.reply, expandedId: belongs ? expandedId : null,
            expandedReplies: more?.status === 200 ? more.body.replies : null,
            post: `${base}/comments`, signedIn: signedIn(req) && discussion.body.viewer?.can_comment !== false, sort: req.query.sort === 'new' ? 'new' : 'top' })
            : '<section id="comments"><h2>Comments</h2><p>Comments are unavailable right now.</p></section>';
        return page(req, res, { title: `${p.name}'s profile picture`, train: false,
            styles: ['kit.css', 'thread.css', 'thread-inline.css'], scripts: ['js/comments.js'], sharedScripts: ['kit-web.js', 'ov-thread.js', 'ov-views.js'],
            body: html`<div class="ovp-face-page">
<figure class="ovp-face-picture" data-ov-view-open="${viewRef(p)}" data-ov-view-creator="${p.subject}"><img src="${p.url}" width="640" height="640" alt="${p.name}'s profile picture"></figure>
<div class="ovp-face-side">
<div class="ovp-face-who"><h1${markAttr(p)}>${p.name}</h1><p class="muted">New profile picture</p>
<p class="ovp-face-links"><a href="https://openvibe.network/u/${p.subject}">Their channel</a><a href="/new-faces?by=${p.subject}">More by them</a></p></div>
<div class="ovp-face-actions">${signedIn(req) ? html`<form method="post" action="${base}/like"><input type="hidden" name="value" value="${liked ? '0' : '1'}"><button class="${btn}" type="submit" aria-pressed="${liked}">${liked ? 'Liked' : 'Like'}${counts ? ` · ${counts.up}` : ''}</button></form>` : login(base, 'Like', btn)}
${owner ? '' : signedIn(req) ? html`<form method="post" action="${base}/follow"><input type="hidden" name="following" value="${followed?.following ? '0' : '1'}"><button class="${btn}" type="submit">${followed?.following ? 'Following · Unfollow' : 'Follow'}</button></form>` : login(base, 'Follow', btn)}
${raw(shareButton({ url: `${ctx.config.pics.url}${base}`, title: `${p.name}'s profile picture`, cls: btn }))}
<a class="${btn}" href="${editor}">Make one like it</a>
${owner || staff ? html`<form method="post" action="${base}/withdraw"><button class="${btn}" type="submit">Remove from both public pages</button></form>` : ''}</div>
<p class="ovp-face-views"><span data-ov-view-count="${viewRef(p)}"></span></p>
<div data-ovc-skin="flat">${undo}${raw(thread)}</div></div></div>
${others.length ? html`<section class="ovp-section" aria-labelledby="more-faces"><div class="ovp-section-head"><h2 id="more-faces">More new faces</h2><a href="/new-faces">See all</a></div>${faceCards(req, others)}</section>` : ''}
${theirs?.rows?.length ? html`<section class="ovp-section" aria-labelledby="more-by"><div class="ovp-section-head"><h2 id="more-by">More by ${p.name}</h2><a href="/new-faces?by=${p.subject}">See all</a></div><div class="ovp-gallery">${gallery.cards(ctx.pics, theirs.rows, 'new', p.subject)}</div></section>` : ''}` });
    });
    const guard = [mustSignIn('Sign in to interact with a picture.'), budgeted('pics.image.write')];
    async function current(req, res) {
        if (!sameSite(req, res, `/faces/${req.params.id}`)) return null;
        const p = await picture(req.params.id);
        if (!p) notFound(req, res);
        return p;
    }
    const failure = (req, res, status, text) => page(req, res, { title: 'Could not save that', body: html`<h1>Could not save that</h1><p>${text}</p><a href="/faces/${req.params.id}">Back to the picture</a>` }, status);
    r.post('/faces/:id/like', ...guard, async (req, res) => {
        const p = await current(req, res); if (!p) return;
        if (!['0', '1'].includes(req.body.value)) return failure(req, res, 400, 'Choose like or unlike.');
        const result = await comments.react(p.ref.id, req.viewer.token, Number(req.body.value), req.ip);
        if (result.status !== 200) return failure(req, res, result.status, result.body.error);
        res.redirect(303, `/faces/${p.object_id}`);
    });
    r.post('/faces/:id/follow', ...guard, async (req, res) => {
        const p = await current(req, res); if (!p) return;
        try {
            await call(`/api/v1/me/follows/channel/${p.subject}`, req.viewer.token, { method: req.body.following === '0' ? 'DELETE' : 'PUT', json: {} });
            res.redirect(303, `/faces/${p.object_id}`);
        } catch (err) { return failure(req, res, err.status || 503, 'The follow could not be saved.'); }
    });
    r.post('/faces/:id/withdraw', ...guard, async (req, res) => {
        const p = await current(req, res); if (!p) return;
        try {
            await call(`/api/v1/profile-pictures/${p.object_id}`, req.viewer.token, { method: 'DELETE' });
            res.redirect(303, '/new-faces');
        } catch (err) { return failure(req, res, err.status || 503, 'The picture could not be removed.'); }
    });
    r.post('/faces/:id/comments', ...guard, multipart, async (req, res) => {
        const p = await current(req, res); if (!p) return;
        let form;
        try { form = await readCommentForm(req); } catch (err) { return failure(req, res, 422, err.message); }
        const attachments = [];
        for (const file of form.files) {
            const uploaded = await comments.upload(p.ref.id, req.viewer.token, Buffer.from(await file.arrayBuffer()), file.name, file.type, req.ip);
            if (uploaded.status !== 201) return failure(req, res, uploaded.status, uploaded.body.error);
            attachments.push(uploaded.body.attachment);
        }
        const result = await comments.add(p.ref.id, req.viewer.token, { message: form.message, parent_id: form.parent_id, attachments }, req.ip);
        if (result.status !== 201) return failure(req, res, result.status, result.body.error);
        res.redirect(303, `/faces/${p.object_id}#comments`);
    });
    for (const action of ['delete', 'restore']) r.post(`/faces/:id/comments/${action}`, ...guard, async (req, res) => {
        const p = await current(req, res); if (!p) return;
        const id = String(req.body.comment_id || '');
        if (!/^\d{1,15}$/.test(id)) return failure(req, res, 400, 'Invalid comment');
        const result = await comments[action === 'delete' ? 'remove' : 'restore'](id, req.viewer.token, req.ip);
        if (result.status !== 200) return failure(req, res, result.status, result.body.error);
        res.redirect(303, `/faces/${p.object_id}${action === 'delete' && result.body.undo ? `?deleted=${id}` : ''}#comments`);
    });
    return { router: r, home, homeRows, renderList, list, picture, heldPublic };
}

module.exports = { createFaces };
