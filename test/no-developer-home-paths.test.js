'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Match a literal named home such as a developer's absolute module path, not
// the bare prefix used by the public-page assertion or the site's own route.
const roots = ['home', 'Users'];
const namedHome = new RegExp('/(?:' + roots.join('|') + ')/[^\\s"\x27`<>(),;]+', 'g');
const routes = new Set(['/' + 'home' + '/filter-bar']);
function hasDeveloperHome(line) {
    return (line.match(namedHome) || []).some(value => !routes.has(value));
}
function files(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const file = path.join(dir, entry.name);
        return entry.isDirectory() ? files(file) : entry.isFile() ? [file] : [];
    });
}
// Controls: both platforms, a named home itself, browser URL and bare-prefix
// assertions. Construct example paths so the guard does not exempt itself.
assert(hasDeveloperHome(['', roots[0], 'fixture-developer', 'work', 'module.js'].join('/')));
assert(hasDeveloperHome(['', roots[1], 'fixture-developer'].join('/')));
assert(!hasDeveloperHome(['', roots[0], 'filter-bar'].join('/')));
assert(!hasDeveloperHome(['', roots[0], ''].join('/')));
assert(!hasDeveloperHome('require("openvibe-shared/browser-harness")'));
const violations = [];
for (const file of files(__dirname).sort()) {
    const bytes = fs.readFileSync(file);
    if (bytes.includes(0)) continue; // binary fixture, not source text
    bytes.toString('utf8').split(/\r?\n/).forEach((line, index) => {
        if (hasDeveloperHome(line)) violations.push(path.relative(__dirname, file) + ':' + (index + 1));
    });
}
assert.deepEqual(violations, [], 'developer-specific home path in test source (use the shared browser harness)');
console.log('No developer-specific home paths in test source.');
