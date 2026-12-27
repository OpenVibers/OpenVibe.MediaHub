'use strict';
const express = require('express');
const path = require('path');
const serve = require('openvibe-shared/serve');
const { categoryChips } = require('../../server/video/filter-chips');
const { CATEGORIES } = require('../../server/video/search-reads');

async function start() {
    const app = express();
    app.use('/shared', serve.handler());
    app.use(express.static(path.join(__dirname, '../../public')));
    const chips = categoryChips({ categories: Object.entries(CATEGORIES).map(([slug, value]) => ({ slug, ...value, count: 2 })), categoryHref: slug => '/?category=' + slug });
    app.get('/', (req, res) => res.type('html').send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<script src="${serve.url('theme-loader.js')}"></script><link rel="stylesheet" href="${serve.url('ov-glyphs.css')}">
<link rel="stylesheet" href="/css/app.css"><link rel="stylesheet" href="/css/video.css">
<main class="page ovv-page"><h1>Video filters</h1>${chips}</main>
<script src="${serve.url('ov-glyphs.js')}"></script>`));
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    return { url: 'http://127.0.0.1:' + server.address().port + '/', close: () => new Promise(resolve => server.close(resolve)) };
}
module.exports = { start };
