'use strict';

/**
 * /api/v1 on openvibe.pics — OpenVibe.Pics' API. A person is a Network token as a Bearer, or this site's session (a
 * session write must come from openvibe.pics itself). App, agent and service tokens are refused: a picture is
 * somebody's own. Signed-out uploads answer only when MEDIAHUB_PICS_ANONYMOUS=1.
 *
 *   POST   /images                       person    upload: the picture is the body (Content-Type image/*);
 *                                                  X-Title and X-Filename headers (URI-encoded) are optional
 *   GET    /images/:slug                 anyone    a picture's metadata and links (hidden: uploader and staff only)
 *   PATCH  /images/:slug                 uploader  { title, description, alt }
 *   POST   /images/:slug/describe        uploader  OpenVibe.AI drafts its alt text, a caption and tags (the picture
 *                                                  goes to OpenVibe.AI; only on this call)
 *   DELETE /images/:slug                 uploader  (signed out: the X-Delete-Key header from the upload)
 *   POST   /images/:slug/reports         anyone    { reason, note }
 *   GET    /me/images?before=            person    your pictures, newest first
 *   GET    /albums                       person    your albums
 *   POST   /albums                       person    { title, description }
 *   GET    /albums/:slug                 anyone    an album and its pictures
 *   POST   /albums/:slug/images          owner     { image: slug }
 *   DELETE /albums/:slug/images/:image   owner
 *   DELETE /albums/:slug                 owner     (the pictures stay)
 *
 * Refusals are RFC 9457 problem+json with a stable code (pics.*).
 */
const express = require('express');
const contracts = require('openvibe-contracts');
const { asyncRouter } = require('../http/router');
const { sameOrigin } = require('../http/principal');
const store = require('./store');
const contentLabels = require('../labels');
const gallery = require('./gallery');
const { createCommentsClient } = require('./comments-client');

