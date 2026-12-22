'use strict';
// M4-COMMENTS (owner, Firefox: the signed-in comment box on a populated thread could not be
// clicked or typed in). Root cause, reproduced live (390px Firefox probe): Shared
// ov-captions.css styles its overlay root as `.ovc { pointer-events: none; position: absolute }`
// and the mounted comment composer's form carries that same `.ovc` class — with no composer
// rule re-enabling events, the whole composer was click-transparent (computed
// pointer-events:none inherited from the form; clicks landed on the host div). app.css carries
// the counter-rule at higher specificity. This contract test pins both sides: if Shared renames
// the captions root class (the root fix), the collision assert fails and the override can go.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const appCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
const captionsCss = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'openvibe-shared', 'ov-captions.css'), 'utf8');

assert.match(captionsCss, /\.ovc \{[^}]*pointer-events: none/, 'captions root .ovc still takes pointer-events none (the collision source)');
assert.match(appCss, /form\.ovt-composer\.ovc \{ pointer-events: auto; position: relative; \}/,
    'app.css re-enables pointer events and flow position on the mounted composer form');

console.log('comments-composer-css: captions .ovc collision is countered on the composer form (M4-COMMENTS)');
