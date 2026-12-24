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
const { mergeChapters, resolveChapters, clipChaptersOf, chapterSourceCounts, normalizeStored } = require('../server/video/chapters');

const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public', 'css', 'video.css'), 'utf8');

// Touch targets.
// any-pointer, not pointer: a hybrid touch laptop's primary pointer is fine, so (pointer: coarse) never matched it at
// 1280 px. test/video-download-targets-chrome.test.js measures touch-only, hybrid and mouse in Chrome.
assert.ok(/@media \(any-pointer: coarse\) \{ \.ovv-dl-format \{ min-height: 44px; min-width: 44px; \} \}/.test(css),
    'download formats are 44px wherever a touch screen is present, at any width');
assert.ok(!/@media \(pointer: coarse\) \{ \.ovv-dl-format/.test(css), 'not only when touch is the primary pointer');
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

// The label counts the rows actually exported: after the merge's dedupe, its 24-row cap and a clip's window.
{
    // A Rundown topic 5 s from an AI moment is the same chapter: the AI row survives, so nothing credits Rundown.
    const merged = mergeChapters({ ai: [{ offset_seconds: 20, description: 'AI opening' }], rundown: [{ offset_seconds: 25, description: 'Topic' }], durationSeconds: 300 });
    assert.deepStrictEqual(merged, [{ offset_seconds: 20, description: 'AI opening' }], 'the rows keep their two fields');
    assert.deepStrictEqual(chapterSourceCounts(merged), { own: 0, ai: 1, rundown: 0, events: 0 }, 'dedupe: one AI row');
    assert.strictEqual(chapterSourceText(chapterSourceCounts(merged)), 'made by AI', 'a lone surviving AI chapter is not credited to Rundown');
    assert.strictEqual(JSON.stringify(merged), '[{"offset_seconds":20,"description":"AI opening"}]', 'exports carry no source field');

    // The cap: 40 events and one AI moment; the 24 spread rows decide the label.
    const many = mergeChapters({ ai: [{ offset_seconds: 1, description: 'AI' }], events: Array.from({ length: 40 }, (_, i) => ({ offset_seconds: 30 + i * 60, description: `Event ${i}` })), durationSeconds: 2500 });
    const capped = chapterSourceCounts(many);
    assert.strictEqual(many.length, 24);
    assert.strictEqual(capped.ai + capped.events, 24, 'every capped row has its source');

    // A clip's window keeps one AI row of a recording whose list also has Rundown and event rows.
    const full = mergeChapters({ ai: [{ offset_seconds: 20, description: 'AI opening' }, { offset_seconds: 160, description: 'AI demo' }],
        rundown: [{ offset_seconds: 70, description: 'Topic' }], events: [{ offset_seconds: 190, description: 'Camera' }], durationSeconds: 300 });
    assert.deepStrictEqual(chapterSourceCounts(full), { own: 0, ai: 2, rundown: 1, events: 1 });
    const inClip = clipChaptersOf(full, { start_time: 160, end_time: 185, duration_seconds: 25 });
    assert.deepStrictEqual(inClip, [{ offset_seconds: 0, description: 'AI demo' }]);
    assert.strictEqual(chapterSourceText(chapterSourceCounts(inClip)), 'made by AI', 'a clip trimmed to one AI chapter is not credited to Rundown or events');
    const covering = clipChaptersOf(full, { start_time: 80, end_time: 100, duration_seconds: 20 });
    assert.strictEqual(chapterSourceText(chapterSourceCounts(covering)), 'from Rundown topics', 'the chapter covering the clip start keeps its source');

    // A creator's own list stays theirs through a clip window.
    const mine = normalizeStored([{ offset_seconds: 0, description: 'Intro' }, { offset_seconds: 50, description: 'Main' }], 300);
    assert.strictEqual(chapterSourceText(chapterSourceCounts(clipChaptersOf(mine, { start_time: 10, end_time: 60, duration_seconds: 50 }))), 'set by the creator');
}

// The resolver's counts are of the rows it returns, so the watch page's source note matches the list too.
(async () => {
    const vodRow = { id: 7, duration_seconds: 300, stream_id: 77, stream_started_at: '2026-10-12 09:30:00' };
    const live = {
        isId: () => true,
        vodMemories: async () => ({ memories: [{ offset_seconds: 20, description: 'AI opening' }] }),
        agentSteps: async () => ({ steps: [] }),
        rundownEpisode: async () => ({ episode: { chapters: [{ sec: 25, title: 'Topic beside the AI moment' }] } }),
    };
    const chat = { streamEvents: async () => ({ events: [] }) };
    const out = await resolveChapters({ id: 7, vod: vodRow, live, chat });
    assert.strictEqual(out.chapters.length, 1);
    assert.deepStrictEqual(out.counts, { own: 0, ai: 1, rundown: 0, events: 0 }, 'resolver counts the kept rows, not what Rundown offered');
})().catch((e) => { console.error(e); process.exit(1); });

// The callers pass the source: recordings and clips from the resolver's counts, uploads from the creator's own list.
const pages = fs.readFileSync(path.join(root, 'server', 'video', 'pages.js'), 'utf8');
const uploads = fs.readFileSync(path.join(root, 'server', 'video', 'upload-routes.js'), 'utf8');
assert.ok(pages.includes('chapterSource: chapterSourceText(chapterSourceCounts(mems))'), 'the recording page labels the rows it exports');
assert.ok(pages.includes('chapterSource: chapterSourceText(chapterSourceCounts(clipChapters))'), 'the clip page labels the rows it exports');
assert.ok(uploads.includes("chapterSource: chaptersOwn ? 'set by the creator' : 'made by AI'"), 'the upload page names its chapter source');

// No audio-description track is offered that is not there.
for (const f of ['pages.js', 'upload-routes.js', 'watch-ui.js']) {
    // The code, not its comments: a comment may name audio description (pages.js's sound-cue note) without offering it.
    const src = fs.readFileSync(path.join(root, 'server', 'video', f), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/kind="descriptions"|audio description/i.test(src), `${f} offers no audio-description track`);
}
const player = fs.readFileSync(path.join(root, 'node_modules', 'openvibe-shared', 'player.js'), 'utf8');
assert.ok(/'aria-pressed': 'false', hidden: ''/.test(player) && /adBtn\.hidden = !t \|\| empty/.test(player),
    'the shared player hides AD unless the video has a descriptions track with cues');

console.log('video-download-targets: download formats and Rules and limits are 44px targets; chapters say their source; no AD track offered without one');
