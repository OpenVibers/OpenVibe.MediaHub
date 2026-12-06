'use strict';
// A pop-up opens on top of the cards after it (2026-12-06, the owner: "various UI z index and layering issues": the
// owner's Delete, Download and More opened under the description card). An entrance animation that keeps filling
// ("both"/"forwards") keeps its card a stacking context for good and traps the pop-up's z-index inside it; the watch
// page's entrances fill backwards only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
const keeps = [...css.matchAll(/([^{}]+)\{[^}]*animation:[^;}]*\b(both|forwards)\b/g)].map((m) => m[1].trim().slice(-80));
assert.deepEqual(keeps, [], 'no entrance animation keeps filling: ' + keeps.join(' | '));
for (const name of ['ovv-ownerbar-in', 'ovv-rise']) {
    assert.match(css, new RegExp(`animation:\\s*${name}[^;}]*\\bbackwards\\b`), `${name} fills backwards`);
}
console.log('watch pop-ups on top: no entrance animation keeps its card a stacking context: passed');
