'use strict';
// 12-16, the owner: "users are still missing their hats/equips/name effects and other shit they have setup in their
// network inventory account … that needs to applies to user's names everywhere across all sites": names carry their
// valid subject first, else their username, and nothing for AI, relayed, system, anonymous or invalid people.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { nameAttr, markAttr, subjectOf, usernameOf, handleSpelling } = require('../server/render/name-mark');

const S = 'usr_01JZ0000000000000000000AAA';
assert.strictEqual(nameAttr({ subject: S, username: 'ana' }), ` data-ov-subject="${S}"`);
assert.strictEqual(nameAttr({ subject_id: S, username: 'ana' }), ` data-ov-subject="${S}"`, 'a signed-in viewer carries subject');
assert.strictEqual(nameAttr({ username: 'ana' }), ' data-ov-user="ana"');
assert.strictEqual(nameAttr({ subject: 'not-a-subject', username: 'ana' }), ' data-ov-user="ana"', 'invalid subject falls back to username');
assert.strictEqual(nameAttr({ username: 'not a user' }), '', 'invalid username is not marked');
assert.strictEqual(nameAttr({}), '');
assert.strictEqual(subjectOf({ subject: S, is_anon: true }), S, 'anonymous has no valid subject anyway');
for (const p of [{ subject: S, username: 'ana', is_ai: true }, { subject: S, username: 'ana', origin: 'ai' }, { subject: S, username: 'ana', is_relay: true }, { subject: S, username: 'ana', is_system: true }, { username: 'ana', is_anon: true }]) {
    assert.strictEqual(nameAttr(p), '', JSON.stringify(p));
}
assert.strictEqual(usernameOf({ username: 'ana' }), 'ana');
assert.strictEqual(String(markAttr({ username: 'ana' })), ' data-ov-user="ana"');
assert.strictEqual(String(markAttr({ username: 'not a user' })), '');

// An @handle shows the display spelling only when it is the same handle in other capitals (Network's rule). Live's
// display names are free text: "@Bob" must never stand for /@alice, nor "@New Maticus" for /@NewMaticus.
assert.strictEqual(handleSpelling('alex', 'Alex'), 'Alex');
assert.strictEqual(handleSpelling('NewMaticus', 'newmaticus'), 'newmaticus');
assert.strictEqual(handleSpelling('alice', 'Bob'), 'alice', 'another name is not an @handle');
assert.strictEqual(handleSpelling('NewMaticus', 'New Maticus'), 'NewMaticus', 'a spaced display name is not an @handle');
assert.strictEqual(handleSpelling('kate', '\u212Aate'), 'kate', 'a look-alike letter that lowercases to the handle is refused');
assert.strictEqual(handleSpelling('alex', null), 'alex');
assert.strictEqual(handleSpelling('alex', undefined), 'alex');
assert.strictEqual(handleSpelling('alex', 42), 'alex');

// Server pages put the mark on the element that holds the name text only.
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
assert.match(read('server/render/layout.js'), /<strong\$\{markAttr\(\{ subject: viewer\.subject, username: viewer\.username \}\)\}>/, 'the signed-in name wears the mark');
assert.match(read('server/video/layout.js'), /<strong\$\{markAttr\(\{ subject: viewer\.subject, username: viewer\.username \}\)\}>/, 'the video layout signed-in name wears the mark');
assert.match(read('server/pics/layout.js'), /<strong\$\{markAttr\(\{ subject: viewer\.subject, username: viewer\.username \}\)\}>/, 'the pics layout signed-in name wears the mark');
assert.match(read('server/video/pages.js'), /ovv-channel-name" href="\$\{channel\}"\$\{markAttr\(\{ username, subject \}\)\}>@\$\{handleSpelling\(username, name\)\}/, 'the channel byline is marked');
assert.match(read('server/video/pages.js'), /<span class="ovv-comment-author"\$\{markAttr\(\{ username: c\.username/, 'a comment author is marked');
assert.match(read('server/video/pages.js'), /<a href="\$\{o\.channelHref\}"\$\{markAttr\(\{ username: o\.channel \}\)\}>/, 'a card channel is marked');
assert.match(read('server/video/pages.js'), /<h1><span class="ovv-channel-identity"[^>]*><span class="ovv-channel-name"\$\{markAttr\(\{ username, subject \}\)\}>@\$\{displayName\}<\/span><\/span><\/h1>/, 'the channel page heading is marked');
assert.match(read('server/video/pages.js'), /const displayName = handleSpelling\(username, /, 'the channel page heading spells only its own handle');
assert.match(read('server/video/upload-routes.js'), /ovv-channel-name" href="\/@\$\{channel\}"\$\{markAttr\(\{ username: channel \}\)\}>/, 'an upload channel byline is marked');
assert.match(read('server/http/pages.js'), /Shared by <code\$\{it\.row\.owner_username \? markAttr\(\{ username: it\.row\.owner_username \}\) : ''\}>/, 'the staff share owner is marked');
// Every @name built from a display name goes through handleSpelling (or a value it made).
for (const rel of ['server/video/pages.js', 'server/http/pages.js']) {
    const loose = read(rel).match(/@\$\{(?!handleSpelling\(|displayName\}|ownerDisplayName \|\| share\.owner_username\})[^}]*([dD]isplay|name \|\|)[^}]*\}/g) || [];
    assert.deepStrictEqual(loose, [], `${rel}: an @name from a display name skips handleSpelling`);
}
assert.match(read('server/http/pages.js'), /const ownerDisplayName = [^;]*handleSpelling\(share\.owner_username, identity\.display_name\)/, 'the share owner name is spelled by handleSpelling');
console.log('name-mark passed');
