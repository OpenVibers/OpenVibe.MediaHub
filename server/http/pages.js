'use strict';

/**
 * The pages of openvibe.download.
 *
 *   /                    what this is, the safety rules and how to sign in
 *   /files               your drive: folders, files, the usage bar, the upload form
 *   /files/:id           one file: its details, a share link, delete
 *   /files/:id/download  its bytes
 *   /s/:slug             a share link: what it is, who shared it, expiry, Download and Report
 *   /staff               the report queue (OpenVibe staff)
 *   /safety              the rules, what is not allowed, how reports work, the abuse contact
 *   /updates             the update log
 *
 * Every page works without JavaScript and is server-rendered through openvibe-shared/shell: the upload form, the
 * share form and the report form are plain POSTs. The one script is the chunked upload's progress meter
 * (public/js/upload.js), and the plain form submits by itself when it is not there.
 *
 * A signed-in write must come from openvibe.download itself (same-origin), exactly as in the API, and the form
 * takes the same per-caller budget as the API route it stands for, so it is not a way round a limit.
 *
 * Nothing here is hand-written copy about a file: a file's name is what its owner typed, escaped by the `html`
 * template and nothing else. No file's bytes are ever rendered into a page.
 */
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const ovServe = require('openvibe-shared/serve');
const frame = require('openvibe-shared/frame');
const showcase = require('openvibe-shared/showcase');
const kit = require('openvibe-shared/kit');
const cache = require('openvibe-shared/cache-policy');
const seo = require('openvibe-shared/seo');
const { asyncRouter } = require('./router');
const { createDiscoveryRoutes, homeJsonLd, homeDescription } = require('./discovery');
const { TWIN_PATHS } = require('../drive/agent-pages');
const { sameOrigin } = require('./principal');
const { html, raw, table, notice, time, badge, shareButton, askAgent } = require('../render/html');
const { markAttr, handleSpelling } = require('../render/name-mark');
const { send } = require('../render/layout');
const rules = require('../drive/rules');
const ui = require('../drive/ui');
const { isStaff } = require('../drive/staff');
const { boundaryOf, readFormData } = require('./form-upload');

const SITE_NAME = 'OpenVibe.Download';   // these pages serve openvibe.download (MediaHub is the repository, not a name people see)
const TAGLINE = 'Your files, shared on your terms.';
const ABUSE_EMAIL = 'abuse@openvibe.network';
const DMCA_EMAIL = 'dmca@openvibe.network';

/** The rules, word for word: shown on / and /safety, so the two can never drift. */
const SAFETY_RULES = [
    'Anything you would not put in a public square does not belong here. This is a private drive with share links, not a place to hide.',
    'No malware, no phishing, no cracked software, no keygens, no "free" accounts.',
    'No child sexual abuse material, and nothing that sexualises minors. That is reported to the authorities, not just deleted.',
    'No content you do not have the right to share — pirated films, albums, books and software are removed when they are reported.',
    'Every download needs a signed-in OpenVibe account, and every share carries the name of the person who made it.',
];
const REPORT_NOTE = 'Every share page has a Report form. Three different people reporting a share — or one report of illegal content — suspends it at once and puts it in front of OpenVibe staff.';

/**
 * The home's picture (MOTION-1, 2026-11-02: it drew the generic aura): the drive in miniature. A folder and a video in
 * your files, and the video's share link: who may open it, when it ends, how often it was downloaded, and the button
 * that takes it back. Every line is something the drive really does.
 */
function driveScene() {
    const ic = (n) => kit.icon(n);
    return `<div class="dl-scene" aria-hidden="true">
<div class="dl-files"><div class="dl-files-head"><b>Your files</b><span>25 GB free</span></div>
<div class="dl-file">${ic('folder')}<span><b>Trip to Lisbon</b><small>12 files</small></span></div>
<div class="dl-file is-on">${ic('video')}<span><b>holiday-cut.mp4</b><small>1.2 GB</small></span>${ic('link')}</div></div>
<div class="dl-share"><div class="dl-share-url">${ic('link')}<span>openvibe.download/s/k3x9…</span></div>
<div class="dl-share-row">${ic('user')}<span>sam, riley</span></div>
<div class="dl-share-row">${ic('clock')}<span>ends in 7 days</span></div>
<div class="dl-share-foot"><span>${ic('download')} 3 downloads</span><span class="dl-share-btn">Take back</span></div></div>
</div>`;
}

