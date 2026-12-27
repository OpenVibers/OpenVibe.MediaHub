'use strict';
// The watch page's touch rule makes chips and compact controls 44 px, and leaves the Shared footer alone (MediaHub#904):
// a `#ov-footer a { display: inline-flex }` outranks Shared's `.ovf-stat { display: grid }` and puts each footer
// number beside its word, not over it, in a phone's quarter-width column.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
assert.doesNotMatch(rules, /#ov-footer\s+a\b/, 'video.css does not restyle the Shared footer links');
assert.doesNotMatch(rules, /\.ovf-stat\b/, 'video.css leaves the footer stats to Shared');
const rule = rules.match(/@media \(pointer: coarse\) \{\s*([^{}]*\.ovv-chips a[^{}]*)\{ display: inline-flex; align-items: center; min-height: 44px; \}/);
assert.ok(rule, 'the coarse-pointer rule for chips and compact controls is there');
const selectors = rule[1].split(',').map(s => s.trim());
for (const s of ['.ovv-chips a', '.ovv-dl-format', '.ovv-btn--small', '.ovv-search input[type=search]', '.ovv-channel-name']) {
    assert.ok(selectors.includes(s), `${s} reaches 44 px on touch`);
}
assert.ok(!selectors.some(s => s.includes('ov-footer')), 'the footer is not in the touch rule');
console.log('video-touch-targets: chips and compact controls hit at 44 px, the footer stats keep Shared\'s grid: passed');
