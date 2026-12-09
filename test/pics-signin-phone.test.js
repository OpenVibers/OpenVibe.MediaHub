'use strict';
// Pics' sign-in banner on a phone: the words take the width and the button sits under them, full width (UI note #108,
// Codex 12-08: at 390 the button took over half the width and broke the sentence into eight short lines; measured with
// this CSS on openvibe.pics: words 326 px wide in three lines, the button 326 px under them).
//   node test/pics-signin-phone.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'pics.css'), 'utf8');
const phone = css.match(/@media \(max-width: 600px\) \{\s*\.ovp-drop--signin\.ovp-drop--compact[^]*?\n\}/);
assert.ok(phone, 'a phone rule for the sign-in banner');
assert.match(phone[0], /\.ovp-drop--signin\.ovp-drop--compact \.ovp-drop-hint \{ flex: 1 1 100%; \}/, 'the words take the width');
assert.match(phone[0], /\.ovp-drop-inner > p:last-child \{ flex: 1 1 100%; \}/, 'the button row under them');
assert.match(phone[0], /\.ovp-btn \{ width: 100%;/, 'the button full width');
console.log('pics-signin-phone: on a phone the banner\'s words take the width, the button under them: passed');
