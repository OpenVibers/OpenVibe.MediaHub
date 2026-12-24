'use strict';
/**
 * The owner's @name audit (12-18), MediaHub part: faces prefer
 * /avatar/u/<subject> where the data carries the subject (username form as
 * fallback), and the sitemap fallback never reads a channel back out of its
 * loc URL.
 *   node test/audit-at-names.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const pages = read('server/video/pages.js');
const uploads = read('server/video/upload-routes.js');
assert.ok(pages.includes('/avatar/u/${subject}'), 'avatarAttr prefers the subject form');
assert.ok(pages.includes('/avatar/u/${o.subject}'), 'card faces prefer the subject form');
assert.ok(pages.includes('const faceLinked'), 'card avatar links only when the face matches the destination');
assert.ok(pages.includes('<span class="ovv-card-avatar" aria-hidden="true">'), 'a mismatched or destination-less face renders decorative, never a wrong link');
assert.ok(pages.includes('channelSubject:'), 'feedCard carries the channel subject for the match');
assert.ok(pages.includes('channelRow(req, vod.username, channelName, vod.follower_count, playerSubject)'), 'vod byline is built with the record\'s own subject');
assert.ok(pages.includes('const playerSubject = knownSubject(vod.creator_subject_id);') && pages.includes('const playerSubject = knownSubject(clip.creator_subject_id);'), 'the player and byline subject is the record\'s, never a name\'s');
// main's #836 (AI training) stays as main wrote it: whose switch counts is the record's subject, else the name's
// (only while the switch is on); the faces above never take that name-found subject.
assert.ok(pages.includes('people: [knownSubject(vod.creator_subject_id) || creatorSubject],'), 'the recording page counts main\'s people');
assert.ok(pages.includes('const maker = knownSubject(clip.creator_subject_id) || (sameName(creatorSubjectName, clip.username) ? creatorSubject : null);'), 'the clip page counts main\'s maker');
assert.ok(pages.includes('const creatorSubject = knownSubject(vod.creator_subject_id) || await trainSubjectByName(vod.username);'), 'an older recording is still read by name for the switch');
assert.ok(pages.includes('const creatorSubject = knownSubject(clip.creator_subject_id) || await trainSubjectByName(clip.username);'), 'an older clip is still read by name for the switch');
assert.ok(!/data-ovv-subject="\$\{creatorSubject\}"|avatarAttr\([^)]*creatorSubject\)|follower_count, creatorSubject\)/.test(pages), 'no face, byline or views subject takes the name-found creatorSubject');
assert.ok(pages.includes('channelRow(req, clip.source_streamer_username || clip.username,') && pages.includes('clip.channel_subject_id'), 'clip byline uses the record channel subject, never a handle lookup');
assert.ok(pages.includes('channelSubject'), 'channel head carries the resolved subject');
assert.ok(!pages.includes("/\\/@([A-Za-z0-9_]{1,32})$/.exec(String(u.loc"), 'sitemap fallback never parses a person out of loc');
assert.ok(uploads.includes('/avatar/u/${ownerFaceSubject}'), 'upload byline prefers the subject form');
// ...and the face's subject never hides main's AI training import of the same name, which the same upload
// page calls for its robots meta (a local `ownerSubject` made every upload watch page a 500 after merging #836).
assert.ok(uploads.includes("const { ownerSubject } = require('../ai-training');"), 'the upload page reads the owner with main\'s helper');
assert.ok(!/\b(const|let|var)\s+ownerSubject\b/.test(uploads), 'no local ownerSubject shadows that helper');
// main's #836: a later /@name page signed out asks Network nothing, so the channel head face never looks the name up.
assert.ok(!pages.includes('channelSubject = await subjectOf(username)'), 'the channel head face never looks a name up');
// Merging main must keep main's identity safeguards next to the subject faces (review of
// c7682458): the byline decides own-channel Follow by subject, and groups the name with its
// subject-based badge.
assert.ok(pages.includes('const own = isOwnChannel(req, username, subject);'), 'the byline still hides Follow on your own channel');
assert.ok(pages.includes('knownSubject(subject) ? html`<img src="${config.networkUrl}/avatar/u/${subject}"'), 'the byline face is the same subject the Follow decision uses');
assert.ok(pages.includes('isOwnChannel(req, username, subject) ? \'\' :'), 'the channel head still hides Follow on your own channel');
assert.ok(uploads.includes('<span class="ovv-channel-identity" title="@${channel}">'), 'the upload byline keeps the name and badge in one group');
// ...and never fall back to the older pins main has moved past (review of c7682458: Shared 4.490, newer SDK).
const pkg = JSON.parse(read('package.json'));
const pinOf = (name) => (/\/archive\/v(\d+)\.(\d+)\.(\d+)\.tar\.gz$/.exec(pkg.dependencies[name] || '') || []).slice(1).map(Number);
const atLeast = (a, b) => a.length === 3 && (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) >= 0;
assert.ok(atLeast(pinOf('openvibe-shared'), [4, 490, 0]), `openvibe-shared pin ${pkg.dependencies['openvibe-shared']}`);
assert.ok(atLeast(pinOf('openvibe-sdk'), [0, 236, 0]), `openvibe-sdk pin ${pkg.dependencies['openvibe-sdk']}`);
assert.ok(atLeast(pinOf('openvibe-contracts'), [0, 487, 0]), `openvibe-contracts pin ${pkg.dependencies['openvibe-contracts']}`);
const lock = JSON.parse(read('package-lock.json'));
for (const name of ['openvibe-shared', 'openvibe-sdk', 'openvibe-contracts']) {
    assert.strictEqual(lock.packages[''].dependencies[name], pkg.dependencies[name], `the lock root pins ${name} as package.json does`);
    assert.strictEqual(lock.packages[`node_modules/${name}`].resolved, pkg.dependencies[name], `the lock resolves ${name} to the package.json pin`);
}
console.log('audit-at-names (MediaHub): checks passed');
