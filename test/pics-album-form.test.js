'use strict';
// Pics' new-album form (UI note #116, Codex 12-08: on a computer the title, its visibility and Create were three skinny
// rows at the left, and the empty state added a second "Create an album"). The name, who can open it and Create share
// one row on a computer (the name on its own row on a phone), and the form is the page's one way to create an album.
// Measured in Chrome with this CSS: at 1280 the input, the visibility and Create on one line (y 137); at 390 the input
// full width, the visibility and Create under it.
//   node test/pics-album-form.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'pics.css'), 'utf8');
assert.match(css, /\.ovp-album-new \{ grid-template-columns: minmax\(0, 1fr\) auto auto;/, 'one row on a computer: the name, its visibility, Create');
assert.match(css, /\.ovp-album-new > label\[for\] \{ grid-column: 1 \/ -1; \}/, 'the field\'s name above it');
assert.match(css, /@media \(max-width: 600px\) \{\s*\.ovp-album-new \{ grid-template-columns: minmax\(0, 1fr\) auto; \}\s*\.ovp-album-new > input \{ grid-column: 1 \/ -1; \}/, 'on a phone the name on its own row');

const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'pics', 'pages.js'), 'utf8');
assert.match(pages, /<form class="ovp-form ovp-album-new" method="post" action="\/albums">/, 'the albums page uses it');
assert.ok(!/label: 'Create an album'/.test(pages), 'the empty state does not repeat the creation action');
console.log('pics-album-form: one row on a computer, the name alone on a phone, one way to create: passed');
