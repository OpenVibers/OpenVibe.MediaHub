'use strict';
// OpenVibe.Video (MediaHub) — VOD and clip watch players call openvibe-shared's OpenVibeViews.player (Task 14, 12-16).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const pages = read('server/video/pages.js');
const js = read('public/js/video.js');
assert.ok(pages.includes('sharedScripts: [\'ov-views.js\', \'ov-float.js\', \'ov-thread.js\']'), 'the VOD watch page loads ov-views.js');
assert.ok(pages.includes('sharedScripts: [\'ov-views.js\', \'ov-thread.js\']'), 'the clip watch page loads ov-views.js');
assert.ok(pages.includes('data-ovv-kind="vod" data-ovv-id="${id}"'), 'the VOD video carries its ref kind and id');
assert.ok(pages.includes('data-ovv-kind="clip" data-ovv-id="${id}"'), 'the clip video carries its ref kind and id');
assert.ok(pages.includes('await subjectOf(vod.username)') && pages.includes('await subjectOf(clip.username)'), 'the creator\'s canonical subject is resolved when known');
assert.ok(js.includes('window.OpenVibeViews') && js.includes('viewsApi.player(video, ref)'), 'the player calls OpenVibeViews.player');
assert.ok(js.includes("service: 'media', kind: vKind, id: String(vId)"));
assert.ok(js.includes("ref.creator = creator") && js.includes('data-ovv-subject'), 'the creator subject is passed when present');
assert.ok(js.includes('catch (e) { /* counting is optional */ }'), 'a missing or throwing view client changes nothing');
console.log('video views: ok');
