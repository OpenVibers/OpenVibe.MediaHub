'use strict';

// The service-token comments client over openvibe-sdk/community (12-17, plan 10r step 2): MediaHub's
// service token, acting for the person (X-OV-Subject) or as staff, the visitor's address forwarded,
// and CommentError mapping unchanged (unreachable/token failure is 503 "comments are unavailable").

const assert = require('node:assert/strict');
const { createCommentsClient, CommentError } = require('../server/video/comments-client');

(async () => {
    const calls = [];
    const id = 'vup_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const row = { id, title: 'Unlisted test' };
    const subject = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const ref = { service: 'media-hub', type: 'video', id, label: row.title };
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const seen = [];
    const fetchImpl = async (url, init = {}) => { seen.push({ url: String(url), init });
        const u = String(url);
        const headers = new Headers(init.headers);
        calls.push({ url: u, method: init.method || 'GET', headers, body: init.body });
        if (u === 'http://network/oauth/token') return json({ access_token: 'tok123', expires_in: 300 });
        assert.equal(headers.get('authorization'), 'Bearer tok123');
        if (u.endsWith('/threads/resolve')) {
            assert.deepEqual(JSON.parse(init.body).ref, ref);
            return json({ thread: { access_id: 'cth_1234567890123456789012' } });
        }
        if (u.endsWith('/attachments')) {
            assert.deepEqual(JSON.parse(init.body.get('ref')), ref);
            return json({ attachment: { id: 'med_01JAB2C3D4E5F6G7H8J9K0MNP6' } }, 201);
        }
        if (u.endsWith('/123/restore')) return json({ comment: { id: 123 } });
        if (u.endsWith('/123')) return json({ comment: { author: { subject } }, thread: { ref } });
        if (u.includes('/threads/cth_') && (init.method || 'GET') === 'GET') return json({ thread: { ref }, comments: [], next_cursor: null, viewer: { can_comment: true } });
        if (init.method === 'DELETE') return json({ ok: true });
        if (init.method === 'POST') return json({ comment: { id: 123 } }, 201);
        throw new Error(u);
    };
    const client = createCommentsClient({ config: { networkInternalUrl: 'http://network', oauth: { clientId: 'media-hub', clientSecret: 'test' } }, fetchImpl });
    const answer = await client.read(row, { subject, sort: 'top', ip: '198.51.100.4' });
    assert.deepEqual(answer.comments, []);
    assert.ok(calls.some((c) => c.url.includes('sort=top')));
    assert.ok(calls.some((c) => c.headers.get('x-forwarded-for') === '198.51.100.4'), 'the visitor’s address is forwarded');
    await client.upload(row, subject, new File(['image'], 'look.png', { type: 'image/png' }));
    await client.add(row, subject, { message: 'hello' });
    await client.remove(row, subject, true, '123');
    assert.ok(calls.some((c) => c.headers.get('x-ov-subject') === subject));
    assert.ok(calls.some((c) => c.headers.get('x-ov-staff') === '1'));
    // Undo the person's own delete (plan §U.2): POST …/restore, acting for them.
    const back = await client.restore(subject, '123');
    assert.equal(back.comment.id, 123);
    assert.ok(calls.some((c) => c.url.endsWith('/api/v1/comments/123/restore') && c.method === 'POST' && c.headers.get('x-ov-subject') === subject), 'restore as the person');

    // The CommentError mapping: unreachable is 503 "unavailable"; a refusal keeps its status and words.
    const down = createCommentsClient({ config: { networkInternalUrl: 'http://network', oauth: { clientId: 'media-hub', clientSecret: 'test' } },
        fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    await assert.rejects(() => down.read(row, {}), (e) => e instanceof CommentError && e.status === 503 && e.message === 'Comments are unavailable right now');
    // D19 review: the service token never rides a redirect, as the hand-written client enforced.
    assert.ok(seen.some((s) => s.url.includes('/api/v1/comments')) && seen.filter((s) => s.url.includes('/api/v1/comments')).every((s) => s.init.redirect === 'error'), 'every Community call refuses redirects');
    console.log('Video Community proxy read, upload, post and scoped removal pass');
})().catch((err) => { console.error(err); process.exitCode = 1; });
