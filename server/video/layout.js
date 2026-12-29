'use strict';

/**
 * The OpenVibe.Video page shell. Same composition as the drive's layout (openvibe-shared/shell,
 * the OpenVibe Frame navbar and footer, the shared app icon), but public and read-only: no drive
 * navigation, and every canonical URL is on the video host. The brand here is OpenVibe.Video.
 *
 * A page rendered for a signed-in person names them (and a session cookie is present), so it is
 * private and never cached; every other page stays public. Cloudflare ignores Vary, so the cache
 * decision is made from the session cookie's presence rather than Vary.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const appIcon = require('openvibe-shared/app-icon');
const ovServe = require('openvibe-shared/serve');
const shell = require('openvibe-shared/shell');
const cache = require('openvibe-shared/cache-policy');
const seo = require('openvibe-shared/seo');
const agentLayer = require('openvibe-shared/agent-layer');
const { isTwinPath } = require('./agent-pages');
const { html, raw, esc, render } = require('../render/html');
const { markAttr } = require('../render/name-mark');

const NETWORK_URL = 'https://openvibe.network';
const SITE_NAME = 'OpenVibe.Video';
const TAGLINE = 'Upload, record and watch, with AI captions and chapters';
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');

const hashes = new Map();
function assetVersion(rel) {
    if (hashes.has(rel)) return hashes.get(rel);
    let v = 'dev';
    try { v = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch { /* missing asset */ }
    hashes.set(rel, v);
    return v;
}
const asset = (rel) => `/${rel}?v=${assetVersion(rel)}`;
// This hash pins the Cam PR's recorder until its next reviewed release.
// Cam's kit, pinned by hash (Cam #116, 11-09; re-pinned for Cam #157, 11-12). The query names the version, so
// Cloudflare never hands this check an older copy cached under the plain URL. A Cam release that changes the kit ships with this pin.
const CAM_KIT_SRI = 'sha384-kl3F2X7Nsbid7Ono8Hgl02mz3pe7rFZdcLwl3CxzLbrsTStW2bYUrnhsAYKQKaSM';   // Cam #295 (12-11): the kit that answers an empty device list with no camera API
const CAM_KIT_URL = 'https://openvibe.cam/embed/cam-kit.js?v=kl3F2X7Nsbid';

// The pages with a Markdown twin (openvibe-shared/agent-layer): the home, API docs and every watch page, including
// /watch?v=<id> (with ?t= for a moment). agent-pages.js owns the one path predicate; this shell only names the twin.
const hasTwin = isTwinPath;

/** o: title, description, body (html), config, path, index, noindex, viewer, private, crumbs [{label, href}], scripts [rel],
 *     player (true: the network's video player, openvibe-shared player.js/css, on video[data-ov-player]),
 *     jsonLd (structured data for the page), image (its share image, an https URL), ogType,
 *     train (undefined: the default; true: the person said yes; anything else: noai, noimageai) */
function oneGraph(nodes) {
    if (!nodes || ![].concat(nodes).length) return undefined;
    return { '@context': 'https://schema.org', '@graph': [].concat(nodes).map(({ '@context': _context, ...node }) => node) };
}

/** The sites a public video may go on to (openvibe-shared mini.js data-across, plan 216): none unless config names them. */
function miniAcrossAttr(hosts) {
    const list = (Array.isArray(hosts) ? hosts : []).filter((h) => /^openvibe\.[a-z]{2,24}$/.test(String(h)));
    return list.length ? ` data-across="${list.join(' ')}"` : '';
}

