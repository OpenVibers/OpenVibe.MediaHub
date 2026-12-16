'use strict';
// A watch page's columns hold their player (Codex's UI note #1333, 12-15: at 1280 px a wide recording's player was 954 px
// in an 824 px column and covered the transcript beside it). .ovv-col's one track is as wide as the column
// (minmax(0, 1fr)); an auto track grew to the player's own width (its height cap times the recording's ratio).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/video.css'), 'utf8');
const rule = /\n\.ovv-col \{([^}]*)\}/.exec(css);
assert.ok(rule, '.ovv-col has a rule');
assert.match(rule[1], /grid-template-columns:\s*minmax\(0,\s*1fr\)/, 'one track, never wider than the column');
assert.match(rule[1], /min-width:\s*0/, 'and the column itself can shrink');
console.log('watch-column-track: the player stays in its column; the transcript beside it is never covered');
