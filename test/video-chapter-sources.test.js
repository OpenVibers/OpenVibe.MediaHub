'use strict';
/**
 * Chapters on a Live replay's watch page come from every source Live and Chat already have: AI moments
 * (vod memories), the Rundown's topic chapters, and Task AA's broadcast timeline events. The page lists
 * them in time order with click-to-seek links, the JSON-LD VideoObject names them as hasPart Clip parts
 * with startOffset, and chapters.vtt (and the downloads) match. A source that is missing or down is skipped.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { createLiveClient } = require('../server/video/live-client');
const { createChatClient } = require('../server/video/chat-client');

function request(base, path, host) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Host: host } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

function jsonResponse(body, status = 200, freshProof = false) {
    // The real Live producer stamps x-ov-fresh-read: 1 on a ?fresh=1 authority read (Live
    // #1509, #1527); the fixture models it so per-response proof gates see a valid producer.
    const headers = { 'content-type': 'application/json' };
    if (freshProof) headers['x-ov-fresh-read'] = '1';
    return new Response(JSON.stringify(body), { status, headers });
}

const vod = {
    id: 501, title: 'A stream with every chapter source', description: 'Stream replay', duration_seconds: 300,
    created_at: '2026-10-12T09:30:00.000Z', thumbnail_url: null, playback_url: 'https://openvibe.media/v/501',
    file_url: 'https://openvibe.media/v/501', visibility: 'public', username: 'streamer', display_name: 'Streamer',
    ai_overview: 'An overview', ai_transcript_json: null, stream_category: 'Just Chatting',
    stream_id: 2001, stream_started_at: '2026-10-12 09:30:00', stream_ended_at: '2026-10-12 09:35:00',
    view_count: 12, is_recording: false,
};

(async () => {
    const state = { rundownDown: false, eventsDown: false, proofMissing: false };
    const vod2 = { ...vod, id: 502, stream_id: 2002, title: 'A stream with only AI moments' };
    const vod3 = { ...vod, id: 503, stream_id: 2003, title: 'An agent recording with every chapter source' };
    // A Rundown topic five seconds from an AI moment: the merge keeps the AI row only.
    const vod4 = { ...vod, id: 504, stream_id: 2004, title: 'A stream whose Rundown topic folds into an AI moment' };
    // A clip of 501 whose window [160, 185) holds only the "AI demo" chapter of a list with every source.
    const clip601 = {
        id: 601, vod_id: 501, title: 'A clip around the AI demo', start_time: 160, end_time: 185, duration_seconds: 25,
        created_at: '2026-10-26T11:00:00.000Z', view_count: 1, playback_url: 'https://openvibe.media/c/601', file_url: 'https://openvibe.media/c/601',
        thumbnail_url: null, visibility: 'public', auto_generated: false, username: 'clipper', display_name: 'Clipper',
        source_streamer_username: 'streamer', source_streamer_display_name: 'Streamer', ai_overview: '', comment_count: 0,
    };
    // warm-fresh-label-parity: 505 first has one AI moment at 0:08 (no Rundown episode, no stream events); then that moment
    // is gone, a Rundown topic at 0:15 is current and Chat has a stream event at 2:00. A clip of it, 605, plays [5, 30).
    const vod5 = { ...vod, id: 505, stream_id: 2005, title: 'A stream whose chapter source changed' };
    const clip605 = { ...clip601, id: 605, vod_id: 505, title: 'A clip across the switch', start_time: 5, end_time: 30, duration_seconds: 25,
        playback_url: 'https://openvibe.media/c/605', file_url: 'https://openvibe.media/c/605' };
    state.switched505 = false;
    // warm-then-down: 506 has an AI moment, a Rundown topic and a stream event; then Live and Chat answer 503.
    const vod6 = { ...vod, id: 506, stream_id: 2006, title: 'A stream whose sources went down after a warm read' };
    state.down506 = false;
    const realFetch = globalThis.fetch;
    const fetchImpl = async (url, opts) => {
        const u = new URL(String(url));
        if (u.hostname === 'live.test' || u.hostname === 'chat.test') {
            const p = u.pathname;
            if (p === '/api/vods/501') return jsonResponse({ vod, clips: [] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/vods/502') return jsonResponse({ vod: vod2, clips: [] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/vods/502/memories') return jsonResponse({ memories: [{ offset_seconds: 15, description: 'Only AI chapter' }] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/vods/504') return jsonResponse({ vod: vod4, clips: [] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/vods/504/memories') return jsonResponse({ memories: [{ offset_seconds: 20, description: 'AI opening' }] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/rundown/e/2004') return jsonResponse({ episode: { stream_id: 2004, chapters: [{ sec: 25, title: 'Rundown topic beside it' }] } }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/chat/2004/events') return jsonResponse({ stream_id: 2004, events: [] });
            if (p === '/api/chat/2004/replay') return jsonResponse({ messages: [] });
            if (p === '/api/clips/601') return jsonResponse({ clip: clip601 }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/vods/505') return jsonResponse({ vod: vod5, clips: [] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/clips/605') return jsonResponse({ clip: clip605 }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/vods/505/memories') return jsonResponse({ memories: state.switched505 ? [] : [{ offset_seconds: 8, description: 'AI intro' }] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/rundown/e/2005') {
                if (!state.switched505) return jsonResponse({ error: 'No such episode' }, 404);
                return jsonResponse({ episode: { stream_id: 2005, chapters: [{ sec: 15, title: 'Rundown topic: the switch' }] } }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            }
            if (p === '/api/chat/2005/events') return jsonResponse({ stream_id: 2005, events: state.switched505 ? [{ id: 7, kind: 'orientation', orientation: 'portrait', timestamp: '2026-10-12T09:32:00Z' }] : [] });
            if (p === '/api/chat/2005/replay') return jsonResponse({ messages: [] });
            if (p === '/api/vods/506') return jsonResponse({ vod: vod6, clips: [] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/vods/506/memories') return state.down506 ? jsonResponse({ error: 'down' }, 503) : jsonResponse({ memories: [{ offset_seconds: 20, description: 'AI opening of 506' }] }, 200, u.searchParams.get('fresh') === '1');
            if (p === '/api/rundown/e/2006') return state.down506 ? jsonResponse({ error: 'down' }, 503) : jsonResponse({ episode: { stream_id: 2006, chapters: [{ sec: 70, title: 'Rundown topic of 506' }] } }, 200, u.searchParams.get('fresh') === '1');
            if (p === '/api/chat/2006/events') return state.down506 ? jsonResponse({ error: 'down' }, 503) : jsonResponse({ stream_id: 2006, events: [{ id: 5, kind: 'orientation', orientation: 'portrait', timestamp: '2026-10-12T09:32:00Z' }] });
            if (p === '/api/chat/2006/replay') return jsonResponse({ messages: [] });
            if (p === '/api/vods/503') return jsonResponse({ vod: vod3, clips: [] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/vods/503/memories') return jsonResponse({ memories: [{ offset_seconds: 25, description: 'AI fallback moment' }] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/vods/503/agent-steps') return jsonResponse({ task: 'Fix checkout', steps: [
                { offset_seconds: 5, title: 'Agent setup', status: 'started' },
                { offset_seconds: 45, title: 'A failed test', status: 'failed' },
                { offset_seconds: 150, title: 'Agent check', status: 'started' },
            ] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/rundown/e/2003') return jsonResponse({ episode: { chapters: [{ sec: 70, title: 'Rundown topic: the plan' }] } }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/chat/2003/events') return jsonResponse({ stream_id: 2003, events: [{ id: 9, kind: 'source', from_source: 'camera', to_source: 'screen', timestamp: '2026-10-12T09:32:10Z' }] });
            if (p === '/api/chat/2003/replay') return jsonResponse({ messages: [] });
            if (p === '/api/rundown/e/2002' || p === '/api/chat/2002/events' || p === '/api/chat/2002/replay') return jsonResponse({ error: 'down' }, 503);
            if (p === '/api/vods/501/memories') return jsonResponse({ memories: [
                { offset_seconds: 20, description: 'AI opening — heard: "hello"' },
                { offset_seconds: 160, description: 'AI demo' },
            ] }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            if (p === '/api/rundown/e/2001') {
                if (state.rundownDown) return jsonResponse({ error: 'down' }, 503);
                return jsonResponse({ episode: { stream_id: 2001, chapters: [
                    { sec: 70, title: 'Rundown topic: the plan' },
                    { sec: 220, title: 'Rundown topic: the next build' },
                ] } }, 200, u.searchParams.get('fresh') === '1' && !state.proofMissing);
            }
            if (p === '/api/chat/2001/events') {
                if (state.eventsDown) return jsonResponse({ error: 'down' }, 503);
                return jsonResponse({ stream_id: 2001, events: [
                    { id: 1, kind: 'device', device: 'phone', from_device: 'desktop', orientation: 'portrait', timestamp: '2026-10-12T09:32:10Z' },
                    { id: 2, kind: 'source', from_source: 'camera', to_source: 'screen', timestamp: '2026-10-12T09:33:10Z' },
                    { id: 3, kind: 'reconnect', gap_s: 25, timestamp: '2026-10-12T09:34:00Z' },
                ] });
            }
            if (p === '/api/chat/2001/replay') return jsonResponse({ messages: [] });
            if (p === '/api/vods' || p === '/api/clips') return jsonResponse({ vods: [], clips: [], total: 0, hasMore: false });
            return jsonResponse({ error: 'not found' }, 404);
        }
        return realFetch(url, opts);
    };
    const t = await boot({
        env: {
            MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: 'http://live.test',
            MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: 'http://chat.test',
            MEDIAHUB_SEARCH_URL: 'http://live.test', MEDIAHUB_VIDEO_SEARCH: 'off',
        },
        fetchImpl,
    });
    const getVideo = (p) => request(t.base, p, 'openvibe.video');

    try {
        await check('watch page merges AI moments, Rundown topics and stream events into chapters', async () => {
            const r = await getVideo('/v/501');
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            for (const title of ['AI opening', 'Rundown topic: the plan', 'Switched desktop → phone · portrait', 'AI demo', 'Camera → screen share', 'Rundown topic: the next build', 'Back after 25 s']) {
                assert.ok(r.text.includes(title), `chapter: ${title}`);
            }
            const rows = [...r.text.matchAll(/data-ovv-chapter="(\d+)"[^>]*title="([^"]*)"/g)].map((m) => [Number(m[1]), m[2]]);
            assert.deepStrictEqual(rows.map((x) => x[0]), [20, 70, 130, 160, 190, 220, 240], 'chapters are in time order: ' + JSON.stringify(rows));
            assert.ok(r.text.includes('From AI moments, Rundown topics, stream events'), 'the panel says where the chapters came from');
            const ldMatch = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(r.text);
            assert.ok(ldMatch, 'JSON-LD');
            const graph = JSON.parse(ldMatch[1])['@graph'] || [JSON.parse(ldMatch[1])];
            const video = graph.find((x) => x['@type'] === 'VideoObject');
            assert.ok(video && Array.isArray(video.hasPart), 'VideoObject hasPart chapters');
            assert.strictEqual(video.hasPart.length, 7);
            assert.ok(video.hasPart.every((c) => c['@type'] === 'Clip' && Number.isInteger(c.startOffset) && /[?&]t=\d+/.test(c.url)), 'Clip entries with startOffset and a moment URL');
            assert.strictEqual(video.hasPart.find((c) => c.startOffset === 130).name, 'Switched desktop → phone · portrait');
        });

        await check('chapters.vtt and downloads carry the same merged chapters', async () => {
            const vtt = await getVideo('/v/501/chapters.vtt');
            assert.strictEqual(vtt.status, 200);
            assert.ok(vtt.text.includes('00:00:20.000 --> 00:01:10.000\nAI opening'));
            assert.ok(vtt.text.includes('00:02:10.000 --> 00:02:40.000\nSwitched desktop → phone · portrait'));
            assert.ok(vtt.text.includes('00:03:40.000 --> 00:04:00.000\nRundown topic: the next build'));
            const txt = await getVideo('/v/501/download/chapters.txt');
            assert.strictEqual(txt.status, 200);
            assert.ok(txt.text.includes('0:00 Start') && txt.text.includes('1:10 Rundown topic: the plan') && txt.text.includes('2:10 Switched desktop → phone · portrait'));
        });

        await check('page, chapters.vtt and downloads export the same chapters (including agent steps)', async () => {
            const r = await getVideo('/v/503');
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            const pageChapters = [...r.text.matchAll(/data-ovv-chapter="(\d+)"[^>]*title="([^"]*)"/g)].map((m) => ({ offset_seconds: Number(m[1]), description: m[2] }));
            const expected = [
                { offset_seconds: 5, description: 'Agent setup' },
                { offset_seconds: 70, description: 'Rundown topic: the plan' },
                { offset_seconds: 130, description: 'Camera → screen share' },
                { offset_seconds: 150, description: 'Agent check' },
            ];
            assert.deepStrictEqual(pageChapters, expected, 'the page uses started agent steps (not failed steps or AI moments) merged with Rundown and events');

            const vtt = await getVideo('/v/503/chapters.vtt');
            assert.strictEqual(vtt.status, 200);
            const vttChapters = vtt.text.split('\n\n').slice(1).map((b) => {
                const lines = b.trim().split('\n');
                const m = /^(\d+):(\d+):(\d+)\.\d+ --> /.exec(lines[0]);
                return { offset_seconds: Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]), description: lines[1] };
            });
            assert.deepStrictEqual(vttChapters, expected, 'chapters.vtt matches the page');

            const json = await getVideo('/v/503/download/chapters.json');
            assert.strictEqual(json.status, 200);
            const downloaded = JSON.parse(json.text).chapters.map((c) => ({ offset_seconds: c.start, description: c.title }));
            assert.deepStrictEqual(downloaded, expected, 'chapters.json download matches the page');
            const txt = await getVideo('/v/503/download/chapters.txt');
            assert.strictEqual(txt.status, 200);
            assert.ok(txt.text.includes('0:05 Agent setup') && txt.text.includes('2:10 Camera → screen share') && txt.text.includes('2:30 Agent check') && !txt.text.includes('AI fallback moment') && !txt.text.includes('A failed test'), 'chapters.txt carries the same agent chapters');
        });

        await check('the Download menu credits only the sources of the chapters it exports (dedupe, clip window)', async () => {
            const label = (text) => {
                const m = /<span class="ovv-dl-label">Chapters<\/span><span class="ovv-dl-about">([^<]*)<\/span>/.exec(text);
                return m ? m[1] : null;
            };
            const all = await getVideo('/v/501');
            assert.strictEqual(label(all.text), '7 chapters, from AI moments, Rundown topics, stream events', 'every source kept is named');

            // The Rundown topic at 0:25 folds into the AI moment at 0:20: one AI chapter, exported as such.
            const folded = await getVideo('/v/504');
            assert.strictEqual(folded.status, 200, folded.text.slice(0, 300));
            assert.ok(!folded.text.includes('Rundown topic beside it'), 'the Rundown row is not on the page');
            assert.strictEqual(label(folded.text), '1 chapter, made by AI', 'one surviving AI chapter is not credited to Rundown');
            assert.ok(!folded.text.includes('From AI moments, Rundown topics'), 'nor does the chapters panel credit Rundown');
            const exported = await getVideo('/v/504/download/chapters.json');
            assert.strictEqual(exported.status, 200);
            assert.ok(exported.text.includes('AI opening') && !exported.text.includes('Rundown topic beside it'), 'the export is that one AI row');

            // The clip's window keeps only "AI demo" from a recording with Rundown and event chapters.
            const clipPage = await getVideo('/c/601');
            assert.strictEqual(clipPage.status, 200, clipPage.text.slice(0, 300));
            assert.strictEqual(label(clipPage.text), '1 chapter, made by AI', 'a clip trimmed to one AI chapter is not credited to Rundown or events');
            const clipTxt = await getVideo('/c/601/download/chapters.txt');
            assert.strictEqual(clipTxt.status, 200);
            assert.ok(clipTxt.text.includes('AI demo') && !/Rundown topic|Camera|Switched|Back after/.test(clipTxt.text), 'the clip export is that one AI row: ' + clipTxt.text);
        });

        await check('warm-fresh-label-parity: after a cached AI chapter is replaced, menu, track and export all name the current source', async () => {
            const label = (text) => {
                const m = /<span class="ovv-dl-label">Chapters<\/span><span class="ovv-dl-about">([^<]*)<\/span>/.exec(text);
                return m ? m[1] : null;
            };
            const vttRows = (text) => text.split('\n\n').slice(1).map((b) => b.trim().split('\n')).filter((l) => l.length >= 2)
                .map((l) => [l[0].split(' --> ')[0], l[1]]);
            const jsonRows = (text) => JSON.parse(text).chapters.map((c) => [c.start, c.title]);
            // Warm every read: the page, its track and its export all see the AI moment at 0:08.
            const warm = await getVideo('/v/505');
            assert.strictEqual(warm.status, 200, warm.text.slice(0, 300));
            assert.strictEqual(label(warm.text), '1 chapter, made by AI');
            assert.deepStrictEqual(vttRows((await getVideo('/v/505/chapters.vtt')).text), [['00:00:08.000', 'AI intro']]);
            assert.deepStrictEqual(jsonRows((await getVideo('/v/505/download/chapters.json')).text), [[8, 'AI intro']]);
            assert.strictEqual(label((await getVideo('/c/605')).text), '1 chapter, made by AI');
            await getVideo('/c/605/chapters.vtt');
            await getVideo('/c/605/download/chapters.json');

            // Now the AI moment is gone and a Rundown topic at 0:15 is current (seven seconds from the old one, so a
            // cached AI row beside the refreshed Rundown would fold it away and keep saying "made by AI"), and Chat's
            // stream event at 2:00 is new since its answer was cached.
            state.switched505 = true;
            const page = await getVideo('/v/505');
            assert.strictEqual(page.status, 200, page.text.slice(0, 300));
            assert.strictEqual(label(page.text), '2 chapters, from Rundown topics, stream events', 'the menu names the current sources');
            assert.ok(page.text.includes('Rundown topic: the switch') && page.text.includes('Turned portrait') && !page.text.includes('AI intro'), 'the page lists the current chapters');
            assert.ok(page.text.includes('From Rundown topics, stream events'), 'and its chapters note names the same sources');
            const vtt = await getVideo('/v/505/chapters.vtt');
            assert.strictEqual(vtt.status, 200);
            assert.deepStrictEqual(vttRows(vtt.text), [['00:00:15.000', 'Rundown topic: the switch'], ['00:02:00.000', 'Turned portrait']], 'the track is the same current chapters');
            const exported = await getVideo('/v/505/download/chapters.json');
            assert.strictEqual(exported.status, 200);
            assert.deepStrictEqual(jsonRows(exported.text), [[15, 'Rundown topic: the switch'], [120, 'Turned portrait']], 'the export is the same current chapters');

            const clipPage = await getVideo('/c/605');
            assert.strictEqual(clipPage.status, 200, clipPage.text.slice(0, 300));
            assert.strictEqual(label(clipPage.text), '1 chapter, from Rundown topics', 'the clip menu names the current source');
            const clipVtt = await getVideo('/c/605/chapters.vtt');
            assert.strictEqual(clipVtt.status, 200);
            assert.deepStrictEqual(vttRows(clipVtt.text), [['00:00:10.000', 'Rundown topic: the switch']], 'the clip track is the same chapter in clip time');
            const clipJson = await getVideo('/c/605/download/chapters.json');
            assert.strictEqual(clipJson.status, 200);
            assert.deepStrictEqual(jsonRows(clipJson.text), [[10, 'Rundown topic: the switch']], 'the clip export too');
        });

        await check('a down Rundown or Chat does not remove the AI chapters', async () => {
            const r = await getVideo('/v/502');
            assert.strictEqual(r.status, 200);
            assert.ok(r.text.includes('Only AI chapter'));
            assert.ok(!r.text.includes('Rundown topic') && !r.text.includes('Switched desktop'));
            const vtt = await getVideo('/v/502/chapters.vtt');
            assert.strictEqual(vtt.status, 200);
            assert.ok(vtt.text.includes('Only AI chapter'));
        });
        await check('warm-then-down: Live and Chat failing after a warm read keep the last chapters on page, track and export', async () => {
            const label = (text) => {
                const m = /<span class="ovv-dl-label">Chapters<\/span><span class="ovv-dl-about">([^<]*)<\/span>/.exec(text);
                return m ? m[1] : null;
            };
            const expected = [[20, 'AI opening of 506'], [70, 'Rundown topic of 506'], [120, 'Turned portrait']];
            const warm = await getVideo('/v/506');
            assert.strictEqual(warm.status, 200, warm.text.slice(0, 300));
            assert.strictEqual(label(warm.text), '3 chapters, from AI moments, Rundown topics, stream events');
            // A Live restart or a Media stall: every chapter source answers 503 for the next views.
            state.down506 = true;
            try {
                const page = await getVideo('/v/506');
                assert.strictEqual(page.status, 200, page.text.slice(0, 300));
                assert.strictEqual(label(page.text), '3 chapters, from AI moments, Rundown topics, stream events', 'a failed read is not "no chapters"');
                assert.ok(page.text.includes('<track kind="chapters" src="/v/506/chapters.vtt">'), 'the player keeps its chapters track');
                const vtt = await getVideo('/v/506/chapters.vtt');
                assert.strictEqual(vtt.status, 200, 'the chapters track is not a 404 while Live is down');
                assert.ok(expected.every(([, title]) => vtt.text.includes(title)), vtt.text);
                const json = await getVideo('/v/506/download/chapters.json');
                assert.strictEqual(json.status, 200, 'the chapter download is not a 404 while Live is down');
                assert.deepStrictEqual(JSON.parse(json.text).chapters.map((c) => [c.start, c.title]), expected);
            } finally { state.down506 = false; }
        });

        await check('chapter Now reads: one request per URL at a time, a 404 drops the last answer, an owner edit detaches', async () => {
            const held = [];
            const fetchHeld = (url) => new Promise((resolve) => {
                const answer = (body, status = 200) => resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
                answer.raw = resolve;
                held.push({ url: String(url), answer });
            });
            const client = createLiveClient({ config: { video: { liveUrl: 'http://live.test' } }, fetchImpl: fetchHeld, log: { warn() {} } });

            // Ten viewers at once: one fresh request, ten answers.
            const ten = Array.from({ length: 10 }, () => client.vodMemoriesNow(77));
            assert.strictEqual(held.length, 1, 'concurrent chapter reads share one request');
            assert.ok(held[0].url.endsWith('/api/vods/77/memories?fresh=1'), held[0].url);
            held[0].answer({ memories: [{ offset_seconds: 3, description: 'first' }] });
            const got = await Promise.all(ten);
            assert.ok(got.every((g) => g.memories[0].description === 'first'));
            assert.strictEqual(got[0]._freshProof, undefined, 'a display answer carries no authority proof');
            // The next view after it answered reads again (fresh), and Live failing then serves the last good answer.
            const next = client.vodMemoriesNow(77);
            assert.strictEqual(held.length, 2, 'a later view reads again');
            held[1].answer({ error: 'down' }, 503);
            assert.strictEqual((await next).memories[0].description, 'first', 'Live failing serves the last good answer');
            // The recording is made private (Live answers 404): the old answer is gone, even when Live then fails.
            const gone = client.vodMemoriesNow(77);
            held[2].answer({ error: 'not found' }, 404);
            assert.strictEqual(await gone, null);
            const after = client.vodMemoriesNow(77).then((v) => v, (e) => e);
            held[3].answer({ error: 'down' }, 503);
            assert.ok((await after) instanceof Error, 'a withdrawn recording does not come back from the old answer');
            // Live busy with a named wait and nothing kept (main's #822 rule): the error carries Live's Retry-After.
            const busy = client.vodMemoriesNow(79).then((v) => v, (e) => e);
            held[4].answer.raw(new Response(JSON.stringify({ error: 'busy' }), { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '7' } }));
            const busyErr = await busy;
            assert.ok(busyErr instanceof Error && busyErr.liveUnavailable, 'a busy Live with no last answer is "unavailable"');
            assert.strictEqual(busyErr.retryAfter, 7, 'a chapter Now read keeps the wait Live named');
            held.splice(4, 1);

            // An owner edit while a read is in flight: the old read neither serves the next viewer nor becomes the cache.
            const before = client.vodMemoriesNow(78);
            client.forget('vod', 78);
            const fresh = client.vodMemoriesNow(78);
            assert.strictEqual(held.length, 6, 'a read after the edit is a new request');
            held[5].answer({ memories: [{ offset_seconds: 4, description: 'edited' }] });
            assert.strictEqual((await fresh).memories[0].description, 'edited');
            held[4].answer({ memories: [{ offset_seconds: 4, description: 'before the edit' }] });
            assert.strictEqual((await before).memories[0].description, 'before the edit');
            const later = client.vodMemoriesNow(78);
            held[6].answer({ error: 'down' }, 503);
            assert.strictEqual((await later).memories[0].description, 'edited', 'the read from before the edit did not overwrite the cache');

            // Chat: concurrent fresh event reads share one request; Chat failing serves the answer still in its minute.
            const chatHeld = [];
            const chat = createChatClient({ config: { video: { chatUrl: 'http://chat.test' } }, fetchImpl: (url) => new Promise((resolve) => chatHeld.push({ url: String(url), answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) })), log: { warn() {} } });
            const two = [chat.streamEventsFresh(9), chat.streamEventsFresh(9)];
            assert.strictEqual(chatHeld.length, 1, 'concurrent event reads share one request');
            chatHeld[0].answer({ events: [{ id: 1 }] });
            assert.deepStrictEqual((await Promise.all(two)).map((e) => e.events.length), [1, 1]);
            const down = chat.streamEventsFresh(9);
            chatHeld[1].answer({ error: 'down' }, 503);
            assert.deepStrictEqual((await down).events, [{ id: 1 }], 'Chat failing serves its last answer, not "no events"');
        });

        await check('without the producer proof header, fresh-gated chapter downloads refuse (01:55)', async () => {
            state.proofMissing = true;
            try {
                const vtt = await getVideo('/v/501/chapters.vtt');
                assert.strictEqual(vtt.status, 404, 'a fresh read without the producer proof does not authorize the download');
                const page = await getVideo('/v/501');
                assert.strictEqual(page.status, 200, 'the public page still renders from the ordinary read');
            } finally { state.proofMissing = false; }
            const healed = await getVideo('/v/501/chapters.vtt');
            assert.strictEqual(healed.status, 200, 'with the producer proof back, the download serves');
        });
    } finally {
        await t.close();
        done();
    }
})();
