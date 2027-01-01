'use strict';
/**
 * The seven Chrome proofs below already existed on main, but the CI chrome lane
 * (ci.yml) never ran them, so CI never proved them. This guard fails if any
 * of them drops out of that lane again.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SEVEN = [
    'finished-first-paint-chrome.test.js',
    'search-never-empty-chrome.test.js',
    'video-card-preview-chrome.test.js',
    'video-filter-cells-stay-centred-chrome.test.js',
    'video-one-player-chrome.test.js',
    'watch-actions-one-row-chrome.test.js',
    'watch-player-short-phone-chrome.test.js',
];

const ci = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
const chromeStart = ci.indexOf('\n  chrome:');
const securityStart = ci.indexOf('\n  security:');
assert.ok(chromeStart >= 0, 'ci.yml has a chrome job');
assert.ok(securityStart > chromeStart, 'ci.yml chrome job ends before the security job');
const chromeLane = ci.slice(chromeStart, securityStart);

for (const file of SEVEN) {
    assert.ok(fs.existsSync(path.join(__dirname, file)), `${file} exists on main`);
    const run = `OV_REQUIRE_BROWSER=1 node test/${file}`;
    const count = chromeLane.split(run).length - 1;
    assert.equal(count, 1, `ci.yml chrome lane runs ${file} exactly once (found ${count})`);
}

process.stdout.write('ci chrome lane runs the seven formerly absent Chrome tests\n');
