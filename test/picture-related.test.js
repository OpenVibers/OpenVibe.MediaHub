'use strict';
// A public picture with a title ends with Elsewhere on OpenVibe (plan 10r(c), 12-12; Shared ov-related.js, 4.419.0).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'pics', 'pages.js'), 'utf8');
assert.match(src, /\$\{gallery\.isPublic\(row\) && !hidden && row\.title \? html`<section class="ovp-related" data-ov-related data-q="\$\{row\.title\}" data-site="openvibe\.pics" data-limit="6"><\/section>` : ''\}/);
console.log('picture-related: a public titled picture asks for the same elsewhere on OpenVibe');
