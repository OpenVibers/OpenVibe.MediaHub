'use strict';
/**
 * The seven Chrome proofs below already existed on main, but the CI chrome lane
 * (ci.yml) never ran them, so CI never proved them. This guard fails if any
 * of them drops out of that lane again, and if one of them could still pass
 * there without a browser.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SEVEN = [
    'finished-first-paint-chrome.test.js',
    'search-never-empty-chrome.test.js',
    'video-card-preview-chrome.test.js',
    'video-filter-cells-stay-centred-chrome.test.js',
    'video-one-player-chrome.test.js',
    'watch-actions-one-row-chrome.test.js',
    'watch-player-short-phone-chrome.test.js',
];

// A step the lane runs: its own `- run:` line, not text inside a comment or another command.
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const runs = (yaml, file) => (yaml.match(new RegExp(`^[ \\t]*- run: OV_REQUIRE_BROWSER=1 node test/${escape(file)}[ \\t]*$`, 'gm')) || []).length;

// The counter itself: a step commented out (either way) or only named in a comment is not a step.
const sample = [
    '      - run: OV_REQUIRE_BROWSER=1 node test/a-chrome.test.js',
    '      # - run: OV_REQUIRE_BROWSER=1 node test/b-chrome.test.js',
    '#      - run: OV_REQUIRE_BROWSER=1 node test/c-chrome.test.js',
    '      # runs OV_REQUIRE_BROWSER=1 node test/d-chrome.test.js by hand',
    '      - run: OV_REQUIRE_BROWSER=1 node test/e-chrome.test.js || true',
].join('\n');
assert.equal(runs(sample, 'a-chrome.test.js'), 1, 'a real step counts');
assert.equal(runs(sample, 'b-chrome.test.js'), 0, 'an indented commented-out step does not count');
assert.equal(runs(sample, 'c-chrome.test.js'), 0, 'a commented-out step does not count');
assert.equal(runs(sample, 'd-chrome.test.js'), 0, 'a comment naming the command does not count');
assert.equal(runs(sample, 'e-chrome.test.js'), 0, 'a step whose failure is swallowed does not count');

const ci = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
const chromeStart = ci.indexOf('\n  chrome:');
const securityStart = ci.indexOf('\n  security:');
assert.ok(chromeStart >= 0, 'ci.yml has a chrome job');
assert.ok(securityStart > chromeStart, 'ci.yml chrome job ends before the security job');
const chromeLane = ci.slice(chromeStart, securityStart);

for (const file of SEVEN) {
    assert.ok(fs.existsSync(path.join(__dirname, file)), `${file} exists on main`);
    const count = runs(chromeLane, file);
    assert.equal(count, 1, `ci.yml chrome lane runs ${file} exactly once (found ${count})`);
}

// In the lane OV_REQUIRE_BROWSER=1 must turn a missing browser into a failure. OV_SKIP_BROWSER=1 takes each file down
// its no-browser path: none may exit 0 there. A file with no such path (it only launches) fails without a browser anyway.
for (const file of SEVEN) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    if (!source.includes('OV_SKIP_BROWSER')) {
        assert.ok(!/skipped/.test(source), `${file} has no skip path that could pass without a browser`);
        continue;
    }
    const env = { ...process.env, OV_REQUIRE_BROWSER: '1', OV_SKIP_BROWSER: '1' };
    const r = spawnSync(process.execPath, [path.join(__dirname, file)], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(r.error, undefined, `${file} ran to its end (${r.error})`);
    assert.ok(Number.isInteger(r.status) && r.status !== 0,`${file} exits nonzero when Chrome is required but unavailable (stdout: ${r.stdout.trim()})`);
    assert.ok(!/skipped/.test(r.stdout), `${file} does not report a skip when Chrome is required`);
}

process.stdout.write('ci chrome lane runs the seven formerly absent Chrome tests, each failing without Chrome\n');
