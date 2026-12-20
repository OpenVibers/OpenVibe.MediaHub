'use strict';
/**
 * SEO keywords (M5-1): the Video home carries the words people search ("free video hosting",
 * "upload video free") in its title, description and WebApplication featureList, its WebSite
 * node carries a SearchAction for the real /search?q= route, and an indexable page with
 * crumbs gets BreadcrumbList JSON-LD automatically (a noindex page gets none). Watch and
 * clip pages pass their crumbs; the home literals are pinned in the source.
 *
 *   node test/seo-keywords-rb.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

(async () => {
    const layout = require('../server/video/layout');
    const pagesSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'video', 'pages.js'), 'utf8');

    // Home copy pins (the home route itself needs a booted app + Live feed; its literals are the contract).
    assert.ok(pagesSrc.includes("title: 'OpenVibe.Video: Free Video Hosting, Watch & Upload'"), 'home title carries free video hosting');
    assert.ok(pagesSrc.includes('Free video hosting on OpenVibe.Video'), 'home description carries the phrase');
    assert.ok(pagesSrc.includes("searchUrl: `${base}/search?q={q}`"), 'WebSite SearchAction points at the real search route');
    assert.ok(pagesSrc.includes('featureList'), 'home WebApplication carries a featureList');
    assert.ok(pagesSrc.includes('vod.username ?'), 'vod watch page passes channel crumbs');
    assert.ok(pagesSrc.includes('source_streamer_username ?'), 'clip watch page passes channel crumbs');

    // Layout: indexable page with crumbs -> BreadcrumbList with absolute URLs.
    const crumbs = [
        { label: 'Home', href: '/' },
        { label: '@alice', href: '/@alice' },
        { label: 'My stream' },
    ];
    const pub = layout.renderPage({
        baseUrl: 'https://openvibe.video', path: '/v/1', title: 'My stream',
        description: 'A recording.', index: true, crumbs,
        jsonLd: [{ '@type': 'VideoObject', name: 'My stream' }],
        body: layout.html`<p>watch</p>`,
    });
    assert.ok(pub.html === undefined || typeof pub === 'string' || pub.includes('BreadcrumbList'), 'rendered page is a string');
    const pubHtml = String(pub);
    assert.ok(pubHtml.includes('"@type":"BreadcrumbList"'), 'indexable page carries BreadcrumbList JSON-LD');
    assert.ok(pubHtml.includes('https://openvibe.video/@alice'), 'breadcrumb URLs are absolute');
    assert.ok(pubHtml.includes('https://openvibe.video/v/1'), 'current-page crumb resolves to the canonical');

    // Crumbs-only page (no JSON-LD of its own): the BreadcrumbList is built independently.
    const crumbsOnly = String(layout.renderPage({
        baseUrl: 'https://openvibe.video', path: '/v/3', title: 'Crumbs only',
        description: 'A recording.', index: true, crumbs,
        body: layout.html`<p>watch</p>`,
    }));
    assert.ok(crumbsOnly.includes('"@type":"BreadcrumbList"'), 'a crumbs-only indexable page still carries BreadcrumbList JSON-LD');
    assert.ok(crumbsOnly.includes('https://openvibe.video/@alice'), 'crumbs-only breadcrumb URLs are absolute');
    assert.ok(!crumbsOnly.includes('VideoObject'), 'no structured-data node is invented for a crumbs-only page');

    // Noindex page: no breadcrumb structured data, even with crumbs.
    const priv = String(layout.renderPage({
        baseUrl: 'https://openvibe.video', path: '/v/2', title: 'Private',
        description: 'x', noindex: true, crumbs,
        jsonLd: [{ '@type': 'VideoObject', name: 'Private' }],
        body: layout.html`<p>watch</p>`,
    }));
    assert.ok(!priv.includes('"@type":"BreadcrumbList"'), 'noindex page carries no BreadcrumbList');

    console.log('seo-keywords-rb: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
