'use strict';
// OpenVibe.Video chapters: a long stream's AI moments become at most twelve chapters, a twelfth of the stream
// apart, titled by what was seen (Live appends ' — heard: "…"', which the transcript already carries).
const assert = require('assert');
const { chapters, chapterTitle } = require('../server/video/pages');

// A 2 h 24 min stream with a moment every 2.5 minutes (66 of them, as on production VOD 5717).
const mems = Array.from({ length: 66 }, (_, i) => ({ offset_seconds: 16 + i * 150, description: `Moment ${i} — heard: "words ${i}"` }));
const out = chapters(mems, 8638);
assert.ok(out.length <= 12, `at most twelve, got ${out.length}`);
assert.strictEqual(out[0].offset_seconds, 16, 'the first moment opens the first chapter');
for (let i = 1; i < out.length; i++) assert.ok(out[i].offset_seconds - out[i - 1].offset_seconds >= 8638 / 12, 'a twelfth of the stream apart');
assert.strictEqual(out[0].description, 'Moment 0', 'the heard part is dropped');

// A short clip-length recording keeps close moments (the gap is a twelfth of 45 s).
assert.deepStrictEqual(chapters([{ offset_seconds: 10, description: 'Intro' }, { offset_seconds: 30, description: 'Main' }], 45).map((c) => c.offset_seconds), [10, 30]);

// A moment with only what was heard (no title), or past the video's end, is no chapter (VOD 6026: "0:16 " and 41:16 in 32:01).
assert.deepStrictEqual(chapters([{ offset_seconds: 16, description: ' — heard: "hey"' }, { offset_seconds: 287, description: 'A campsite' }, { offset_seconds: 2476, description: 'Later' }], 1921)
    .map((c) => [c.offset_seconds, c.description]), [[287, 'A campsite']]);

// Titles: a trailing period goes; a long one is cut at a word with an ellipsis.
assert.strictEqual(chapterTitle('A streamer waves.'), 'A streamer waves');
const long = chapterTitle('word '.repeat(40));
assert.ok(long.length <= 91 && long.endsWith('…'), long);

// Chapter sources beyond AI moments: Rundown topics, Task AA broadcast events, and their merge.
const { mergeChapters, streamEventTitle, rundownChaptersOf, eventChaptersOf, clipChaptersOf, clipWindowOf, parseChaptersText } = require('../server/video/pages');
// Completeness (04:07): memories down leaves the lookup incomplete even when a
// healthy Rundown found moments -- they publish, but the recording stays
// retryable so recovered memories still get indexed.
(async () => {
    const { resolveChapters } = require('../server/video/chapters');
    const vod = { id: 101, stream_id: 55, duration_seconds: 600 };
    const chat = { streamEvents: async () => ({ events: [] }) };
    const liveDown = {
        isId: (x) => /^\d+$/.test(String(x || '')),
        vodMemories: async () => null,
        agentSteps: async () => ({ steps: [] }),
        rundownEpisode: async () => ({ chapters: [{ sec: 5, title: 'Topic' }] }),
    };
    const down = await resolveChapters({ id: 101, vod, live: liveDown, chat });
    assert.strictEqual(down.complete, false, 'memories down: incomplete despite the Rundown moment');
    assert.ok(down.chapters.some((c) => c.description === 'Topic'), 'the known Rundown moment still publishes');
    const liveUp = { ...liveDown, vodMemories: async () => ({ memories: [] }) };
    const up = await resolveChapters({ id: 101, vod, live: liveUp, chat });
    assert.strictEqual(up.complete, true, 'memories answering completes the lookup');
    const liveAgent = { ...liveDown, agentSteps: async () => ({ steps: [{ status: 'started', offset_seconds: 9, title: 'Step' }] }) };
    const viaAgent = await resolveChapters({ id: 101, vod, live: liveAgent, chat });
    assert.strictEqual(viaAgent.complete, true, 'contributed agent steps answer for the AI source');
    // Empty steps must not shadow recovered memories (05:27), and completed-only
    // steps contribute nothing usable, so an outage stays incomplete.
    const liveEmptySteps = { ...liveDown, vodMemories: async () => ({ memories: [{ offset_seconds: 80, description: 'Recovered' }] }) };
    const recovered = await resolveChapters({ id: 101, vod, live: liveEmptySteps, chat });
    assert.ok(recovered.chapters.some((c) => c.description === 'Recovered' && c.offset_seconds === 80), 'the recovered memory moment publishes past the empty steps response');
    assert.strictEqual(recovered.complete, true, 'memories answering completes the lookup');
    const liveCompletedOnly = { ...liveDown, agentSteps: async () => ({ steps: [{ status: 'completed', offset_seconds: 9, title: 'Done' }] }) };
    const outage = await resolveChapters({ id: 101, vod, live: liveCompletedOnly, chat });
    assert.strictEqual(outage.complete, false, 'completed-only steps mark no completeness during a memories outage');
    // A Rundown outage beside confirmed-empty AI/events is unproven, not complete
    // (05:45): the bare list publishes, the item stays retryable for recovered
    // Rundown chapters, and a later confirmed-empty Rundown completes it.
    const liveRundownDown = { ...liveUp, rundownEpisode: async () => null };
    const rundownOutage = await resolveChapters({ id: 101, vod, live: liveRundownDown, chat });
    assert.strictEqual(rundownOutage.complete, false, 'a Rundown outage beside empty AI/events is incomplete');
    const liveRundownEmpty = { ...liveUp, rundownEpisode: async () => ({ chapters: [] }) };
    const rundownConfirmed = await resolveChapters({ id: 101, vod, live: liveRundownEmpty, chat });
    assert.strictEqual(rundownConfirmed.complete, true, 'a confirmed-empty Rundown completes the lookup');
    // A chat-events outage on a recording with a stream id also stays incomplete.
    const eventsOutage = await resolveChapters({ id: 101, vod, live: liveRundownEmpty, chat: { streamEvents: async () => null } });
    assert.strictEqual(eventsOutage.complete, false, 'a chat-events outage is incomplete');
    // Invalid agent steps contribute nothing (05:45): nonnumeric, boolean and
    // past-the-end offsets cannot prove the AI source during a memories outage.
    const liveInvalidSteps = {
        ...liveDown,
        agentSteps: async () => ({ steps: [
            { status: 'started', offset_seconds: 'soon', title: 'Words' },
            { status: 'started', offset_seconds: true, title: 'Boolean' },
            { status: 'started', offset_seconds: 99999, title: 'Past the end' },
            { status: 'started', offset_seconds: 9, title: '' },
        ] }),
    };
    const invalidSteps = await resolveChapters({ id: 101, vod, live: liveInvalidSteps, chat });
    assert.strictEqual(invalidSteps.complete, false, 'invalid steps mark no completeness during a memories outage');
    assert.ok(!invalidSteps.chapters.some((c) => c.description === 'Past the end'), 'a past-the-end step never publishes');
    // No stream id: Rundown/events are not configured, so their absence cannot
    // fail the lookup.
    const noStream = await resolveChapters({ id: 101, vod: { id: 101, duration_seconds: 600 }, live: liveRundownDown, chat });
    assert.strictEqual(noStream.complete, true, 'a recording with no stream completes without Rundown/events');
})().catch((e) => { console.error(e); process.exit(1); });

