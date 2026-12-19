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
assert.ok(pages.includes('channelRow(vod.username, channelName, vod.follower_count, creatorSubject)'), 'vod byline is built with the resolved subject');
assert.ok(pages.includes('channelRow(clip.source_streamer_username || clip.username,') && pages.includes('clip.channel_subject_id'), 'clip byline uses the record channel subject, never a handle lookup');
assert.ok(pages.includes('channelSubject'), 'channel head carries the resolved subject');
assert.ok(!pages.includes("/\\/@([A-Za-z0-9_]{1,32})$/.exec(String(u.loc"), 'sitemap fallback never parses a person out of loc');
assert.ok(uploads.includes('/avatar/u/${ownerSubject}'), 'upload byline prefers the subject form');
console.log('audit-at-names (MediaHub): checks passed');
