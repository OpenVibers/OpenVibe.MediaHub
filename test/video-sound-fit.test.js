'use strict';
/**
 * A VOD's captions ask Live for its sound cues fitted between the spoken lines (GET /api/vods/:id/sounds?fit=speech,
 * plan card 67 AI-MEDIA-01): "[laughter]" waits for a silence instead of covering what someone says. Live answers
 * `fit: "speech"` (fitted), `fit: "unknown"` (it cannot place the speech yet: the cues as heard are read instead), or,
 * before it had the option, no `fit` at all (the cues as heard, used as they are). Live down: speech only, asked once.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

// Speech 0–2 s and 2.5–4 s; the laugh was heard at 1 s, over the first line. Fitted, it waits for the silence at 4.35 s.
const SPEECH = [{ start: 0, end: 2, text: 'Hello there' }, { start: 2.5, end: 4, text: 'And welcome' }];
const HEARD = [{ start: 1, end: 2.5, text: '[laughter]' }];
const FITTED = [{ start: 4.35, end: 5.85, text: '[laughter]' }];
// After the full pass, the lines Video shows (vod_ai_state.ai_transcript_json) are not the timeline Live fits against
// (its live captions): here the full pass heard a third line at 4.2–6 s that the live captions missed.
const FULL_PASS = SPEECH.concat([{ start: 4.2, end: 6, text: 'Glad you came' }]);
const FITTED_TWO = [{ start: 4.35, end: 5.85, text: '[laughter]' }, { start: 6, end: 6.5, text: '[music]' }, { start: 7, end: 8.5, text: '[applause]' }];
// A spoken span that rounds to no milliseconds (1.0001→1.0003 is 1.000→1.000 in the track) covers no sound; one that
// rounds to a millisecond (1.0001→1.0006 is 1.000→1.001) does.
const TINY_SPOKEN = [{ start: 1.0001, end: 1.0003, text: 'Uh' }];
const SHORT_SPOKEN = [{ start: 1.0001, end: 1.0006, text: 'Uh' }];
const GENERIC = [{ start: 0, end: 2, text: '[laughter]' }];

function startLive() {
    const asked = [];
    const vod = (id) => ({ id, title: `Recording ${id}`, description: '', duration_seconds: 30, created_at: '2026-12-22T10:00:00.000Z',
        playback_url: `https://openvibe.media/v/${id}`, file_url: `https://openvibe.media/v/${id}`, visibility: 'public',
        username: 'streamer', display_name: 'Streamer', stream_id: 5000 + id, ai_transcript_json: id === 307 ? FULL_PASS : id === 308 ? TINY_SPOKEN : id === 309 ? SHORT_SPOKEN : SPEECH, is_recording: false });
    // How each VOD's Live answers the sounds read, with `fit` and without it.
    const sounds = {
        301: (fit) => (fit ? { status: 200, body: { cues: FITTED, fit: 'speech' } } : { status: 200, body: { cues: HEARD } }),
        302: () => ({ status: 200, body: { cues: HEARD } }),                                   // a Live without the option
        303: (fit) => (fit ? { status: 200, body: { cues: [], fit: 'unknown' } } : { status: 200, body: { cues: HEARD } }),
        304: (fit) => (fit ? { status: 500, body: { error: 'Failed to load the sounds' } } : { status: 200, body: { cues: HEARD } }),
        305: (fit) => (fit ? { status: 200, body: { cues: [], fit: 'speech' } } : { status: 200, body: { cues: HEARD } }),
    };
    sounds[306] = sounds[301];   // read by two viewers at once, never before
    sounds[307] = (fit) => (fit ? { status: 200, body: { cues: FITTED_TWO, fit: 'speech' } } : { status: 200, body: { cues: HEARD } });
    sounds[308] = (fit) => (fit ? { status: 200, body: { cues: GENERIC, fit: 'speech' } } : { status: 200, body: { cues: GENERIC } });
    sounds[309] = sounds[308];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
        const v = /^\/api\/vods\/(\d+)$/.exec(url.pathname);
        if (v && sounds[v[1]]) return json(200, { vod: vod(Number(v[1])), clips: [] }, url.searchParams.get('fresh') === '1' ? { 'x-ov-fresh-read': '1' } : {});
        const s = /^\/api\/vods\/(\d+)\/sounds$/.exec(url.pathname);
        if (s && sounds[s[1]]) {
            asked.push(url.pathname + url.search);
            const a = sounds[s[1]](url.searchParams.get('fit') === 'speech');
            return json(a.status, a.body);
        }
        return json(404, { error: 'not found' });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ asked, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

const get = (base, p) => new Promise((resolve, reject) => {
    const u = new URL(base + p);
    http.get({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { Host: 'openvibe.video' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
});

const LINES = '00:00:00.000 --> 00:00:02.000\nHello there\n\n00:00:02.500 --> 00:00:04.000\nAnd welcome\n\n';
const AS_HEARD = `WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello there\n\n00:00:01.000 --> 00:00:02.500\n[laughter]\n\n00:00:02.500 --> 00:00:04.000\nAnd welcome\n`;

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live' } });
    const askedFor = (id) => live.asked.filter((p) => p.startsWith(`/api/vods/${id}/sounds`));
    try {
        await check('captions ask for the sounds fitted to speech, and the laugh waits for the silence after the lines', async () => {
            const r = await get(t.base, '/v/301/captions.vtt');
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.text, `WEBVTT\n\n${LINES}00:00:04.350 --> 00:00:05.850\n[laughter]\n`, 'the fitted cue, not the one over the first line');
            assert.deepStrictEqual(askedFor(301), ['/api/vods/301/sounds?fit=speech'], 'one read, with the opt-in');
        });

        await check('a Live without the option answers the cues as heard (no fit): used as they are, asked once', async () => {
            const r = await get(t.base, '/v/302/captions.vtt');
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.text, AS_HEARD);
            assert.deepStrictEqual(askedFor(302), ['/api/vods/302/sounds?fit=speech']);
        });

        await check('fit "unknown" (speech not known yet) reads the cues as heard, never an empty or guessed fit', async () => {
            const r = await get(t.base, '/v/303/captions.vtt');
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.text, AS_HEARD);
            assert.deepStrictEqual(askedFor(303), ['/api/vods/303/sounds?fit=speech', '/api/vods/303/sounds']);
        });

        await check('Live failing the sounds read: speech only, and it is not asked again without fit', async () => {
            const r = await get(t.base, '/v/304/captions.vtt');
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.text, `WEBVTT\n\n${LINES.replace(/\n$/, '')}`);
            assert.deepStrictEqual(askedFor(304), ['/api/vods/304/sounds?fit=speech']);
        });

        await check('fitted with every sound left out (no silence near): speech only, the as-heard cues are not read back in', async () => {
            const r = await get(t.base, '/v/305/captions.vtt');
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.text, `WEBVTT\n\n${LINES.replace(/\n$/, '')}`);
            assert.deepStrictEqual(askedFor(305), ['/api/vods/305/sounds?fit=speech']);
        });

        await check('two viewers at once: one fitted read reaches Live, both get the fitted captions', async () => {
            const [a, b] = await Promise.all([get(t.base, '/v/306/captions.vtt'), get(t.base, '/v/306/captions.vtt')]);
            assert.strictEqual(a.status, 200);
            assert.strictEqual(a.text, b.text);
            assert.ok(a.text.includes('00:00:04.350 --> 00:00:05.850\n[laughter]'));
            assert.deepStrictEqual(askedFor(306), ['/api/vods/306/sounds?fit=speech'], 'one shared read, not one per viewer');
        });

        await check('a fitted cue that lands on a line Video shows (full pass, not Live\'s timeline) is left out; one touching its end or in a real silence stays', async () => {
            const r = await get(t.base, '/v/307/captions.vtt');
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.text, `WEBVTT\n\n${LINES}00:00:04.200 --> 00:00:06.000\nGlad you came\n\n00:00:06.000 --> 00:00:06.500\n[music]\n\n00:00:07.000 --> 00:00:08.500\n[applause]\n`,
                'no [laughter] over "Glad you came"; the music from its end and the applause in the silence after it stay');
            assert.deepStrictEqual(askedFor(307), ['/api/vods/307/sounds?fit=speech']);
        });

        await check('a spoken span that rounds to an empty millisecond span keeps the fitted sound; one that rounds to a millisecond removes it', async () => {
            const empty = await get(t.base, '/v/308/captions.vtt');
            assert.strictEqual(empty.status, 200);
            assert.ok(empty.text.includes('00:00:00.000 --> 00:00:02.000\n[laughter]'), 'the sound stays: the empty rounded span occupies no time');
            const one = await get(t.base, '/v/309/captions.vtt');
            assert.strictEqual(one.status, 200);
            assert.ok(one.text.includes('00:00:01.000 --> 00:00:01.001\nUh'), 'the line shows one millisecond');
            assert.ok(!one.text.includes('[laughter]'), 'the sound over that millisecond is left out');
        });
    } finally {
        await t.close();
        await live.close();
    }
    done();
})();
