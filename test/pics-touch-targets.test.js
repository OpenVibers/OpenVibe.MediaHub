'use strict';
// Pics' gallery Search and tabs and the report summary are a finger's target on a touch screen (12-09, UI notes #394,
// #396: Search 82 x 37, the tabs 106 x 41, Report this picture 141 x 24).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'pics.css'), 'utf8');
const touch = css.slice(css.lastIndexOf('@media (pointer: coarse)'));
assert.match(touch, /\.ovp-gallery-search button::after \{ content: ""; position: absolute; inset: -5px -5px -5px -4px;/, 'Search takes the pill padding round it');
assert.match(touch, /\.ovp-gallery-tabs a::after \{ content: ""; position: absolute; inset: -3px -1px;/, 'the tabs take the group padding');
assert.match(touch, /\.ovp-report summary \{ display: inline-flex; align-items: center; min-height: 44px; \}/, 'the report summary is 44 px');
console.log('pics-touch-targets: gallery Search, tabs and report summary hit at 44+ px: passed');
