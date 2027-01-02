'use strict';
// The centred-cells browser proof skips in the no-browser lane (OV_SKIP_BROWSER=1), so `npm test` under ci.yml's test job
// never launches a browser for it. Where a browser is required (OV_REQUIRE_BROWSER=1, the Chrome lane) it fails instead.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const target = path.join(__dirname, 'video-filter-cells-stay-centred-chrome.test.js');

function runWith(env) {
    const childEnv = { ...process.env, ...env };
    if (env.OV_REQUIRE_BROWSER === undefined) delete childEnv.OV_REQUIRE_BROWSER;
    const result = spawnSync(process.execPath, [target], { cwd: path.join(__dirname, '..'), env: childEnv, encoding: 'utf8', timeout: 55000 });
    return { status: result.status, output: String(result.stdout || '') + String(result.stderr || ''), error: result.error };
}

const skipped = runWith({ OV_SKIP_BROWSER: '1' });
assert.equal(skipped.error, undefined, 'the child ran to its end');
assert.equal(skipped.status, 0, 'skipped, it exits 0:\n' + skipped.output);
assert.match(skipped.output, /video-filter-cells-stay-centred-chrome: skipped/);
assert.doesNotMatch(skipped.output, /Video filter cells keep their size/, 'the browser proof did not run');

const required = runWith({ OV_SKIP_BROWSER: '1', OV_REQUIRE_BROWSER: '1' });
assert.ok(Number.isInteger(required.status) && required.status !== 0, 'where a browser is required, none is a failure:\n' + required.output);
assert.doesNotMatch(required.output, /: skipped/);

console.log('Video filter centred-cells proof skips under OV_SKIP_BROWSER=1 instead of launching Chrome in the no-browser lane');
