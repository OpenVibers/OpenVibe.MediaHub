'use strict';

/**
 * OpenVibe.MediaHub — Express app factory; server/index.js listens, tests build their own instance with a temp database
 * and a mock Network.
 *
 *   /, /updates                                       the pages (http/pages.js)
 *   /api/v1/*                                         the API (http/api.js)
 *   /auth/*                                           Network SSO with PKCE (auth/sso.js)
 *   /api/health, /api/ready, /release.json, /metrics  (loopback only)
 *
 * The product fills this in: its routes in http/api.js, its pages in http/pages.js, its capabilities in
 * http/principal.js and its budgets in http/caller-limits.js. The plumbing here (helmet, SSO, legal pages,
 * static assets, the API mount, the 404 and the error handler) stays.
 */
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const contracts = require('openvibe-contracts');
const cache = require('openvibe-shared/cache-policy');

const configLib = require('./config');
const { openStore } = require('./db');
const { createKeyStore } = require('./auth/keys');
const { createSso } = require('./auth/sso');
const { createPrincipal } = require('./http/principal');
const { createSyncKeys } = require('./drive/syncKeys');
const { createDrops } = require('./drive/drops');
const { createApi } = require('./http/api');
const openapi = require('./http/openapi');
const { createPageRoutes } = require('./http/pages');
const { createVideoRoutes } = require('./video/pages');
const { createPicsRoutes } = require('./pics/pages');
const { createPics } = require('./pics/service');
const { createServiceReadiness } = require('./observability');
const { createCallerLimits } = require('./http/caller-limits');
const { assetVersion, send } = require('./render/layout');
const { html, raw } = require('./render/html');
const store = require('./drive/store');
const { createMediaClient } = require('./media/client');
const { createMediaViews } = require('./views/media-views');
const { createIdentity } = require('./network/identity');
const { createService } = require('./drive/service');
const { createUploads } = require('./drive/upload');
const { createAccount, createSender } = require('./account');
const { createPlaylists } = require('./video/playlists');
const { createIndexNow } = require('openvibe-shared/indexnow');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const VERSION = require('../package.json').version;
const { createHttpTelemetry } = require('openvibe-sdk/service');
const { createPgTelemetrySink } = require('openvibe-sdk/telemetry');

/**
 * opts: config, store, now (clock), fetchImpl (Network), log, limitsNow, callerLimits (false: count nobody,
 * tests only), valkey
 */