function createPageRoutes(ctx) {
    const { config, s, drive, uploads, media, syncKeys, drops, sharing, mediaViews } = ctx;
    const r = asyncRouter();
    // The pages' forms are web forms (no JavaScript): urlencoded text, and one multipart file upload whose body the
    // upload route reads itself. The JSON parser is deliberately absent here.
    r.use(express.urlencoded({ extended: false, limit: '64kb' }));
    // Revalidated on every view, as Video's and Pics' guest pages are (server/video/layout.js GUEST_HTML): Cloudflare drops
    // `Vary`, so a guest copy kept in the browser would hide a sign-in.
    const PUBLIC_CACHE = 'public, max-age=0, must-revalidate';
    // The public pages name their Markdown twin (openvibe-shared/agent-layer) in the head; the signed-in pages have none.
    const page = (req, res, o, status = 200) => send(res, status, { viewer: req.viewer, config, path: req.originalUrl, agentLayer: TWIN_PATHS.has(req.path), ...o });
    const signedIn = (req) => Boolean(req.viewer && req.viewer.kind === 'user' && req.viewer.subject);
    const staffViewer = (req) => isStaff(req.viewer);
    const requesterOf = (req) => `user:${req.viewer.subject}`;
    const viewerOf = (req) => ({ subject: req.viewer.subject, username: req.viewer.username || null });

    // ── Small pieces ─────────────────────────────────────────
    const signInPrompt = (what, next) => html`<div class="notice">${what} <a href="/auth/login?next=${encodeURIComponent(next)}">Sign in with OpenVibe</a>.</div>`;
    const fileSize = (row) => rules.formatBytes(row.size);
    /** The one Ask your agent chip on a file page (plan 122): the file's name, its kind and its size, and nothing else —
     *  no link, folder, owner, date or share. The owner asks about "my file"; anyone it is shared with, "this file". */
    const fileAsk = (row, { mine = false } = {}) => raw(askAgent({ text: `About ${mine ? 'my' : 'this'} file “${row.name}” (${ui.kindWord(row)}, ${fileSize(row)}): ` }));

    /** The usage bar. A <progress> element: it means what it says without a stylesheet and without JavaScript. */
    const usageBar = (u) => html`<div class="usage">
<progress id="usage" max="${u.bytes_limit}" value="${u.bytes_used}" aria-describedby="usage-text">${Math.round((u.bytes_used / u.bytes_limit) * 100)}%</progress>
<p id="usage-text" class="small muted">${rules.formatBytes(u.bytes_used)} of ${rules.formatBytes(u.bytes_limit)} used · ${u.files} file${u.files === 1 ? '' : 's'} · ${u.uploads_today} of ${u.uploads_per_day} uploads today · ${u.live_shares} of ${u.max_shares} live share links</p></div>`;

    const SHARE_STATE = { live: ['live', 'ok'], expired: ['expired', 'warn'], revoked: ['revoked', 'bad'], suspended: ['suspended — with staff', 'bad'] };
    const shareBadge = (state) => badge(SHARE_STATE[state] ? SHARE_STATE[state][0] : state, SHARE_STATE[state] ? SHARE_STATE[state][1] : '');

    // An image shows a small preview of itself (GET /files/:id/preview, Media's signed variant); anything else, its type.
    const fileThumb = (row) => (rules.isPreviewable(row.content_type)
        ? html`<img class="file-thumb" src="/files/${row.id}/preview?w=96" alt="" width="48" height="48" loading="lazy" decoding="async">`
        : html`<span class="file-thumb file-thumb-type" aria-hidden="true">${((/\.([A-Za-z0-9]{1,4})$/.exec(String(row.name || '')) || [])[1] || 'file').toUpperCase()}</span>`);
    const fileRow = (row) => html`<li class="file">${fileThumb(row)}
<span class="file-main"><a class="file-name" href="/files/${row.id}">${row.name}</a>
<span class="file-meta small muted">${fileSize(row)} · ${row.content_type} · added ${time(row.created_at)}</span></span>
<a class="sc-btn" href="/files/${row.id}/download">Download</a></li>`;

    /** The same per-caller budget the API applies, given an HTML face. */
    const budgeted = (name) => {
        const limit = ctx.limits.budget(name);
        return (req, res, next) => {
            let settled = false;
            const refusal = (body) => {
                let p = null;
                try { p = JSON.parse(String(body)); } catch { p = null; }
                if (p && p.retry_after_seconds) res.set('Retry-After', String(p.retry_after_seconds));
                return page(req, res, {
                    title: 'Too many requests',
                    crumbs: [{ label: 'Home', href: '/' }, { label: 'Too many requests' }],
                    body: html`<h1>Too many requests just now</h1>
${notice(p && p.detail ? p.detail : 'You are over the limit for this.', 'warn')}
<p class="muted">Wait a moment and send it again — nothing was lost. <a href="/files">Your files</a> are still there.</p>`,
                }, 429);
            };
            limit(req, {
                statusCode: 0,
                setHeader: () => {}, getHeader: () => undefined, removeHeader: () => {},
                end: (body) => { if (!settled) { settled = true; refusal(body); } },
            }, (err) => {
                if (settled) return undefined;
                settled = true;
                return err ? next(err) : next();
            });
            return undefined;
        };
    };

    /** A signed-in page write must come from this site, exactly as in the API. */
    function sameSite(req, res, back) {
        if (sameOrigin(req, config.baseUrl)) return true;
        page(req, res, {
            title: 'Not from this site',
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Not from this site' }],
            body: html`<h1>That came from somewhere else</h1><p class="muted">A signed-in page that changes something has to come from openvibe.download itself. <a href="${back}">Go back</a> and try again.</p>`,
        }, 403);
        return false;
    }

    /**
     * The signed-in gate. Every page that shows a file answers this to a guest — there is no anonymous anything.
     * `back` is where sign-in returns to: a fixed page, or the current URL for a share link.
     */
    // `open`: a page the site's own menus link to (Backups) answers a signed-out GET with 200, noindex, saying what it is
    // for (the owner, 11-21: a sign-in page is a real page for a crawler). A share link and the rest keep their 401.
    const mustSignIn = (back, why = 'A file belongs to your OpenVibe account, so you can share it, download it or delete it later.', { open = false } = {}) =>
        (req, res, next) => (signedIn(req) ? next()
            : page(req, res, {
                title: 'Sign in', noindex: true,
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Sign in' }],
                body: html`<h1>Sign in first</h1>${signInPrompt(why, back === 'here' ? req.originalUrl : back)}`,
            }, open && req.method === 'GET' ? 200 : 401));

    // ── Home ─────────────────────────────────────────────────
    // What the drive is, what a free account gets (the limits this service enforces, from config), how a backup runs
    // (the real command), questions, and where to go next on the network. No numbers here are made up: every one comes
    // from config or rules, so the page cannot promise more than the service does.
    const gb = (b) => rules.formatBytes(b).replace(/\.0 /, ' ');   // "2 GB", not "2.0 GB"
    const homeFaq = () => [
        { q: 'Is OpenVibe.Download free?', a: `Yes. A free OpenVibe account gets ${gb(config.quotas.bytes)} of storage, files up to ${gb(config.quotas.maxFileBytes)} each and ${config.quotas.uploadsPerDay} uploads a day.` },
        { q: 'Who can open a file I share?', a: `Only the people you choose: named OpenVibe accounts, anyone signed in, or anyone with the link on a public download page. Every link expires in an hour to ${rules.EXPIRY_MAX_HOURS / 24} days, and you can revoke it at any time.` },
        { q: 'How do backups work?', a: 'Make a sync key on the Backups page and run the openvibe-download command on your computer, once or on a schedule. It sends only new or changed files into a folder of your drive, and it never deletes anything there unless you ask it to.' },
        drops.enabled()
            ? { q: 'Can I upload without an account?', a: `Yes. A file up to ${gb(drops.config.maxBytes)} gets a public download page and a delete key, and is deleted ${drops.config.idleDays} days after its last download.` }
            : { q: 'Can I upload without an account?', a: 'No. Uploading needs a signed-in OpenVibe account, so every file has an owner who can share it, take it back and delete it.' },
        { q: 'Where are my files kept?', a: 'In OpenVibe.Media, the network\'s own media service. Deleting a file here asks Media to delete it too, and deleting your OpenVibe account deletes your files.' },
        { q: 'What is not allowed?', a: 'Illegal content, malware, and anything shared to harm someone. Every share page has a Report form, and staff act on reports. The safety rules spell it all out.' },
    ];
    r.get('/', (req, res) => {
        const hero = showcase.hero({
            // One sentence in the heading (it read "OpenVibe.Download Your files, …"), the tagline not said twice.
            eyebrow: `${SITE_NAME} · a private drive`,
            title: 'Your files,',
            accent: 'shared on your terms.',
            lede: `A private drive with ${gb(config.quotas.bytes)} free. Share any file with a link you control: for named people, for anyone signed in, or a public download page. Back up a folder from your computer with one command.${drops.enabled() ? ` No account? Upload a file up to ${gb(drops.config.maxBytes)} below and get a public link.` : ''}`,
            actions: signedIn(req)
                ? [{ label: 'Your files', href: '/files', primary: true }, { label: 'Back up a folder', href: '/sync' }]
                : [{ label: 'Sign in with OpenVibe', href: '/auth/login?next=%2Ffiles', primary: true }, { label: 'How backups work', href: '#sc-back-up-a-folder-from-your-computer' }],
            note: 'Open source. The bytes live in OpenVibe.Media; this service holds the names, the folders and the share links.',
            aside: { html: driveScene() },
        });
        const faq = homeFaq();
        page(req, res, {
            index: true, cache: signedIn(req) ? null : PUBLIC_CACHE,
            // At most 60 characters (search results cut the rest); the layout adds no suffix to a title this long.
            title: `${SITE_NAME}: a free ${gb(config.quotas.bytes)} drive with share links`,
            description: homeDescription(config),
            jsonLd: [...homeJsonLd(config), seo.jsonLd.faq(faq)],
            styles: [showcase.STYLESHEET],
            scripts: drops.enabled() && !signedIn(req) ? ['js/drop.js'] : [],
            body: html`${raw(hero)}
${drops.enabled() && !signedIn(req) ? dropForm() : ''}
${raw(showcase.features({
                title: 'What you get',
                lede: 'A drive, not a locker: everything here is yours, and everything you hand out can be taken back.',
                items: [
                    { icon: 'ov:upload', title: 'Your own drive', text: `Folders and files, private to you: ${gb(config.quotas.bytes)} stored, up to ${gb(config.quotas.maxFileBytes)} in one file.` },
                    { icon: 'ov:link', title: 'Share links', text: `One link per file or folder, expiring in an hour to ${rules.EXPIRY_MAX_HOURS / 24} days, revocable at any moment, with its downloads counted.` },
                    { icon: 'ov:account', title: 'You choose who opens it', text: 'Named OpenVibe accounts, anyone signed in, or a public download page for anyone with the link.' },
                    { icon: 'ov:shield', title: 'Reports that act', text: REPORT_NOTE },
                    { icon: 'ov:drive', title: 'Backups', text: 'Keep a folder on your computer copied into your drive with the openvibe-download command. It sends only what is new or changed.' },
                    { icon: 'ov:plug', title: 'An API', text: 'Everything the pages do, over /api/v1 with your OpenVibe sign-in: upload, list, share, move, rename and revoke.' },
                    { icon: 'ov:download', title: 'Drop and go', text: 'Drop files anywhere on the page, many at once. A tray shows each one going up, and the list updates when they are in.' },
                    { icon: 'ov:search', title: 'Find anything', text: 'Search every folder by name. Sort by newest, name or size, and see your files as a grid of pictures or a list.' },
                    { icon: 'ov:history', title: 'A bin for 30 days', text: 'Delete puts a file in the bin, its links stopped at once. Restore it any time in 30 days, or empty the bin yourself.' },
                ],
            }))}
${raw(showcase.steps({
                title: 'How it works',
                lede: 'Four steps, and the last one is the point.',
                items: [
                    { title: 'Sign in', text: 'OpenVibe.Network signs you in. Your session stays in an httpOnly cookie on this site.' },
                    { title: 'Upload', text: `Drop files anywhere on Your files, or tap New. Big ones go up in parts, each with its progress in the tray, up to ${gb(config.quotas.maxFileBytes)} a file.` },
                    { title: 'Share', text: `Make a link that expires in an hour to ${rules.EXPIRY_MAX_HOURS / 24} days, public or for signed-in people, and optionally name the OpenVibe usernames allowed to open it.` },
                    { title: 'Take it back', text: 'Revoke a link and it stops working at once. Delete a file and its shares go with it, and Media is asked to drop the bytes.' },
                ],
            }))}
${raw(showcase.code({
                title: 'Back up a folder from your computer',
                lede: `Make a sync key on the Backups page, then run this on your computer (Node.js 20 or newer). It copies only new and changed files, up to ${config.quotas.syncUploadsPerDay.toLocaleString('en-US')} a day, and the Backups page explains its options.`,
                samples: [{ label: 'Terminal', lang: 'sh', code: `export OPENVIBE_DOWNLOAD_KEY=<your sync key>\n${SYNC_COMMAND} sync ~/Documents --to Backups/laptop` }],
            }))}
${raw(showcase.limits({
                title: 'What a free account gets',
                lede: 'The limits this drive enforces for every account, the same on the pages and the API.',
                columns: ['Free account'],
                rows: [
                    { label: 'Storage', values: [gb(config.quotas.bytes)] },
                    { label: 'Largest file', values: [gb(config.quotas.maxFileBytes)] },
                    { label: 'Uploads a day', values: [String(config.quotas.uploadsPerDay)] },
                    { label: 'Backup uploads a day', values: [config.quotas.syncUploadsPerDay.toLocaleString('en-US')] },
                    { label: 'Share links at a time', values: [String(config.quotas.maxShares)] },
                    { label: 'A share link lasts', values: [`${rules.EXPIRY_MIN_HOURS} hour${rules.EXPIRY_MIN_HOURS === 1 ? '' : 's'} to ${rules.EXPIRY_MAX_HOURS / 24} days`] },
                    ...(drops.enabled() ? [{ label: 'Without an account', values: [`${gb(drops.config.maxBytes)} a file, ${drops.config.perDay} a day`] }] : []),
                ],
            }))}
<section class="sc-sec" aria-labelledby="h-faq"><h2 id="h-faq">Questions</h2><div class="faq">${faq.map((f) => html`<details><summary>${f.q}</summary><p>${f.a}</p></details>`)}</div></section>
${raw(showcase.nextSteps({
                title: 'More on OpenVibe',
                items: [
                    { to: 'video', what: 'Upload a video', text: 'With AI captions and chapters, on your own channel.', href: `${config.video.url}/`, from: 'download' },
                    { to: 'pics', what: 'Share a picture', text: 'A link to share or embed anywhere.', href: `${config.pics.url}/`, from: 'download' },
                    { to: 'live', what: 'Go live from your browser', text: 'No OBS and no follower minimum.', href: 'https://openvibe.live/', from: 'download' },
                    { to: 'chat', what: 'Talk it over', text: 'Rooms, servers and voice channels.', href: 'https://openvibe.chat/', from: 'download' },
                ],
            }))}
${raw(showcase.network({ service: 'download' }))}
${raw(showcase.cta({ title: 'Before you upload', text: 'Read the rules: what is not allowed, how reports work, and who to write to.', actions: [{ label: 'The safety rules', href: '/safety' }, { label: 'What shipped', href: '/updates' }] }))}`,
        });
    });

    // ── The drive ────────────────────────────────────────────
    /** The folder a request is looking at, if it is the person's own. */
    async function folderOf(req) {
        const want = String(req.query.folder || req.body.folder || '');
        if (!want) return { folder: null, path: [] };
        const folder = await drive.ownFolder(requesterOf(req), want);
        if (!folder) return { folder: null, path: [] };
        return { folder, path: await drive.folderPath(requesterOf(req), folder.id) };
    }

    // ── The drive's page (the Drive-like redesign, 2026-11-07; markup pieces in server/drive/ui.js) ──
    const SORTS = { new: 'Newest first', old: 'Oldest first', name: 'Name A–Z', size: 'Largest first' };
    function sortRows(rows, sort) {
        const out = rows.slice();
        if (sort === 'old') out.reverse();
        else if (sort === 'name') out.sort((a, b) => String(a.name).localeCompare(String(b.name), 'en', { numeric: true, sensitivity: 'base' }));
        else if (sort === 'size') out.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
        return out;
    }
    const folderHref = (id) => (id ? `/files?folder=${encodeURIComponent(id)}` : '/files');
    /** "Taxes / 2026": a folder named by its path, for the Move picker and search results. */
    function folderLabels(all) {
        const byId = new Map(all.map((f) => [f.id, f]));
        const label = (f) => {
            const names = [];
            let cursor = f;
            let guard = 0;
            while (cursor && guard++ < 50) { names.unshift(cursor.name); cursor = cursor.parent_id ? byId.get(cursor.parent_id) : null; }
            return names.join(' / ');
        };
        return new Map(all.map((f) => [f.id, label(f)]));
    }
    const pathBar = (path, last = null) => html`<nav class="dr-path" aria-label="Where you are"><a href="/files">${ui.icon('home')}<span>My files</span></a>${path.map((f, i) => html`${ui.icon('chevron')}${i === path.length - 1 && !last ? html`<span aria-current="page">${f.name}</span>` : html`<a href="${folderHref(f.id)}">${f.name}</a>`}`)}${last ? html`${ui.icon('chevron')}<span aria-current="page">${last}</span>` : ''}</nav>`;
    const whoOf = (sh) => (sh.public ? ['globe', 'Anyone with the link'] : sh.allowed_subjects ? ['people', 'Only the people you named'] : ['lock', 'Signed-in people with the link']);
    /** The sidebar's places; `current` is 'files', 'bin' or null. The counts are the person's own live numbers. */
    const places = (current, liveShares, binCount) => html`<nav class="dr-places" aria-label="Places">
<a href="/files"${current === 'files' ? raw(' aria-current="page"') : ''}>${ui.icon('home')}<span>My files</span></a>
<a href="/files#shared">${ui.icon('link')}<span>Shared links</span>${liveShares.length ? html`<em>${liveShares.length}</em>` : ''}</a>
<a href="/files/bin"${current === 'bin' ? raw(' aria-current="page"') : ''}>${ui.icon('trash')}<span>Bin</span>${binCount ? html`<em>${binCount}</em>` : ''}</a>
<a href="/sync">${ui.icon('sync')}<span>Backups</span></a>
</nav>`;

    /** The upload: a big "Upload files" target over a plain file form. upload.js takes it over (many files, the tray). */
    const uploadForm = (folder, audience) => html`<form class="dr-upload" method="post" action="/files/upload" enctype="multipart/form-data" data-upload>
${folder ? html`<input type="hidden" name="folder" value="${folder.id}">` : ''}
<input id="file" class="dr-pick-in" name="file" type="file" required>
<label class="dr-pick" for="file">${ui.icon('upload')}<span><b>Upload files</b><small>Or drop them anywhere on this page</small></span></label>
<label>Who can open a new file <select name="audience"><option value="public"${audience === 'public' ? raw(' selected') : ''}>Everyone</option><option value="link"${audience === 'link' ? raw(' selected') : ''}>Anyone with the link</option><option value="people"${audience === 'people' ? raw(' selected') : ''}>Specific people</option><option value="private"${audience === 'private' ? raw(' selected') : ''}>Only me</option></select></label>
<div class="dr-upload-go" data-nojs><input id="name" name="name" type="text" maxlength="${rules.NAME_MAX}" placeholder="Name (optional)" aria-label="Name (optional)"><button class="dr-btn is-primary" type="submit">Upload</button></div>
<progress id="upload-progress" max="100" value="0" hidden></progress>
<p id="upload-status" class="dr-fine" role="status"></p>
<p class="dr-fine">Up to ${rules.formatBytes(config.quotas.maxFileBytes)} a file, ${rules.formatBytes(config.quotas.bytes)} in all, ${config.quotas.uploadsPerDay} uploads a day.</p>
</form>`;
    const folderForm = (folder) => html`<form class="dr-mkdir" method="post" action="/folders">
${folder ? html`<input type="hidden" name="folder" value="${folder.id}">` : ''}
<label for="new-folder">${ui.icon('folder-plus')}<span class="sr-only">New folder</span></label><input id="new-folder" name="name" type="text" maxlength="${rules.FOLDER_NAME_MAX}" placeholder="New folder" required><button class="dr-btn" type="submit">Create</button>
</form>`;

    // A drive file's mere presence in My files is not a public view. Only the live,
    // explicitly public share of that exact object may supply a public analytics ref.
    async function publicFileViews(rows) {
        const ids = rows.filter((row) => !row.source && row.object_id).map((row) => row.id);
        if (!mediaViews || !ids.length) return new Map();
        const live = await s.db.many(`SELECT f.id, f.object_id, f.owner FROM mh_files f
            JOIN shares sh ON sh.service = 'mediahub' AND sh.kind = 'download' AND sh.resource_id = f.id
              AND sh.owner_subject->>'type' = 'user' AND 'user:' || (sh.owner_subject->>'id') = f.owner
            WHERE f.id = ANY($1::text[]) AND f.deleted_at IS NULL AND f.binned_at IS NULL AND sh.audience = 'public'`, [ids])
            .catch(() => []);
        const proof = new Map(live.map((row) => [row.id, row]));
        return new Map(rows.filter((row) => {
            const current = proof.get(row.id);
            return current && current.owner === row.owner && current.object_id === row.object_id;
        }).map((row) => [row.id, row.object_id]));
    }

    async function fileDetailViews(row, viewerSubject = null) {
        const isPublic = async () => !!row.object_id && (await publicFileViews([row])).get(row.id) === row.object_id;
        if (!await isPublic()) return false;
        await mediaViews.decorate([row], viewerSubject);
        // A revoked/rebound share must not leave its ref or counts in the finished page.
        return await isPublic();
    }

    // My files: the public number of each counted file, written on its card (Media's one store, no request in the
    // browser, no jump). A share taken back while Media answered leaves that card with neither the ref nor the number.
    async function listedFileViews(rows) {
        const first = await publicFileViews(rows);
        if (!first.size) return first;
        // One read of Media at most (its batch is 50): later cards are filled by ov-views.js in the browser.
        await mediaViews.decorate(rows.filter((row) => first.get(row.id) === row.object_id).slice(0, 50), null);
        return publicFileViews(rows);
    }

    const fileViewCount = (row) => html`<span${row.views_real ? html` data-ov-view-count data-ov-views="${row.views}" data-ov-views-real='${JSON.stringify(row.views_real)}'` : ''}>${row.views} ${row.views === 1 ? 'view' : 'views'}</span>`;

    r.get('/files', mustSignIn('/files'), async (req, res) => {
        const owner = requesterOf(req);
        const { folder, path } = await folderOf(req);
        const q = rules.cleanText(req.query.q || '', 100);
        // The sort asked for, else the one this browser picked last (upload.js keeps it in a cookie), else newest.
        const asked = String(req.query.sort || (/(?:^|;\s*)dl_sort=([a-z]+)/.exec(String(req.get('cookie') || '')) || [])[1] || '');
        const sort = Object.prototype.hasOwnProperty.call(SORTS, asked) ? asked : 'new';
        const here = folder ? folder.id : null;
        const allFolders = await drive.listFolders(owner);
        const labels = folderLabels(allFolders);
        const folders = q
            ? allFolders.filter((f) => f.name.toLowerCase().includes(q.toLowerCase()))
            : allFolders.filter((f) => (f.parent_id || null) === here);
        if (sort === 'name') folders.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }));
        else if (sort === 'new') folders.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        else if (sort === 'old') folders.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
        const [ownFiles, sourceFiles] = await Promise.all([
            q ? drive.searchFiles(owner, q, { limit: 200 }) : drive.listFiles(owner, { folderId: here, limit: 200 }),
            drive.listSourceFiles(owner, { query: q, include: Boolean(q || !here) }),
        ]);
        const files = sortRows([...ownFiles, ...sourceFiles], sort);
        const liveShares = (await drive.listShares(owner)).filter((sh) => drive.stateOf(sh, s.iso()) === 'live');
        const showShares = !q && !folder && liveShares.length > 0;
        const shareNames = new Map();
        if (showShares) {
            for (const sh of liveShares) {
                if (sh.file_id) { const f = await drive.ownFile(owner, sh.file_id); if (f) shareNames.set(sh.slug, f.name); }
                else if (sh.folder_id && labels.has(sh.folder_id)) shareNames.set(sh.slug, labels.get(sh.folder_id));
            }
        }
        const usage = await drive.usage(owner);
        const binCount = await drive.binCount(owner);
        const shareDefault = await sharing.defaultAudience(owner, 'download');
        // Plan 83: "apply to all my existing files" acts on every file at once, so it shows only when there is one, as on
        // Pics and Video. usage.files counts what sharing.applyDefault('download') walks (not binned, not deleted), across
        // every folder: an empty folder still offers it, a drive with only binned files or Pics/Video items does not.
        const applyAll = usage.files > 0 ? html`<label><input type="checkbox" name="apply" value="1"> Apply to all my existing files</label>` : '';
        const title = q ? `“${q}”` : folder ? folder.name : 'My files';
        const empty = !files.length && !folders.length;
        const publicViewFiles = await listedFileViews(ownFiles);
        const keep = (extra) => html`${folder ? html`<input type="hidden" name="folder" value="${folder.id}">` : ''}${extra || ''}`;
        return page(req, res, {
            title: q ? `Search: ${q} · Your files` : folder ? `${folder.name} · Your files` : 'Your files',
            // The one page script: the chunked, resumable upload (many files, dropped anywhere, a tray), the view and
            // sort it remembers, the instant filter. Every form here works without it.
            sharedScripts: ['ov-transfer.js', 'ov-views.js'], scripts: ['js/upload.js'],
            css: ['css/drive.css'],
            body: html`<div class="dr" data-drive data-place="${title}">
<aside class="dr-side" aria-label="Your drive">
<details class="dr-new" data-new><summary class="dr-new-btn">${ui.icon('plus')}<span>New</span></summary>
<div class="dr-new-panel" role="group" aria-label="Add to ${folder ? folder.name : 'My files'}">
<p class="dr-new-title">Add to <b>${folder ? folder.name : 'My files'}</b></p>
${uploadForm(folder, shareDefault)}
<form method="post" action="/files/share-default"><label>New files <select name="audience"><option value="public"${shareDefault === 'public' ? raw(' selected') : ''}>Everyone</option><option value="link"${shareDefault === 'link' ? raw(' selected') : ''}>Anyone with the link</option><option value="people"${shareDefault === 'people' ? raw(' selected') : ''}>Specific people</option><option value="private"${shareDefault === 'private' ? raw(' selected') : ''}>Only me</option></select></label>${applyAll}<button class="ovk-btn ovk-btn--quiet" type="submit">Save default</button></form>
${folderForm(folder)}
<a class="dr-new-row" href="/sync">${ui.icon('sync')}<span><b>Back up a folder</b><small>Keep a folder on your computer copied here</small></span></a>
</div></details>
${places(!folder && !q ? 'files' : null, liveShares, binCount)}
${ui.meter(usage, { pics: sourceFiles.filter((f) => f.source === 'pics').length, video: sourceFiles.filter((f) => f.source === 'video').length })}
</aside>
<div class="dr-main" data-main>
<header class="dr-bar">
${folder || q ? pathBar(q ? [] : path, q ? `Search: “${q}”` : null) : ''}
<div class="dr-bar-row">
<h1 class="dr-title">${title}</h1>
<div class="dr-tools">
<form class="dr-find" role="search" method="get" action="/files">${ui.icon('search')}<input type="search" name="q" value="${q}" placeholder="Search your files" aria-label="Search your files" data-filter autocomplete="off"><button class="sr-only" type="submit">Search</button></form>
<form class="dr-sort" method="get" action="/files">${keep(q ? html`<input type="hidden" name="q" value="${q}">` : '')}<label><span class="sr-only">Sort</span><select name="sort" data-autosubmit>${Object.entries(SORTS).map(([k, v]) => html`<option value="${k}"${k === sort ? raw(' selected') : ''}>${v}</option>`)}</select></label><noscript><button class="dr-btn" type="submit">Sort</button></noscript></form>
<div class="dr-view" role="radiogroup" aria-label="View">
<label title="Grid"><input type="radio" name="dr-view" value="grid" checked>${ui.icon('grid')}<span class="sr-only">Grid</span></label>
<label title="List"><input type="radio" name="dr-view" value="list">${ui.icon('list')}<span class="sr-only">List</span></label>
</div>
</div>
</div>
</header>
${empty ? html`<label class="dr-empty" for="file">${ui.icon(q ? 'search' : 'upload')}<b>${q ? `Nothing matches “${q}”` : folder ? 'This folder is empty' : 'Your drive is empty'}</b><span>${q ? 'Try other words, or browse My files.' : 'Drop files here, or tap to choose them. New makes folders and backups.'}</span></label>` : ''}
${folders.length ? html`<section class="dr-sec" aria-labelledby="h-folders"><h2 id="h-folders" class="dr-h">Folders <span>${folders.length}</span></h2>
<ul class="dr-folders" data-items>${folders.map((f) => ui.folderTile(f))}</ul></section>` : ''}
${files.length ? html`<section class="dr-sec" aria-labelledby="h-files"><h2 id="h-files" class="dr-h">Files <span>${files.length}</span></h2>
<ul class="dr-files" data-items>${files.map((row) => ui.fileCard(row, { trackViews: publicViewFiles.get(row.id) === row.object_id, where: q ? (row.folder_id ? labels.get(row.folder_id) || 'A folder' : 'My files') : null }))}</ul></section>` : ''}
${!empty && !files.length && !q ? html`<label class="dr-empty is-slim" for="file">${ui.icon('upload')}<span><b>No loose files here</b> Drop them anywhere, or tap to choose.</span></label>` : ''}
<p class="dr-nomatch" data-nomatch hidden>Nothing in this view matches. Press Enter to search every folder.</p>
${showShares ? html`<section class="dr-sec" id="shared" aria-labelledby="h-shares"><h2 id="h-shares" class="dr-h">Live share links <span>${liveShares.length}</span></h2>
<ul class="dr-links">${liveShares.map((sh) => { const [ic, who] = whoOf(sh); return html`<li class="dr-link">${ui.icon(ic)}<span class="dr-link-main"><a href="/s/${sh.slug}">${shareNames.get(sh.slug) || `/s/${sh.slug}`}</a>
<small>${who} · expires ${time(sh.expires_at)} · ${Number(sh.downloads)} download${Number(sh.downloads) === 1 ? '' : 's'}</small></span>
<button class="dr-btn is-quiet" type="button" data-copy="${config.baseUrl}/s/${sh.slug}" hidden>Copy link</button>
<form method="post" action="/shares/${sh.slug}/revoke"><button class="dr-btn is-quiet" type="submit">Revoke</button></form></li>`; })}</ul></section>` : ''}
</div>
</div>`,
        });
    });

    // ── The bin (2026-11-07): deleted files wait here 30 days before their bytes go ──
    r.get('/files/bin', mustSignIn('/files'), async (req, res) => {
        const owner = requesterOf(req);
        const [files, binCount, liveShares, usage, allFolders] = await Promise.all([
            drive.listBinned(owner, { limit: 200 }),
            drive.binCount(owner),
            drive.listShares(owner).then((rows) => rows.filter((sh) => drive.stateOf(sh, s.iso()) === 'live')),
            drive.usage(owner),
            drive.listFolders(owner),
        ]);
        const labels = folderLabels(allFolders);
        return page(req, res, {
            title: 'Bin · Your files',
            sharedScripts: ['ov-transfer.js'], scripts: ['js/upload.js'],
            css: ['css/drive.css'],
            body: html`<div class="dr" data-drive data-place="Bin">
<aside class="dr-side" aria-label="Your drive">
${places('bin', liveShares, binCount)}
${ui.meter(usage)}
</aside>
<div class="dr-main" data-main>
<header class="dr-bar"><div class="dr-bar-row">
<h1 class="dr-title">Bin</h1>
${files.length ? html`<div class="dr-tools"><form method="post" action="/files/bin/empty" data-confirm="Empty the bin? Everything in it is deleted forever, and OpenVibe.Media is asked to delete the bytes."><button class="dr-btn is-danger" type="submit">Empty the bin</button></form></div>` : ''}
</div></header>
<p class="dr-bin-note">Deleted files stay here for ${rules.BIN_DAYS} days so you can restore them. Until they are deleted forever they still count against your storage.</p>
${files.length ? html`<ul class="dr-files" data-items>${files.map((row) => ui.fileCard(row, { bin: true, where: row.folder_id ? labels.get(row.folder_id) || 'A folder' : 'My files' }))}</ul>` : html`<p class="dr-bin-note">The bin is empty. Files you delete go here first.</p>`}
</div>
</div>`,
        });
    });

    r.post('/files/share-default', mustSignIn('/files'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const audience = String((req.body || {}).audience || '');
        if (!['public', 'link', 'people', 'private'].includes(audience)) return res.status(422).type('text/plain').send('Choose Everyone, Anyone with the link, Specific people, or Only me.');
        const owner = requesterOf(req);
        await sharing.setDefaultAudience(owner, 'download', audience);
        if (req.body && req.body.apply === '1') await sharing.applyDefault(owner, 'download', audience);
        return res.redirect(303, '/files');
    });

    r.get('/files/:id', async (req, res) => {
        const id = String(req.params.id || '');
        const row = rules.isFileId(id) ? await ctx.store.getFile(s, id) : null;
        const mine = row && signedIn(req) && row.owner === requesterOf(req);
        if (row && (row.deleted_at || row.binned_at)) return notFoundFile(req, res);
        if (row && !mine && !await sharing.canView(req.viewer, 'download', row.id)) {
            const share = await sharing.shareOf('download', row.id);
            if (share && share.audience === 'people') return page(req, res, {
                title: 'A file on OpenVibe.Download', noindex: true,
                body: html`<h1>A file on OpenVibe.Download</h1><p>This is shared with specific people.</p>
<div data-ov-share-gate data-kind="download" data-id="${row.id}" data-signed-in-as="${req.viewer && req.viewer.username ? req.viewer.username : ''}" data-sign-in-url="${`/auth/login?next=${encodeURIComponent(req.originalUrl)}`}"><p>Sign in to ask for access.</p></div>
<link rel="stylesheet" href="${ovServe.url('ov-share.css')}"><script src="${ovServe.url('ov-share.js')}" defer></script>`,
            }, 404);
            return notFoundFile(req, res);
        }
        if (!row) return notFoundFile(req, res);
        if (!mine) {
            const trackFile = await fileDetailViews(row);
            return page(req, res, {
                title: row.name,
                styles: ['kit.css'],
                ...(trackFile ? { sharedScripts: ['ov-views.js'], scripts: ['js/upload.js'] } : {}),
                body: html`<div class="fv-visitor"${trackFile ? html` data-ov-page-open="media:object:${row.object_id}"` : ''}><h1>${row.name}</h1><p>${fileSize(row)} · ${row.content_type}${trackFile && row.views != null ? html` · ${fileViewCount(row)}` : ''}</p><p><a class="ovk-btn ovk-btn--primary" href="/files/${row.id}/download">Download</a> ${raw(shareButton({ url: `${config.baseUrl}/files/${row.id}`, title: row.name }))} ${fileAsk(row)}</p></div>`,
            });
        }
        const owner = requesterOf(req);
        const shares = (await drive.listShares(owner)).filter((sh) => sh.file_id === row.id);
        const agentGrants = await drive.listAgentGrants(owner, row.id);
        const allFolders = await drive.listFolders(owner);
        const labels = folderLabels(allFolders);
        const path = row.folder_id ? await drive.folderPath(owner, row.folder_id) : [];
        const kind = ui.kindOf(row);
        const ext = ui.extOf(row.name);
        const pic = rules.isPreviewable(row.content_type);
        const font = !pic && rules.fontType(row.content_type, row.name);
        const radioTrack = /^audio\/(mpeg|mp4|ogg|webm|wav|flac)$/.test(row.content_type)
            ? await s.db.maybe('SELECT id FROM mh_radio_tracks WHERE file_id = $1 AND revoked_at IS NULL', [row.id]) : null;
        const choices = [...labels.entries()].sort((a, b) => a[1].localeCompare(b[1], 'en', { numeric: true, sensitivity: 'base' }));
        const trackFile = await fileDetailViews(row, req.viewer.subject);
        return page(req, res, {
            title: row.name,
            styles: ['kit.css'],
            sharedScripts: ['ov-transfer.js', ...(trackFile ? ['ov-views.js'] : [])], scripts: font ? ['js/upload.js', 'js/font-specimen.js'] : ['js/upload.js'],
            css: ['css/drive.css'],
            body: html`<div class="fv" data-drive${trackFile ? html` data-ov-page-open="media:object:${row.object_id}"` : ''}>
${pathBar(path, row.name)}
<div class="fv-grid">
<figure class="fv-stage${pic ? ' is-pic' : ''}${font ? ' is-font' : ''}" data-kind="${kind}">${pic
                ? html`<img src="/files/${row.id}/preview?w=640" alt="${row.name}" decoding="async">`
                : font
                    ? html`<div class="fv-font" data-font="/files/${row.id}/font" aria-label="${row.name}, a sample in the font"><p class="fv-font-big">Aa Gg</p><p class="fv-font-line">The quick brown fox jumps over the lazy dog</p><p class="fv-font-small">ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789 &amp; @ ? !</p></div>`
                    : html`<span class="fv-tile">${ui.icon(ui.KINDS[kind].icon)}${ext ? html`<b>${ext.slice(0, 6)}</b>` : ''}</span>`}</figure>
<div class="fv-side">
<h1 class="fv-name">${row.name}</h1>
<p class="fv-sub"><span class="fv-kind" data-kind="${kind}">${ui.icon(ui.KINDS[kind].icon)}${ui.kindWord(row)}</span><span>${fileSize(row)}</span><span>Added ${ui.when(row.created_at)}</span>${trackFile && row.views != null ? fileViewCount(row) : ''}</p>
<div class="fv-actions"><a class="dr-btn is-primary" href="/files/${row.id}/download">${ui.icon('download')}Download</a>${raw(shareButton({ url: `${config.baseUrl}/files/${row.id}`, title: row.name, text: `${row.name} — a file on ${SITE_NAME}.`, image: pic ? `${config.baseUrl}/files/${row.id}/preview?w=640` : '', cls: 'dr-btn', kind: 'download', id: row.id }))}${fileAsk(row, { mine: true })}</div>
${/^audio\/(mpeg|mp4|ogg|webm|wav|flac)$/.test(row.content_type) ? html`<section class="fv-card"><h2>OpenVibe Radio</h2>${radioTrack
    ? html`<p>This music is published for listening parties.</p><a class="dr-btn" href="/radio/tracks/${radioTrack.id}">Open in Radio</a>`
    : html`<p>Mark this audio file as music and choose a licence before anyone can listen in a party.</p><a class="dr-btn" href="/radio/publish?file=${row.id}">Publish as music</a>`}</section>` : ''}

<section class="fv-card" id="share" aria-labelledby="h-share"><h2 id="h-share">${ui.icon('link')}Share a link</h2>
<form class="fv-share" method="post" action="/files/${row.id}/share">
<fieldset class="fv-who"><legend>Who can open it</legend>
<label class="fv-opt"><input type="radio" name="who" value="signed_in" checked><span>${ui.icon('lock')}<b>Signed-in people</b><small>Anyone signed in to OpenVibe who has the link</small></span></label>
<label class="fv-opt"><input type="radio" name="who" value="public"><span>${ui.icon('globe')}<b>Anyone</b><small>A public download page, no account needed</small></span></label>
<label class="fv-opt"><input type="radio" name="who" value="named"><span>${ui.icon('people')}<b>Only people I name</b><small>Their OpenVibe usernames, below</small></span></label>
<input class="fv-names" id="usernames" name="usernames" type="text" maxlength="300" placeholder="Usernames, e.g. kim, sam" aria-label="OpenVibe usernames">
</fieldset>
<fieldset class="fv-exp"><legend>Expires in</legend><div class="fv-chips">${rules.EXPIRY_CHOICES.map((c) => html`<label><input type="radio" name="hours" value="${c.hours}"${c.hours === rules.EXPIRY_DEFAULT_HOURS ? raw(' checked') : ''}><span>${c.label}</span></label>`)}</div></fieldset>
<button class="dr-btn is-primary" type="submit">Create the link</button>
</form>
${shares.length ? html`<h3 class="fv-h3">Links to this file</h3><ul class="dr-links">${shares.map((sh) => { const state = drive.stateOf(sh, s.iso()); const [ic, who] = whoOf(sh); return html`<li class="dr-link">${ui.icon(ic)}<span class="dr-link-main"><a href="/s/${sh.slug}">/s/${sh.slug}</a>
<small>${shareBadge(state)} ${who} · expires ${time(sh.expires_at)} · ${Number(sh.downloads)} downloads</small></span>
${state === 'live' ? html`<button class="dr-btn is-quiet" type="button" data-copy="${config.baseUrl}/s/${sh.slug}" hidden>Copy link</button><form method="post" action="/shares/${sh.slug}/revoke"><input type="hidden" name="from" value="${row.id}"><button class="dr-btn is-quiet" type="submit">Revoke</button></form>` : ''}</li>`; })}</ul>` : ''}
</section>

<section class="fv-card" id="agent-access" aria-labelledby="h-agent-access"><h2 id="h-agent-access">Give an agent access</h2>
<p>Read access to this file only. The grant expires automatically and you can revoke it here. The agent must already have the <code>download.file.read</code> capability.</p>
<form class="fv-row" method="post" action="/files/${row.id}/agent-grants"><label for="agent-subject">Agent subject</label><input id="agent-subject" name="agent_subject" type="text" placeholder="agent:agt_…" required><label for="agent-hours">Hours</label><input id="agent-hours" name="hours" type="number" min="1" max="720" value="24" required><button class="dr-btn" type="submit">Grant read access</button></form>
${agentGrants.length ? html`<h3 class="fv-h3">Agent grants for this file</h3><ul class="dr-links">${agentGrants.map((grant) => {
                const live = !grant.revoked_at && grant.expires_at > s.iso();
                return html`<li class="dr-link"><span class="dr-link-main"><code>${grant.agent_subject}</code><small>${live ? 'Read access until' : grant.revoked_at ? 'Revoked' : 'Expired'} ${live ? time(grant.expires_at) : ''}</small></span>${live ? html`<form method="post" action="/agent-grants/${grant.id}/revoke"><input type="hidden" name="from" value="${row.id}"><button class="dr-btn is-quiet" type="submit">Revoke</button></form>` : ''}</li>`;
            })}</ul>` : ''}
</section>

<section class="fv-card" id="move" aria-labelledby="h-move"><h2 id="h-move">${ui.icon('move')}Move</h2>
<form class="fv-row" method="post" action="/files/${row.id}/move"><label class="sr-only" for="move-to">Move to</label>
<select id="move-to" name="to"><option value=""${!row.folder_id ? raw(' selected') : ''}>My files (the top)</option>${choices.map(([id, label]) => html`<option value="${id}"${id === row.folder_id ? raw(' selected') : ''}>${label}</option>`)}</select>
<button class="dr-btn" type="submit">Move</button></form></section>

<section class="fv-card" id="rename" aria-labelledby="h-rename"><h2 id="h-rename">${ui.icon('pencil')}Rename</h2>
<form class="fv-row" method="post" action="/files/${row.id}/rename"><input type="hidden" name="from" value="file"><label class="sr-only" for="rename-to">New name</label><input id="rename-to" name="name" type="text" value="${row.name}" maxlength="${rules.NAME_MAX}" required><button class="dr-btn" type="submit">Rename</button></form></section>

<dl class="fv-facts">
<div><dt>Type</dt><dd>${row.content_type}</dd></div>
<div><dt>Size</dt><dd>${fileSize(row)} (${Number(row.size).toLocaleString('en-US')} bytes)</dd></div>
<div><dt>Added</dt><dd>${time(row.created_at)}</dd></div>
<div><dt>Folder</dt><dd><a href="${folderHref(row.folder_id)}">${row.folder_id ? labels.get(row.folder_id) || 'A folder' : 'My files'}</a></dd></div>
<div><dt>SHA-256</dt><dd><code>${row.sha256 || '—'}</code></dd></div>
</dl>

<section class="fv-card is-danger" id="delete" aria-labelledby="h-delete"><h2 id="h-delete">${ui.icon('trash')}Delete</h2>
<p>Every share link to this file stops working at once. The file goes to the bin for ${rules.BIN_DAYS} days, where you can restore it, and then it is deleted for good.</p>
<form method="post" action="/files/${row.id}/delete" data-confirm="Delete “${row.name}”? It goes to the bin for ${rules.BIN_DAYS} days, and its share links stop working at once."><button class="dr-btn is-danger" type="submit">Delete this file</button></form></section>
</div>
</div>
</div>`,
        });
    });

    function notFoundFile(req, res) {
        return page(req, res, {
            title: 'No such file',
            styles: ['kit.css'],
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Your files', href: '/files' }],
            body: html`<h1>No such file</h1>${raw(kit.empty({ icon: 'download', title: 'No such file', text: 'It is not yours, or it is gone.', action: { href: '/files', label: 'Your files', icon: 'grid' } }))}`,
        }, 404);
    }

    // ── Uploads from the page ────────────────────────────────
    /** Where a no-JavaScript upload is spooled before it goes to Media, part by part. */
    const spoolDir = () => config.tmpDir || path.join(os.tmpdir(), 'mediahub-uploads');

    r.post('/files/upload', mustSignIn('/files'), budgeted('media-hub.upload.start'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const type = String(req.get('content-type') || '');
        const boundary = /^multipart\/form-data/i.test(type) ? boundaryOf(type) : null;
        if (!boundary) return uploadFailed(req, res, 'That was not a file upload. Pick a file and send the form again.');

        // A request bigger than this is refused before it is read: nginx caps it too (deploy/nginx).
        const declared = Number(req.get('content-length'));
        if (Number.isFinite(declared) && declared > config.singleUploadBytes + 64 * 1024) {
            return uploadFailed(req, res, `A form upload is at most ${rules.formatBytes(config.singleUploadBytes)}. Larger files go up in parts — the upload form on this page does that with JavaScript on.`);
        }

        fs.mkdirSync(spoolDir(), { recursive: true });
        const tmp = path.join(spoolDir(), `form-${crypto.randomBytes(8).toString('hex')}`);
        const got = await readFormData(req, { boundary, filePath: tmp, maxBytes: config.singleUploadBytes + 64 * 1024 });
        try {
            if (got.error === 'too_large') return uploadFailed(req, res, `A form upload is at most ${rules.formatBytes(config.singleUploadBytes)}. Larger files go up in parts — the upload form on this page does that with JavaScript on.`);
            if (got.error) return uploadFailed(req, res, 'The upload did not arrive complete. Try again.');
            if (!got.file || !got.file.size) return uploadFailed(req, res, 'No file was in that form, or it was empty.');

            const owner = requesterOf(req);
            const { folder } = await folderOf(req);
            const out = await uploads.uploadSpooled({
                owner, file: got.file.path, size: got.file.size,
                name: rules.fileName(got.fields.name || got.file.filename, got.file.filename),
                contentType: rules.normalizeType(got.file.contentType) || 'application/octet-stream',
                folderId: folder ? folder.id : null,
                audience: got.fields.audience,
            });
            // A refusal by our own rules is shown as it came; a Media outage is one sentence, not Media's own words.
            if (!out.ok) return uploadFailed(req, res, String(out.code).startsWith('media.')
                ? `OpenVibe.Media could not store that just now (${out.code}). Nothing was kept here — try again in a moment.`
                : (out.detail || 'The upload could not be stored.'));
            return res.redirect(303, `/files/${out.file.id}`);
        } finally {
            fs.promises.unlink(got.file && got.file.path ? got.file.path : tmp).catch(() => {});
        }
    });

    const uploadFailed = (req, res, detail) => page(req, res, {
        title: 'The upload did not go through',
        crumbs: [{ label: 'Home', href: '/' }, { label: 'Your files', href: '/files' }],
        body: html`<h1>That upload did not go through</h1>${notice(detail, 'warn')}<p><a class="sc-btn" href="/files">Back to your files</a></p>`,
    }, 422);

    r.post('/files/:id/delete', mustSignIn('/files'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const row = await drive.ownFile(requesterOf(req), String(req.params.id || ''));
        if (!row) return notFoundFile(req, res);
        await drive.deleteFile(requesterOf(req), row.id);
        return res.redirect(303, folderHref(row.folder_id));
    });

    // ── The bin's own forms: restore, delete forever, empty ──
    r.post('/files/:id/restore', mustSignIn('/files'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const out = await drive.restoreFile(requesterOf(req), String(req.params.id || ''));
        if (out.error) return notFoundFile(req, res);
        return res.redirect(303, '/files/bin');
    });

    r.post('/files/:id/purge', mustSignIn('/files'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const out = await drive.purgeFile(requesterOf(req), String(req.params.id || ''));
        if (out.error) return notFoundFile(req, res);
        return res.redirect(303, '/files/bin');
    });

    r.post('/files/bin/empty', mustSignIn('/files'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        await drive.emptyBin(requesterOf(req));
        return res.redirect(303, '/files/bin');
    });

    r.post('/files/:id/share', mustSignIn('/files'), budgeted('media-hub.share.create'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const owner = requesterOf(req);
        const row = await drive.ownFile(owner, String(req.params.id || ''));
        if (!row) return notFoundFile(req, res);
        const who = String((req.body || {}).who || '');
        const names = who === 'public' ? [] : String((req.body || {}).usernames || '').split(/[\s,]+/).filter(Boolean).slice(0, 50);
        const out = await drive.createShare(owner, {
            fileId: row.id, hours: (req.body || {}).hours, names, ownerUsername: req.viewer.username || null, isPublic: who === 'public',
        });
        if (!out.ok) {
            return page(req, res, {
                title: 'The link was not made',
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Your files', href: '/files' }, { label: row.name, href: `/files/${row.id}` }],
                body: html`<h1>The link was not made</h1>${notice(out.detail, 'warn')}<p><a class="sc-btn" href="/files/${row.id}">Back to the file</a></p>`,
            }, out.code === 'share.limit' ? 429 : 422);
        }
        return page(req, res, {
            title: 'Share link made',
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Your files', href: '/files' }, { label: row.name, href: `/files/${row.id}` }],
            body: html`<h1>Share link made</h1>
<p>The link is <a href="/s/${out.share.slug}"><code>/s/${out.share.slug}</code></a> — it expires ${time(out.share.expires_at)}${out.share.allowed_subjects ? ' and only the people you named can open it' : ''}.</p>

<p class="muted">${out.share.public ? 'Anyone with the link can open the page and download, no account needed. Revoke it at any time.' : 'Everyone who opens it has to be signed in to OpenVibe before they can download.'}</p>
<p><a class="sc-btn sc-primary" href="/s/${out.share.slug}">Open the share page</a> <a class="sc-btn" href="/files/${row.id}">Back to the file</a></p>`,
        });
    });

    r.post('/files/:id/agent-grants', mustSignIn('/files'), budgeted('media-hub.file.grant'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const owner = requesterOf(req);
        const out = await drive.createAgentGrant(owner, {
            fileId: String(req.params.id || ''),
            agentSubject: String(req.body.agent_subject || '').trim(),
            hours: req.body.hours,
        });
        if (out.error) return page(req, res, {
            title: 'Agent access not granted', crumbs: [{ label: 'Home', href: '/' }, { label: 'Your files', href: '/files' }],
            body: html`<h1>Agent access not granted</h1><p>${out.error === 'file.not_found' ? 'No such file.' : 'Use an agent subject such as agent:agt_… and an expiry from 1 to 720 hours.'}</p><p><a href="/files/${req.params.id}#agent-access">Back to this file</a></p>`,
        }, 422);
        return res.redirect(303, `/files/${req.params.id}#agent-access`);
    });

    r.post('/agent-grants/:id/revoke', mustSignIn('/files'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const out = await drive.revokeAgentGrant(requesterOf(req), String(req.params.id || ''));
        const from = String(req.body.from || '');
        if (!out.error && rules.isFileId(from) && out.grant.file_id === from) return res.redirect(303, `/files/${from}#agent-access`);
        return res.redirect(303, '/files');
    });

    r.post('/folders', mustSignIn('/files'), budgeted('media-hub.folder.create'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const { folder } = await folderOf(req);
        const out = await drive.createFolder(requesterOf(req), { name: (req.body || {}).name, parentId: folder ? folder.id : null });
        if (out.error) {
            return page(req, res, {
                title: 'The folder was not made',
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Your files', href: '/files' }],
                body: html`<h1>The folder was not made</h1>${notice(out.detail, 'warn')}<p><a class="sc-btn" href="/files">Back to your files</a></p>`,
            }, out.error === 'folder.exists' ? 409 : 422);
        }
        return res.redirect(303, folder ? `/files?folder=${encodeURIComponent(folder.id)}` : '/files');
    });

    r.post('/shares/:slug/revoke', mustSignIn('/files'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        await drive.revokeShare(requesterOf(req), String(req.params.slug || ''));
        const from = String((req.body || {}).from || '');
        return res.redirect(303, rules.isFileId(from) ? `/files/${from}#share` : '/files#shared');
    });

    // ── Rename, move, folder delete (the drive's "full controls", 2026-11-07) ──
    const refused = (req, res, what, detail, back, status = 422) => page(req, res, {
        title: what,
        crumbs: [{ label: 'Home', href: '/' }, { label: 'Your files', href: '/files' }],
        body: html`<h1>${what}</h1>${notice(detail, 'warn')}<p><a class="sc-btn" href="${back}">Go back</a></p>`,
    }, status);

    r.post('/files/:id/rename', mustSignIn('/files'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const owner = requesterOf(req);
        const out = await drive.renameFile(owner, String(req.params.id || ''), (req.body || {}).name);
        if (out.error === 'file.not_found') return notFoundFile(req, res);
        if (out.error) return refused(req, res, 'The file was not renamed', out.detail, `/files/${req.params.id}`);
        return res.redirect(303, (req.body || {}).from === 'file' ? `/files/${out.file.id}` : folderHref(out.file.folder_id));
    });

    r.post('/files/:id/move', mustSignIn('/files'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const owner = requesterOf(req);
        const to = String((req.body || {}).to || '') || null;
        const out = await drive.moveFile(owner, String(req.params.id || ''), to);
        if (out.error === 'file.not_found') return notFoundFile(req, res);
        if (out.error) return refused(req, res, 'The file was not moved', out.detail, `/files/${req.params.id}`, 404);
        return res.redirect(303, `/files/${out.file.id}`);
    });

    r.post('/folders/:id/rename', mustSignIn('/files'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const out = await drive.renameFolder(requesterOf(req), String(req.params.id || ''), (req.body || {}).name);
        if (out.error) return refused(req, res, 'The folder was not renamed', out.detail, '/files', out.error === 'folder.exists' ? 409 : out.error === 'folder.not_found' ? 404 : 422);
        return res.redirect(303, folderHref(out.folder.parent_id));
    });

    r.post('/folders/:id/delete', mustSignIn('/files'), async (req, res) => {
        if (!sameSite(req, res, '/files')) return undefined;
        const out = await drive.deleteFolder(requesterOf(req), String(req.params.id || ''));
        if (out.error) return refused(req, res, 'The folder was not deleted', out.detail, folderHref(String(req.params.id || '')), out.error === 'folder.not_found' ? 404 : 409);
        return res.redirect(303, folderHref(out.folder.parent_id));
    });

    // ── Downloading ──────────────────────────────────────────
    /**
     * Send a file's bytes. MediaHub is in the path on purpose: the browser-facing headers are the security policy
     * (always an attachment, never a sniffed type, the real type only for a short safe list), and this is the only
     * place that can guarantee them whatever Media does with the object. Media's own signed URL is used underneath,
     * on the configured Media host, and is never handed to a browser.
     */
    // The bytes of a drive file (server/http/send-file.js, shared with the API's /files/:id/content).
    const sendFile = (req, res, row) => require('./send-file').sendDriveFile(media, req, res, row);

    /**
     * A preview of an image: Media's resized WebP of the object (a signed variant; the original when Media cannot make
     * one), for the person allowed to see the file. Private to their browser for five minutes; never an attachment.
     */
    async function sendPreview(req, res, row) {
        if (!row || !rules.isPreviewable(row.content_type)) return res.status(404).type('text/plain').send('No preview.');
        const w = rules.PREVIEW_WIDTHS.includes(Number(req.query.w)) ? Number(req.query.w) : rules.PREVIEW_WIDTHS[0];
        const got = await media.bytes(row.object_id, { variant: { w, fmt: 'webp' } });
        if (!got.ok && require('./media-busy').isMediaBusy(got)) {
            require('./media-busy').busyHeaders(res, got);
            return res.status(503).type('text/plain').send('OpenVibe.Media is busy. Try again in a moment.');
        }
        const type = got.ok ? String(got.res.headers.get('content-type') || '') : '';
        if (!got.ok || !rules.isPreviewable(type)) return res.status(got.ok ? 404 : 502).type('text/plain').send('No preview.');
        res.status(200).set({
            'Content-Type': type,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'X-Robots-Tag': 'noindex',
            'Cache-Control': 'private, max-age=300',
        });
        const len = got.res.headers.get('content-length');
        if (len) res.set('Content-Length', len);
        if (!got.res.body) return res.end();
        try { await pipeline(Readable.fromWeb(got.res.body), res); } catch { res.destroy(); }
        return undefined;
    }

    /** A font file, for this drive's own specimen: the bytes in their font type, to whoever may open the file. */
    async function sendFont(req, res, row) {
        const type = row && rules.fontType(row.content_type, row.name);
        if (!type) return res.status(404).type('text/plain').send('Not a font.');
        const got = await media.bytes(row.object_id);
        if (!got.ok) {
            const busy = require('./media-busy');
            if (busy.isMediaBusy(got)) {
                busy.busyHeaders(res, got);
                return res.status(503).type('text/plain').send('OpenVibe.Media is busy. Try again in a moment.');
            }
            return res.status(got.status === 404 || got.status === 410 ? 404 : 502).type('text/plain').send('No font.');
        }
        res.status(200).set({
            'Content-Type': type,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'X-Robots-Tag': 'noindex',
            'Cache-Control': 'private, max-age=300',
        });
        const len = got.res.headers.get('content-length');
        if (len) res.set('Content-Length', len);
        if (!got.res.body) return res.end();
        try { await pipeline(Readable.fromWeb(got.res.body), res); } catch { res.destroy(); }
        return undefined;
    }

    async function fileForRead(req) {
        const id = String(req.params.id || '');
        const row = rules.isFileId(id) ? await ctx.store.getFile(s, id) : null;
        if (!row || row.deleted_at || row.binned_at) return null;
        if (signedIn(req) && row.owner === requesterOf(req)) return row;
        return await sharing.canView(req.viewer, 'download', row.id) ? row : null;
    }

    r.get('/files/:id/preview', async (req, res) => {
        const row = await fileForRead(req);
        return sendPreview(req, res, row);
    });

    r.get('/files/:id/font', async (req, res) => {
        const row = await fileForRead(req);
        if (!row) return res.status(404).type('text/plain').send('Not found.');
        return sendFont(req, res, row);
    });

    r.get('/files/:id/download', async (req, res) => {
        const row = await fileForRead(req);
        if (!row) return notFoundFile(req, res);
        return sendFile(req, res, row);
    });

    // ── Share links ──────────────────────────────────────────
    /**
     * The share a visitor is looking at, and whether they may open it. A share page needs a signed-in person like
     * every other file page: the link is what makes the file reachable at all, and being signed in is what makes
     * the download attributable.
     */
    async function openShare(req, res) {
        const viewer = viewerOf(req);
        const slug = String(req.params.slug || '');
        const share = rules.isSlug(slug) ? await drive.shareBySlug(slug) : null;
        const state = drive.stateOf(share, s.iso());
        if (!share || state === 'revoked' || state === 'expired') {
            page(req, res, {
                title: 'Link not available',
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Share link' }],
                body: html`<h1>That link is not available</h1><p class="muted">It has expired or been revoked by the person who made it. <a href="/">OpenVibe.Download</a>.</p>`,
            }, 404);
            return null;
        }
        if (state === 'suspended') {
            page(req, res, {
                title: 'Link suspended',
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Share link' }],
                body: html`<h1>This link is suspended</h1>${notice('People reported it, so it is with OpenVibe staff until they have looked at it. Nothing can be downloaded from it in the meantime.', 'warn')}<p class="muted"><a href="/safety">What happens when you report something</a>.</p>`,
            }, 403);
            return null;
        }
        if (!drive.allowedFor(share, viewer)) {
            page(req, res, {
                title: 'Not shared with you',
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Share link' }],
                body: html`<h1>This link is not for you</h1><p class="muted">It was shared with particular OpenVibe accounts. You are signed in as <strong${markAttr({ subject: req.viewer.subject, username: req.viewer.username })}>${req.viewer.displayName || req.viewer.username || 'you'}</strong>. <a href="/files">Your files</a>.</p>`,
            }, 403);
            return null;
        }
        if (share.file_id) {
            const file = await fileById(share);
            if (file && file.share_v1 && !await sharing.canView(req.viewer, 'download', file.id)) {
                notFoundFile(req, res);
                return null;
            }
        }
        return share;
    }

    /** Public links (mh_shares.public) open for anyone with them; every other link still needs a signed-in person. */
    const signedInUnlessPublic = (why) => {
        const gate = mustSignIn('here', why);
        return async (req, res, next) => {
            const slug = String(req.params.slug || '');
            const share = rules.isSlug(slug) ? await drive.shareBySlug(slug) : null;
            if (share && share.public === true) return next();
            return gate(req, res, next);
        };
    };

    // A single-file share's picture, for whoever may open the share (the same checks as the page; not a download).
    r.get('/s/:slug/preview', signedInUnlessPublic('A share link still needs an OpenVibe account.'), async (req, res) => {
        const share = await openShare(req, res);
        if (!share) return undefined;
        return sendPreview(req, res, share.file_id ? await fileById(share) : null);
    });

    r.get('/s/:slug', signedInUnlessPublic('This share link needs an OpenVibe account: its owner shared it with signed-in people only.'), async (req, res) => {
        const share = await openShare(req, res);
        if (!share) return undefined;
        const mine = signedIn(req) && share.owner === requesterOf(req);
        const identity = share.owner_username && ctx.identity?.cachedLookup ? await ctx.identity.cachedLookup(share.owner_username).catch(() => null) : null;
        const ownerDisplayName = identity?.status === 'found' && identity.id === String(share.owner).slice(5) ? handleSpelling(share.owner_username, identity.display_name) : null;
        if (share.file_id) {
            const file = await fileById(share);
            if (!file) return shareGone(req, res, share);
            return page(req, res, {
                title: `${file.name} · shared by ${ownerDisplayName || share.owner_username || 'an OpenVibe member'}`,
                styles: ['kit.css'],
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Shared file' }],
                body: html`<h1>${file.name}</h1>
${notice(share.owner_username ? html`Shared ${share.public ? 'publicly' : 'with you'} by <span${markAttr({ username: share.owner_username })}>@${ownerDisplayName || share.owner_username}</span>.` : `Shared ${share.public ? 'publicly' : 'with you'} by an OpenVibe member.`, 'info')}
${rules.isPreviewable(file.content_type) ? html`<figure class="file-preview"><img src="/s/${share.slug}/preview?w=640" alt="${file.name}" decoding="async"></figure>` : ''}
${table(['Size', 'Type', 'Expires', 'Downloads'], [[fileSize(file), file.content_type, time(share.expires_at), String(Number(share.downloads) || 0)]])}
<p><a class="sc-btn sc-primary" href="/s/${share.slug}/download">Download</a> ${raw(shareButton({ url: `${config.baseUrl}/s/${share.slug}`, title: file.name, text: `${file.name} — shared by ${share.owner_username ? `@${ownerDisplayName || share.owner_username}` : 'an OpenVibe member'} on ${SITE_NAME}.`, image: rules.isPreviewable(file.content_type) ? `${config.baseUrl}/s/${share.slug}/preview?w=640` : '' }))} ${fileAsk(file, { mine })}</p>
${mine ? '' : reportForm(share)}
<p class="small muted">${REPORT_NOTE}</p>`,
            });
        }
        const files = (await Promise.all((await drive.listFiles(share.owner, { folderId: share.folder_id, limit: 200 }))
            .map(async (f) => !f.share_v1 || await sharing.canView(req.viewer, 'download', f.id) ? f : null))).filter(Boolean);
        const folder = await drive.ownFolder(share.owner, share.folder_id);
        return page(req, res, {
            title: `${folder ? folder.name : 'A folder'} · shared by ${ownerDisplayName || share.owner_username || 'an OpenVibe member'}`,
            styles: ['kit.css'],
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Shared folder' }],
            body: html`<h1>${folder ? folder.name : 'A folder'}</h1>
${notice(share.owner_username ? html`Shared ${share.public ? 'publicly' : 'with you'} by <span${markAttr({ username: share.owner_username })}>@${ownerDisplayName || share.owner_username}</span>.` : `Shared ${share.public ? 'publicly' : 'with you'} by an OpenVibe member.`, 'info')}
<p class="small muted">${files.length} file${files.length === 1 ? '' : 's'} · expires ${time(share.expires_at)} ${raw(shareButton({ url: `${config.baseUrl}/s/${share.slug}`, title: folder ? folder.name : 'A shared folder', text: `A folder shared by ${share.owner_username ? `@${ownerDisplayName || share.owner_username}` : 'an OpenVibe member'} on ${SITE_NAME}.` }))}</p>
${files.length ? html`<ul class="file-list">${files.map((f) => html`<li class="file"><span class="file-main"><span class="file-name">${f.name}</span><span class="file-meta small muted">${fileSize(f)} · ${f.content_type}</span></span><a class="sc-btn" href="/s/${share.slug}/f/${f.id}/download">Download</a></li>`)}</ul>` : html`<p class="muted">The folder is empty.</p>`}
${mine ? '' : reportForm(share)}`,
        });
    });

    /** The file row behind a file share, by its id — the owner's row, or null once it was deleted. */
    async function fileById(share) {
        const row = share.file_id ? await ctx.store.getFile(s, share.file_id) : null;
        return row && !row.deleted_at ? row : null;
    }

    const shareGone = (req, res, share) => page(req, res, {
        title: 'The file is gone',
        crumbs: [{ label: 'Home', href: '/' }, { label: 'Share link', href: `/s/${share.slug}` }],
        body: html`<h1>The file behind this link is gone</h1><p class="muted">Its owner deleted it. <a href="/">OpenVibe.Download</a>.</p>`,
    }, 410);

    const reportForm = (share) => html`<section class="card" aria-labelledby="h-report"><h2 id="h-report">Report this</h2>
<form method="post" action="/s/${share.slug}/report">
<div class="field"><label for="reason">Why?</label><select id="reason" name="reason" required>${rules.REASONS.map((x) => html`<option value="${x}">${rules.REASON_TEXT[x]}</option>`)}</select></div>
<div class="field"><label for="note">Anything to add? (optional)</label><textarea id="note" name="note" maxlength="500" rows="3"></textarea></div>
<p><button class="sc-btn" type="submit">Report it</button></p>
</form>
<p class="small muted">${REPORT_NOTE}</p></section>`;

    r.get('/s/:slug/download', signedInUnlessPublic('This share link needs an OpenVibe account before anything can be downloaded.'), async (req, res) => {
        const share = await openShare(req, res);
        if (!share) return undefined;
        const file = share.file_id ? await fileById(share) : null;
        if (!file) return shareGone(req, res, share);
        await ctx.store.countDownload(s, share.slug);
        return sendFile(req, res, file);
    });

    r.get('/s/:slug/f/:fileId/download', signedInUnlessPublic('This share link needs an OpenVibe account before anything can be downloaded.'), async (req, res) => {
        const share = await openShare(req, res);
        if (!share) return undefined;
        if (!share.folder_id) return res.redirect(303, `/s/${share.slug}`);   // a file share has no files inside it
        const files = await drive.listFiles(share.owner, { folderId: share.folder_id, limit: 1000 });
        const file = files.find((f) => f.id === String(req.params.fileId || ''));
        if (!file) {
            return page(req, res, {
                title: 'No such file',
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Shared folder', href: `/s/${share.slug}` }],
                body: html`<h1>No such file in this share</h1><p class="muted"><a href="/s/${share.slug}">The share page</a>.</p>`,
            }, 404);
        }
        if (file.share_v1 && !await sharing.canView(req.viewer, 'download', file.id)) return notFoundFile(req, res);
        await ctx.store.countDownload(s, share.slug);
        return sendFile(req, res, file);
    });

    r.post('/s/:slug/report', signedInUnlessPublic('Sign in to report this link.'), async (req, res) => {
        if (!sameSite(req, res, '/s')) return undefined;
        const slug = String(req.params.slug || '');
        const reason = String((req.body || {}).reason || '');
        const note = rules.cleanText((req.body || {}).note, 500);
        if (!rules.REASONS.includes(reason)) {
            return page(req, res, {
                title: 'That report was not sent',
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Share link', href: `/s/${slug}` }],
                body: html`<h1>That report was not sent</h1>${notice('Pick one of the reasons on the list.', 'warn')}<p><a class="sc-btn" href="/s/${slug}">Back to the share</a></p>`,
            }, 422);
        }
        const out = await drive.report(slug, { reporter: signedIn(req) ? requesterOf(req) : ctx.pics.addressId(req.ip), reason, note });
        if (out.error === 'share.own') {
            return page(req, res, {
                title: 'That is your share',
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Share link', href: `/s/${slug}` }],
                body: html`<h1>That is your own link</h1><p class="muted">You cannot report your own share. <a href="/files">Your files</a>.</p>`,
            }, 403);
        }
        if (out.error === 'report.duplicate') {
            return page(req, res, {
                title: 'Already reported',
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Share link', href: `/s/${slug}` }],
                body: html`<h1>You have already reported this</h1><p class="muted">One report per person per link. Thank you. <a href="/s/${slug}">Back to the share</a>.</p>`,
            }, 409);
        }
        if (out.error === 'share.revoked') {
            return page(req, res, {
                title: 'The link was taken down',
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Share link', href: `/s/${slug}` }],
                body: html`<h1>That link was already taken down</h1><p class="muted">Its owner revoked it. <a href="/">OpenVibe.Download</a>.</p>`,
            }, 409);
        }
        if (out.error) {
            return page(req, res, {
                title: 'No such share',
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Share link', href: `/s/${slug}` }],
                body: html`<h1>No such share</h1><p class="muted"><a href="/">OpenVibe.Download</a>.</p>`,
            }, 404);
        }
        return page(req, res, {
            title: 'Report received',
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Report received' }],
            body: html`<h1>Thank you — that is with us</h1>
${notice(out.suspended
                ? 'This share is suspended now and OpenVibe staff have been given it. Nothing can be downloaded from it until they have looked.'
                : `That was report ${out.count}. A share is suspended at ${rules.SUSPEND_AT_REPORTS} distinct reports, or at once for illegal content.`, 'warn')}
<p class="muted">Read <a href="/safety">how reports work</a>, or write to <a href="mailto:${ABUSE_EMAIL}">${ABUSE_EMAIL}</a>.</p>`,
        });
    });

    // ── The report queue (staff) ─────────────────────────────
    r.get('/staff', async (req, res) => {
        if (!signedIn(req)) return page(req, res, {
            title: 'Report queue',
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Report queue' }],
            body: html`<h1>The report queue</h1>${signInPrompt('The queue is for OpenVibe staff.', '/staff')}`,
        }, 401);
        if (!staffViewer(req)) return page(req, res, {
            title: 'Staff only',
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Report queue' }],
            body: html`<h1>Staff only</h1><p class="muted">The report queue is for OpenVibe staff — a Network role of <code>admin</code> or <code>global_mod</code>. Yours is <code>${req.viewer.role || 'user'}</code>. <a href="/files">Your files</a>.</p>`,
        }, 403);
        const rows = await ctx.store.staffQueue(s, { limit: 100 });
        const counts = await ctx.store.staffCounts(s);
        const items = [];
        for (const row of rows) items.push({ row, reports: await drive.reportsFor(row.slug), file: row.file_id ? await fileById(row) : null });
        const suspendedDrops = await drops.suspended();
        return page(req, res, {
            title: 'Report queue',
            description: 'Share links people reported, for OpenVibe staff to restore or remove.',
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Report queue' }],
            body: html`<h1>The report queue</h1>
<p class="sc-lede">${counts.reported} share link${counts.reported === 1 ? '' : 's'} reported, ${counts.suspended} suspended, ${counts.revoked} revoked by their owner. A share is suspended at ${rules.SUSPEND_AT_REPORTS} distinct reports, or at once for illegal content.</p>
${items.length ? items.map((it) => html`<section class="card staff-item">
<h2><a href="/s/${it.row.slug}">/s/${it.row.slug}</a> ${shareBadge(drive.stateOf(it.row, s.iso()))}</h2>
<p class="small muted">Shared by <code${it.row.owner_username ? markAttr({ username: it.row.owner_username }) : ''}>${it.row.owner_username ? `@${it.row.owner_username}` : it.row.owner}</code> · expires ${time(it.row.expires_at)} · ${Number(it.row.downloads)} downloads · ${Number(it.row.report_count)} report${Number(it.row.report_count) === 1 ? '' : 's'}</p>
${it.file ? html`<p><b>${it.file.name}</b> · ${rules.formatBytes(it.file.size)} · ${it.file.content_type} · object <code>${it.file.object_id}</code></p>` : html`<p class="muted">The file behind this link is gone, or it is a folder share.</p>`}
<ul class="report-list small">${it.reports.map((rp) => html`<li><b>${rp.reason}</b> · <code>${rp.reporter}</code> · ${time(rp.created_at)}${rp.note ? html` — ${rp.note}` : ''}</li>`)}</ul>
<form class="inline" method="post" action="/staff/${it.row.slug}/restore"><button class="sc-btn" type="submit">Restore it</button></form>
<form class="inline" method="post" action="/staff/${it.row.slug}/remove"><button class="sc-btn" type="submit">Remove the file</button></form>
</section>`) : html`<p class="muted">Nothing has been reported.</p>`}
${suspendedDrops.length ? html`<h2>Suspended uploads without an account</h2>${suspendedDrops.map((d) => html`<section class="card staff-item">
<h3><a href="/d/${d.slug}">/d/${d.slug}</a></h3>
<p><b>${d.name}</b> · ${rules.formatBytes(Number(d.size))} · ${d.content_type} · ${Number(d.report_count)} report${Number(d.report_count) === 1 ? '' : 's'} · uploaded ${time(d.created_at)} · object <code>${d.object_id}</code></p>
<form class="inline" method="post" action="/staff/drops/${d.slug}/restore"><button class="sc-btn" type="submit">Restore it</button></form>
<form class="inline" method="post" action="/staff/drops/${d.slug}/remove"><button class="sc-btn" type="submit">Take it down (and block the file)</button></form>
</section>`)}` : ''}`,
        });
    });

    r.post('/staff/:slug/restore', async (req, res) => {
        if (!signedIn(req) || !staffViewer(req)) return staffOnly(req, res);
        if (!sameSite(req, res, '/staff')) return undefined;
        await drive.restoreShare(String(req.params.slug || ''));
        return res.redirect(303, '/staff');
    });

    r.post('/staff/:slug/remove', async (req, res) => {
        if (!signedIn(req) || !staffViewer(req)) return staffOnly(req, res);
        if (!sameSite(req, res, '/staff')) return undefined;
        await drive.removeShared(String(req.params.slug || ''));
        return res.redirect(303, '/staff');
    });

    const staffOnly = (req, res) => page(req, res, {
        title: 'Staff only',
        crumbs: [{ label: 'Home', href: '/' }, { label: 'Report queue' }],
        body: html`<h1>Staff only</h1><p class="muted">Restoring or removing a share is for OpenVibe staff — a Network role of <code>admin</code> or <code>global_mod</code>.</p>`,
    }, signedIn(req) ? 403 : 401);

    // ── Drops: a file uploaded without an account (server/drive/drops.js; off until MEDIAHUB_DOWNLOAD_ANONYMOUS=1) ──
    const dropForm = () => html`<section class="card upload" aria-labelledby="h-drop" data-drop>
<h2 id="h-drop">Upload without an account</h2>
<div class="field"><label for="drop-file">File</label><input id="drop-file" type="file" required></div>
<p><button class="sc-btn sc-primary" type="button" data-drop-send>Upload and get a link</button></p>
<p class="small muted">Up to ${rules.formatBytes(drops.config.maxBytes)}, ${drops.config.perDay} files a day. The link is public: anyone who has it can download. The file is kept ${drops.config.idleDays} days after its last download, and you get a delete link once. Read <a href="/safety">the rules</a> first.</p>
<noscript><p class="small">Uploading without an account needs JavaScript (the file goes up in parts). <a href="/auth/login?next=%2Ffiles">Sign in</a> to upload with a plain form.</p></noscript>
<progress id="drop-progress" max="100" value="0" hidden></progress>
<div id="drop-status" class="small" role="status"></div>
</section>`;
    const dropCrumbs = (drop) => [{ label: 'Home', href: '/' }, { label: drop ? drop.name : 'A file' }];
    const dropOff = (req, res) => page(req, res, { title: 'Not found', styles: ['kit.css'], crumbs: dropCrumbs(null), body: html`<h1>Not found</h1>${raw(kit.empty({ icon: 'download', title: 'No file here', text: 'This file page does not exist, or the file was removed.', action: { href: '/', label: 'Open OpenVibe.Download', icon: 'download' } }))}` }, 404);
    /** The drop behind /d/<slug>: active, or suspended (shown as such); removed or unknown is a 404, or a 410 when it was there. */
    async function openDrop(req, res) {
        if (!drops.enabled()) return dropOff(req, res) && null;
        const drop = await drops.get(req.params.slug);
        if (!drop) { dropOff(req, res); return null; }
        if (drop.state === 'removed') {
            page(req, res, { title: 'The file is gone', crumbs: dropCrumbs(drop), body: html`<h1>This file is gone</h1><p class="muted">It was deleted by its uploader, taken down, or not downloaded for ${drops.config.idleDays} days.</p>` }, 410);
            return null;
        }
        return drop;
    }
    const dropReporter = (req) => (signedIn(req) ? requesterOf(req) : drops.addressId(req.ip));

    r.get('/d/:slug', async (req, res) => {
        const drop = await openDrop(req, res);
        if (!drop) return undefined;
        const suspended = drop.state === 'suspended';
        return page(req, res, {
            title: `${drop.name} · OpenVibe.Download`,
            styles: ['kit.css'],
            noindex: true, cache: cache.htmlHeaders({ private: true }),
            crumbs: dropCrumbs(drop),
            body: html`<h1>${drop.name}</h1>
${suspended ? notice('This file was reported and is suspended until OpenVibe staff look at it.', 'warn') : notice('Uploaded without an account: OpenVibe does not know who sent it. Download only what you trust.', 'info')}
${table(['Size', 'Type', 'Uploaded', 'Downloads'], [[rules.formatBytes(Number(drop.size)), drop.content_type, time(drop.created_at), String(Number(drop.downloads) || 0)]])}
${suspended ? '' : html`<p><a class="sc-btn sc-primary" href="/d/${drop.slug}/download" rel="nofollow">Download</a> ${fileAsk(drop)}</p>`}
<p class="small muted">Kept ${drops.config.idleDays} days after its last download.</p>
${suspended ? '' : html`<section class="card" aria-labelledby="h-report"><h2 id="h-report">Report this</h2>
<form method="post" action="/d/${drop.slug}/report">
<div class="field"><label for="reason">Why?</label><select id="reason" name="reason" required>${rules.REASONS.map((x) => html`<option value="${x}">${rules.REASON_TEXT[x]}</option>`)}</select></div>
<div class="field"><label for="note">Anything to add? (optional)</label><textarea id="note" name="note" maxlength="500" rows="3"></textarea></div>
<p><button class="sc-btn" type="submit">Report it</button></p>
</form><p class="small muted">${REPORT_NOTE}</p></section>`}`,
        });
    });

    r.get('/d/:slug/download', async (req, res) => {
        const drop = await openDrop(req, res);
        if (!drop) return undefined;
        if (drop.state !== 'active') return res.redirect(303, `/d/${drop.slug}`);
        await drops.countDownload(drop);
        return sendFile(req, res, drop);
    });

    r.post('/d/:slug/report', async (req, res) => {
        const drop = await openDrop(req, res);
        if (!drop) return undefined;
        if (!sameSite(req, res, `/d/${drop.slug}`)) return undefined;
        const b = req.body || {};
        const out = await drops.report(drop, { reporter: dropReporter(req), reason: String(b.reason || ''), note: b.note });
        return page(req, res, {
            title: 'Thanks', crumbs: dropCrumbs(drop),
            body: html`<h1>${out.ok ? 'Thanks: OpenVibe staff will see it' : 'The report did not go through'}</h1>${out.ok ? (out.recorded ? (out.suspended ? notice('The file is suspended until staff decide.', 'ok') : notice('Your report was counted.', 'ok')) : notice('You reported this file already.', 'info')) : notice(out.detail, 'warn')}<p><a class="sc-btn" href="/d/${drop.slug}">Back</a></p>`,
        }, out.ok ? 200 : 422);
    });

    r.get('/d/:slug/delete', async (req, res) => {
        const drop = await openDrop(req, res);
        if (!drop) return undefined;
        const key = String(req.query.key || '');
        return page(req, res, {
            title: 'Delete this file', noindex: true, cache: cache.htmlHeaders({ private: true }), crumbs: dropCrumbs(drop),
            body: html`<h1>Delete ${drop.name}?</h1>
<form method="post" action="/d/${drop.slug}/delete">
<div class="field"><label for="key">Delete key</label><input id="key" name="key" type="text" value="${key}" required autocomplete="off"></div>
<p><button class="sc-btn" type="submit">Delete it for good</button></p></form>`,
        });
    });

    r.post('/d/:slug/delete', async (req, res) => {
        const drop = await openDrop(req, res);
        if (!drop) return undefined;
        if (!sameSite(req, res, `/d/${drop.slug}`)) return undefined;
        if (!drops.keyMatches(drop, String((req.body || {}).key || ''))) {
            return page(req, res, { title: 'Wrong key', crumbs: dropCrumbs(drop), body: html`<h1>That is not this file's delete key</h1><p><a class="sc-btn" href="/d/${drop.slug}/delete">Try again</a></p>` }, 403);
        }
        await drops.remove(drop);
        return page(req, res, { title: 'Deleted', crumbs: dropCrumbs(null), body: html`<h1>Deleted</h1><p class="muted">The file and its link are gone, and OpenVibe.Media was asked to drop the bytes.</p>` });
    });

    r.post('/staff/drops/:slug/restore', async (req, res) => {
        if (!signedIn(req) || !staffViewer(req)) return staffOnly(req, res);
        if (!sameSite(req, res, '/staff')) return undefined;
        const drop = await drops.get(req.params.slug);
        if (drop) await drops.restore(drop);
        return res.redirect(303, '/staff');
    });

    r.post('/staff/drops/:slug/remove', async (req, res) => {
        if (!signedIn(req) || !staffViewer(req)) return staffOnly(req, res);
        if (!sameSite(req, res, '/staff')) return undefined;
        const drop = await drops.get(req.params.slug);
        if (drop) await drops.remove(drop, { block: true });
        return res.redirect(303, '/staff');
    });

    // ── Backups: sync keys for the openvibe-download command ──
    const SYNC_COMMAND = 'npx -y -p https://codeload.github.com/OpenVibers/OpenVibe.SDK/tar.gz/refs/tags/v0.49.0 openvibe-download';
    const syncCrumbs = [{ label: 'Home', href: '/' }, { label: 'Your files', href: '/files' }, { label: 'Back up a folder', href: '/sync' }];
    const keyState = (k) => (k.revoked_at ? `revoked ${time(k.revoked_at)}` : k.last_used_at ? html`last used ${time(k.last_used_at)}` : 'not used yet');

    r.get('/sync', mustSignIn('/sync', 'A backup goes into your own drive, so it needs your OpenVibe account.', { open: true }), async (req, res) => {
        const keys = await syncKeys.list(requesterOf(req));
        return page(req, res, {
            title: 'Back up a folder',
            styles: ['kit.css'],
            crumbs: syncCrumbs,
            body: html`<h1>Back up a folder from your computer</h1>
<p class="sc-prose">The <code>openvibe-download</code> command keeps a folder on your computer copied into your drive: run it once, or on a schedule, and it sends only what is new or changed. It needs Node.js 20 or newer and a sync key from this page.</p>
<section aria-labelledby="h-steps"><h2 id="h-steps">How</h2>
<ol class="prose">
<li>Make a sync key below, named after the computer it is for. Copy it: it is shown once.</li>
<li>On that computer, put it in the environment as <code>OPENVIBE_DOWNLOAD_KEY</code>.</li>
<li>Run <code>${SYNC_COMMAND} sync ~/Documents --to Backups/laptop</code></li>
</ol>
<p class="small muted">Add <code>--dry-run</code> to see what it would send, and <code>--delete</code> to also remove drive files whose local copy is gone (without it, a backup only ever adds). Files keep their folders; a file is sent again when its size or contents change. Uploads through a sync key count against your ${rules.formatBytes(config.quotas.bytes)} and up to ${config.quotas.syncUploadsPerDay} files a day.</p></section>
<section aria-labelledby="h-keys"><h2 id="h-keys">Your sync keys</h2>
${keys.length ? html`<ul class="file-list">${keys.map((k) => html`<li class="file"><span class="file-main"><span class="file-name">${k.name}</span><span class="file-meta small muted"><code>${k.prefix}…</code> · made ${time(k.created_at)} · ${keyState(k)}</span></span>
${k.revoked_at ? '' : html`<form class="inline" method="post" action="/sync/keys/${k.id}/revoke"><button class="sc-btn" type="submit">Revoke</button></form>`}</li>`)}</ul>` : raw(kit.empty({ icon: 'key', title: 'No sync keys yet', text: 'Make one below, then put it in the environment of the computer that backs up.', action: { href: '#key-name', label: 'Make a sync key', icon: 'plus' } }))}
<form class="inline" method="post" action="/sync/keys">
<label for="key-name">Computer</label> <input id="key-name" name="name" type="text" maxlength="${syncKeys.NAME_MAX}" placeholder="laptop" required> <button class="sc-btn sc-primary" type="submit">Make a sync key</button>
</form>
<p class="small muted">A key can read and fill your drive and nothing else: it cannot make share links, and it does nothing on OpenVibe.Pics or OpenVibe.Video. Revoke it here the moment a computer is lost.</p></section>`,
        });
    });

    r.post('/sync/keys', mustSignIn('/sync'), budgeted('media-hub.sync_key.create'), async (req, res) => {
        if (!sameSite(req, res, '/sync')) return undefined;
        const out = await syncKeys.create(requesterOf(req), (req.body || {}).name);
        if (!out.ok) {
            return page(req, res, {
                title: 'No key was made', crumbs: syncCrumbs,
                body: html`<h1>No key was made</h1>${notice(out.detail, 'warn')}<p><a class="sc-btn" href="/sync">Back</a></p>`,
            }, out.code === 'sync_key.limit' ? 429 : 422);
        }
        res.set('Cache-Control', 'no-store');
        return page(req, res, {
            title: 'Your new sync key', crumbs: syncCrumbs,
            body: html`<h1>Your sync key for ${out.row.name}</h1>
${notice('Copy it now: it is not shown again. Anyone holding it can read and fill your drive.', 'warn')}
<p><code class="sync-key">${out.key}</code></p>
<p class="sc-prose">On that computer:</p>
<pre class="sync-command"><code>export OPENVIBE_DOWNLOAD_KEY=${out.key}
${SYNC_COMMAND} sync ~/Documents --to Backups/${out.row.name.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 40) || 'computer'}</code></pre>
<p><a class="sc-btn" href="/sync">Done</a></p>`,
        });
    });

    r.post('/sync/keys/:id/revoke', mustSignIn('/sync'), async (req, res) => {
        if (!sameSite(req, res, '/sync')) return undefined;
        await syncKeys.revoke(requesterOf(req), String(req.params.id || ''));
        return res.redirect(303, '/sync');
    });

    // ── Safety ───────────────────────────────────────────────
    r.get('/safety', (req, res) => page(req, res, {
        index: true, cache: PUBLIC_CACHE,
        title: 'Safety rules',
        description: 'What OpenVibe.Download allows, what it does not, how reports work, and who to write to.',
        crumbs: [{ label: 'Home', href: '/' }, { label: 'Safety' }],
        styles: [showcase.STYLESHEET],
        body: html`<h1>The rules of OpenVibe.Download</h1>
${notice(drops.enabled() ? 'This is a drive with share links, and uploads without an account are counted against the address they came from. It is not a place to hide: reports act on every link.' : 'This is a private drive with share links. It is not a place to hide, and nothing here is anonymous.', 'warn')}
<section class="sc-sec" aria-labelledby="h-rules"><h2 id="h-rules">What is not allowed</h2>
<ul class="prose">${SAFETY_RULES.map((x) => html`<li>${x}</li>`)}</ul></section>
<section class="sc-sec" aria-labelledby="h-uploads"><h2 id="h-uploads">Who can do what</h2>
<ul class="prose">
<li><b>Uploads come from a signed-in OpenVibe account</b>, or a sync key its owner made on <a href="/sync">/sync</a> for their own backups${drops.enabled() ? html`, or without an account: up to ${rules.formatBytes(drops.config.maxBytes)}, ${drops.config.perDay} a day per address, with a public page, a delete key shown once, and deleted ${drops.config.idleDays} days after the last download` : ''}. No app or service token can post a file here.</li>
<li><b>Every file is private to the person who uploaded it.</b> Nobody else sees it in a list, and nobody else can download it.</li>
<li><b>A share link is for signed-in people unless its owner makes it public.</b> A signed-in link needs the person opening it to be signed in; a public link opens for anyone who has it. Every share page says who shared it and has a Report form.</li>
<li><b>A share can be limited to named OpenVibe usernames</b>, expire in an hour to ${rules.EXPIRY_MAX_HOURS / 24} days, and be revoked at any moment — after which it stops working at once.</li>
<li><b>Downloads never happen in a page.</b> A file is always sent as an attachment with a no-sniff header, and a type that is not on a short safe list is sent as an opaque blob. Uploaded HTML and SVG are never rendered.</li>
</ul></section>
<section class="sc-sec" aria-labelledby="h-reports"><h2 id="h-reports">How reports work</h2>
<p class="sc-prose">${REPORT_NOTE} A report says why: malware, illegal content, copyright, or something else, with room to explain in up to 500 characters. You can report a share once, and reporting your own share is refused.</p>
<p class="sc-prose">Reports are read by OpenVibe staff — a Network role of <code>admin</code> or <code>global_mod</code>. Staff can restore a share (the report stays on the record) or remove the file, which deletes it for its owner as well and asks OpenVibe.Media to delete the object.</p></section>
<section class="sc-sec" aria-labelledby="h-limits"><h2 id="h-limits">The limits</h2>
<ul class="prose">
<li>${rules.formatBytes(config.quotas.bytes)} stored per person.</li>
<li>${rules.formatBytes(config.quotas.maxFileBytes)} in one file.</li>
<li>${config.quotas.uploadsPerDay} uploads a day, from midnight UTC.</li>
<li>${config.quotas.maxShares} live share links at a time.</li>
<li>A share expires in ${rules.EXPIRY_MIN_HOURS} hour${rules.EXPIRY_MIN_HOURS === 1 ? '' : 's'} to ${rules.EXPIRY_MAX_HOURS / 24} days, seven by default.</li>
</ul>
<p class="sc-prose">The bytes live in <a href="https://openvibe.media">OpenVibe.Media</a>, the network's own media service. Deleting a file here asks Media to delete its object; Media keeps its own retention period before the bytes are purged.</p></section>
<section class="sc-sec" aria-labelledby="h-contact"><h2 id="h-contact">Report abuse, or a copyright problem</h2>
<p class="sc-prose">Write to <a href="mailto:${ABUSE_EMAIL}">${ABUSE_EMAIL}</a> for anything that needs a human now — illegal content, malware, a threat. Copyright complaints go to <a href="mailto:${DMCA_EMAIL}">${DMCA_EMAIL}</a>; say which link, and what right you hold. The Report form on any share page is faster for everything else.</p></section>
<section class="sc-sec" aria-labelledby="h-account"><h2 id="h-account">Your account, your data</h2>
<p class="sc-prose">Your files, folders, share links, reports and upload counts are yours to export or delete with your OpenVibe account (ADR-033): deleting the account deletes them here and asks OpenVibe.Media to delete the objects. Read more in the <a href="https://openvibe.network">account settings on OpenVibe.Network</a>.</p></section>`,
    }));

    // ── The update log ───────────────────────────────────────
    r.get('/updates', (req, res) => page(req, res, {
        index: true, cache: PUBLIC_CACHE,
        title: `What shipped on ${SITE_NAME}`,
        body: raw(frame.updatesBody({ service: 'media-hub', siteName: SITE_NAME }) + `<script src="${ovServe.url('shipped.js')}" defer></script>`),
    }));

    // ── Discovery: robots.txt, sitemap.xml, llms.txt, llms-full.txt ──
    r.use(createDiscoveryRoutes(ctx));
    return r;
}

module.exports = { createPageRoutes, SAFETY_RULES, ABUSE_EMAIL };
