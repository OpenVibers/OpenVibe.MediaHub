'use strict';

// Follow a stream timestamp through joined-part mapping, rendered timing attributes, and
// video.js's actual timeupdate handler. Fake media time and geometry, not the replay logic.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { chatMessageRows } = require('../server/video/pages');
const { companion } = require('../server/video/watch-ui');

const start = '2026-01-01T00:00:00Z';
const vod = { id: 101, stream_started_at: start, recording: { joined: true, vod_id: 101, parts: [
    { stream_offset_sec: 0, start_sec: 0, duration_sec: 10.375 },
    { stream_offset_sec: 20, start_sec: 10.375, duration_sec: 0.25 },
    { stream_offset_sec: 30, start_sec: 10.625, duration_sec: 100 },
] } };
const msg = (seconds, message) => ({
    message_type: 'chat', timestamp: new Date(Date.parse(start) + seconds * 1000).toISOString(), message,
});
const rendered = String(companion({ kind: 'vod', id: vod.id, chat: chatMessageRows(vod, [
    msg(9, 'Earlier'), msg(15, 'Gap'), msg(20.125, 'Joined part'),
]) }));
const attributes = [...rendered.matchAll(/class="ovv-chat-row" data-ovv-at="([^"]+)"[^>]*><button[^>]*data-ovv-seek="([^"]+)"[^>]*>([^<]+)</g)];
const source = readFileSync(path.join(__dirname, '../public/js/video.js'), 'utf8');

test('joined replay keeps fractional highlight and seek times but a readable label', () => {
    assert.ok(!rendered.includes('Gap'), 'a chat from the stream gap is not rendered');
    assert.deepEqual(attributes.map(([, at, seek, label]) => [at, seek, label]), [
        ['9', '9', '0:09'], ['10.5', '10.5', '0:10'],
    ]);
});

test('chat waits for the message before highlighting or scrolling across a fractional join', () => {
    const ready = [];
    const timeupdate = [];
    const video = {
        currentTime: 0, readyState: 1, getAttribute: () => null, setAttribute() {},
        addEventListener(name, handler) { if (name === 'timeupdate') timeupdate.push(handler); },
    };
    const chatBody = {
        clientHeight: 25, scrollTop: 0, querySelectorAll: () => rows, addEventListener() {},
        getBoundingClientRect: () => ({ top: 0 }),
    };
    // Check the playback guard independently of the markup assertion with correctly mapped times.
    const rows = [9, 10.5].map((at, index) => {
        const classes = new Set();
        return { classes, classList: { add: s => classes.add(s), remove: s => classes.delete(s) },
            getAttribute: () => String(at), getBoundingClientRect: () => ({ top: index * 70 - chatBody.scrollTop, height: 15 }),
        };
    });
    const document = {
        readyState: 'loading',
        addEventListener(name, cb) { if (name === 'DOMContentLoaded') ready.push(cb); },
        querySelector(selector) { return selector === 'video[data-ovv-video]' ? video : selector === '[data-ovv-chat]' ? chatBody : null; },
        querySelectorAll: () => [],
    };
    vm.runInNewContext(source, { document, navigator: {}, window: { location: { search: '', hash: '' } } }, { filename: 'video.js' });
    ready.forEach(cb => cb());
    const at = seconds => { video.currentTime = seconds; timeupdate.forEach(cb => cb()); };

    at(10.3);  // first video part, only 200 ms before the message in the second part
    assert.ok(rows[0].classes.has('is-past'));
    assert.ok(rows[1].classes.has('is-ahead'), 'the next part message is still ahead');
    assert.equal(chatBody.scrollTop, 0, 'the next part does not pull the scroll position forward');
    at(10.49);
    assert.ok(rows[1].classes.has('is-ahead'), 'still ahead immediately before its time');
    at(10.5);
    assert.ok(rows[1].classes.has('is-past'));
    assert.equal(chatBody.scrollTop, 60, 'scroll to the message once its time is reached');
    at(10.1);
    assert.ok(rows[1].classes.has('is-ahead'), 'a backward seek restores the future state');
});
