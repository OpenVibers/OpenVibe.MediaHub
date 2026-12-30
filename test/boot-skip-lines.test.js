'use strict';
/**
 * test/helpers/boot.js keeps every log line to itself, except a `<label>: skipped (<why>)` line: that one still
 * reaches stdout, where openvibe-shared/test-runner reads it. Swallowed, a test that requires boot and then skips
 * (narrow-overflow, video-card-preview-chrome, video-home-filters-chrome, watch-overlays-chrome) was counted as
 * passed, and OV_REQUIRE_CHROME=1 could not fail a skipped *-chrome test.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { skipsIn } = require('openvibe-shared/test-runner');

const boot = path.join(__dirname, 'helpers', 'boot.js');
/** Everything a child that requires boot and then runs `code` prints, stdout and stderr, as the runner reads it. */
function output(code, env = {}) {
    const childEnv = { ...process.env, ...env };
    if (!env.VERBOSE) delete childEnv.VERBOSE;
    const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(boot)});\n${code}`], { encoding: 'utf8', env: childEnv });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout + r.stderr;
}
const label = 'fixture-check';

// The four forms the skipping tests use reach the runner, and it reads them as a skip.
let out = output(`console.log('${label}: skipped (no browser)')`);
assert.deepEqual(skipsIn(out), [`${label}: skipped (no browser)`], `console.log skip line reaches the runner (got ${JSON.stringify(out)})`);
out = output(`console.log(\`${label}: skipped (\${'OV_SKIP_BROWSER=1'})\`); process.exit(0);`);
assert.deepEqual(skipsIn(out), [`${label}: skipped (OV_SKIP_BROWSER=1)`], 'a skip line before process.exit(0) reaches the runner');
out = output(`console.info('${label}: skipped')`);
assert.deepEqual(skipsIn(out), [`${label}: skipped`], 'console.info skip line without a reason');
out = output(`console.log('${label}: skipped (no Chrome)')`, { VERBOSE: '1' });
assert.equal(out.split(`${label}: skipped (no Chrome)`).length - 1, 1, 'VERBOSE prints the skip line once, not twice');

// Every other line stays captured, as before: no log noise in a test's output.
out = output(`console.log('ordinary log line'); console.warn('[media] upload took 3 ms'); console.error('${label}: FAIL (not skipped): no Chrome')`);
assert.equal(out, '', `other log lines stay captured (got ${JSON.stringify(out)})`);

process.stdout.write('helpers/boot lets the runner see a skip line and keeps the other log lines captured\n');