// A verified Network access token is a JWT: base64url parts and dots, nothing that could end the init script.
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function renderPage(o) {
    // The front page's title says what the site is (search results show it; at most 60 characters).
    const title = o.title || (o.path === '/' ? `${SITE_NAME}: upload, record and watch, with AI captions` : SITE_NAME);
    const viewer = o.viewer || { kind: 'anonymous' };
    const signedIn = viewer.kind === 'user';
    // send() says whether this response may hold the viewer's token (no store keeps it). Anything else prints the guest
    // bar and lets navbar.js read the session (/auth/me, /auth/navbar-token) as before.
    const preset = signedIn && o.sessionInPage === true && typeof viewer.token === 'string' && JWT_SHAPE.test(viewer.token);
    // The no-JavaScript bar names the person only in a response no shared cache may keep (send: private or no-store).
    const named = signedIn && (o.sessionInPage === true || o.personalInPage === true);
    const pathNow = o.path || '/';
    // A watch page's address is /watch?v=<watch id>, so its canonical cannot drop the query (the default below does).
    const canonical = o.canonical || `${String(o.baseUrl).replace(/\/+$/, '')}${pathNow.split('?')[0]}`;
    const crumbs = (o.crumbs || []).length
        ? html`<nav class="crumbs" aria-label="Breadcrumbs">${o.crumbs.map((c, i) => html`${i ? ' / ' : ''}${c.href ? html`<a href="${c.href}">${c.label}</a>` : c.label}`)}</nav>`
        : '';
    // An indexable page that already shows crumbs also carries them as BreadcrumbList JSON-LD —
    // whether or not the page sent JSON-LD of its own — unless it sent its own breadcrumbs.
    // A noindex page never gets structured breadcrumbs.
    const jsonLdNodes = (() => {
        if (!o.index || !(o.crumbs || []).length) return o.jsonLd;
        const nodes = [].concat(o.jsonLd || []);
        if (nodes.some((n) => n && n['@type'] === 'BreadcrumbList')) return o.jsonLd;
        const base = String(o.baseUrl || '').replace(/\/+$/, '');
        const absUrl = (href) => (/^https?:\/\//i.test(href) ? href : `${base}${href.startsWith('/') ? '' : '/'}${href}`);
        return [...nodes, seo.jsonLd.breadcrumbs(o.crumbs.map((c) => ({ name: String(c.label), url: c.href ? absUrl(c.href) : canonical })))];
    })();
    const feedLinks = [
        seo.feedLinkTags({ rss: '/feed.xml', title: `${SITE_NAME}: newest videos (RSS)` }),
        seo.feedLinkTags({ atom: '/feed.atom', title: `${SITE_NAME}: newest videos (Atom)` }),
    ].join('\n');
    // A "busy, try again" page (pages.js busyPage) reloads itself after Live's Retry-After; it works without JavaScript.
    const refresh = o.refresh && Number.isSafeInteger(o.refresh.seconds) && /^\/(?!\/)/.test(String(o.refresh.url || ''))
        ? `<meta http-equiv="refresh" content="${o.refresh.seconds};url=${esc(o.refresh.url)}">\n` : '';
    // A page with a card that has a moving preview (pages.js previewAttrs) loads the one shared preview, after this
    // site's video-cards.js, which names the vendored hls.js for live cards and counts preview views.
    const mainHtml = render(o.body);
    // The home too: a filter brings its cards in later.
    const previews = /\sdata-ov-preview(-hls)?="|\sdata-ovv-home[\s>]/.test(mainHtml)
        ? `<link rel="stylesheet" href="${ovServe.url('ov-card-preview.css')}">
<script src="${asset('js/video-cards.js')}" data-hls-src="${asset('vendor/hls.light.min.js')}" defer></script>
<script src="${ovServe.url('ov-card-preview.js')}" defer></script>\n` : '';
    const head = `${refresh}<meta name="referrer" content="strict-origin-when-cross-origin">
${appIcon.headTags({ site: 'media-hub' })}
${feedLinks}
<link rel="stylesheet" href="${asset('css/app.css')}">
<link rel="stylesheet" href="${asset('css/video.css')}">
${(o.styles || []).map((name) => `<link rel="stylesheet" href="${ovServe.url(name)}">`).join('\n')}
${(o.sharedScripts || []).map((name) => `<script src="${ovServe.url(name)}" defer></script>`).join('\n')}
${(o.localStyles || []).map((rel) => `<link rel="stylesheet" href="${asset(rel)}">\n`).join('')}${previews}<script src="${ovServe.url('mini.js')}"${miniAcrossAttr(o.miniAcross)} defer></script>
${o.player ? `<link rel="stylesheet" href="${ovServe.url('player.css')}">\n<script src="${ovServe.url('player.js')}" defer></script>\n` : ''}${o.path === '/record' ? `<script src="${CAM_KIT_URL}" integrity="${CAM_KIT_SRI}" crossorigin="anonymous" defer></script>\n` : ''}${(o.scripts || []).map((rel) => `<script src="${asset(rel)}" defer></script>`).join('\n')}`;
    const account = named
        ? html`Signed in as <strong${markAttr({ subject: viewer.subject, username: viewer.username })}>${viewer.displayName || viewer.username || 'you'}</strong> · <a href="/auth/logout?next=${encodeURIComponent(pathNow)}">Sign out</a>`
        : html`<a href="/auth/login?next=${encodeURIComponent(pathNow)}">Sign in with OpenVibe</a>`;
    const body = `<a class="skip" href="#main">Skip to content</a>
<div id="navbar-mount"></div>
<noscript><div class="account-bar" role="navigation" aria-label="Account">${render(account)}</div></noscript>
<main id="main" class="page ovv-page">
${render(crumbs)}
${mainHtml}
</main>`;
    return shell.page({
        name: SITE_NAME,
        firstPaint: true,
        lang: 'en',
        title,
        titleSuffix: o.title ? ` · ${SITE_NAME}` : '',
        siteName: SITE_NAME,
        description: o.description || `${SITE_NAME} — ${TAGLINE}`,
        canonical,
        robots: o.noindex ? 'noindex' : (o.index ? 'index, follow' : 'noindex, nofollow'),
        // The person this page is about turned AI training off, or could not be read (server/ai-training.js): noai,
        // noimageai join the robots meta. Only a page that was asked passes it; undefined keeps the default.
        ...(o.train !== undefined ? { train: o.train === true } : {}),
        ...(jsonLdNodes ? { jsonLd: oneGraph(jsonLdNodes) } : {}),
        ...(o.image ? { image: o.image, imageAlt: title } : {}),
        ...(o.ogType ? { type: o.ogType } : {}),
        home: '/',
        // The pages with a twin name it, so a reader (or an agent) finds the Markdown of this page.
        agentLayer: hasTwin(pathNow),
        llms: '/llms.txt',
        navLinks: NAV_LINKS,
        navbar: {
            service: 'media-hub',
            // The response knows this person already; reserve the avatar slot before navbar.js starts. A preset user
            // makes navbar.js skip its /auth/me + tokenUrl read, the only other way it gets a token, and without one it
            // mounts no presence dot, Dock or bell: the preset carries the token, so it goes only into a no-store page.
            user: preset ? {
                subject_id: viewer.subject,
                username: viewer.username,
                display_name: viewer.displayName,
                role: viewer.role,
                avatar_url: viewer.avatarUrl || null,
                // The initials' colour when the avatar image fails (navbar.js), as /auth/me hands it over.
                profile_color: viewer.profileColor || null,
            } : null,
            ...(preset ? { token: viewer.token } : {}),
            apiBase: NETWORK_URL,
            // openvibe-shared 4.184.0 puts these links in the first HTML (frame.serverNav) from this list; a
            // noscript-only link is now a hidden one, so the no-JavaScript bar keeps it and the scripted bar does not.
            links: NAV_LINKS.map(({ noscriptOnly, ...l }) => ({ ...l, ...(noscriptOnly ? { hidden: true } : {}), active: l.href === '/' ? o.path === '/' : String(o.path || '').startsWith(l.href) })),
            appBar: true,   // phones: the places with icons as the bottom tab bar (Shared 4.20)
            search: { page: '/search', label: 'OpenVibe.Video' },
            history: { type: 'page', title },
            sessionUrl: '/auth/me',
            tokenUrl: '/auth/navbar-token',
            loginUrl: '/auth/login?next={path}',
            logoutUrl: '/auth/logout?next={path}',
            silentLogin: `${String(o.baseUrl).replace(/\/+$/, '')}/auth/login?silent=1&next={url}`,
        },
        // The full footer (the network's sites, its legal links), as every browse page has (owner, 2026-10-27: "where are
        // all those cool SEO links that … interconnect all our platforms"); the quiet line only where someone is mid-task.
        footer: { service: 'media-hub', variant: /^\/(upload|record)(\/|$)/.test(String(o.path || '')) ? 'compact' : 'full', brandName: SITE_NAME, updates: '/updates', links: [{ heading: 'OpenVibe.Video', items: [{ name: 'Video API docs', url: '/docs' }, { name: 'OpenAPI', url: '/openapi.json' }, { name: 'llms.txt', url: '/llms.txt' }] }] },
        head,
        body,
    });
}

// The site's own places in the navbar: the videos, and your playlists (signed in; the page asks you to sign in).
// The places: the main ones carry an icon (phones get them as the bottom tab bar), Playlists folds into the navbar's More
// (Shared 4.22). Search is the navbar's magnifier, which offers this site's own search first; the page without
// JavaScript keeps its Search link.
const NAV_LINKS = [
    { label: 'Videos', href: '/', icon: 'play' },
    { label: 'Search', href: '/search', icon: 'search', noscriptOnly: true },
    { label: 'Upload', href: '/upload', icon: 'upload' },
    { label: 'Record', href: '/record', icon: 'video' },
    { label: 'Your videos', short: 'Yours', href: '/me/videos', icon: 'film' },
    { label: 'Playlists', href: '/playlists', icon: 'steps', more: true },
];

// A signed-out copy is never reused without asking: Cloudflare drops `Vary` (it keeps only Accept-Encoding), so a
// browser keyed the guest copy by its URL alone and, for five minutes after a quiet sign-in, showed the signed-out page
// (no owner tools, "Sign in to save"; 2026-10-22). Cloudflare does not cache these pages (DYNAMIC), so nothing is lost.
const GUEST_HTML = 'public, max-age=0, must-revalidate';
/** Send a video page. Signed-out pages are public but always revalidated; a session cookie makes a page private, no-store. */
function send(res, status, o) {
    if (!res.get('Cache-Control')) res.set('Cache-Control', o.cache || (o.private ? cache.htmlHeaders({ private: true }) : GUEST_HTML));
    // The signed-in first paint prints the viewer's token for navbar.js; only a response no cache may keep holds it.
    const sessionInPage = /(?:^|,)\s*no-store\s*(?:,|$)/i.test(String(res.get('Cache-Control') || ''));
    // A private response may name the viewer in the no-JavaScript bar; a public one (a Bearer read) prints Sign in.
    const personalInPage = sessionInPage || /(?:^|,)\s*private\s*(?:,|$)/i.test(String(res.get('Cache-Control') || ''));
    res.set('Vary', 'Host');
    // The same no as the robots meta, in the header (after the route's own X-Robots-Tag, which stays).
    if (o.train !== undefined && o.train !== true) agentLayer.noTraining(res);
    // A page with a twin names it in the Link header, the same way the twin names the page. Use the page's own
    // canonical (a /watch?v=<id> page and its ?t= moment carry their query), not just the URL path.
    if (hasTwin(o.path)) {
        const canonical = o.canonical || `${String(o.baseUrl || '').replace(/\/+$/, '')}${String(o.path || '/').split('?')[0]}`;
        res.set('Link', seo.linkHeaderTags(canonical, '/llms.txt').header);
    }
    res.status(status).type('html').send(renderPage({ ...o, sessionInPage, personalInPage }));
}

module.exports = { renderPage, send, asset, assetVersion, SITE_NAME, TAGLINE, raw, html, hasTwin };
