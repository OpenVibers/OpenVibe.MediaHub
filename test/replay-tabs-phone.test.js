'use strict';
// The replay tabs on a phone (12-09, UI notes #389 #390: 30-40 px tall, and Videos out of reach until the row was
// scrolled): 44 px on a touch screen; narrow, the tabs share the row equally, each label over its count.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
assert.match(css, /@media \(pointer: coarse\) \{ \.ovv-tabs \[role=tab\] \{ min-height: 44px; \} \}/, 'a 44 px tab on a touch screen');
const narrow = (css.match(/@media \(max-width: 480px\) \{[\s\S]*?\n\}/g) || []).find((b) => b.includes('.ovv-tabs'));
assert.ok(narrow, 'a narrow-screen rule');
assert.match(narrow, /\.ovv-tabs \[role=tab\] \{[^}]*flex: 1 1 0[^}]*flex-direction: column/, 'the tabs share the row, label over count');
console.log('replay-tabs-phone: 44 px tabs, all in sight on a phone: passed');
