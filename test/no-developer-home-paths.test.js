'use strict';
/**
 * No test (or script) LOADS or STARTS something from a developer's home folder: a require/import, a file read, a
 * spawned program, a browser executablePath, or the default of an environment variable that names such a path. On
 * any other machine (CI included) that load fails, and a test that catches it and skips looks green while checking
 * nothing. A home path that is only text (a fixture, an expected message, a sample) is fine.
 * Browser tests use openvibe-shared/browser-harness (test/helpers/chrome.js), which finds Chrome on its own.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// A named home: /home/<name>/… or /Users/<name>/… (not a bare "/home/" prefix, not the site's /home/filter-bar route).
const roots = ['home', 'Users'];
const HOME = new RegExp(`^/(?:${roots.join('|')})/(?!filter-bar\\b)[^/\\s'"\`]+`);
const LOADER = /\b(?:require(?:\.resolve)?|import|readFile(?:Sync)?|createReadStream|existsSync|statSync|readdirSync|spawn(?:Sync)?|exec(?:File)?(?:Sync)?|fork|executablePath|loadScript|addScriptTag)\s*[(:]|\bimport\s+[\w{*]|\bfrom\s*$/;
const ENV_DEFAULT = /process\.env(?:\.\w+|\[[^\]]+\])\s*(?:\|\||\?\?)\s*$/;

/** String literals ('…', "…", `…` without ${}) with the text before them on their line. */
function literals(line) {
    const out = [];
    const re = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
    for (let m; (m = re.exec(line));) out.push({ value: m[2], before: line.slice(0, m.index) });
    return out;
}

/** Every place in `source` that loads or starts something from a named home: [{ line, why }]. */
function homeLoads(source) {
    const lines = source.split(/\r?\n/);
    const found = [];
    const held = new Map();   // a const/let/var that holds a home path → its line
    lines.forEach((line, i) => {
        for (const { value, before } of literals(line)) {
            if (!HOME.test(value)) continue;
            const call = before.match(/([\w.]+)\s*\(\s*(?:[^()]*,\s*)?$/);   // the call this literal is an argument of
            const tail = before.replace(/\s+$/, '');
            if (ENV_DEFAULT.test(tail)) found.push({ line: i + 1, why: 'environment variable default' });
            else if (LOADER.test(tail.slice(-60)) || (call && LOADER.test(call[1] + '('))) found.push({ line: i + 1, why: 'loaded or started' });
            else {
                const decl = /for\s*\(\s*(?:const|let|var)\s+(\w+)\s+of\s*\[/.exec(before) || /(?:const|let|var)\s+(\w+)\s*=/.exec(line) || (i > 0 && /(?:const|let|var)\s+(\w+)\s*=\s*[[{]?\s*$/.exec(lines[i - 1]));
                if (decl) held.set(decl[1], i + 1);
            }
        }
    });
    // A name that holds a home path counts where it is loaded: passed to a loader, or iterated into one.
    for (const [name, at] of held) {
        const use = new RegExp(`\\b${name}\\b`);
        const loaded = lines.some((l, i) => i + 1 !== at && use.test(l)
            && (LOADER.test(l) || new RegExp(`\\bof\\s+${name}\\b`).test(l) && /\b(?:require|import|spawn|exec\w*|fork)\s*\(\s*\w+\s*\)/.test(lines.slice(i, i + 4).join('\n'))));
        if (loaded) found.push({ line: at, why: `${name} is loaded` });
    }
    return found.sort((a, b) => a.line - b.line);
}

// Controls. The paths are built so this file never holds one itself.
const p = (...parts) => ['', ...parts].join('/');
const mod = p(roots[0], 'fixture-dev', 'work', 'node_modules', 'some-browser-lib');
const q = (s) => `'${s}'`;
const loads = [
    `const { chromium } = require(${q(mod)});`,
    `try { lib = require(process.env.LIB_MODULE || ${q(mod)}); } catch { lib = null; }`,
    `const where = process.env.LIB_PATH ?? ${q(mod)};`,
    `const LIBS = ['some-browser-lib', ${q(mod)}];\nfunction lib() {\n    for (const w of LIBS) { try { return require(w); } catch { /* next */ } }\n}`,
    `for (const where of [process.env.LIB_PATH, 'some-browser-lib', ${q(mod)}]) {\n    try { return require(where); } catch { /* next */ }\n}`,
    `const b = await chromium.launch({ executablePath: ${q(p(roots[1], 'fixture-dev', 'bin', 'chrome'))} });`,
    `const data = fs.readFileSync(${q(p(roots[0], 'fixture-dev', 'clip.webm'))});`,
    `spawn(${q(p(roots[0], 'fixture-dev', 'bin', 'tool'))}, ['--version']);`,
    `const { x } = await import(${q(mod + '/index.mjs')});`,
];
for (const src of loads) assert.ok(homeLoads(src).length, `flagged: ${src}`);
const text = [
    `assert.match(out, /Saved to \\/home\\/kim\\/notes\\.md/);`,
    `const sample = ${q(p(roots[0], 'alex', 'project', 'README.md'))}; // what the page shows`,
    `assert.equal(render({ cwd: ${q(p(roots[1], 'sam', 'code'))} }), 'in ~/code');`,
    `const fixture = { path: ${q(p(roots[0], 'kim', 'photos', 'a.jpg'))}, size: 3 };\nassert.equal(name(fixture), 'a.jpg');`,
    `const r = await t.get(${q(p(roots[0], 'filter-bar'))});`,
    `require('openvibe-shared/browser-harness');`,
];
for (const src of text) assert.deepEqual(homeLoads(src), [], `not flagged (text only): ${src}`);

function files(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : files(file);
        return /\.(?:c|m)?js$/.test(entry.name) ? [file] : [];
    });
}
const root = path.join(__dirname, '..');
const violations = [];
for (const file of [...files(__dirname), ...files(path.join(root, 'scripts'))].sort()) {
    for (const { line, why } of homeLoads(fs.readFileSync(file, 'utf8'))) violations.push(`${path.relative(root, file)}:${line} (${why})`);
}
assert.deepEqual(violations, [], 'a test loads or starts something from a developer\'s home folder (use the shared browser harness, test/helpers/chrome.js)');
console.log('No test loads or starts anything from a developer\'s home folder.');
