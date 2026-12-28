'use strict';
// Actual Video layout; only invented display markup and anonymous or inert avatar fixture metadata.
const path = require('node:path');
const { renderPage, html } = require('../../server/video/layout');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const OWN_LINKS = ['/', '/search', '/upload', '/record', '/me/videos', '/playlists'];
function publicPage(url, viewer = { kind: 'anonymous' }) {
    return renderPage({
        baseUrl: 'https://openvibe.video', path: url, title: 'Public fixture', viewer, index: false,
        body: html`<p id="fixture-main"><i data-ov-icon="play"></i> Public fixture</p>`,
    });
}
module.exports = { SHARED, OWN_LINKS, publicPage };
