'use strict';
// The watch page's "More from" and "Related videos" rows on a phone (11-28, the owner: "an absolute mess on mobile"; the
// titles printed one letter per line). Under 1000 px the rows are a rail you swipe, and on a phone the side list's
// "picture beside the words" rows applied inside each rail column, leaving the words a few pixels wide.
// - In the rail a card is the picture over its words, the avatar steps aside, and a column is 44% (minmax(0, 44%) let
//   four videos shrink to 73 px each).
// - In the Videos tab (video.js moreTab) the lists are a list: rows on a phone, cards on a tablet.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');

const block = css.slice(css.indexOf('.ovv-watch .ovv-also .ovv-rail { display: grid;'));
assert.ok(/^\.ovv-watch \.ovv-also \.ovv-rail \{ display: grid; grid-auto-flow: column; grid-auto-columns: 44%;/.test(block), 'a rail column is 44% of the row');
assert.ok(block.includes('.ovv-watch .ovv-also .ovv-rail > .ovv-card { flex-direction: column;'), 'in the rail the picture sits over the words');
assert.ok(block.includes('.ovv-watch .ovv-also .ovv-rail > .ovv-card > :is(.ovv-card-media, .ovv-card-cover) { flex: none; width: 100%; max-width: none; }'), 'the picture takes the card\'s width');
assert.ok(block.includes('.ovv-watch .ovv-also .ovv-rail > .ovv-card > .ovv-card-body { flex: none;'), 'the words are not squeezed to nothing');
assert.ok(block.includes('.ovv-watch .ovv-also .ovv-rail .ovv-card-avatar { display: none; }'), 'no avatar in the rail');
assert.ok(block.includes('.ovv-watch .ovv-tp--more .ovv-also .ovv-rail { grid-auto-flow: row;'), 'the Videos tab is a list');
assert.ok(/@media \(max-width: 600px\) \{\n  \.ovv-watch \.ovv-tp--more \.ovv-also \.ovv-rail \{ grid-template-columns: minmax\(0, 1fr\);/.test(block), 'one column of rows on a phone');
// The rail rules come after the side list's phone rows, so they win where both apply.
assert.ok(css.indexOf('.ovv-grid--side > .ovv-card { flex-direction: row;') < css.indexOf('.ovv-watch .ovv-also .ovv-rail > .ovv-card { flex-direction: column;'));
console.log('watch-rows-mobile: a rail card is the picture over its words; the Videos tab is a list');
