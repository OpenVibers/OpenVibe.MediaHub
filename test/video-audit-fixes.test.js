'use strict';
/**
 * M7-2 audit (owner, 12-20) on openvibe.video: the GUI audit measured watch-page words under 12 px
 * (action tiles .74rem, visibility badge .74rem, AI chip .72rem, download-ext .68rem, format hints
 * .66rem, side-row duration .68rem, download hint .74rem, visibility-card small .74rem), two icon
 * targets under 44 px (the panel corner download button and the download sheet's close, 34px), and
 * the drive's file-type tile at 10px.
 *
 * The watch rules live in video.css (loaded only on Video pages): app.css ships on Drive home too,
 * and these bytes pushed Drive home over its perf budget (test/perf-budget.test.js) — review FIX on
 * #758. The drive tile stays an app.css rule of its own.
 *
 *   node test/video-audit-fixes.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
const video = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');

// The drive tile is app.css's own rule: at the 12px floor now.
assert.ok(/\.file-thumb-type \{[^}]*font: 700 \.75rem\/1/.test(app), 'the file-type tile is 12px, not 10px');
assert.ok(!/\.file-thumb-type \{[^}]*font: 700 10px/.test(app), 'no 10px tile left');

// No watch-page rules ride in app.css any more (they ship on Drive home and broke its CSS budget).
assert.ok(!/\.ovv-vis-badge|\.ovv-mini-btn|\.ovv-dl-close|\.ovv-ai-chip/.test(app), 'app.css carries no watch rules');

// In video.css the original rules themselves carry the fixed sizes.
for (const [name, rule] of [
    ['visibility badge', /\.ovv-vis-badge \{[^}]*font-size: \.78rem/],
    ['AI chip', /\.ovv-ai-chip \{[^}]*font-size: \.75rem/],
    ['download ext tile', /\.ovv-mini-ext \{[^}]*font-size: \.75rem/],
    ['download hint', /\.ovv-dl-hint \{[^}]*font-size: \.78rem/],
    ['format hint', /\.ovv-dl-format small \{ font-size: \.75rem/],
    ['visibility-card small', /\.ovv-vis-card small \{ font-size: \.78rem/],
    ['corner download button', /\.ovv-mini-btn \{[^}]*width: 44px; height: 44px/],
    ['download sheet close', /\.ovv-dl-close \{[^}]*width: 44px; height: 44px/],
    ['phone action tiles', /\.ovv-watch \.ovv-actions > \.ovv-btn, \.ovv-watch \.ovv-actions > details > summary\.ovv-btn \{[^}]*font-size: \.78rem/],
    ['side-row duration', /\.ovv-grid--side :is\(\.ovv-dur, \.ovv-tag\) \{[^}]*font-size: \.75rem/],
]) assert.ok(rule.test(video), `${name}: fixed in video.css`);

console.log('video-audit-fixes: watch words over 12px and corner targets 44px in video.css; drive tile 12px in app.css; app.css carries no watch rules');