function createPicsApi(ctx) {
    const { config, s, principal, limits } = ctx;
    const pics = ctx.pics;
    const cfg = config.pics;
    const r = asyncRouter();
    const comments = createCommentsClient({ fetchImpl: ctx.fetchImpl || globalThis.fetch });
    const problem = (req, res, status, code, detail) => contracts.http.sendProblem(res, status, code, { detail, ctx: req.ov });

    r.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    r.use(principal.middleware);

    const whoOf = (req) => (req.principal.kind === 'user'
        ? { requester: req.principal.requester, staff: pics.isStaff({ kind: 'user', role: req.principal.role || (req.principal.claims && req.principal.claims.role) }), ip: req.ip }
        : { ip: req.ip });

    /** A person may act; signed out only where `anonymousOk`; app tokens never. Session writes come from this site. */
    function gate({ anonymousOk = false } = {}) {
        return (req, res, next) => {
            const p = req.principal;
            if (p.kind !== 'user' && p.kind !== 'anonymous') return problem(req, res, 403, 'pics.person_required', 'Pictures belong to a person; an app, agent or service token cannot upload or change them.');
            if (p.kind === 'anonymous' && !anonymousOk) return problem(req, res, 401, 'token.required', 'Sign in at openvibe.pics, or send a person\'s Network token as a Bearer.');
            if (p.viaSession && req.method !== 'GET' && !sameOrigin(req, cfg.url)) return problem(req, res, 403, 'request.cross_site', 'A signed-in request that changes something must come from openvibe.pics itself.');
            return next();
        };
    }
    const person = gate();
    const anyone = gate({ anonymousOk: true });
    const header = (req, name, max) => { try { return decodeURIComponent(String(req.get(name) || '')).slice(0, max); } catch { return ''; } };

    async function load(req, res) {
        const slug = String(req.params.slug || '');
        const row = pics.isSlug(slug) ? await store.imageBySlug(s, slug) : null;
        if (!row) { problem(req, res, 404, 'pics.not_found', 'No such picture.'); return null; }
        if (row.state === 'removed') { problem(req, res, 410, 'pics.taken_down', 'This picture was taken down.'); return null; }
        if (!pics.canSee(row, whoOf(req))) { problem(req, res, 404, 'pics.not_found', 'No such picture.'); return null; }
        const viewer = req.principal.kind === 'user' ? { kind: 'user', subject: req.principal.requester.slice(5) } : req.viewer;
        if (!await ctx.sharing.canView(viewer, 'picture', row.id)) { problem(req, res, 404, 'pics.not_found', 'No such picture.'); return null; }
        return row;
    }
    async function loadOwn(req, res) {
        const row = await load(req, res);
        if (!row) return null;
        if (!pics.isOwner(row, whoOf(req))) { problem(req, res, 403, 'pics.not_yours', 'Only the person who uploaded this picture can change it.'); return null; }
        return row;
    }

    r.use('/uploads', require('./resumable').resumable(ctx, { person, problem, whoOf }));

    r.get('/images/duplicate', person, async (req, res) => {
        const hash = String(req.query.sha256 || '').toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(hash)) return problem(req, res, 400, 'pics.hash_invalid', 'Send a SHA-256 digest.');
        const row = await store.ownedByHash(s, whoOf(req).requester, hash);
        return res.json(row ? { duplicate: true, object: { id: row.id, name: row.title || row.slug, date: row.created_at,
            address: `${cfg.url}/i/${row.slug}`, url: `${cfg.url}/i/${row.slug}` }, image: pics.toWire(row, { owner: true }) } : { duplicate: false });
    });

    // The JSON copy carries the same training signal as the public picture page. The gallery is
    // one response: a single uploader without a fresh yes means the whole response says no.
    async function trainingHeader(res, rows) {
        const reader = ctx.picsAiTraining;
        if (!reader?.enabled || !rows.length) return;
        const owners = [...new Set(rows.map(row => row.owner))];
        let yes;
        try { yes = await reader.trainable(owners); } catch { /* no fresh answer */ }
        if (owners.some(owner => !yes?.has(owner))) require('openvibe-shared/agent-layer').noTraining(res);
    }
    r.get('/gallery', async (req, res) => {
        const result = await gallery.browse(s, req.query);
        await trainingHeader(res, result.rows);
        return res.json({ pictures: result.rows.map((row) => gallery.wire(pics, row)), next: result.next, sort: result.sort });
    });
    r.get('/pictures/:id', async (req, res) => {
        const row = await store.imageById(s, String(req.params.id));
        const viewer = req.principal.kind === 'user' ? { kind: 'user', subject: req.principal.requester.slice(5) } : req.viewer;
        if (!row || !pics.canSee(row, whoOf(req)) || !await ctx.sharing.canView(viewer, 'picture', row.id)) return problem(req, res, 404, 'pics.not_found', 'No such picture.');
        const extra = gallery.isPublic(row) ? await gallery.counts(s, row.id) : {};
        await trainingHeader(res, [row]);
        return res.json({ ...pics.toWire(row, { owner: pics.isOwner(row, whoOf(req)) }), ...extra });
    });
    r.post('/images/:slug/publication', person, express.json({ limit: '8kb' }), limits.budget('pics.image.write'), async (req, res) => {
        const row = await loadOwn(req, res);
        if (!row) return;
        const viewer = { kind: 'user', subject: req.principal.requester.slice(5), username: req.principal.username };
        const result = await gallery.publish(ctx, row, viewer, req.body || {});
        if (result.error) return problem(req, res, 422, 'pics.publication_invalid', result.error);
        return res.json(pics.toWire(await store.imageById(s, row.id), { owner: true }));
    });
    r.put('/images/:slug/like', person, limits.budget('pics.image.write'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        if (!gallery.isPublic(row)) return problem(req, res, 404, 'pics.not_found', 'No public picture.');
        await s.db.query(`INSERT INTO pics_likes (image_id, actor) SELECT i.id, $2 FROM pics_images i WHERE i.id = $1 AND ${gallery.PUBLIC} ON CONFLICT DO NOTHING`, [row.id, whoOf(req).requester]);
        return res.json(await gallery.counts(s, row.id));
    });
    r.delete('/images/:slug/like', person, limits.budget('pics.image.write'), async (req, res) => {
        const row = await load(req, res);
        if (!row || !gallery.isPublic(row)) return row ? problem(req, res, 404, 'pics.not_found', 'No public picture.') : undefined;
        await s.db.query('DELETE FROM pics_likes WHERE image_id = $1 AND actor = $2', [row.id, whoOf(req).requester]);
        return res.json(await gallery.counts(s, row.id));
    });

    // ── Upload: the raw picture is the body ─────────────────
    const rawBody = express.raw({ type: () => true, limit: Math.max(cfg.maxImageBytes, cfg.anonymousMaxImageBytes) + 1 });
    r.post('/images', anyone, limits.budget('pics.image.upload'), (req, res, next) => rawBody(req, res, (err) => {
        if (err && err.type === 'entity.too.large') return problem(req, res, 413, 'pics.too_large', `A picture can be up to ${Math.round(cfg.maxImageBytes / 1024 / 1024)} MB.`);
        return next(err);
    }), async (req, res) => {
        if (req.principal.kind === 'anonymous' && !cfg.anonymous) return problem(req, res, 401, 'pics.sign_in_required', 'Sign in with OpenVibe to upload pictures.');
        if (!/^image\//i.test(String(req.get('content-type') || ''))) return problem(req, res, 415, 'pics.not_an_image', 'Send the picture as the body, with its image/* Content-Type.');
        const out = await pics.upload(whoOf(req), { buffer: Buffer.isBuffer(req.body) ? req.body : null, name: header(req, 'x-filename', 200) }, { title: header(req, 'x-title', 200), audience: req.get('x-share-audience') || undefined, keepBoth: req.get('x-keep-both') === '1' });
        if (!out.ok) return problem(req, res, out.status, out.code, out.detail);
        res.set('Location', `/api/v1/images/${out.image.slug}`);
        // The same picture again: 200 with the one the person already has (duplicate: true), nothing stored twice.
        if (out.duplicate) return res.status(200).json({ ...pics.toWire(out.image, { owner: true }), duplicate: true });
        return res.status(201).json({ ...pics.toWire(out.image, { owner: true }), ...(out.deleteKey ? { delete_key: out.deleteKey, delete_url: `${cfg.url}/i/${out.image.slug}/delete?key=${out.deleteKey}` } : {}),
            ...(out.similar ? { similar_to: `${cfg.url}/i/${out.similar.slug}` } : {}) });
    });

    r.use(express.json({ limit: '64kb' }));

    r.get('/share-defaults/:kind', person, async (req, res) => {
        const kind = String(req.params.kind || '');
        if (!['picture', 'album'].includes(kind)) return problem(req, res, 404, 'share.kind', 'No such share kind.');
        return res.json({ kind, audience: await ctx.sharing.defaultAudience(whoOf(req).requester, kind) });
    });
    r.put('/share-defaults/:kind', person, async (req, res) => {
        const kind = String(req.params.kind || '');
        const audience = String((req.body || {}).audience || '');
        if (!['picture', 'album'].includes(kind) || !ctx.sharing.AUDIENCES.includes(audience)) return problem(req, res, 422, 'share.default_invalid', 'Choose Everyone, Anyone with the link, Specific people, or Only me.');
        const owner = whoOf(req).requester;
        await ctx.sharing.setDefaultAudience(owner, kind, audience);
        const changed = req.body && req.body.apply === true ? await ctx.sharing.applyDefault(owner, kind, audience) : 0;
        return res.json({ kind, audience, changed });
    });

    const commentAnswer = (res, result) => res.status(result.status).json(result.body);
    r.get('/images/:slug/comments', async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        return commentAnswer(res, await comments.read(row.id, req.viewer.token, req.query, req.ip));
    });
    r.post('/images/:slug/comments', person, limits.budget('pics.image.write'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        const b = req.body || {};
        if (!Array.isArray(b.attachments || []) || (b.attachments || []).length > 4)
            return problem(req, res, 400, 'pics.comment.attachments', 'Attach up to four files');
        return commentAnswer(res, await comments.add(row.id, req.viewer.token,
            { message: b.message, parent_id: b.parent_id || null, attachments: b.attachments || [] }, req.ip));
    });
    const commentFile = express.raw({ type: 'application/octet-stream', limit: '16mb' });
    r.post('/images/:slug/comment-attachments', person, limits.budget('pics.image.upload'), commentFile, async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        if (!Buffer.isBuffer(req.body) || !req.body.length) return problem(req, res, 400, 'pics.comment.file', 'Choose a file');
        return commentAnswer(res, await comments.upload(row.id, req.viewer.token, req.body,
            String(req.get('x-file-name') || 'file').slice(0, 255), String(req.get('x-file-mime') || 'application/octet-stream').slice(0, 100), req.ip));
    });
    r.delete('/images/:slug/comments/:commentId', person, limits.budget('pics.image.write'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        if (!/^\d{1,15}$/.test(req.params.commentId)) return problem(req, res, 400, 'pics.comment.id', 'Invalid comment');
        return commentAnswer(res, await comments.remove(req.params.commentId, req.viewer.token, req.ip));
    });

    r.get('/images/:slug/bytes', person, async (req, res) => {
        const row = await load(req, res);
        if (!row) return;
        const got = await ctx.media.bytes(row.object_id);
        if (!got.ok) {
            const busy = require('../http/media-busy');
            if (busy.isMediaBusy(got)) {
                busy.busyHeaders(res, got);
                return problem(req, res, 503, 'pics.media_busy', 'OpenVibe.Media is busy. Try again in a moment.');
            }
            return problem(req, res, 502, 'pics.storage', 'Picture storage is unavailable.');
        }
        res.set({ 'Content-Type': row.mime_type, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store' });
        return res.send(Buffer.from(await got.res.arrayBuffer()));
    });

    r.get('/images/:slug', async (req, res) => {
        const row = await load(req, res);
        if (!row) return undefined;
        return res.json(pics.toWire(row, { owner: pics.isOwner(row, whoOf(req)) }));
    });

    r.patch('/images/:slug', person, limits.budget('pics.image.write'), async (req, res) => {
        const row = await loadOwn(req, res);
        if (!row) return undefined;
        const b = req.body || {};
        // L1: the uploader labels the picture; a suggestion they confirm leaves `suggested`. A label never hides it.
        const nextLabels = b.labels !== undefined ? contentLabels.parseLabels(b.labels) : undefined;
        if (nextLabels === null) return problem(req, res, 422, 'pics.labels_invalid', `labels must be a list of: ${contentLabels.LABELS.join(', ')}`);
        return res.json(pics.toWire(await pics.edit(row, { title: b.title, description: b.description, alt: b.alt, labels: nextLabels }), { owner: true }));
    });

    r.post('/images/:slug/describe', person, limits.budget('pics.image.describe'), async (req, res) => {
        const row = await loadOwn(req, res);
        if (!row) return undefined;
        const out = await ctx.picsDescribe.describe(row);
        if (!out.ok) return problem(req, res, out.status, out.code, out.detail);
        return res.json(pics.toWire(out.row, { owner: true }));
    });

    r.delete('/images/:slug', anyone, limits.budget('pics.image.write'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return undefined;
        if (!(pics.isOwner(row, whoOf(req)) || pics.deleteKeyMatches(row, String(req.get('x-delete-key') || '')))) return problem(req, res, 403, 'pics.not_yours', 'Only the person who uploaded this picture can delete it.');
        // A deleted picture leaves the owner's Find too (plan 3.3c); best effort, it never holds up the delete.
        if (row.find_later_at && ctx.picsFindLater) await ctx.picsFindLater.off(row, req.viewer).catch(() => null);
        await pics.remove(row);
        return res.status(204).end();
    });

    r.post('/images/:slug/reports', anyone, limits.budget('pics.report.create'), async (req, res) => {
        const row = await load(req, res);
        if (!row) return undefined;
        const who = whoOf(req);
        const b = req.body || {};
        const out = await pics.report(row, { reporter: who.requester || pics.addressId(who.ip), reason: String(b.reason || ''), note: b.note });
        if (!out.ok) return problem(req, res, out.status, out.code, out.detail);
        return res.status(out.added ? 201 : 200).json({ reported: true, already: !out.added, hidden: out.hidden });
    });

    r.get('/me/images', person, async (req, res) => {
        const before = /^pic_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(req.query.before || '')) ? String(req.query.before) : null;
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 48));
        const out = await store.imagesOf(s, whoOf(req).requester, { limit, before });
        return res.json({ images: out.rows.map((x) => pics.toWire(x, { owner: true })), next: out.next, usage: await store.usageOf(s, whoOf(req).requester), quota_bytes: cfg.quotaBytes });
    });

    // ── Albums ──────────────────────────────────────────────
    const albumWire = (a, images) => ({ id: a.id, slug: a.slug, title: a.title, description: a.description, audience: a.audience || 'public', url: `${cfg.url}/a/${a.slug}`, created_at: a.created_at, updated_at: a.updated_at, ...(images ? { images } : { image_count: Number(a.image_count || 0) }) });
    async function ownAlbum(req, res) {
        const slug = String(req.params.slug || '');
        const a = pics.isSlug(slug) ? await store.albumBySlug(s, slug) : null;
        if (!a || a.owner !== whoOf(req).requester) { problem(req, res, 404, 'pics.album_not_found', 'No such album of yours.'); return null; }
        return a;
    }

    r.get('/albums', person, async (req, res) => res.json({ albums: (await store.albumsOf(s, whoOf(req).requester)).map((a) => albumWire(a)) }));

    r.post('/albums', person, limits.budget('pics.album.create'), async (req, res) => {
        const out = await pics.createAlbum(whoOf(req).requester, req.body || {});
        if (!out.ok) return problem(req, res, out.status, out.code, out.detail);
        res.set('Location', `/api/v1/albums/${out.album.slug}`);
        return res.status(201).json(albumWire(out.album, []));
    });

    r.get('/albums/:slug', async (req, res) => {
        const slug = String(req.params.slug || '');
        const a = pics.isSlug(slug) ? await store.albumBySlug(s, slug) : null;
        if (!a) return problem(req, res, 404, 'pics.album_not_found', 'No such album.');
        const owner = a.owner === whoOf(req).requester;
        if (!owner && ctx.sharing && await ctx.sharing.shareOf('album', a.id).catch(() => null) && !await ctx.sharing.canView(req.viewer, 'album', a.id).catch(() => false)) return problem(req, res, 404, 'pics.album_not_found', 'No such album.');
        const viewer = req.principal.kind === 'user' ? { kind: 'user', subject: req.principal.requester.slice(5) } : req.viewer;
        const images = await store.albumImages(s, a.id, { visibleOnly: !owner });
        const visible = owner ? images : (await Promise.all(images.map(async (image) => await ctx.sharing.canView(viewer, 'picture', image.id) ? image : null))).filter(Boolean);
        return res.json(albumWire(a, visible.map((image) => pics.toWire(image, { owner }))));
    });

    r.post('/albums/:slug/images', person, limits.budget('pics.image.write'), async (req, res) => {
        const a = await ownAlbum(req, res);
        if (!a) return undefined;
        const imgSlug = String((req.body || {}).image || '');
        const img = pics.isSlug(imgSlug) ? await store.imageBySlug(s, imgSlug) : null;
        if (!img || !pics.isOwner(img, whoOf(req)) || img.state === 'removed') return problem(req, res, 422, 'pics.not_yours', 'image: the slug of one of your pictures');
        const out = await pics.addToAlbum(a, img);
        if (!out.ok) return problem(req, res, out.status, out.code, out.detail);
        return res.status(204).end();
    });

    r.delete('/albums/:slug/images/:image', person, limits.budget('pics.image.write'), async (req, res) => {
        const a = await ownAlbum(req, res);
        if (!a) return undefined;
        const img = pics.isSlug(req.params.image) ? await store.imageBySlug(s, String(req.params.image)) : null;
        if (img) await store.removeFromAlbum(s, a.id, img.id);
        return res.status(204).end();
    });

    r.delete('/albums/:slug', person, limits.budget('pics.image.write'), async (req, res) => {
        const a = await ownAlbum(req, res);
        if (!a) return undefined;
        await store.deleteAlbum(s, a.id);
        return res.status(204).end();
    });

    r.use((req, res) => problem(req, res, 404, 'route.not_found', 'No such API route on openvibe.pics.'));
    return r;
}

module.exports = { createPicsApi };
