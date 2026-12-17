'use strict';
/**
 * Caption translations (M32, Review 6): ai-edit.translationsFor chunks the transcript at the
 * ai.translate workflow's 120-texts-per-call limit and caches per (upload, language) VERSIONED
 * by transcript revision. A cold translation runs only for an authorized ask (queueCold);
 * anonymous reads serve the warm cache or nothing. The workflow is faked at the fetch boundary.
 */
const assert = require('assert');
const { createAiEdit } = require('../server/video/ai-edit');

(async () => {
    const cache = new Map();   // `${id}|${lang}` -> { segments, rev }
    const db = {
        maybe: async (sql, [id, lang, rev]) => { const h = cache.get(`${id}|${lang}`); return h && (rev === undefined || h.rev === rev) ? h : null; },
        query: async (sql, [id, lang, rev, segments]) => { cache.set(`${id}|${lang}`, { segments, rev }); },
        many: async (sql, [id, rev]) => [...cache.entries()]
            .filter(([k, v]) => k.startsWith(`${id}|`) && (rev === undefined || v.rev === rev))
            .map(([k]) => ({ lang: k.split('|')[1] })),
    };
    const runCalls = [];
    const fetchImpl = async (url, opts = {}) => {
        const json = (obj) => ({ ok: true, status: 200, json: async () => obj });
        if (String(url).includes('/oauth/token')) return json({ access_token: 'tok', token_type: 'Bearer', expires_in: 3600 });
        const body = JSON.parse(opts.body || '{}');
        runCalls.push(body);
        return json({ run: { id: `run-${runCalls.length}`, output: { translations: body.input.texts.map((t) => `ES:${t}`) } } });
    };
    const s = { db, iso: () => '2026-12-17T00:00:00.000Z', now: () => Date.now() };
    const config = { ai: { internalUrl: 'http://ai.test', videoAnalysis: true }, oauth: { clientSecret: 'sec', clientId: 'media-hub' }, networkInternalUrl: 'http://net.test' };
    const aiEdit = createAiEdit({ s, media: {}, config, fetchImpl, log: { warn() {}, log() {} } });

    // Canonical capped tags + revision units.
    assert.strictEqual(aiEdit.canonicalLang('ES'), 'es', 'canonicalizes case');
    assert.strictEqual(aiEdit.canonicalLang('pt-BR'), 'pt-BR');
    assert.strictEqual(aiEdit.canonicalLang('../../etc'), null, 'junk is not a language');
    assert.strictEqual(aiEdit.canonicalLang('en US'), null, 'spaces never canonicalize');
    assert.strictEqual(aiEdit.canonicalLang(''), null);

    const row = { id: 'vup_1' };
    const segments = Array.from({ length: 250 }, (_, i) => ({ start: i * 2, end: i * 2 + 1, text: `line ${i}` }));
    const ai = { segments, language: 'en' };
    const rev = aiEdit.transcriptRev(ai);
    assert.match(rev, /^[0-9a-f]{16}$/, 'revision is a short hash');

    // Cold + anonymous: nothing serves, no AI run is spent.
    assert.strictEqual(await aiEdit.translationsFor(row, ai, 'es', { queueCold: false }), null, 'anonymous cold ask queues nothing');
    assert.strictEqual(runCalls.length, 0, 'no run spent for an anonymous read');

    // Cold + authorized: chunked at 120, keys versioned by revision.
    const out = await aiEdit.translationsFor(row, ai, 'es', { queueCold: true });
    assert.strictEqual(out.length, 250, 'every segment translated');
    assert.strictEqual(out[0].translation, 'ES:line 0');
    assert.strictEqual(out[249].translation, 'ES:line 249');
    assert.deepStrictEqual([out[3].start, out[3].end], [6, 7], 'timings preserved');
    assert.strictEqual(runCalls.length, 3, `chunked at 120 per run (${runCalls.length} runs)`);
    assert.deepStrictEqual(runCalls.map((c) => c.input.texts.length), [120, 120, 10], 'chunk sizes');
    assert.ok(runCalls.every((c) => c.workflow === 'ai.translate'), 'all runs are the translate workflow');
    assert.ok(runCalls.every((c) => c.input.object_id === 'video-upload:vup_1' && c.input.lang === 'es' && c.input.source_lang === 'en'), 'inputs carry key, target and source languages');
    assert.ok(runCalls.every((c) => c.idempotency_key === `media-hub.captions.translate:vup_1:es:${rev}:${runCalls.indexOf(c)}`), 'idempotency keys carry the transcript revision');

    // Warm + anonymous: served from cache, no new run; canonical form hits the same entry.
    const warm = await aiEdit.translationsFor(row, ai, 'es', { queueCold: false });
    assert.strictEqual(runCalls.length, 3, 'the warm ask spends no run');
    assert.strictEqual(warm[10].translation, 'ES:line 10');
    assert.strictEqual((await aiEdit.translationsFor(row, ai, 'ES', { queueCold: false }))[10].translation, 'ES:line 10', 'a non-canonical ask reads the canonical cache entry');
    assert.deepStrictEqual(await aiEdit.captionLangs('vup_1', ai), ['es'], 'the cached language lists at its revision');

    // Junk language: never a cache key, never AI work.
    assert.strictEqual(await aiEdit.translationsFor(row, ai, '../../etc', { queueCold: true }), null, 'junk language translates nothing');
    assert.strictEqual(runCalls.length, 3, 'no run spent on junk');

    // Reanalysis (new timings/text): the stale entry misses anonymously and re-keys when authorized.
    const ai2 = { segments: segments.map((x, i) => (i === 0 ? { ...x, text: 'line zero, revised' } : x)), language: 'en' };
    assert.notStrictEqual(aiEdit.transcriptRev(ai2), rev, 'a changed transcript changes the revision');
    assert.strictEqual(await aiEdit.translationsFor(row, ai2, 'es', { queueCold: false }), null, 'a stale-revision entry is not served');
    assert.deepStrictEqual(await aiEdit.captionLangs('vup_1', ai2), [], 'a stale-revision entry is not advertised');
    const fresh = await aiEdit.translationsFor(row, ai2, 'es', { queueCold: true });
    assert.strictEqual(runCalls.length, 6, 'the revised transcript retranslates');
    assert.strictEqual(fresh[0].translation, 'ES:line zero, revised');
    assert.ok(runCalls.slice(3).every((c) => c.idempotency_key.includes(`:${aiEdit.transcriptRev(ai2)}:`)), 'the new runs key by the new revision');
    assert.deepStrictEqual(await aiEdit.captionLangs('vup_1', ai2), ['es'], 'the revised entry lists');

    // Disabled AI (no secret): no runs, no translation — callers answer 404 in that language.
    const off = createAiEdit({ s, media: {}, config: { ...config, oauth: {} }, fetchImpl, log: { warn() {}, log() {} } });
    assert.strictEqual(await off.translationsFor(row, ai, 'fr', { queueCold: true }), null, 'disabled AI translates nothing');
    assert.strictEqual(runCalls.length, 6, 'no run spent while disabled');

    console.log('video-captions-translate: canonical tags, revision-versioned cache + keys, anonymous cold queues nothing, warm served, 120-chunking, disabled null');
})().catch((e) => { console.error(e); process.exit(1); });