// The creator editor's line format (M38): "m:ss Title", plain seconds, and its refusals.
assert.deepStrictEqual(parseChaptersText('0:00 Cold open\n1:30 The good part\n90 Duplicate second', 300).chapters,
    [{ offset_seconds: 0, description: 'Cold open' }, { offset_seconds: 90, description: 'The good part' }]);
assert.ok(parseChaptersText('soon-ish Nope', 300).error, 'a line without a time is refused');
assert.ok(parseChaptersText('99:99 Nope', 300).error, 'an impossible time is refused');
assert.ok(parseChaptersText('10:00 Past the end', 300).error, 'a chapter past the end is refused');
assert.ok(parseChaptersText('0:10', 300).error, 'a chapter without a title is refused');
// Fractions are decimal fractions of a second, and rounding happens before the end check (round 2).
assert.deepStrictEqual(parseChaptersText('0:00.5 Half a second', 300).chapters, [{ offset_seconds: 1, description: 'Half a second' }]);
assert.ok(parseChaptersText('0:44.6 Past the end after rounding', 45).error, 'a time that rounds to the end is refused');
assert.deepStrictEqual(parseChaptersText('0:44.4 Just inside', 45).chapters, [{ offset_seconds: 44, description: 'Just inside' }]);
// A clip's chapters are its source recording's list inside the clip's window, rebased (M39).
assert.deepStrictEqual(
    clipChaptersOf([{ offset_seconds: 0, description: 'Open' }, { offset_seconds: 10, description: 'Inside' }, { offset_seconds: 30, description: 'After' }], { start_time: 5, end_time: 15, duration_seconds: 10 }),
    [{ offset_seconds: 0, description: 'Open' }, { offset_seconds: 5, description: 'Inside' }],
    'the covering chapter opens the clip at 0; later in-window chapters rebase');
assert.deepStrictEqual(
    clipChaptersOf([{ offset_seconds: 10, description: 'First inside' }], { start_time: 5, end_time: 15, duration_seconds: 10 }),
    [{ offset_seconds: 5, description: 'First inside' }],
    'no covering chapter: the first in-window chapter keeps its rebased offset');
