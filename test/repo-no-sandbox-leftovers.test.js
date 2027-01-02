'use strict';
// A sandbox run once committed its mount leftovers (PR #970): nine folders holding only a
// `.tbh-sandbox-mountpoint.*` note and five empty dotfiles. In every clone they break tools: `.claude` as a file
// blocks the `.claude/` settings folder, an empty `.mcp.json` is not JSON, `.hg/` and `.sl/` make Mercurial and
// Sapling see a broken repo root, and an empty `.pre-commit-config.yaml` makes pre-commit fail. None may be tracked.
const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
let tracked;
try {
    tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split('\0').filter(Boolean);
} catch (err) {
    console.log(`repo-no-sandbox-leftovers: skipped (no git checkout: ${err.code || err.message})`);
    process.exit(0);
}
assert.ok(tracked.includes('package.json'), 'git ls-files lists this repository');

const FILES = ['.claude', '.envrc', '.gemini', '.mcp.json', '.pre-commit-config.yaml'];
const DIRS = ['.agents', '.aws', '.cargo', '.cursor', '.eden', '.hg', '.husky', '.sl', '.vscode'];

const notes = tracked.filter((p) => /(^|\/)\.tbh-sandbox-mountpoint\./.test(p));
assert.deepStrictEqual(notes, [], 'no sandbox mountpoint note is tracked');
for (const f of FILES) assert.ok(!tracked.includes(f), `${f} is not tracked`);
for (const d of DIRS) {
    const inside = tracked.filter((p) => p === d || p.startsWith(`${d}/`));
    assert.deepStrictEqual(inside, [], `nothing under ${d}/ is tracked`);
}
console.log('repo-no-sandbox-leftovers: ok');
