'use strict';
// The former wrapped filters now deliberately form one self-scrolling row (the owner, #887).
// Overflow stays inside the row; mounted geometry, focus and edge controls are checked in video-home-filters-chrome.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/video.css'), 'utf8');
const rule = /\.ovv-filter-scroll\s*\{([^}]*)\}/.exec(css);
assert.ok(rule, 'a dedicated filter rail');
assert.match(rule[1], /flex-wrap:\s*nowrap/, 'one line');
assert.match(rule[1], /overflow-x:\s*auto/, 'only the rail scrolls sideways');
assert.match(rule[1], /min-width:\s*0/, 'the rail does not expand its parent');
assert.match(css, /\.ovv-filter-edge\[hidden\]\s*\{\s*display:\s*none/, 'no useless edge arrow');
console.log('chips-wrap: one contained, scrollable row with conditional edge controls');