assert.deepStrictEqual(clipChaptersOf([{ offset_seconds: 1, description: 'X' }], { start_time: 'soon', duration_seconds: 10 }), [], 'an unmappable window yields no chapters');
assert.deepStrictEqual(clipChaptersOf([{ offset_seconds: 10.25, description: 'Frac' }], { start_time: 5.5, end_time: 20, duration_seconds: 15 }),
    [{ offset_seconds: 4.75, description: 'Frac' }], 'fractional offsets stay fractional (no rounding collisions)');
assert.deepStrictEqual(clipChaptersOf([{ offset_seconds: 1, description: 'X' }], { duration_seconds: 10 }), [], 'a missing clip start is rejected, not treated as 0');
assert.deepStrictEqual(clipChaptersOf([{ offset_seconds: 1, description: 'X' }], { start_time: null, duration_seconds: 10 }), [], 'a null clip start is rejected');
// One playback window (re-check 10:57): end_time and duration both bound the clip; the earlier stop
// wins when they disagree, so selection and VTT rendering agree and the last cue stays inside.
assert.deepStrictEqual(clipWindowOf({ start_time: 5, end_time: 115, duration_seconds: 10 }), { start: 5, stop: 15 }, 'disagreeing fields: the earlier stop wins');
assert.deepStrictEqual(clipWindowOf({ start_time: 5, end_time: 15 }), { start: 5, stop: 15 }, 'duration missing: end_time bounds the window');
assert.deepStrictEqual(clipWindowOf({ start_time: 5, duration_seconds: 10 }), { start: 5, stop: 15 }, 'end_time missing: duration bounds the window');
assert.strictEqual(clipWindowOf({ start_time: 5 }), null, 'neither end_time nor duration: unmappable');
assert.deepStrictEqual(clipChaptersOf([{ offset_seconds: 14, description: 'Edge' }, { offset_seconds: 40, description: 'Past' }], { start_time: 5, end_time: 115, duration_seconds: 10 }),
    [{ offset_seconds: 9, description: 'Edge' }], 'selection stops at the duration bound, not the far end_time');
assert.strictEqual(streamEventTitle({ kind: 'device', device: 'phone', from_device: 'desktop', orientation: 'portrait' }), 'Switched desktop → phone · portrait');
assert.strictEqual(streamEventTitle({ kind: 'device', device: 'tablet' }), 'Switched to tablet');
assert.strictEqual(streamEventTitle({ kind: 'orientation', orientation: 'landscape' }), 'Turned landscape');
assert.strictEqual(streamEventTitle({ kind: 'source', from_source: 'camera', to_source: 'screen' }), 'Camera → screen share');
assert.strictEqual(streamEventTitle({ kind: 'reconnect', gap_s: 25 }), 'Back after 25 s');
assert.strictEqual(streamEventTitle({ kind: 'other' }), null);

const streamVod = { duration_seconds: 300, stream_started_at: '2026-10-12 09:30:00', stream_offset_sec: 100 };
assert.deepStrictEqual(rundownChaptersOf({ episode: { chapters: [{ sec: 130, title: 'Topic A' }, { sec: 60, title: 'Before this part' }, { sec: 400, title: 'Past the end' }] } }, streamVod),
    [{ offset_seconds: 30, description: 'Topic A' }]);
assert.deepStrictEqual(eventChaptersOf([
    { kind: 'reconnect', gap_s: 25, timestamp: '2026-10-12T09:32:00Z' },
    { kind: 'source', from_source: 'camera', to_source: 'screen', timestamp: '2026-10-12T09:33:00Z' },
    { kind: 'device', device: 'phone', timestamp: '2026-10-12T09:31:50Z' },
], streamVod), [{ offset_seconds: 10, description: 'Switched to phone' }, { offset_seconds: 20, description: 'Back after 25 s' }, { offset_seconds: 80, description: 'Camera → screen share' }]);

const merged = mergeChapters({
    ai: [{ offset_seconds: 60, description: 'AI moment' }],
    rundown: [{ offset_seconds: 120, description: 'Rundown topic' }],
    events: [{ offset_seconds: 58, description: 'Event near AI' }, { offset_seconds: 200, description: 'Event later' }],
    durationSeconds: 300,
});
assert.deepStrictEqual(merged, [
    { offset_seconds: 60, description: 'AI moment' },
    { offset_seconds: 120, description: 'Rundown topic' },
    { offset_seconds: 200, description: 'Event later' },
], 'a moment within ten seconds is one chapter, keeping the earlier source (AI, then Rundown, then events)');
const many = mergeChapters({ events: Array.from({ length: 40 }, (_, i) => ({ offset_seconds: i * 60, description: `Event ${i}` })), durationSeconds: 2400 });
assert.strictEqual(many.length, 24, 'a long list is spread over at most 24 chapters');
assert.strictEqual(many[0].offset_seconds, 0);
assert.strictEqual(many[many.length - 1].offset_seconds, 2340);

console.log('✅ video chapters: at most twelve, evenly spaced, titled by what was seen');
