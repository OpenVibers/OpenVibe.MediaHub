'use strict';
// On a touch screen a transcript line jumps to its time (12-16, Codex's UI note #1461: the times were 26 x 22 px at
// 390 px). Measured on production's watch page with this stylesheet: lines are 44 px tall and a tap on a line's words
// lands on its time button.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
const coarse = [...css.matchAll(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
assert.match(coarse, /\.ovv-transcript-body p \{ position: relative; min-height: 44px; align-items: start; \}/);
assert.match(coarse, /\.ovv-transcript-body p \.ovv-seek::after \{ content: ''; position: absolute; inset: 0; \}/);
console.log('transcript-line-seeks: a tap on a transcript line seeks on a phone');
