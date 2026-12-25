'use strict';

/**
 * The kind's icon under a video's picture (plan 83 PLATFORM-04, as Surf #367 did for /watch). The page draws the icon
 * first and lays the picture over it (public/css/video.css): a picture that loads covers the icon, and one that fails
 * (a 404, Media down, a blocked image) leaves the icon showing instead of an empty box. The icon is an inline SVG from
 * Shared's glyphs, so it is drawn with scripts off too.
 */
const glyphs = require('openvibe-shared/glyphs');
const { raw } = require('../render/html');

/** `icon` is one of the page's own glyph names (video, scissors, live, film), never a person's text. */
function iconUnder(icon, cls = 'ovv-card-placeholder') {
    const svg = glyphs.svg(icon) || glyphs.svg('video');
    return raw(`<span class="${cls ? `${cls} ` : ''}ovv-thumb-under" aria-hidden="true">${svg}</span>`);
}

module.exports = { iconUnder };
