'use strict';
/**
 * Caption translations (M32): ai-edit.translationsFor chunks the transcript at the
 * ai.translate workflow's 120-texts-per-call limit, caches per (upload, language) in
 * video_upload_captions, and serves the cache on the second ask without spending another
 * run. The workflow itself is faked at the fetch boundary; captionLangs lists the cache.
 */
const assert = require('assert');
const { createAiEdit } = require('../server/video/ai-edit');

(async () => {
    const cache = new Map();
    const db = {
        maybe: async (sql, [id, lang]) => cache.get(`${id}|${lang}`) || null,
        query: async (sql, [id, lang, segments]) => { cache.set(`${id}|${lang}`, { segments }); },
        many: async (sql, [id]) => [...cache.keys()].filter((k) => k.startsWith(`${id}|`)).map((k) => ({ lang: k.split('|')[1] })),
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

    const row = { id: 'vup_1' };
    const segments = Array.from({ length: 250 }, (_, i) => ({ start: i * 2, end: i * 2 + 1, text: `line ${i}` }));
    const ai = { segments, language: 'en' };

    const out = await aiEdit.translationsFor(row, ai, 'es');
    assert.strictEqual(out.length, 250, 'every segment translated');
    assert.strictEqual(out[0].translation, 'ES:line 0');
    assert.strictEqual(out[249].translation, 'ES:line 249');
    assert.deepStrictEqual([out[3].start, out[3].end], [6, 7], 'timings preserved');
    assert.strictEqual(runCalls.length, 3, `chunked at 120 per run (${runCalls.length} runs)`);
    assert.deepStrictEqual(runCalls.map((c) => c.input.texts.length), [120, 120, 10], 'chunk sizes');
    assert.ok(runCalls.every((c) => c.workflow === 'ai.translate'), 'all runs are the translate workflow');
    assert.ok(runCalls.every((c) => c.input.object_id === 'video-upload:vup_1' && c.input.lang === 'es' && c.input.source_lang === 'en'), 'inputs carry key, target and source languages');

    const again = await aiEdit.translationsFor(row, ai, 'es');
    assert.strictEqual(runCalls.length, 3, 'the second ask is served from the cache, no new run');
    assert.strictEqual(again[10].translation, 'ES:line 10');
    assert.deepStrictEqual(await aiEdit.captionLangs('vup_1'), ['es'], 'the cached language lists');

    // Disabled AI (no secret): no runs, no translation — callers answer 404 in that language.
    const off = createAiEdit({ s, media: {}, config: { ...config, oauth: {} }, fetchImpl, log: { warn() {}, log() {} } });
    assert.strictEqual(await off.translationsFor(row, ai, 'fr'), null, 'disabled AI translates nothing');
    assert.strictEqual(runCalls.length, 3, 'no run spent while disabled');

    console.log('video-captions-translate: 120-text chunking, cache read-through, langs list, disabled null');
})().catch((e) => { console.error(e); process.exit(1); });
