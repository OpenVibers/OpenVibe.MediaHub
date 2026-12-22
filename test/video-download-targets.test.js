'use strict';
/**
 * Plan 75 (MediaHub accessibility and download controls): on watch, clip and upload pages at 390 and 1280 px,
 *  - every download format, the chapter downloads among them, is a 44px target on a touch screen and on a phone;
 *  - the upload page's "Rules and limits" is a 44px target, not a line of small print;
 *  - the chapters row says where the chapters came from: a creator's own list is never "made by AI";
 *  - an upload's menu says "video", not "recording";
 *  - no page offers an audio-description track it does not have (the shared player shows AD only for a real
 *    <track kind="descriptions">, and Video pages carry captions and chapters tracks only).
 *
 *   node test/video-download-targets.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { downloadMenu, chapterSourceText } = require('../server/video/downloads');

const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public', 'css', 'video.css'), 'utf8');

// Touch targets.
assert.ok(/@media \(pointer: coarse\) \{ \.ovv-dl-format \{ min-height: 44px; min-width: 44px; \} \}/.test(css),
    'download formats are 44px on a touch screen at any width');
const phone = css.slice(css.indexOf('.ovv-dl--js[open]::before'));
assert.ok(/\.ovv-dl-format \{ min-height: 44px; min-width: 44px;/.test(phone), 'download formats are 44px on a phone');
assert.ok(!/\.ovv-dl-format \{ min-height: 36px/.test(css), 'no 36px format left');
assert.ok(/\.ovv-link-button \{ display: inline-flex; align-items: center; min-height: 44px;/.test(css), 'Rules and limits is a 44px target');
assert.strictEqual((css.match(/^\.ovv-link-button \{/gm) || []).length, 1, 'one rule for the link button');

// Where the chapters came from.
assert.strictEqual(chapterSourceText({ own: 7 }), 'set by the creator');
assert.strictEqual(chapterSourceText({ ai: 4 }), 'made by AI');
assert.strictEqual(chapterSourceText({ ai: 2, rundown: 3 }), 'from AI moments, Rundown topics');
assert.strictEqual(chapterSourceText({ events: 1 }), 'from stream events');
assert.strictEqual(chapterSourceText(null), 'made by AI');

const item = { id: 5, status: 'ready', duration_seconds: 600 };
const own = String(downloadMenu({ kind: 'upload', id: 9, item, has: { transcript: 3, chapters: 4, chapterSource: 'set by the creator' } }));
assert.ok(own.includes('4 chapters, set by the creator'), 'a creator\'s chapters are named as theirs');
assert.ok(!own.includes('made by AI</span>'), 'a creator\'s chapters are not called AI\'s');
assert.ok(own.includes('Download this video') && !own.includes('Download this recording'), 'an upload is a video');
for (const ext of ['txt', 'vtt', 'json']) assert.ok(own.includes(`href="/u/9/download/chapters.${ext}"`), `chapter download ${ext}`);

const vod = String(downloadMenu({ kind: 'vod', id: 5, item, has: { chapters: 1 } }));
assert.ok(vod.includes('1 chapter, made by AI') && vod.includes('Download this recording'), 'a recording keeps its words; one chapter is singular');
const clip = String(downloadMenu({ kind: 'clip', id: 'c1', item, has: { chapters: 2, chapterSource: chapterSourceText({ rundown: 2 }) } }));
assert.ok(clip.includes('2 chapters, from Rundown topics') && clip.includes('Download this clip'), 'a clip names its chapter source');

// The callers pass the source: recordings and clips from the resolver's counts, uploads from the creator's own list.
const pages = fs.readFileSync(path.join(root, 'server', 'video', 'pages.js'), 'utf8');
const uploads = fs.readFileSync(path.join(root, 'server', 'video', 'upload-routes.js'), 'utf8');
assert.ok(pages.includes('chapterSource: chapterSourceText(chapterRes.counts)'), 'the recording page names its chapter source');
assert.ok(pages.includes('chapterSource: chapterSourceText(clipChapterCounts)'), 'the clip page names its chapter source');
assert.ok(uploads.includes("chapterSource: chaptersOwn ? 'set by the creator' : 'made by AI'"), 'the upload page names its chapter source');

// No audio-description track is offered that is not there.
for (const f of ['pages.js', 'upload-routes.js', 'watch-ui.js']) {
    const src = fs.readFileSync(path.join(root, 'server', 'video', f), 'utf8');
    assert.ok(!/kind="descriptions"|audio description/i.test(src), `${f} offers no audio-description track`);
}
const player = fs.readFileSync(path.join(root, 'node_modules', 'openvibe-shared', 'player.js'), 'utf8');
assert.ok(/'aria-pressed': 'false', hidden: ''/.test(player) && /adBtn\.hidden = !t \|\| empty/.test(player),
    'the shared player hides AD unless the video has a descriptions track with cues');

console.log('video-download-targets: download formats and Rules and limits are 44px targets; chapters say their source; no AD track offered without one');
