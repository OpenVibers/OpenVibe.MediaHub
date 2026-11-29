'use strict';
// Undo a VOD or clip comment's delete (plan §U.2): openvibe.video asks Live as the person (Live passes it to Community,
// which brings it back only for its author, inside two minutes). The delete's answer carries the undo; restore is a
// POST to the comment's /restore; a refusal (410 after the window) reaches the page as Live's own words.
const assert = require('assert');
const { createLiveClient, LiveRefusedError } = require('../server/video/live-client');

(async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, method: init.method, auth: init.headers.Authorization });
        if (init.method === 'DELETE') return { ok: true, status: 200, json: async () => ({ message: 'Comment deleted', undo: { until: '2026-11-29T21:00:00.000Z', restore: '/api/comments/42/restore' } }) };
        if (url.endsWith('/api/comments/42/restore')) return { ok: true, status: 200, json: async () => ({ message: 'Comment restored', comment: { id: 42 } }) };
        if (url.endsWith('/api/comments/43/restore')) return { ok: false, status: 410, json: async () => ({ error: 'This comment can no longer be brought back' }) };
        throw new Error(url);
    };
    const live = createLiveClient({ config: { video: { liveUrl: 'http://127.0.0.1:3000' } }, fetchImpl, log: { warn() {} } });
    const out = await live.deleteComment('tok', '42');
    assert.strictEqual(out.undo.restore, '/api/comments/42/restore', 'the delete says how to undo it');
    const back = await live.restoreComment('tok', '42');
    assert.strictEqual(back.comment.id, 42);
    assert.deepStrictEqual(calls[1], { url: 'http://127.0.0.1:3000/api/comments/42/restore', method: 'POST', auth: 'Bearer tok' }, 'as the person');
    await assert.rejects(() => live.restoreComment('tok', '43'), (e) => e instanceof LiveRefusedError && e.status === 410 && /no longer/.test(e.message));
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'video', 'pages.js'), 'utf8');
    assert.ok(src.includes("r.post('/:kind(v|c)/:id/comments/restore'") && src.includes('class="ovp-comment-undo"'), 'the page has the bar and its route');
    console.log('video comment undo: the delete carries it, restore as the person, 410 after the window');
})().catch((err) => { console.error(err); process.exitCode = 1; });
