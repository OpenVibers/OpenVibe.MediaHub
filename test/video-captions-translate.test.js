'use strict';
/**
 * Caption translations (M32, Reviews 6-7): a web GET never spends AI budget synchronously.
 * translationsFor serves only done+current-revision cache rows; a signed-in may-see ask
 * enqueues a pending row, and the ai-edit sweep's drainTranslations translates it boundedly
 * (chunked at the ai.translate workflow's 120-texts-per-call limit, keys versioned by
 * transcript revision). The workflow is faked at the fetch boundary; the DB is a Map fake
 * honouring the pending/done states. Run: node test/video-captions-translate.test.js
 */
const assert = require('assert');
const { createAiEdit } = require('../server/video/ai-edit');

(async () => {
    const cache = new Map();   // `${id}|${lang}` -> { segments, rev, state }
    const ais = new Map();     // upload id -> ai row (the drain's JOIN stand-in)
    const uploadStates = new Map();   // upload id -> { status, state, ai } drain-recheck knobs
    let failInsert = false;   // knob: the queue write itself fails (01:44)
    let flipArm = null;       // knob: land a newer revision between read and write (01:52)
    const db = {
        maybe: async (sql, [id, lang, rev]) => {
            if (/FROM video_uploads/.test(sql)) {
                const up = uploadStates.get(id) || {};
                return { status: up.status || 'ready', state: up.state || 'active' };
            }
            if (/FROM video_upload_ai/.test(sql)) {
                if (flipArm && !flipArm.done) {
                    // Interleaving (01:52): this read returns the A snapshot, then B lands
                    // (newer AI row + its own pending job) before the caller's write.
                    flipArm.done = true;
                    const snap = { segments: flipArm.snapshot.segments, language: flipArm.snapshot.language, updated_at: flipArm.snapshot.updated_at, status: 'done' };
                    ais.set(flipArm.id, flipArm.current);
                    cache.set(`${flipArm.id}|${flipArm.lang}`, { segments: '[]', rev: flipArm.currentRev, state: 'pending' });
                    return snap;
                }
                const aiRow = ais.get(id);
                return aiRow ? { segments: aiRow.segments, language: aiRow.language, updated_at: aiRow.updated_at, status: (uploadStates.get(id) || {}).ai || 'done' } : null;
            }
            if (/SELECT segments, state, rev/.test(sql)) return cache.get(`${id}|${lang}`) || null;
            if (/SELECT rev, state FROM video_upload_captions/.test(sql)) return cache.get(`${id}|${lang}`) || null;
            const h = cache.get(`${id}|${lang}`);
            return h && h.state === 'done' && (rev === undefined || h.rev === rev) ? h : null;
        },
        // Locked tx (02:08): the handle reads the CURRENT AI row under the lock, so the
        // flip interleaving lands before the recheck and the stale ask aborts.
        tx: async (fn) => { if (txThrows > 0) { txThrows--; throw new Error('transient read failure'); } return fn(db); },
        query: async (sql, params) => {
            if (/^INSERT INTO video_upload_captions/.test(sql)) {
                if (failInsert) throw new Error('forced insert failure');
                const [id, lang, rev] = params;
                const cur = cache.get(`${id}|${lang}`);
                if (!cur || cur.rev !== rev) cache.set(`${id}|${lang}`, { segments: '[]', rev, state: 'pending' });
                return;
            }
            if (/^UPDATE video_upload_captions/.test(sql)) {
                const [id, lang, rev, segments] = params;
                const cur = cache.get(`${id}|${lang}`);
                if (cur && cur.state === 'pending' && cur.rev === rev) cache.set(`${id}|${lang}`, { ...cur, segments, state: 'done' });
                return;
            }
            if (/^DELETE FROM video_upload_captions/.test(sql)) {
                const [id, lang, rev] = params;
                const cur = cache.get(`${id}|${lang}`);
                if (cur && cur.state === 'pending' && cur.rev === rev) cache.delete(`${id}|${lang}`);
            }
        },
        many: async (sql, params = []) => {
            if (/JOIN video_upload_ai/.test(sql)) {
                const doneOnly = /a\.status = 'done'/.test(sql);
                return [...cache.entries()]
                    .filter(([, v]) => v.state === 'pending')
                    .map(([k, v]) => {
                        const id = k.split('|')[0];
                        const ai = ais.get(id) || { segments: [], language: 'en' };
                        const up = uploadStates.get(id) || {};
                        return { upload_id: id, lang: k.split('|')[1], rev: v.rev, ai_segments: JSON.stringify(ai.segments), language: ai.language,
                            upload_status: up.status || 'ready', upload_state: up.state || 'active', ai_status: up.ai || 'done' };
                    }).filter((r) => !doneOnly || r.ai_status === 'done');
            }
            const [id, rev] = params;
            return [...cache.entries()]
                .filter(([k, v]) => k.startsWith(`${id}|`) && v.state === 'done' && (rev === undefined || v.rev === rev))
                .map(([k]) => ({ lang: k.split('|')[1] }));
        },
    };
    const runCalls = [];
    let onRun = null;   // knob: act while a translate run is in flight (05:46 mid-drain recheck)
    let onToken = null;   // knob: act while the service credential is fetched (07:07)
    let txThrows = 0;   // knob: fail the next snapshot read transiently (07:07)
    const failLangs = new Set();   // languages whose translate runs always fail (bounded-retry knob)
    const fetchImpl = async (url, opts = {}) => {
        const json = (obj) => ({ ok: true, status: 200, json: async () => obj });
        if (String(url).includes('/oauth/token')) { if (onToken) onToken(); return json({ access_token: 'tok', token_type: 'Bearer', expires_in: 3600 }); }
        const body = JSON.parse(opts.body || '{}');
        runCalls.push(body);
        if (onRun) onRun(body);
        if (failLangs.has(body.input.lang)) return { ok: false, status: 500, json: async () => ({ error: 'forced failure' }) };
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
    ais.set('vup_1', ai);
    const rev = aiEdit.transcriptRev(ai);
    assert.match(rev, /^[0-9a-f]{16}$/, 'revision is a short hash');
    assert.notStrictEqual(aiEdit.transcriptRev({ segments, language: 'de' }), rev, 'a language-only correction changes the revision (02:18)');
    assert.strictEqual(aiEdit.transcriptRev({ segments, language: 'en-US' }), rev, 'equivalent English tags hash as the same source language (02:29)');
    assert.strictEqual(aiEdit.transcriptRev({ segments, language: 'EN' }), rev, 'case variants hash as the same source language');

    // Cold + anonymous: nothing serves, nothing queues, no AI run.
    assert.strictEqual(await aiEdit.translationsFor(row, ai, 'es', { mayQueue: false }), null, 'anonymous cold ask queues nothing');
    assert.strictEqual(cache.size, 0, 'no row written for an anonymous ask');
    assert.strictEqual(runCalls.length, 0, 'no run spent');

    // Cold + authorized: enqueues pending, still spends nothing synchronously.
    assert.deepStrictEqual(await aiEdit.translationsFor(row, ai, 'es', { mayQueue: true }), [], 'the enqueueing ask queues the job ([] = queued) but serves nothing yet');
    assert.strictEqual(runCalls.length, 0, 'a GET never spends AI budget synchronously');
    assert.strictEqual(cache.get('vup_1|es').state, 'pending', 'a pending row is queued');
    assert.deepStrictEqual(await aiEdit.captionLangs('vup_1', ai), [], 'pending is not advertised');
    assert.strictEqual(await aiEdit.translationsFor(row, ai, 'es', { mayQueue: false }), null, 'pending does not serve anonymously');

    // The sweep drains it: chunked at 120, keys versioned by revision.
    assert.strictEqual(await aiEdit.drainTranslations(), 1, 'the drain lands one translation');
    assert.strictEqual(runCalls.length, 3, `chunked at 120 per run (${runCalls.length} runs)`);
    assert.deepStrictEqual(runCalls.map((c) => c.input.texts.length), [120, 120, 10], 'chunk sizes');
    assert.ok(runCalls.every((c) => c.workflow === 'ai.translate'), 'all runs are the translate workflow');
    assert.ok(runCalls.every((c) => c.input.object_id === 'video-upload:vup_1' && c.input.lang === 'es' && c.input.source_lang === 'en'), 'inputs carry key, target and source languages');
    assert.ok(runCalls.every((c, i) => c.idempotency_key === `media-hub.captions.translate:vup_1:es:${rev}:${i}`), 'idempotency keys carry the transcript revision');

    // Warm + anonymous: served, no new run; canonical form hits the same entry.
    const warm = await aiEdit.translationsFor(row, ai, 'es', { mayQueue: false });
    assert.strictEqual(runCalls.length, 3, 'the warm ask spends no run');
    assert.strictEqual(warm.length, 250);
    assert.strictEqual(warm[10].translation, 'ES:line 10');
    assert.deepStrictEqual([warm[3].start, warm[3].end], [6, 7], 'timings preserved');
    assert.strictEqual((await aiEdit.translationsFor(row, ai, 'ES', { mayQueue: false }))[10].translation, 'ES:line 10', 'a non-canonical ask reads the canonical cache entry');
    assert.deepStrictEqual(await aiEdit.captionLangs('vup_1', ai), ['es'], 'the done language lists at its revision');

    // Junk language: never a cache key, never queued, never AI work.
    assert.strictEqual(await aiEdit.translationsFor(row, ai, '../../etc', { mayQueue: true }), null, 'junk language queues nothing');
    assert.strictEqual(cache.size, 1, 'no junk row written');
    assert.strictEqual(runCalls.length, 3, 'no run spent on junk');

    // Reanalysis: the stale done row misses, re-enqueues at the new revision, drains fresh.
    const ai2 = { segments: segments.map((x, i) => (i === 0 ? { ...x, text: 'line zero, revised' } : x)), language: 'en' };
    ais.set('vup_1', ai2);
    assert.notStrictEqual(aiEdit.transcriptRev(ai2), rev, 'a changed transcript changes the revision');
    assert.strictEqual(await aiEdit.translationsFor(row, ai2, 'es', { mayQueue: false }), null, 'a stale-revision entry is not served');
    assert.deepStrictEqual(await aiEdit.captionLangs('vup_1', ai2), [], 'a stale-revision entry is not advertised');
    assert.deepStrictEqual(await aiEdit.translationsFor(row, ai2, 'es', { mayQueue: true }), [], 'the revised ask re-enqueues ([] = queued)');
    assert.strictEqual(cache.get('vup_1|es').state, 'pending', 'the stale done row became pending at the new revision');
    assert.strictEqual(await aiEdit.drainTranslations(), 1, 'the drain lands the revised translation');
    assert.strictEqual(runCalls.length, 6, 'the revised transcript retranslates in the drain');
    assert.strictEqual((await aiEdit.translationsFor(row, ai2, 'es', { mayQueue: false }))[0].translation, 'ES:line zero, revised');
    assert.ok(runCalls.slice(3).every((c) => c.idempotency_key.includes(`:${aiEdit.transcriptRev(ai2)}:`)), 'the new runs key by the new revision');

    // Drain recheck (Review 8): a removed upload's pending row drops WITHOUT spending.
    uploadStates.set('vup_1', { state: 'removed' });
    assert.deepStrictEqual(await aiEdit.translationsFor(row, ai2, 'fr', { mayQueue: true }), [], 'the removed upload still enqueues at read time ([] = queued)');
    const runsBeforeDrop = runCalls.length;
    assert.strictEqual(await aiEdit.drainTranslations(), 0, 'nothing lands for a removed upload');
    assert.strictEqual(runCalls.length, runsBeforeDrop, 'no AI spend on the removed upload');
    assert.strictEqual(cache.has('vup_1|fr'), false, 'the pending row was dropped, revision-conditionally');
    uploadStates.delete('vup_1');

    // Disabled AI (no secret): warm cache still serves; a cold ask queues nothing.
    const off = createAiEdit({ s, media: {}, config: { ...config, oauth: {} }, fetchImpl, log: { warn() {}, log() {} } });
    assert.strictEqual((await off.translationsFor(row, ai2, 'es', { mayQueue: false }))[0].translation, 'ES:line zero, revised', 'disabled AI still serves the warm cache');
    assert.strictEqual(await off.translationsFor(row, ai2, 'fr', { mayQueue: true }), null, 'disabled AI queues nothing');
    assert.strictEqual(cache.has('vup_1|fr'), false, 'no pending row while disabled');
    assert.strictEqual(await off.drainTranslations(), 0, 'disabled AI drains nothing');
    assert.strictEqual(runCalls.length, 6, 'no run spent while disabled');

    // Bounded retries (20:53): two always-failing pending rows cannot starve the queue forever.
    failLangs.add('xx');
    failLangs.add('yy');
    const rev2 = aiEdit.transcriptRev(ai2);
    cache.set('vup_1|xx', { segments: '[]', rev: rev2, state: 'pending' });
    cache.set('vup_1|yy', { segments: '[]', rev: rev2, state: 'pending' });
    assert.deepStrictEqual(await aiEdit.translationsFor(row, ai2, 'fr', { mayQueue: true }), [], 'a good language queues behind the bad rows ([] = queued)');
    for (let tick = 0; tick < 6; tick++) await aiEdit.drainTranslations();
    assert.ok(!cache.has('vup_1|xx') && !cache.has('vup_1|yy'), 'bad translations drop after bounded retries');
    assert.strictEqual(cache.get('vup_1|fr').state, 'done', 'a good translation behind the bad ones still lands');

    // Prerequisites never occupy the bounded selection (21:53): pending rows whose AI row is
    // not done yet are selected around, land once their AI row finishes, and the good row
    // behind them lands first.
    ais.set('vup_2', ai2);
    uploadStates.set('vup_2', { ai: 'running' });
    cache.set('vup_2|aa', { segments: '[]', rev: rev2, state: 'pending' });
    cache.set('vup_2|bb', { segments: '[]', rev: rev2, state: 'pending' });
    assert.deepStrictEqual(await aiEdit.translationsFor(row, ai2, 'cc', { mayQueue: true }), [], 'a ready row queues behind the not-ready ones ([] = queued)');
    assert.strictEqual(await aiEdit.drainTranslations(), 1, 'the drain lands the ready row, around the not-ready prerequisites');
    assert.strictEqual(cache.get('vup_1|cc').state, 'done', 'the good row behind the blockers landed');
    assert.strictEqual(cache.get('vup_2|aa').state, 'pending', 'not-ready rows wait, unspent');
    uploadStates.delete('vup_2');
    assert.strictEqual(await aiEdit.drainTranslations(), 2, 'once their AI row is done, the waiting rows land');
    assert.strictEqual(cache.get('vup_2|aa').state, 'done');
    assert.strictEqual(cache.get('vup_2|bb').state, 'done');

    // Authoritative revision at write time (01:44): a slow ask carrying the OLD ai snapshot
    // queues at the CURRENT revision and cannot overwrite the newer pending job; a failed
    // write is rejected (never reported queued); a missing AI row queues nothing.
    ais.set('vup_3', ai2);
    cache.set('vup_3|es', { segments: '[]', rev: rev2, state: 'pending' });
    assert.deepStrictEqual(await aiEdit.translationsFor({ id: 'vup_3' }, ai, 'es', { mayQueue: true }), [], 'the stale-snapshot ask queues at the current revision');
    assert.strictEqual(cache.get('vup_3|es').rev, rev2, 'the newer pending job is untouched by the slow old-revision ask');
    assert.strictEqual(cache.get('vup_3|es').state, 'pending', 'and still pending');
    failInsert = true;
    const failedAsk = await aiEdit.translationsFor({ id: 'vup_3' }, ai2, 'de', { mayQueue: true });
    failInsert = false;
    assert.strictEqual(failedAsk, null, 'a failed queue write is rejected, never reported queued');
    assert.ok(!cache.has('vup_3|de'), 'no row was left behind by the failed write');
    assert.strictEqual(await aiEdit.translationsFor({ id: 'vup_missing' }, ai, 'es', { mayQueue: true }), null, 'no stored AI row, no job');
    assert.ok(!cache.has('vup_missing|es'), 'nothing queued for a missing upload');

    // The interleaving itself (01:52): A reads revision A, B becomes current and queues,
    // then A's conditional write lands -- it must write NOTHING (stamp no longer current),
    // report rejected, and leave B's pending job exactly as B left it.
    ais.set('vup_4', { ...ai, updated_at: 't1' });
    flipArm = { id: 'vup_4', lang: 'es', done: false, snapshot: { ...ai, updated_at: 't1' }, current: { ...ai2, updated_at: 't2' }, currentRev: rev2 };
    const racedAsk = await aiEdit.translationsFor({ id: 'vup_4' }, ai, 'es', { mayQueue: true });
    flipArm = null;
    assert.strictEqual(racedAsk, null, 'the losing interleaved ask reports rejected, not queued');
    assert.strictEqual(cache.get('vup_4|es').rev, rev2, 'the newer pending job was not overwritten by the losing ask');
    assert.strictEqual(cache.get('vup_4|es').state, 'pending', 'the newer job is still pending for the drain');

    // Mid-drain recheck (05:46): the upload is removed while chunk 1 is translating;
    // chunks 2-3 must never dispatch the old transcript, and the job drops stale.
    {
        assert.deepStrictEqual(await aiEdit.translationsFor(row, ai2, 'it', { mayQueue: true }), [], 'the mid-drain scenario queues ([] = queued)');
        const runsBefore = runCalls.length;
        onRun = () => { uploadStates.set('vup_1', { state: 'removed' }); };
        const unrelatedPending = [...cache.entries()].filter(([k, v]) => v.state === 'pending' && k !== 'vup_1|it').length;
        try {
            assert.strictEqual(await aiEdit.drainTranslations(), unrelatedPending, 'only unrelated pending rows land; the removed upload\'s job drops stale mid-drain');
        } finally { onRun = null; }
        const itRuns = runCalls.slice(runsBefore).filter((c) => c.input.lang === 'it');
        assert.ok(itRuns.length <= 1, `at most the chunk already in flight was spent on the removed upload (got ${itRuns.length} runs)`);
        assert.strictEqual(cache.has('vup_1|it'), false, 'the stale mid-drain job was dropped');
        uploadStates.delete('vup_1');
    }

    // Removed DURING the credential wait (07:07): the chunk recheck passed while the upload
    // was live, then the token fetch hangs -- removal lands there. The revalidation inside
    // run(), after getToken, must stop the dispatch; a fresh instance holds no cached token.
    {
        await aiEdit.drainTranslations();   // clear the older pending rows (vup_4) so 'pt' drains first
        assert.deepStrictEqual(await aiEdit.translationsFor(row, ai2, 'pt', { mayQueue: true }), [], 'queue for the token-wait scenario');
        const aiEdit2 = createAiEdit({ s, media: {}, config, fetchImpl, log: { warn() {}, log() {} } });
        const runsBefore = runCalls.length;
        onToken = () => { uploadStates.set('vup_1', { state: 'removed' }); };
        try { await aiEdit2.drainTranslations(); } finally { onToken = null; }
        assert.strictEqual(runCalls.slice(runsBefore).filter((c) => c.input.lang === 'pt').length, 0, 'nothing dispatched for content removed during the credential wait');
        assert.strictEqual(cache.has('vup_1|pt'), false, 'the stale job dropped');
        uploadStates.delete('vup_1');
    }

    // Transient snapshot failure (07:07): the job stays pending -- not dropped as stale,
    // no attempt burned -- and the next tick lands it.
    {
        assert.deepStrictEqual(await aiEdit.translationsFor(row, ai2, 'de', { mayQueue: true }), [], 'queue for the transient-read scenario');
        txThrows = 1;
        const runsBefore = runCalls.length;
        await aiEdit.drainTranslations();
        assert.strictEqual(cache.get('vup_1|de').state, 'pending', 'a transient read failure keeps the job pending');
        assert.strictEqual(runCalls.slice(runsBefore).filter((c) => c.input.lang === 'de').length, 0, 'nothing spent on the interrupted drain');
        assert.strictEqual(await aiEdit.drainTranslations(), 1, 'the next tick lands it');
        assert.strictEqual(cache.get('vup_1|de').state, 'done', 'the kept-pending job lands');
    }

    console.log('video-captions-translate: canonical tags, revision versioning, GET queues never spends, bounded drain, warm serve, disabled');
})().catch((e) => { console.error(e); process.exit(1); });
