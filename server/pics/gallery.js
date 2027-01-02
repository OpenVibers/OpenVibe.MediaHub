'use strict';
/**
 * The public gallery: what OpenVibe.Pics shows when a picture's owner publishes it.
 *
 * A picture is public only when three things agree: its own row says it is listed and active, its audience is
 * Everyone, and the share row says Everyone too. The share row is the authority (openvibe-sdk/share); the listed
 * flag is the owner's opt-in. So a picture stays off the gallery by default, and it leaves the gallery the moment the owner
 * narrows it (server/sharing.js clears the flag) or a moderator hides it.
 */
const { html, raw } = require('../render/html');
const glyphs = require('openvibe-shared/glyphs');
const kit = require('openvibe-shared/kit');
const labelsUi = require('../render/labels-ui');
const PUBLIC = "i.listed = true AND i.state = 'active' AND i.audience = 'public' AND EXISTS (SELECT 1 FROM shares sh WHERE sh.service = 'mediahub' AND sh.kind = 'picture' AND sh.resource_id = i.id AND sh.audience = 'public')";
const isPublic = (row) => Boolean(row.listed && row.state === 'active' && row.audience === 'public');
const tags = (row) => { try { return JSON.parse(row.tags || '[]'); } catch { return []; } };
function parseTags(value) {
    if (!Array.isArray(value) || value.length > 10 || value.some((t) => typeof t !== 'string' || !/^[\p{L}\p{N}_-]{1,32}$/u.test(t))) return null;
    return [...new Set(value.map((t) => t.toLowerCase()))];
}
/** The heading icon the showcase kit puts beside every section title (openvibe-shared/showcase keeps its own copy). */
function headIcon(name) {
    const key = glyphs.NAMES.includes(name) ? name : (glyphs.fromFa ? glyphs.fromFa(name) : null);
    return key && glyphs.path(key) ? `<span class="sc-h-ic" aria-hidden="true">${glyphs.svg(key, { size: 18 })}</span>` : '';
}
/** The order a gallery shows when the address names none: the whole site's is Popular, one author's is New. */
const defaultSort = (by) => (by ? 'new' : 'popular');
function options(query = {}) {
    const by = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(query.by || '')) ? String(query.by) : '';
    return { by, sort: ['popular', 'new', 'rising'].includes(query.sort) ? query.sort : defaultSort(by),
        q: String(query.q || '').trim().slice(0, 120), tag: String(query.tag || '').trim().toLowerCase().slice(0, 32),
        offset: Math.min(10000, Math.max(0, parseInt(query.cursor, 10) || 0)), limit: Math.min(30, Math.max(1, parseInt(query.limit, 10) || 30)) };
}
async function browse(s, query) {
    const o = options(query);
    const order = o.sort === 'new' ? 'published_at DESC, id DESC' : o.sort === 'rising' ? 'recent_likes DESC, published_at DESC, id DESC' : 'likes DESC, views DESC, published_at DESC, id DESC';
    const rows = await s.db.many(`SELECT * FROM (SELECT i.*,
        (SELECT count(*)::int FROM pics_likes l WHERE l.image_id = i.id) AS likes,
        (SELECT count(*)::int FROM pics_views v WHERE v.image_id = i.id) AS views,
        (SELECT count(*)::int FROM pics_likes l WHERE l.image_id = i.id AND l.created_at > $5::timestamptz) AS recent_likes
        FROM pics_images i WHERE ${PUBLIC}
        AND ($6 = '' OR i.owner = 'user:' || $6)
        AND ($1 = '' OR position(lower($1) in lower(i.title || ' ' || i.description || ' ' || i.tags)) > 0)
        AND ($2 = '' OR i.tags::jsonb @> jsonb_build_array($2::text))) g
        ORDER BY ${order} LIMIT $3 OFFSET $4`, [o.q, o.tag, o.limit + 1, o.offset, new Date(s.now() - 86400000).toISOString(), o.by]);
    return { rows: rows.slice(0, o.limit), next: rows.length > o.limit ? String(o.offset + o.limit) : null, ...o };
}
/** At render, the same gallery predicate proves which exact objects still carry a public ref. */
async function publicViewRefs(s, rows) {
    const ids = rows.filter((row) => row.object_id).map((row) => row.id);
    if (!ids.length) return new Map();
    const current = await s.db.many(`SELECT i.id, i.object_id FROM pics_images i WHERE i.id = ANY($1::text[]) AND ${PUBLIC}`, [ids])
        .catch(() => []);
    const found = new Map(current.map((row) => [row.id, row.object_id]));
    return new Map(rows.filter((row) => row.object_id && found.get(row.id) === row.object_id).map((row) => [row.id, row.object_id]));
}
/** Rows read earlier that are still public now; a row no longer in the table is left as it was read. */
async function stillPublic(s, rows) {
    if (!rows.length) return rows;
    const ids = rows.map((row) => row.id);
    const current = await s.db.many(`SELECT i.id FROM pics_images i WHERE i.id = ANY($1::text[]) AND ${PUBLIC}`, [ids])
        .catch(() => null);
    if (!current) return rows;
    const present = await s.db.many('SELECT id FROM pics_images WHERE id = ANY($1::text[])', [ids])
        .catch(() => null);
    if (!present) return rows;
    const publicIds = new Set(current.map((row) => row.id));
    const known = new Set(present.map((row) => row.id));
    return rows.filter((row) => !known.has(row.id) || publicIds.has(row.id));
}
/** Owner and revision in one current local snapshot, on the same explicitly public picture/object. */
async function pictureViewSnapshot(s, row) {
    if (!row.object_id) return null;
    return s.db.maybe(`SELECT i.owner, sh.owner_subject, sh.revision FROM pics_images i
        JOIN shares sh ON sh.service = 'mediahub' AND sh.kind = 'picture' AND sh.resource_id = i.id
        WHERE i.id = $1 AND i.object_id = $2 AND i.listed = true AND i.state = 'active'
          AND i.audience = 'public' AND sh.audience = 'public'`, [row.id, row.object_id]).catch(() => null);
}
async function counts(s, id) {
    return s.db.maybe(`SELECT (SELECT count(*)::int FROM pics_likes WHERE image_id = $1) AS likes,
        (SELECT count(*)::int FROM pics_views WHERE image_id = $1) AS views`, [id]);
}
async function publish(ctx, row, viewer, input) {
    if (typeof input.listed !== 'boolean') return { error: 'Choose whether to publish this picture.' };
    const parsed = input.tags === undefined ? tags(row) : parseTags(input.tags);
    if (!parsed) return { error: 'Use up to ten tags of 1–32 letters, numbers, underscores or hyphens.' };
    if (input.listed && row.state !== 'active') return { error: 'Only an active picture can be published.' };
    await ctx.s.tx(async () => {
        if (input.listed) await ctx.sharing.setAudience(viewer, 'picture', row.id, 'public');
        await ctx.s.db.query(`UPDATE pics_images SET listed = $2, tags = $3, author_name = $4,
            published_at = CASE WHEN $2 THEN coalesce(published_at, $5::timestamptz) ELSE published_at END WHERE id = $1`,
        [row.id, input.listed, JSON.stringify(parsed), String(viewer.displayName || viewer.username || 'OpenVibe member').slice(0, 100), ctx.s.iso()]);
    });
    return { ok: true };
}
const wire = (pics, row) => ({ ...pics.toWire(row), author: row.author_name || 'OpenVibe member', tags: tags(row), likes: Number(row.likes || 0), views: Number(row.views || 0), published_at: row.published_at });
/** 1234 → "1.2K": counts on a card are read at a glance; the exact number is in the title and the screen-reader text. */
const compact = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K` : String(n)).replace('.0', '');
const glyph = (name, size = 14) => raw(`<span class="ovp-gc-ic" aria-hidden="true">${glyphs.svg(name, { size })}</span>`);
const count = (n, one, many, name) => html`<span class="ovp-gc-n" title="${n} ${n === 1 ? one : many}">${glyph(name)}<span aria-hidden="true">${compact(n)}</span><span class="ovp-sr">${n} ${n === 1 ? one : many}</span></span>`;
/** Where a gallery lives: the whole site's on the home page, one author's on /new-faces?by=, so every link stays in it. */
const scopeOf = (by) => (by ? { path: '/new-faces', params: { by } } : { path: '/', params: {} });
/** The scope's address with the order the person chose; only that scope's own default order stays out of it. */
const sortParam = (sort, by) => (sort && sort !== defaultSort(by) ? { sort } : {});
const scopeHref = (by, sort, extra = {}) => { const scope = scopeOf(by);
    const query = new URLSearchParams({ ...scope.params, ...sortParam(sort, by), ...extra }).toString();
    return query ? `${scope.path}?${query}` : scope.path; };
/** A tag link keeps the author and the order the person chose. */
const tagHref = (t, sort, by = '') => scopeHref(by, sort, { tag: t });
// The picture is a link too (a second way in, out of the tab order); the title is the card's one link a keyboard meets.
// The title and name are cut to one line on a card, so each carries its whole text as a tooltip.
const card = (pics, row, sort, by) => html`<article class="ovp-gallery-card"${row.public_view_ref ? html` data-ov-view="media:object:${row.public_view_ref}"` : ''}${labelsUi.attrs(labelsUi.inForce(row), { owner: row.owner })}><a class="ovp-gc-pic" href="/i/${row.slug}" tabindex="-1"><img src="/i/${row.slug}/thumb.webp" alt="${pics.altOf(row)}" width="${row.width}" height="${row.height}" loading="lazy" decoding="async"></a>
<div class="ovp-gc-body"><h3 class="ovp-gc-title"><a href="/i/${row.slug}" title="${row.title || 'Untitled picture'}">${row.title || 'Untitled picture'}</a></h3>
<p class="ovp-gc-meta"><span class="ovp-gc-by" title="${row.author_name || 'OpenVibe member'}">${row.author_name || 'OpenVibe member'}</span>${count(Number(row.views || 0), 'view', 'views', 'eye')}${count(Number(row.likes || 0), 'like', 'likes', 'heart')}</p>
${tags(row).length ? html`<p class="ovp-gc-tags">${tags(row).map((t) => html`<a class="ovp-tag" href="${tagHref(t, sort, by)}">#${t}</a>`)}</p>` : ''}</div></article>`;
const cards = (pics, rows, sort, by = '') => rows.map((row) => card(pics, row, sort, by));
function render(pics, result) {
    const scope = scopeOf(result.by);
    const href = (sort, cursor = '') => `${scope.path}?${new URLSearchParams({ ...scope.params, sort, q: result.q, tag: result.tag, ...(cursor ? { cursor } : {}) })}`;
    // An author with nothing public yet is not an empty site, and the visitor's own pictures are not theirs to add.
    const empty = result.trainingFiltered
        ? kit.empty({ icon: 'image', title: 'No gallery pictures for this Markdown copy', text: 'See the public gallery in your browser.', action: { href: '/', label: 'See the gallery', icon: 'image' } })
        : result.q || result.tag
        ? kit.empty({ icon: 'search', title: 'No public pictures match yet', text: result.by ? 'Try another word or tag, or see every picture they have published.' : 'Try another word or tag, or see everything published so far.',
            action: { href: scopeHref(result.by, result.sort), label: 'Clear the search', icon: 'image' } })
        : result.by
            ? kit.empty({ icon: 'image', title: 'No public pictures by them yet', text: 'They have not published a picture to the gallery yet.', action: { href: '/', label: 'See the whole gallery', icon: 'image' } })
            : kit.empty({ icon: 'image', title: 'The gallery is waiting for its first picture', text: 'Upload a picture, then choose Publish to gallery on its page. Until you do, it stays out of the gallery.', action: { href: '/mine', label: 'Your pictures', icon: 'image' } });
    return html`<section class="ovp-section sc-sec" aria-labelledby="sc-discover-pictures"><h2 id="sc-discover-pictures">${raw(headIcon('image'))}<span>Discover pictures</span></h2>
<p class="sc-lede">Pictures people chose to share with everyone. An upload stays out of the gallery until its owner publishes it.</p>
<div class="ovp-gallery-bar"><form class="ovp-gallery-search" action="${scope.path}" method="get" role="search">${result.by ? html`<input type="hidden" name="by" value="${result.by}">` : ''}${glyph('search', 17)}<label class="ovp-sr" for="gallery-search">Search pictures and tags</label><input id="gallery-search" name="q" value="${result.q}" type="search" maxlength="120" placeholder="Search pictures or tags">${result.sort !== defaultSort(result.by) ? html`<input type="hidden" name="sort" value="${result.sort}">` : ''}${result.tag ? html`<input type="hidden" name="tag" value="${result.tag}">` : ''}<button type="submit">Search</button></form>
<nav class="ovp-gallery-tabs" aria-label="Gallery order">${['popular', 'new', 'rising'].map((sort) => html`<a href="${href(sort)}" ${sort === result.sort ? raw('aria-current="page"') : ''}>${sort[0].toUpperCase() + sort.slice(1)}</a>`)}</nav></div>
${result.tag ? html`<p class="ovp-gallery-tagged">Tagged <b>#${result.tag}</b> <a href="${href(result.sort).replace(/&?tag=[^&]*/, '')}">Clear</a></p>` : ''}
<div class="ovp-gallery" data-gallery>${cards(pics, result.rows, result.sort, result.by)}</div>
${!result.rows.length ? raw(`<div class="ovp-gallery-empty">${empty}</div>`) : ''}
${result.next ? html`<a class="ovp-btn" data-gallery-next href="${href(result.sort, result.next)}">More pictures</a>` : ''}<p role="status" data-gallery-status></p></section>`;
}
module.exports = { PUBLIC, isPublic, tags, parseTags, options, browse, publicViewRefs, stillPublic, pictureViewSnapshot, counts, publish, wire, cards, render };
