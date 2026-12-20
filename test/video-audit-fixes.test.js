'use strict';
/**
 * M7-2 audit (owner, 12-20) on openvibe.video: the GUI audit measured watch-page words under 12 px
 * (action tiles .74rem, visibility badge .74rem, AI chip .72rem, download-ext .68rem, format hints
 * .66rem, side-row duration .68rem, download hint .74rem), two icon targets under 44 px (the panel
 * corner download button and the download sheet's close, 34px), and the drive's file-type tile at
 * 10px. video.css is held by dot's #743, so the watch fixes ride in app.css with a body prefix
 * (app.css loads first) until #743 merges; the drive tile is app.css's own rule.
 *
 *   node test/video-audit-fixes.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
const videoCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');

// The drive tile is app.css's own rule: at the 12px floor now.
assert.ok(/\.file-thumb-type \{[^}]*font: 700 \.75rem\/1/.test(css), 'the file-type tile is 12px, not 10px');
assert.ok(!/\.file-thumb-type \{[^}]*font: 700 10px/.test(css), 'no 10px tile left');

// The overrides exist with the body prefix (specificity over the earlier-loading app.css rules).
for (const [name, rule] of [
    ['visibility badge', /body \.ovv-vis-badge \{ font-size: \.78rem; \}/],
    ['AI chip', /body \.ovv-ai-chip \{ font-size: \.75rem; \}/],
    ['download ext tile', /body \.ovv-mini-ext \{ font-size: \.75rem; \}/],
    ['download hint', /body \.ovv-dl-hint \{ font-size: \.78rem; \}/],
    ['format hint', /body \.ovv-dl-format small \{ font-size: \.75rem; \}/],
    ['corner download button', /body \.ovv-mini-btn \{ width: 44px; height: 44px; \}/],
    ['download sheet close', /body \.ovv-dl-close \{ width: 44px; height: 44px; \}/],
]) assert.ok(rule.test(css), `${name}: override present`);

// The phone action tiles and the side-row duration keep their media queries (desktop sizes untouched).
assert.ok(/@media \(max-width: 760px\) \{\n  body \.ovv-watch \.ovv-actions > \.ovv-btn, body \.ovv-watch \.ovv-actions > details > summary\.ovv-btn \{ font-size: \.78rem; \}/.test(css), 'phone action words at 12.5px inside their 760px query');
assert.ok(/@media \(max-width: 600px\), \(min-width: 1001px\) \{\n  body \.ovv-grid--side :is\(\.ovv-dur, \.ovv-tag\) \{ font-size: \.75rem; \}/.test(css), 'side-row duration at 12px inside its full query (<=600 and >=1001)');

// And the measured-under-floor originals really are in video.css (the overrides have something to beat).
assert.ok(/\.ovv-vis-badge \{[^}]*font-size: \.74rem/.test(videoCss), 'badge was .74rem in video.css');
assert.ok(/\.ovv-mini-btn \{[^}]*width: 34px; height: 34px/.test(videoCss), 'corner button was 34px in video.css');
assert.ok(/\.ovv-dl-close \{[^}]*width: 34px; height: 34px/.test(videoCss), 'sheet close was 34px in video.css');

console.log('video-audit-fixes: watch words back over 12px, corner targets 44px, drive tile 12px (app.css until #743 merges)');
