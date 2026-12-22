'use strict';
/**
 * The Download shared summary is defined exactly once (server/download/summary.js);
 * discovery and the render layout both import it instead of carrying copies.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SHARED = 'A private drive on your OpenVibe account: upload files, share them with links you can take back, and back up a folder from your computer.';
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let failed = 0;
const check = (name, fn) => {
    try { fn(); console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
};

check('summary module defines the shared summary once', () => {
    const mod = require('../server/download/summary');
    assert.strictEqual(mod.DESCRIPTION, SHARED);
    assert.ok(SHARED.length <= 160, `shared summary too long (${SHARED.length})`);
});

check('discovery and layout import it; neither carries the literal', () => {
    const discovery = read('server/http/discovery.js');
    const layout = read('server/render/layout.js');
    assert.ok(discovery.includes("require('../download/summary')"), 'discovery imports download/summary');
    assert.ok(layout.includes("require('../download/summary')"), 'layout imports download/summary');
    assert.ok(!layout.includes(SHARED), 'layout carries no copy of the literal');
    assert.ok(!discovery.includes(SHARED), 'discovery carries no copy of the literal');
});

check('discovery still serves the same DESCRIPTION', () => {
    const { DESCRIPTION } = require('../server/http/discovery');
    assert.strictEqual(DESCRIPTION, SHARED);
});

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