async function createApp(opts = {}) {
    const config = opts.config || configLib.load();
    const log = opts.log || console;
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const s = opts.store || await openStore(config, { now: opts.now, log });

    const keys = createKeyStore({ config, fetchImpl, log });
    const sso = createSso({ config, keys, fetchImpl, now: s.now, log });
    const principal = createPrincipal({ config, keys });
    // The product: bytes in OpenVibe.Media, the drive's own rules, and the two upload flows.
    const media = createMediaClient({ config, fetchImpl, log });
    const mediaViews = createMediaViews({ config, fetchImpl });
    const identity = createIdentity({ config, fetchImpl, log });
    const membership = require('./billing/membership').createMembership({ config, fetchImpl, log });
    const drive = createService({ s, media, identity, config, membership, log });
    // A Pics uploader's "Use my public posts for AI training" (server/pics/ai-training.js): off unless switched on.
    const picsAiTraining = require('./pics/ai-training').createPicsAiTraining({ config, fetchImpl, log, now: s.now });
    // The same switch on Video's pages about a person (server/ai-training.js); off unless switched on.
    const aiTraining = opts.aiTraining || require('./ai-training').createAiTrainingSignals({ config, fetchImpl, log, enabled: config.aiTrainingSignals });
    // videoUploads is made below; the account consumer only calls it when an event arrives. An AI training event goes to
    // each reader that is on.
    const account = createAccount({ db: s.db, config, media, log, onMediaVodReady: (vod) => videoUploads.importRecording(vod), aiTraining: require('./ai-training').eachAiTraining(picsAiTraining, aiTraining) });
    const playlists = createPlaylists({ s, config, log });
    // MediaHub's own events (server/events-outbox.js): written with the change, relayed to OpenVibe.Events.
    const eventsOutbox = require('./events-outbox').createEventsOutbox({ s, config, log, fetchImpl: opts.fetchImpl || null });
    const { createSharing, describeRef } = require('./sharing');
    // Sharing (openvibe-sdk/share): the row next to each picture, album, video and drive upload.
    const sharing = opts.sharing || createSharing({ db: s.db, config, outbox: { emit: (envelope) => eventsOutbox.emit(envelope) }, media, now: s.now, fetchImpl, log });
    const uploads = createUploads({ s, media, config, service: drive, sharing, log });
    const pics = createPics({ s, media, config, log, events: eventsOutbox, sharing });
    const picsDescribe = opts.picsDescribe || require('./pics/describe').createPicDescriber({ s, media, config, fetchImpl, log });
    const picsFindLater = opts.picsFindLater || require('./pics/find-later').createFindLater({ s, media, config, fetchImpl, log });
    // OpenVibe.Video uploads (server/video/uploads.js): Media VODs in this tenant.
    const videoUploads = require('./video/uploads').createUploads({ s, media, config, log, events: eventsOutbox, sharing });
    // Uploads written before their watch ids (migration 0024): fill them a batch at a time in the background, so a card
    // and a page can name /watch?v=<id> without asking Media for every row. A Media refusal only leaves them for later.
    if (media.enabled) videoUploads.backfillWatchIds({ limit: 200, log }).catch((err) => log.warn('[MediaHub] watch id backfill:', err.message));
    // IndexNow for openvibe.video: off without a key; a malformed key warns and stays off rather than stopping the site.
    // Created before the AI edit so a finished public upload can announce its page and moments (M46).
    const indexnow = opts.indexnow || (() => {
        const warn = (...a) => (log.warn || console.warn)(...a);
        // retries: 0 -- the senders that govern eligibility (the IndexNow sweep and the AI-edit
        // announce) recheck before every attempt themselves; a blind transport retry inside the
        // client would re-POST a revoked page after the recheck already passed.
        try { return createIndexNow({ host: config.video.url, key: config.video.indexnowKey, fetch: fetchImpl, log: warn, retries: 0 }); } catch (err) {
            warn(`[MediaHub] ${err.message} — IndexNow is off until INDEXNOW_KEY is fixed`);
            return createIndexNow({ host: config.video.url, key: '', fetch: fetchImpl, log: warn });
        }
    })();
    const videoAi = opts.videoAi || require('./video/ai-edit').createAiEdit({ s, media, config, fetchImpl, log, indexnow, events: eventsOutbox });
    const videoCuts = require('./video/cut').createCuts({ s, media, uploads: videoUploads, videoAi, sharing, config, log, spawnImpl: opts.spawnImpl });
    const videoStudio = require('./video/studio').createStudio({ s, media, uploads: videoUploads, videoCuts, config, log, fetchImpl });
    const syncKeys = createSyncKeys({ s, config });
    const drops = createDrops({ s, media, config, uploads, log });
    const videoSearch = require('./video/search-index').createVideoSearchIndex({ s, config, videoAi, videoCuts, aiTraining, fetchImpl, log });
    if (sharing.onChanged) sharing.onChanged((ref) => { if (ref.kind === 'video' && videoSearch) videoSearch.kick(); });
    const ctx = { config, s, store, keys, sso, principal, media, identity, drive, uploads, account, playlists, pics, picsDescribe, picsFindLater, picsAiTraining, eventsOutbox, videoUploads, videoAi, videoCuts, videoStudio, syncKeys, drops, videoSearch, mediaViews, fetchImpl, log, sharing, aiTraining };
    ctx.indexnow = indexnow;

    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', config.trustProxy);
    const release = require('openvibe-shared/release').createRelease({ service: 'media-hub', root: path.join(__dirname, '..') });
    require('./render/layout').setRelease(release.release);
    const metrics = require('openvibe-shared/metrics').instrument(app, { service: 'media-hub', release: release.release });
    app.locals.metrics = metrics.registry;
    // Request telemetry (openvibe-sdk/service, plan T1): one aggregated sample per route template, method and status
    // class each flush, stored in this service's telemetry_samples table; /shared, health, readiness and /metrics make
    // none. server/index.js flushes it on stop and keeps the table to 14 days.
    ctx.telemetry = createHttpTelemetry({ service: 'media-hub', sink: opts.telemetrySink || createPgTelemetrySink({ db: s.db, log }), skipPrefixes: ['/shared'], intervalMs: 60_000 });
    app.use(ctx.telemetry.middleware());
    app.locals.ctx = ctx;
    const valkey = opts.valkey !== undefined ? opts.valkey : (config.valkey.url ? require('openvibe-sdk/valkey').createValkey({ url: config.valkey.url, prefix: config.valkey.prefix, log }) : null);
    ctx.valkey = valkey;
    ctx.limits = createCallerLimits({ config, now: opts.limitsNow || (() => Date.now()), registry: metrics.registry, log, enabled: opts.callerLimits !== false, valkey });

    app.use(contracts.http.middleware());
    // Public streaming capability discovery for OpenVibe.Video (Streaming Core order step 8): anonymous metadata
    // on the video host only, before the credentialed API and page routes.
    require('./http/streaming-capabilities').mountPublicCapabilities(app, { config, contracts });
    const MEDIA_ORIGINS = ['https://openvibe.media', 'https://edge.openvibe.media', 'https://*.r2.cloudflarestorage.com', 'https://*.backblazeb2.com'];
    const liveOrigin = (() => { try { return new URL(config.video.livePublicUrl).origin; } catch { return 'https://openvibe.live'; } })();
    const picsOrigin = (() => { try { return new URL(config.pics.url).origin; } catch { return 'https://openvibe.pics'; } })();
    const botOrigin = (() => { try { return new URL(config.video.botUrl).origin; } catch { return 'https://openvibe.bot'; } })();
    app.use(helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                // The OpenVibe Frame (theme-loader, navbar, footer) comes from the Network; the inline init is ours.
                scriptSrc: ["'self'", "'unsafe-inline'", 'https://openvibe.network', 'https://openvibe.cam', 'https://static.cloudflareinsights.com'],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://openvibe.network', 'https://openvibe.cam', 'https://fonts.googleapis.com'],
                fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
                // The Video home's live-now cards show OpenVibe.Live's own stream thumbnails (its /api/thumbnails).
                // Download's files page shows a Pics picture's own thumbnail (openvibe.pics/i/<slug>/thumb.webp, 12-05).
                // GIFs picked in the shared composer come from KLIPY's CDN (4.364.0, 12-05).
                imgSrc: ["'self'", 'data:', 'blob:', 'https://openvibe.network', 'https://openvibe.media', liveOrigin, picsOrigin, 'https://static.klipy.com'],
                // The video player loads its media file from OpenVibe.Media (https://openvibe.media/v|/c), which may
                // redirect to its shield host (edge.openvibe.media, for B2 copies) or a presigned R2/B2 URL, exactly
                // as on OpenVibe.Live. Over HLS it plays through Media Source Extensions (blob:) and fetches the
                // playlist and segments from openvibe.media.
                mediaSrc: ["'self'", 'blob:', ...MEDIA_ORIGINS],
                // The watch page counts a view on OpenVibe.Live with a beacon (Live's /api/views).
                // The navbar's Messages count asks Chat (openvibe-shared 4.130.0).
                connectSrc: ["'self'", 'https://openvibe.community', 'https://openvibe.chat', 'https://static.klipy.com', 'https://openvibe.network', 'https://openvibe.quest', 'https://cloudflareinsights.com', 'https://openvibe.events', ...MEDIA_ORIGINS, liveOrigin],
                // Shared's portable player frames Live's first-party /embed page after a cross-site handoff.
                // A robot's stage game over its stream's recording is OpenVibe.Bot's tape player (public/js/vod-stage.js).
                frameSrc: ["'self'", 'https://openvibe.network', 'https://openvibe.chat', liveOrigin, botOrigin],
                frameAncestors: ["'none'"],
                objectSrc: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'", 'https://openvibe.network'],
            },
        },
        frameguard: { action: 'deny' },
        crossOriginEmbedderPolicy: false,
        crossOriginResourcePolicy: { policy: 'same-site' },
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
        // No HSTS in tests: a test server speaks plain HTTP, and HSTS would upgrade the page's own assets.
        ...(config.nodeEnv === 'test' ? { strictTransportSecurity: false } : {}),
    }));
    app.use(cookieParser());

    // ── Who is asking (verified offline; refreshed when expired) ──
    // Mounted before the host routing so both openvibe.download and openvibe.video see req.viewer; the video
    // pages use it for the signed-in navbar and their private, no-store cache rule.
    app.use(sso.middleware());

    // ── Sign-in (OAuth2 + PKCE client of OpenVibe.Network) ──
    // Mounted before the host routing too: both hosts sign in through the same routes, and createSso picks the
    // callback URI from the Host header (the drive's, or the video host's).
    // /auth/me is the navbar's who-is-signed-in read on every page, so it is not counted with sign-ins: 60 page views in 15 minutes made a signed-in visitor look signed out.
    app.use('/auth/', rateLimit({ windowMs: 15 * 60_000, limit: 60, skip: (req) => req.path === '/me' || req.path === '/navbar-token', standardHeaders: true, legacyHeaders: false }));
    app.use('/auth', sso.routes());

    // /release.json (and loopback /metrics) answer on both hosts: the shared release check on openvibe.video reads its own
    // origin's /release.json, and so does the host's browser watch.
    release.mount(app, { registry: metrics.registry });

    const videoHost = (() => { try { return new URL(config.video.url).hostname; } catch { return null; } })();
    const driveHost = (() => { try { return new URL(config.baseUrl).hostname; } catch { return null; } })();
    // Video advertises its own public reads, not the drive API. The drive and Pics keep the
    // existing OpenAPI endpoint and /api/v1/openapi.json keeps its same-host redirect.
    require('./video/openapi').mount(app, { videoHost, videoUrl: config.video.url });
    openapi.mount(app, { hosts: [config.baseUrl, config.video.url, config.pics.url] });

    // The MediaHub drive host also syndicates the newest public videos: /feed.xml and /feed.atom answer on
    // every host (UI note #2402), not only on openvibe.video.
    app.use((req, res, next) => {
        if (req.method === 'GET' && (req.path === '/feed.xml' || req.path === '/feed.atom') && req.hostname === driveHost) return videoRoutes(req, res, next);
        next();
    });
    // ── Host routing: openvibe.video is OpenVibe.Video, openvibe.pics is OpenVibe.Pics; every other host
    // (openvibe.download) stays the drive. On those hosts the drive's pages, API and legal pages never answer.
    const picsHost = (() => { try { return new URL(config.pics.url).hostname; } catch { return null; } })();
    const videoRoutes = createVideoRoutes(ctx);
    const picsRoutes = createPicsRoutes(ctx);
    // GET /<key>.txt on the video host: IndexNow's key file, only when a key is configured.
    if (ctx.indexnow.enabled) app.use((req, res, next) => (videoHost && req.hostname === videoHost ? ctx.indexnow.keyFile(req, res, next) : next()));
    const SEARCH_METHODS = new Set(['GET', 'HEAD', 'QUERY']);
    const isSearchRoute = (req) => req.path === '/.well-known/search' && SEARCH_METHODS.has(req.method);
    // On Video only: the agent manifest, Network MCP discovery card, signed-out Markdown twins and the per-site
    // search facade. Ordinary browser pages still render their own session state (the owner panel and signed-in
    // playlist forms).
    if (videoHost) {
        const agentRouter = express.Router();
        require('openvibe-shared/agent-layer').mount(agentRouter, {
            descriptor: require('./agent-descriptor'),
            render: require('./video/agent-pages').createAgentPages({ router: videoRoutes, videoHost }).renderPublicPage,
        });
        const wantsTwin = (req) => /\.md$/.test(req.path)
            || req.query.format === 'markdown'
            || req.accepts(['html', 'text/markdown']) === 'text/markdown';
        app.use((req, res, next) => {
            if (req.hostname !== videoHost) return next();
            if (isSearchRoute(req) || req.path === '/.well-known/agent.json' || req.path === '/.well-known/mcp.json' || req.path === '/.well-known/mcp'
                || wantsTwin(req)) return agentRouter(req, res, next);
            return next();
        });
    }
    // The Markdown twins of the pics host's public pages (SEO-1): a twin request only; the manifest stays the pics
    // routes' own (/.well-known/agent.json in server/pics/pages.js). The search facade also answers QUERY here.
    if (picsHost) {
        const picsAgent = express.Router();
        const picsAgentPages = require('./pics/agent-pages');
        require('openvibe-shared/agent-layer').mount(picsAgent, {
            descriptor: require('./pics/agent-descriptor'),
            render: picsAgentPages.createAgentPages({ router: picsRoutes, host: picsHost, homeFailClosed: picsAiTraining.enabled }).renderPublicPage,
        });
        // The path Shared's agent-layer hands to render() (agent-routing twinRequest: its URL parse, /index.md → /, a
        // trailing .md off), with render()'s own trailing-slash trim. null when Shared cannot parse the address either.
        const picsTwinPath = (req) => {
            let path;
            try { path = new URL(req.url || '/', 'https://agent.invalid').pathname; } catch { return null; }
            if (path === '/index.md') path = '/';
            else if (path.endsWith('.md')) path = path.slice(0, -3);
            return path.replace(/\/+$/, '') || '/';
        };
        app.use((req, res, next) => {
            if (req.hostname !== picsHost) return next();
            if (isSearchRoute(req)) return picsAgent(req, res, next);
            if (req.method !== 'GET' && req.method !== 'HEAD') return next();
            const p = String(req.path || '');
            const twin = p.endsWith('.md') || req.query.format === 'markdown' || req.accepts(['html', 'text/markdown']) === 'text/markdown';
            if (!twin) return next();
            // The mixed-person home twin is filtered using a fresh preference decision. Do not keep an earlier copy
            // in a shared cache. Shared's agent-layer sets Cache-Control when it writes the Markdown response, for every
            // address it renders as the home (/, /index.md, /.md, ...) and for one it cannot read.
            const home = picsTwinPath(req);
            if (!picsAiTraining.enabled || (home !== null && home !== '/')) return picsAgent(req, res, next);
            const setHeader = res.setHeader;
            res.setHeader = function (name, value) {
                return setHeader.call(this, name, String(name).toLowerCase() === 'cache-control' ? 'private, no-store' : value);
            };
            return picsAgent(req, res, (err) => {
                if (!err || err.code !== picsAgentPages.HOME_TWIN_UNRENDERED || res.headersSent) return next(err);
                // No filtered home render: no copy at all, rather than Shared's fallback from the unfiltered HTML home.
                log.warn('[OpenVibe.MediaHub] pics home twin not rendered; answered 503');
                res.status(503).set({ 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '30' });
                return res.end(req.method === 'HEAD' ? undefined : '# Busy\n\nAsk again in half a minute.\n');
            });
        });
    }
    app.use((req, res, next) => {
        if (videoHost && req.hostname === videoHost) return videoRoutes(req, res, next);
        if (picsHost && req.hostname === picsHost) return picsRoutes(req, res, next);
        return next();
    });
    const radioRoutes = require('./radio/routes').createRadioRoutes(ctx);
    app.use((req, res, next) => (req.hostname === videoHost || req.hostname === picsHost ? next() : radioRoutes(req, res, next)));

    // ── Machine endpoints ───────────────────────────────────
    app.get('/api/health', (_req, res) => res.json({ status: 'ok', service: 'openvibe-media-hub', version: VERSION }));
    const readiness = createServiceReadiness({ s, config, release: release.release, valkey, sso });
    app.get('/api/ready', readiness.handler);

    // ── Account export and deletion (ADR-033) ───────────────
    // Mounted before every body parser: the Events signature covers the raw bytes. It refuses anything that came
    // through a proxy, so only loopback can reach it even though nginx proxies this path.
    app.use('/internal/events', account.consumer({ send: createSender({ config, fetchImpl }) }));

    { const legal = require('openvibe-shared/legal'); app.get(legal.PATHS, legal.handler({ id: 'media-hub', service: 'media-hub', host: 'openvibe.download', name: 'OpenVibe.Download', profile: 'ugc' })); }

    // ── Static assets (content-hashed ?v= → immutable) ──────
    app.use('/shared', require('openvibe-shared/serve').handler());
    { const { minifiedScripts, SCRIPT_PATH } = require('./http/scripts'); app.get(SCRIPT_PATH, minifiedScripts(PUBLIC_DIR, assetVersion)); }
    app.use(express.static(PUBLIC_DIR, {
        index: false, redirect: false,
        setHeaders(res, filePath) {
            const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
            const v = res.req && res.req.query && res.req.query.v;
            res.setHeader('Cache-Control', cache.assetHeaders(rel, { hashed: !!v && v === assetVersion(rel) }));
        },
    }));

    // ── API ─────────────────────────────────────────────────
    app.use('/api/v1', rateLimit({ windowMs: 60_000, limit: Number(process.env.MEDIAHUB_API_RATE_LIMIT_PER_MIN) || 240, standardHeaders: true, legacyHeaders: false, handler: (req, res) => contracts.http.sendProblem(res, 429, 'rate_limited', { detail: 'too many requests from this address; retry shortly', ctx: req.ov }) }));
    // ── /api/v1/<kind>/<id>/share — the uniform share API (openvibe-sdk/share) ────
    {
        const shareApi = express.Router();
        shareApi.use(sso.middleware());
        // Express initializes req.body to {} on this host; parse JSON before the SDK reads it.
        shareApi.use(express.json({ limit: '9mb' }));
        shareApi.use(sharing.shares.router({
            service: 'mediahub',
            authenticate: (req) => sharing.shareViewer(req.viewer),
            describe: describeRef(s.db, config),
        }));
        const SHARE_PATH = /^\/api\/v1\/(?:shared-with-me$|share\/people$|[^/]+\/[^/]+\/share(?:\/|$))/;
        app.use((req, res, next) => (SHARE_PATH.test(req.path) ? shareApi(req, res, next) : next()));
    }
    app.use('/api/v1', createApi(ctx));
    app.use('/api', (req, res) => contracts.http.sendProblem(res, 404, 'route.not_found', { detail: 'No such API route', ctx: req.ov }));

    // ── Pages ───────────────────────────────────────────────
    app.use(rateLimit({ windowMs: 60_000, limit: Number(process.env.MEDIAHUB_RATE_LIMIT_PER_MIN) || 300, standardHeaders: true, legacyHeaders: false }));
    // The agent layer (openvibe-shared/agent-layer) on the drive host: /.well-known/agent.json and the Markdown twins
    // of the public pages (the home page, the safety rules and the update log). Before the page routes, so a twin is
    // the page's own render and never a route of its own; on the drive host only, so the video host never answers
    // with the drive's manifest.
    // A twin request and the manifest only: the layer renders every page as a signed-out visitor, and the drive is
    // mostly one person's pages (their files, their share links). Anything else is the app's own page, which names
    // its twin in the head itself (server/render/layout.js).
    const downloadHost = (() => { try { return new URL(config.baseUrl).hostname; } catch { return null; } })();
    const pageRoutes = createPageRoutes(ctx);
    if (downloadHost) {
        const agentRouter = express.Router();
        require('openvibe-shared/agent-layer').mount(agentRouter, {
            descriptor: require('./drive/agent-descriptor'),
            render: require('./drive/agent-pages').createAgentPages({ router: pageRoutes, host: downloadHost }).renderPublicPage,
        });
        app.use((req, res, next) => {
            if (req.hostname !== downloadHost) return next();
            // The manifest exactly: the rest of /.well-known/ belongs to the app and the host's security.txt, except the
            // per-site search facade (GET|HEAD|QUERY).
            if (isSearchRoute(req) || req.path === '/.well-known/agent.json') return agentRouter(req, res, next);
            const p = String(req.path || '');
            if (p.endsWith('.md') || (req.query && req.query.format === 'markdown')
                || req.accepts(['html', 'text/markdown']) === 'text/markdown') return agentRouter(req, res, next);
            return next();
        });
    }
    app.use(require('./link-header').linkHeader());   // SEO-24: the head's twin and llms.txt links, as a Link: header
    app.use(pageRoutes);
    // The page that is not here is openvibe-shared's kit.gone (12-13, the owner, of a not-found page on a phone: "the button
    // styles are lame, need icons, and the overall layout and design for these kinda pages needs overhaul").
    app.use((req, res) => send(res, 404, { viewer: req.viewer, config, path: req.originalUrl, title: 'Not found', styles: ['kit.css'],
        body: html`${raw(require('openvibe-shared/kit').gone({
            status: 404, title: 'Page not found', icon: 'link-off',
            text: 'Nothing lives at this address on OpenVibe.Video. The link may be old or mistyped, or what it pointed to was removed.',
            actions: [{ href: '/', label: 'Video home', icon: 'video' }, { href: '/search', label: 'Search videos', icon: 'search' }, { href: '/updates', label: 'Update log', icon: 'list' }],
            search: { action: '/search', name: 'q', placeholder: 'Search videos, clips and pictures', label: 'Search OpenVibe.Video' },
            report: { href: 'https://openvibe.help/tickets/new?site=openvibe.video', label: 'Report a broken link' },
        }))}` }));

    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, _next) => {
        // Never log request bodies.
        log.error('[OpenVibe.MediaHub]', err && err.message ? err.message.slice(0, 300) : err);
        if (res.headersSent) return;
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (err && err.type === 'entity.parse.failed') return contracts.http.sendProblem(res, 400, 'request.malformed_json', { ctx: req.ov });
        if (err && err.type === 'entity.too.large') return req.path.startsWith('/api/') ? contracts.http.sendProblem(res, 413, 'request.too_large', { ctx: req.ov }) : res.status(413).type('text/plain').send('That request was too large.');
        if (req.path.startsWith('/api/')) return contracts.http.sendProblem(res, 500, 'internal.error', { detail: 'Internal error', ctx: req.ov });
        res.status(500).type('text/plain').send('Something went wrong on our side. Try again in a moment.');
    });

    return { app, ctx };
}

module.exports = { createApp };
