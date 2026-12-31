'use strict';
// The Markdown twins of openvibe.pics' public pages (openvibe-shared/agent-layer, SEO-1): the front door and the
// pages the sitemap lists. A twin is the page's own render: the pics router answers in-process for an anonymous
// browser (server/video/agent-pages.js renderIn), so it cannot drift and never carries a signed-in person's view.
// A picture's page has no twin: it is the uploader's, and may be unlisted.
const { renderIn } = require('../video/agent-pages');

const TWIN_PATH_RE = /^\/(?:exif|content-policy|ai-training|terms|privacy|dmca|updates)?$/;

// The home twin was not rendered (an error, or renderIn's 10 s timer) while the AI training projection is on.
const HOME_TWIN_UNRENDERED = 'pics.home_twin_unrendered';

function createAgentPages({ router, host, homeFailClosed = false }) {
    async function renderPublicPage(path) {
        const p = String(path || '/').replace(/\/+$/, '') || '/';
        if (!TWIN_PATH_RE.test(p)) return null;
        // Only the synthetic in-process home render gets the content preference projection.
        const pageRouter = p === '/' ? (req, res, next) => { req.picsMarkdownHome = true; return router(req, res, next); } : router;
        const page = await renderIn(pageRouter, host, p, '');
        // A null here makes Shared's agent-layer build the twin from the ordinary HTML home (publicPage, `auto`), which
        // carries every person's cards unfiltered. With the projection on, the home twin fails closed instead
        // (server/app.js answers 503); the other pages keep their auto twins.
        if (!page && p === '/' && homeFailClosed) throw Object.assign(new Error('pics home twin not rendered'), { code: HOME_TWIN_UNRENDERED });
        return page;
    }
    return { renderPublicPage };
}

module.exports = { createAgentPages, TWIN_PATH_RE, HOME_TWIN_UNRENDERED };
