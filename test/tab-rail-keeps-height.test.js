'use strict';
// The watch page's tab rail keeps its height (12-09, UI note #434, Codex's recheck: on a replay with 10 chapters and
// 361 transcript lines, the capped companion column squeezed the rail to 34 px and clipped the 44 px tabs to 30).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
const rule = css.match(/\n\.ovv-tabs \{([^}]*)\}/);
assert.ok(rule, 'the tab rail rule');
assert.match(rule[1], /flex: none;/, 'the rail never shrinks in the companion column');
console.log('tab-rail-keeps-height: the watch page tab rail keeps its height: passed');
