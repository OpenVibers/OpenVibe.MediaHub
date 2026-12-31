'use strict';
// Ordinary metadata only: invented row/header fixtures, no app, database, media, credentials or outbound calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { documentFor } = require('../server/video/search-index');

const a = 'usr_00000000000000000000000001';
const b = 'usr_00000000000000000000000002';
const row = { id: 'vup_fixture', owner: 'user:' + a, title: 'Sample', description: 'Sample video' };
const options = { videoUrl: 'https://example.invalid' };
const before = documentFor(row, options);
// First assertion runs on the unchanged branch: a withheld answer must travel with the Search metadata.
const denied = documentFor(row, { ...options, train: false });
assert.equal(denied.facets.noai, true, 'Search carries noai for a withheld training answer');
assert.deepEqual(denied.indexability, before.indexability, 'noai does not change search access or indexing');
const { validate } = require('openvibe-contracts');
const validation = validate('search.index-document@1', { ...denied, owner: 'media-hub', type: 'video', id: row.id, revision: 1 });
assert.ok(validation.valid, JSON.stringify(validation.errors));

assert.deepEqual(documentFor(row, { ...options, train: true }), before, 'known yes: no additional facet');
assert.deepEqual(documentFor(row, { ...options, train: undefined }), before, 'switch off: old document exactly');

const { createAiTrainingSignals } = require('../server/ai-training');
const { peopleFor, keptFor, setTrainingHeader } = require('../server/video/training-metadata');
const resOf = initial => {
    let value = initial;
    return { getHeader: () => value, setHeader: (_name, next) => { value = next; }, value: () => value };
};
const tags = res => [].concat(res.value() || []).join(', ').split(',').map(s => s.trim());
for (const initial of [undefined, 'noindex', 'googlebot: noindex', 'noindex, noai, noimageai']) {
    const res = resOf(initial);
    setTrainingHeader(res, false);
    assert.ok(tags(res).includes('noai') && tags(res).includes('noimageai'));
    if (initial) assert.ok([].concat(res.value()).includes(initial), 'existing directive is intact');
    const once = res.value(); setTrainingHeader(res, false); assert.deepEqual(res.value(), once, 'idempotent');
}
for (const answer of [true, undefined]) {
    const res = resOf('noindex'); setTrainingHeader(res, answer);
    assert.equal(res.value(), 'noindex', 'no change to existing metadata');
}

// The existing text response helper keeps its original body, type, cache and noindex alongside the new header.
const { sendText } = require('../server/video/downloads');
for (const priv of [false, true]) {
    for (const answer of [false, true, undefined]) {
        const h = {};
        const response = {
            set(o) { Object.assign(h, o); return this; },
            getHeader(name) { return h[name]; },
            setHeader(name, v) { h[name] = v; },
            send(body) { return body; }
        };
        assert.equal(sendText(response, priv, 'sample.txt', 'txt', 'Sample', answer), 'Sample');
        assert.equal(h['Cache-Control'], priv ? 'private, no-store' : 'public, no-cache');
        assert.equal(h['Content-Type'], 'text/plain; charset=utf-8');
        assert.ok([].concat(h['X-Robots-Tag']).includes('noindex'));
        assert.equal([].concat(h['X-Robots-Tag']).join(', ').includes('noai'), answer === false);
    }
}
assert.deepEqual(peopleFor('upload', row), [a]);
assert.deepEqual(peopleFor('vod', { creator_subject_id: a }), [a]);
assert.deepEqual(peopleFor('clip', { creator_subject_id: a, channel_subject_id: b, vod_id: 123 }, { creator_subject_id: b }), [a, b]);
assert.deepEqual(peopleFor('clip', { creator_subject_id: a, vod_id: 123 }, {}), [a, null], 'unknown streamer is not an affirmative answer');
assert.deepEqual(peopleFor('vod', {}), [null], 'unknown creator is not affirmative');

(async () => {
    // The existing reader is represented by an in-memory answer only. Reading a kept value must never call it.
    let reads = 0;
    const answers = new Map([[a, true], [b, false]]);
    const reader = { allowed(s) { reads++; return answers.get(s); }, known(s) { return { useForTraining: answers.get(s) }; } };
    const signals = createAiTrainingSignals({ enabled: true, reader });
    assert.equal(keptFor(signals, [a]), false, 'unknown: conservative signal');
    assert.equal(reads, 0, 'metadata does not start a read');
    signals.trainNow([a, b]); await signals.idle(); // existing page warmer, fake answers only
    assert.equal(reads, 2);
    assert.equal(keptFor(signals, [a]), true);
    assert.equal(keptFor(signals, [a, b]), false, 'both named people count');
    assert.equal(keptFor(signals, [a, null]), false, 'unknown person counts');
    answers.set(a, false);
    assert.equal(keptFor(signals, [a]), false, 'the newer kept refusal wins');
    assert.equal(reads, 2, 'no metadata read made a worker or request');
    assert.equal(keptFor(createAiTrainingSignals({ enabled: false, reader }), [a]), undefined);
    assert.equal(keptFor(null, [a]), undefined);
    assert.equal(keptFor({ enabled: true, trainKept() { throw Error('unavailable'); } }, [a]), false);
    assert.equal(reads, 2);

    // Source wiring: every public-file response family uses the kept signal, without running its access gate.
    const read = f => fs.readFileSync(path.join(__dirname, '..', 'server', f), 'utf8');
    const pages = read('video/pages.js'), uploads = read('video/upload-routes.js'), downloads = read('video/downloads.js');
    assert.match(pages, /const sendVtt = [^\n]+train[^\n]+/);
    assert.match(pages, /setTrainingHeader\(res, train\)/);
    assert.equal((pages.match(/sendVtt\(res, [^\n]+keptFor\(ctx\.aiTraining/g) || []).length, 6, 'six recording/clip track send paths');
    assert.equal((uploads.match(/sendVtt\(res, [^\n]+keptFor\(ctx\.aiTraining/g) || []).length, 3, 'three upload track send paths');
    assert.match(downloads, /function sendText\(res, own, file, ext, body, train\)/);
    assert.match(downloads, /setTrainingHeader\(res, train\)/);
    assert.equal((downloads.match(/(?:return setTrainingHeader|return sendText)\(res, [^\n]*trainOf\(/g) || []).length, 8, 'eight recording/clip download send paths');
    assert.equal((uploads.match(/(?:return sendText|setTrainingHeader)\(res, [^\n]*keptFor\(ctx\.aiTraining/g) || []).length, 5, 'five upload download send paths');
    assert.match(read('app.js'), /createVideoSearchIndex\(\{[^\n]+aiTraining/);

    assert.match(read('video/search-index.js'), /documentFor\(row, \{ videoUrl, ai, train:/);
    console.log('video-file-noai-metadata: ok (pure headers, metadata, cached answers and source wiring)');
})().catch(e => { console.error(e); process.exitCode = 1; });
