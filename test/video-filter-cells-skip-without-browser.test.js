'use strict';
// The centred-cells browser proof must skip, not run or fail, in the no-browser lane:
// helpers/chrome skipReason honours OV_SKIP_BROWSER=1 (and an explicit skip wins over
// OV_REQUIRE_BROWSER=1), so `npm test` under ci.yml's test job never launches a browser for it.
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

for (const env of [{ OV_SKIP_BROWSER: '1' }, { OV_SKIP_BROWSER: '1', OV_REQUIRE_BROWSER: '1' }]) {
    const { status, output, error } = runWith(env);
    assert.equal(error, undefined, 'child ran to completion for ' + JSON.stringify(env));
    assert.equal(status, 0, 'skipped child exits 0 for ' + JSON.stringify(env) + ':\n' + output);
    assert.match(output, /video-filter-cells-stay-centred-chrome: skipped \(OV_SKIP_BROWSER=1\)/, 'child says it skipped for ' + JSON.stringify(env) + ':\n' + output);
    assert.doesNotMatch(output, /Video filter cells keep their size/, 'child did not run the browser proof for ' + JSON.stringify(env));
}

console.log('Video filter centred-cells proof skips under OV_SKIP_BROWSER=1 instead of launching Chrome in the no-browser lane');
