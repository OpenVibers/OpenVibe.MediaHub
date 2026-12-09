'use strict';
// The .ovv-feed-chips chips wrap instead of scrolling off a phone's edge (Codex's UI note #110, 12-08: options were cut off at the
// right edge with nothing to say there were more).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/video.css'), 'utf8');
const rule = new RegExp('\\.ovv-feed-chips \\{([^}]*)\\}').exec(css);
assert.ok(rule, '.ovv-feed-chips has a rule');
assert.match(rule[1], /flex-wrap:\s*wrap/, 'the chips wrap');
assert.ok(!/overflow-x:\s*auto/.test(rule[1]), 'nothing scrolls sideways out of sight');
console.log('chips-wrap: .ovv-feed-chips wraps; every option is in sight on a phone');
