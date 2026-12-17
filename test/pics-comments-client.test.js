'use strict';

// Pics' comments client over openvibe-sdk/community (12-17, plan 10r step 2): the person's own token
// is still forwarded as the credential, answers keep the { status, body } shape (201 created, 200
// otherwise), and an unreachable Community is the 503 "comments are unavailable" answer.

const assert = require('node:assert/strict');
const { createCommentsClient } = require('../server/pics/comments-client');

(async () => {
    const calls = [];
    const token = 'person-token';
    const picture = 'pic_01JAB2C3D4E5F6G7H8J9K0MNP6';
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const seen = [];
    const fetchImpl = async (url, init = {}) => { seen.push({ url: String(url), init });
        const headers = new Headers(init.headers);
        calls.push({ url: String(url), method: init.method || 'GET', headers, body: init.body });
        if (String(url).endsWith('/threads/resolve')) return json({ thread: { id: 'cth_1234567890123456789012' } });
        if (String(url).includes('/attachments')) {
            assert.ok(init.body instanceof FormData);
            const form = init.body;
            assert.deepEqual(JSON.parse(form.get('ref')), { service: 'pics', type: 'picture', id: picture });
            assert.equal(form.get('file').name, 'look.png');
            return json({ attachment: { id: 'med_01JAB2C3D4E5F6G7H8J9K0MNP7' } }, 201);
        }
        if (init.method === 'DELETE') return json({ ok: true, undo: { restore: '/api/v1/comments/4/restore' } });
        if (init.method === 'GET') return json({ comments: [{ id: 4, message: 'hello' }], next_cursor: null });
        return json({ comment: { id: 5, parent_id: 4 } }, 201);
    };
    const client = createCommentsClient({ fetchImpl });
    const page = await client.read(picture, token, { parent: 4, sort: 'new', after: 3 }, '203.0.113.7');
    assert.equal(page.status, 200);
    assert.equal(page.body.comments[0].message, 'hello');
    assert.match(calls[1].url, /parent=4/);
    assert.match(calls[1].url, /sort=new/);
    assert.equal(calls[1].headers.get('x-forwarded-for'), '203.0.113.7', 'the visitor’s address is forwarded');
    const added = await client.add(picture, token, { message: 'reply', parent_id: 4, attachments: [] });
    assert.equal(added.status, 201);
    assert.equal(added.body.comment.parent_id, 4);
    assert.deepEqual(JSON.parse(calls[3].body), { message: 'reply', parent_id: 4, attachments: [] });
    const uploaded = await client.upload(picture, token, Buffer.from('look'), 'look.png', 'image/png');
    assert.equal(uploaded.status, 201);
    const removed = await client.remove('4', token);
    assert.equal(removed.status, 200);
    assert.equal(removed.body.undo.restore, '/api/v1/comments/4/restore', 'the delete answer still carries how to undo it');
    // Undo the person's own delete (plan §U.2): a POST to the comment's restore, with their token.
    const restored = await client.restore('4', token, 'not-an-ip');
    assert.equal(restored.status, 200);
    assert.ok(calls.some((c) => c.method === 'POST' && c.url === 'https://openvibe.community/api/v1/comments/4/restore'), 'restore goes to Community');
    assert.ok(!calls[calls.length - 1].headers.get('x-forwarded-for'), 'a value that is not an address is never forwarded (and costs no call)');
    await client.read(picture, token, { sort: 'top' });
    assert.ok(calls.some((c) => c.url.includes('sort=top')));
    assert.ok(calls.every((c) => c.headers.get('authorization') === `Bearer ${token}`), 'the person’s own token on every call');

    // The 503 mapping: unreachable is "comments are unavailable"; a refusal keeps its status and words.
    const down = createCommentsClient({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    assert.deepEqual(await down.read(picture, token), { status: 503, body: { error: 'Comments are unavailable right now' } });
    const refused = createCommentsClient({ fetchImpl: async () => new Response(JSON.stringify({ detail: 'Thread is locked' }), { status: 403, headers: { 'content-type': 'application/json' } }) });
    const no = await refused.add(picture, token, { message: 'hi' });
    assert.equal(no.status, 403);
    assert.equal(no.body.detail, 'Thread is locked');
    // D19 review: the person's token never rides a redirect, as the hand-written client enforced.
    assert.ok(seen.length && seen.every((s) => s.init.redirect === 'error'), 'every Community call refuses redirects');
    process.stdout.write('Pics comments client read, reply, and upload pass\n');
})().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exitCode = 1; });
