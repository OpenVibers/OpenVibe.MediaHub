'use strict';
/**
 * Downloads on openvibe.video (server/video/downloads.js; owner, 2026-10-26: "easy and intuitive ways for downloading
 * stuff like the transcripts, chat replay, chapters, etc … a generic download button").
 *
 * - The watch page has a Download button whose menu lists what the item has (video with its size, transcript, chat
 *   replay, chapters, cover picture, details, everything), each in its formats; the panels carry their own links.
 * - Each file: the right type, an attachment named "<title> - <channel> - <date>.<what>.<ext>", noindex.
 *   Transcript TXT/SRT/VTT/JSON; chat TXT/CSV (formula-safe)/JSON with every message, in the recording's own time
 *   (a part of a stream starts later); chapters as YouTube lines (from 0:00), VTT and JSON; details JSON; a .zip of all.
 * - The video is Live's download link (Media's attachment), as the person for their private recording; a private
 *   item is missing to anyone else, its files included.
 */
const assert = require('assert');
const http = require('http');
const zlib = require('zlib');
const { boot, check, done } = require('./helpers/boot');
const dl = require('../server/video/downloads');
const { SERVICE_TOKEN } = require('./helpers/media');

const subjectOf = (auth) => {
    const tok = String(auth || '').split(' ')[1] || '';
    try { return JSON.parse(Buffer.from(tok.split('.')[1] || '', 'base64url').toString('utf8')).subject_id || null; } catch { return null; }
};
const usernameOf = (auth) => {
    const tok = String(auth || '').replace(/^Bearer /, '');
    try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8')).username || null; } catch { return null; }
};

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const realFetch = globalThis.fetch;
let thumbHold = null;   // (07:07) when set, the cover fetch waits here -- revocation-during-assembly
globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://media.test/t/')) {
        if (thumbHold) { thumbHold.entered(); await thumbHold.wait; }
        return new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    return realFetch(url, opts);
};

function startLive() {
    const transcript = JSON.stringify([{ start: 11, end: 14.5, text: 'What is up, "guys"' }, { start: 20, end: 22, text: 'Bird drama' }]);
    const vods = {
        // object_id here is Live's M41 detail projection output (real shape); absence degrades fail-soft.
        6026: { id: 6026, object_id: 'med_01M37V0D6026ABJECT00000001', stream_id: 2795, title: 'BIRD DRAMA (Part 2)', duration_seconds: 1921, file_size: 570688809, created_at: '2026-10-26 21:05:28',
            stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:37:29', stream_offset_sec: 709, part: 2,
            playback_url: 'https://openvibe.media/v/6026', file_url: 'https://openvibe.media/v/6026', thumbnail_url: 'https://media.test/t/vod-6026.jpg',
            visibility: 'public', username: 'Maticus', display_name: 'Maticus', ai_transcript_json: transcript, stream_category: 'outdoors' },
        6031: { id: 6031, title: 'Linked only', duration_seconds: 60, created_at: '2026-10-25 10:00:00', visibility: 'unlisted', username: 'Maticus', display_name: 'Maticus',
            playback_url: 'https://openvibe.media/v/6031', ai_transcript_json: JSON.stringify([{ start: 1, end: 2, text: 'linked secret' }]) },
        6030: { id: 6030, object_id: 'med_01M37V0D6030ABJECT00000003', title: 'Kept to myself', duration_seconds: 60, created_at: '2026-10-25 10:00:00', visibility: 'private', username: 'Maticus', display_name: 'Maticus',
            playback_url: 'https://openvibe.media/v/6030', ai_transcript_json: JSON.stringify([{ start: 1, end: 2, text: 'secret' }]) },
    };
    const clips = {
        505: { id: 505, vod_id: 6026, title: 'Clip from stream', start_time: 871.5, duration_seconds: 30, created_at: '2026-10-26 21:20:31', status: 'ready',
            playback_url: 'https://openvibe.media/c/505', visibility: 'public', username: 'goosely', source_streamer_username: 'Maticus', thumbnail_url: 'https://media.test/t/clip-505.jpg' },
        506: { id: 506, vod_id: 6026, title: 'An unlisted clip', start_time: 871.5, duration_seconds: 30, created_at: '2026-10-26 21:20:31', status: 'ready',
            playback_url: 'https://openvibe.media/c/506', visibility: 'unlisted', username: 'goosely', source_streamer_username: 'Maticus', thumbnail_url: 'https://media.test/t/clip-505.jpg' },
    };
    const memories = { 6026: [{ offset_seconds: 30, description: 'Birds at the feeder — heard: "look"' }, { offset_seconds: 900, description: 'A robot drives by' }], 6030: [{ offset_seconds: 5, description: 'Private moment' }] };
    // Chat replay for stream 2795: stream time 709 s + 12 s is 12 s into part 2.
    const at = (sec) => new Date(Date.parse('2026-10-26T20:53:39Z') + sec * 1000).toISOString();
    const messages = [
        { message_type: 'chat', timestamp: at(100), username: 'early', display_name: 'Early', message: 'in part one' },
        { message_type: 'chat', timestamp: at(721), username: 'viewer1', display_name: 'Viewer One', message: 'hello, "world"' },
        { message_type: 'chat', timestamp: at(735), username: 'mallory', display_name: 'Mallory', message: '=HYPERLINK("http://x")' },
        { message_type: 'chat', timestamp: at(740), username: 'gone', message: 'deleted', is_deleted: 1 },
    ];
    const calls = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const who = usernameOf(req.headers.authorization);
        const subjectId = subjectOf(req.headers.authorization);
        calls.push({ path: url.pathname + url.search, who });
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        let m = /^\/api\/chat\/(\d+)\/replay$/.exec(url.pathname);
        if (m) return json(200, { messages: m[1] === '2795' ? messages : [] });
        if (url.pathname === '/api/streams/2795/history') {
            return json(200, { stream_id: 2795, parts: [{ part: 1, vod_id: 6025, at: 28, end: 708 }, { part: 2, vod_id: 6026, at: 709, end: 1930 }], shapes: [], reconnects: [] });
        }
        m = /^\/api\/(vods|clips)\/(\d+)(\/memories|\/download-url)?$/.exec(url.pathname);
        if (!m) return json(404, { error: 'not found' });
        const item = (m[1] === 'vods' ? vods : clips)[m[2]];
        const owns = item && (item.creator_subject_id ? (subjectId && subjectId === item.creator_subject_id) : (who && who === item.username));
        if (!item || (item.visibility === 'private' && !owns)) return json(404, { error: 'not found' });
        if (m[3] === '/memories') return json(200, { memories: memories[m[2]] || [] });
        if (m[3] === '/download-url') {
            const signed = item.visibility === 'private' ? 'exp=1&sig=s&' : '';
            return json(200, { url: `https://openvibe.media/${m[1] === 'vods' ? 'v' : 'c'}/${m[2]}?${signed}download=1&name=${encodeURIComponent(url.searchParams.get('name'))}` });
        }
        return json(200, m[1] === 'vods' ? { vod: item, clips: [] } : { clip: item });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, vods, clips, calls, close: () => new Promise((r) => server.close(r)) })));
}

/** Files of a .zip (stored or deflated), checked against their CRC. */
function unzip(buf) {
    const out = {};
    let o = 0;
    while (buf.readUInt32LE(o) === 0x04034b50) {
        const method = buf.readUInt16LE(o + 8);
        const crc = buf.readUInt32LE(o + 14);
        const size = buf.readUInt32LE(o + 18);
        const nameLen = buf.readUInt16LE(o + 26);
        const extra = buf.readUInt16LE(o + 28);
        const name = buf.toString('utf8', o + 30, o + 30 + nameLen);
        const body = buf.subarray(o + 30 + nameLen + extra, o + 30 + nameLen + extra + size);
        const data = method === 8 ? zlib.inflateRawSync(body) : body;
        assert.strictEqual(dl.crc32(data), crc, `${name}: CRC`);
        out[name] = data;
        o += 30 + nameLen + extra + size;
    }
    assert.strictEqual(buf.readUInt32LE(buf.length - 22), 0x06054b50, 'an end of central directory');
    return out;
}

(async () => {
    // Pure pieces.
    await check('names, times and CSV cells', async () => {
        assert.strictEqual(dl.fileBase({ title: 'BIRD DRAMA (Part 2)', display_name: 'Maticus', created_at: '2026-10-26 21:05:28' }, 'vod'), 'BIRD DRAMA (Part 2) - Maticus - 2026-10-26');
        assert.strictEqual(dl.fileBase({ title: 'a/b: "c"?', username: 'x' }, 'clip'), 'a b c - x');
        assert.ok(dl.fileBase({ title: 'w'.repeat(300), display_name: 'M', created_at: '2026-10-26' }, 'vod').length <= 120);
        assert.strictEqual(dl.srtTime(3725.5), '01:02:05,500');
        assert.strictEqual(dl.clockLabel(75), '1:15');
        assert.strictEqual(dl.clockLabel(75, true), '0:01:15');
        assert.strictEqual(dl.csvCell('=SUM(A1)'), "'=SUM(A1)");
        assert.strictEqual(dl.csvCell('a "b", c'), '"a ""b"", c"');
        assert.strictEqual(dl.sizeLabel(570688809), '571 MB');
        assert.strictEqual(dl.disposition('Ünïcode "x".txt'), 'attachment; filename="_n_code _x_.txt"; filename*=UTF-8\'\'%C3%9Cn%C3%AFcode%20%22x%22.txt');
    });

    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url } });
    const maticus = t.network.addUser('Maticus');
    live.vods[6030].creator_subject_id = maticus.subject;   // as Live's overlay sends it (M38 round 3)
    const sam = t.network.addUser('sam');
    // On the video host (its pages answer only there), signed in with `as`.
    const vget = (path, { as } = {}) => new Promise((resolve, reject) => {
        const u = new URL(t.base + path);
        const headers = { Host: 'openvibe.video' };
        if (as) headers.cookie = t.signIn(as);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const buffer = Buffer.concat(chunks);
                const text = buffer.toString('utf8');
                resolve({ status: res.statusCode, headers: { get: (k) => res.headers[k.toLowerCase()] ?? null }, buffer, text, json: () => JSON.parse(text) });
            });
        });
        req.on('error', reject);
        req.end();
    });
    t.get = vget;
    const base = 'BIRD DRAMA (Part 2) - Maticus - 2026-10-26';
    const named = (res) => decodeURIComponent((/filename\*=UTF-8''(.+)$/.exec(res.headers.get('content-disposition') || '') || [])[1] || '');

    await check('the watch page: a Download menu of what the recording has, and each panel\'s links', async () => {
        const r = await t.get('/v/6026');
        assert.strictEqual(r.status, 200);
        const menu = r.text.slice(r.text.indexOf('<details class="ovv-dl"'), r.text.indexOf('</details>', r.text.indexOf('<details class="ovv-dl"')));
        assert.ok(menu.includes('> Download</summary>'));
        for (const href of ['/v/6026/download/video', '/v/6026/download/transcript.txt', '/v/6026/download/transcript.srt', '/v/6026/download/transcript.vtt',
            '/v/6026/download/transcript.json', '/v/6026/download/chat.txt', '/v/6026/download/chat.csv', '/v/6026/download/chat.json',
            '/v/6026/download/chapters.txt', '/v/6026/download/chapters.vtt', '/v/6026/download/chapters.json', '/v/6026/download/thumbnail',
            '/v/6026/download/info.json', '/v/6026/download/all.zip']) assert.ok(menu.includes(`href="${href}"`), href);
        assert.ok(menu.includes('The whole recording · 571 MB'), 'the video with its size');
        assert.ok(menu.includes('2 lines, written by AI') && menu.includes('2 messages') && menu.includes('2 chapters'), 'what each holds');
        assert.ok(/rel="nofollow"/.test(menu) && /download rel/.test(menu), 'download links, not followed by crawlers');
        // Each tab's own download menu sits in its corner (one quiet icon), with Copy for YouTube on the chapters.
        const panel = (key) => { const i = r.text.indexOf(`data-ovv-tp="${key}"`); return r.text.slice(i, r.text.indexOf('</section>', i)); };
        assert.ok(panel('chat').includes('class="ovv-mini"') && panel('chat').includes('href="/v/6026/download/chat.csv"'), 'the chat panel\'s corner menu');
        assert.ok(panel('transcript').includes('href="/v/6026/download/transcript.srt"'), 'the transcript panel\'s corner menu');
        assert.ok(panel('chapters').includes('data-ovv-copy="/v/6026/download/chapters.txt"') && panel('chapters').includes('href="/v/6026/download/chapters.vtt"'), 'the chapters panel\'s, with Copy for YouTube');
        assert.ok(!r.text.includes('ovv-panel-dl'), 'no line of links under a panel any more');
        // The layout: tabs beside the player, one action row, the stream's parts under the title (11-17).
        assert.strictEqual((r.text.match(/role="tab"/g) || []).length, 3, 'Chat, Chapters, Transcript');
        assert.ok(r.text.includes('data-ov-share-sheet data-url="https://openvibe.video/v/6026"') && r.text.includes('aria-label="More"'), 'Share and More');
        assert.ok(/<a class="ovv-part" href="\/v\/6025">Part 1/.test(r.text) && /<span class="ovv-part is-here" aria-current="page">Part 2/.test(r.text), 'the other part of the stream');
        assert.ok(r.text.indexOf('class="ovv-parts"') < r.text.indexOf('class="ovv-actions"'), 'the parts are under the title, not folded into About');
        // Chat replay sits in the part's own time: 12 s in, not 721 s.
        assert.ok(r.text.includes('data-ovv-at="12"') && !r.text.includes('in part one'), 'chat in part 2\'s time');
    });

    await check('transcript: TXT, SRT, VTT and JSON', async () => {
        const txt = await t.get('/v/6026/download/transcript.txt');
        assert.strictEqual(txt.status, 200);
        assert.strictEqual(txt.headers.get('content-type'), 'text/plain; charset=utf-8');
        assert.strictEqual(named(txt), `${base}.transcript.txt`);
        assert.ok(/^attachment; filename="BIRD DRAMA \(Part 2\) - Maticus - 2026-10-26.transcript.txt"/.test(txt.headers.get('content-disposition')));
        assert.strictEqual(txt.headers.get('x-robots-tag'), 'noindex');
        assert.ok(txt.text.startsWith('BIRD DRAMA (Part 2)\nMaticus · 2026-10-26 · 32:01\nhttps://openvibe.video/v/6026\nTranscript (AI)\n\n[0:11] What is up, "guys"\n[0:20] Bird drama\n'), txt.text);
        const srt = await t.get('/v/6026/download/transcript.srt');
        assert.strictEqual(srt.headers.get('content-type'), 'application/x-subrip; charset=utf-8');
        assert.strictEqual(srt.text, '1\n00:00:11,000 --> 00:00:14,500\nWhat is up, "guys"\n\n2\n00:00:20,000 --> 00:00:22,000\nBird drama\n');
        const vtt = await t.get('/v/6026/download/transcript.vtt');
        assert.strictEqual(vtt.headers.get('content-type'), 'text/vtt; charset=utf-8');
        assert.ok(vtt.text.startsWith('WEBVTT\n\n00:00:11.000 --> 00:00:14.500\nWhat is up, "guys"\n'), vtt.text.slice(0, 80));
        const json = (await t.get('/v/6026/download/transcript.json')).json();
        assert.deepStrictEqual(json, { recording_id: 6026, title: 'BIRD DRAMA (Part 2)', url: 'https://openvibe.video/v/6026', transcript: [{ start: 11, end: 14.5, text: 'What is up, "guys"' }, { start: 20, end: 22, text: 'Bird drama' }] });
    });

    await check('chat replay: every message in the recording\'s time; CSV is safe for spreadsheets', async () => {
        const txt = await t.get('/v/6026/download/chat.txt');
        assert.ok(txt.text.endsWith('[0:12] Viewer One: hello, "world"\n[0:26] Mallory: =HYPERLINK("http://x")\n'), txt.text);
        assert.ok(!txt.text.includes('deleted') && !txt.text.includes('in part one'));
        const csv = await t.get('/v/6026/download/chat.csv');
        assert.strictEqual(csv.headers.get('content-type'), 'text/csv; charset=utf-8');
        const lines = csv.text.trim().split('\r\n');
        assert.strictEqual(lines[0], 'time,seconds,sent_at,username,display_name,message');
        assert.strictEqual(lines[1], '0:12,12,2026-10-26T21:05:40.000Z,viewer1,Viewer One,"hello, ""world"""');
        assert.strictEqual(lines[2], '0:26,26,2026-10-26T21:05:54.000Z,mallory,Mallory,"\'=HYPERLINK(""http://x"")"');
        const json = (await t.get('/v/6026/download/chat.json')).json();
        assert.deepStrictEqual(json.messages.map((m) => [m.seconds, m.username, m.message]), [[12, 'viewer1', 'hello, "world"'], [26, 'mallory', '=HYPERLINK("http://x")']]);
    });

    await check('chapters: YouTube lines from 0:00, VTT, JSON', async () => {
        const txt = await t.get('/v/6026/download/chapters.txt');
        assert.strictEqual(txt.text, '0:00 Start\n0:30 Birds at the feeder\n15:00 A robot drives by\n');
        const vtt = await t.get('/v/6026/download/chapters.vtt');
        assert.ok(vtt.text.includes('00:00:30.000 --> 00:15:00.000\nBirds at the feeder'), vtt.text);
        const json = (await t.get('/v/6026/download/chapters.json')).json();
        assert.deepStrictEqual(json.chapters, [{ start: 30, end: 900, title: 'Birds at the feeder' }, { start: 900, end: 1921, title: 'A robot drives by' }]);
    });

    await check('details, the cover picture and everything in a .zip', async () => {
        const info = (await t.get('/v/6026/download/info.json')).json();
        assert.strictEqual(info.recording_id, 6026);
        assert.deepStrictEqual(info.stream, { id: 2795, started_at: '2026-10-26 20:53:39', ended_at: '2026-10-26 21:37:29', part: 2, starts_at_second: 709 });
        assert.strictEqual(info.files.video, 'https://openvibe.video/v/6026/download/video');
        assert.strictEqual(info.files['chat.csv'], `${base}.chat.csv`);
        const pic = await t.get('/v/6026/download/thumbnail');
        assert.strictEqual(pic.status, 200);
        assert.strictEqual(pic.headers.get('content-type'), 'image/jpeg');
        assert.strictEqual(named(pic), `${base}.jpg`);
        assert.ok(pic.buffer.equals(JPEG));
        const z = await t.get('/v/6026/download/all.zip');
        assert.strictEqual(z.headers.get('content-type'), 'application/zip');
        assert.strictEqual(named(z), `${base}.zip`);
        const files = unzip(z.buffer);
        assert.deepStrictEqual(Object.keys(files).sort(), [
            'chapters.json', 'chapters.txt', 'chapters.vtt', 'chat.csv', 'chat.json', 'chat.txt', 'info.json', 'jpg',
            'transcript.json', 'transcript.srt', 'transcript.txt', 'transcript.vtt',
        ].map((x) => (x === 'jpg' ? `${base}/${base}.jpg` : `${base}/${base}.${x}`)).sort());
        assert.strictEqual(files[`${base}/${base}.chapters.txt`].toString(), '0:00 Start\n0:30 Birds at the feeder\n15:00 A robot drives by\n');
    });

    await check('the video: Live\'s download link (Media\'s attachment), named', async () => {
        const v = await t.get('/v/6026/download/video');
        assert.strictEqual(v.status, 302);
        assert.strictEqual(v.headers.get('location'), `https://openvibe.media/v/6026?download=1&name=${encodeURIComponent(base)}`);
        assert.strictEqual(v.headers.get('cache-control'), 'private, no-store');
    });

    await check('a clip: its menu and files', async () => {
        const page = await t.get('/c/505');
        assert.ok(page.text.includes('href="/c/505/download/video"') && page.text.includes('href="/c/505/download/all.zip"'));
        assert.ok(!page.text.includes('/c/505/download/transcript.txt'), 'no transcript row without one');
        const info = (await t.get('/c/505/download/info.json')).json();
        assert.deepStrictEqual([info.clip_id, info.recording.id, info.recording.from_second, info.recording.url], [505, 6026, 871.5, 'https://openvibe.video/v/6026']);
        assert.strictEqual((await t.get('/c/505/download/chat.txt')).status, 404, 'no chat file for a clip');
        assert.strictEqual((await t.get('/c/505/download/transcript.txt')).status, 404, 'nothing to transcribe');
        const v = await t.get('/c/505/download/video');
        assert.strictEqual(v.headers.get('location'), `https://openvibe.media/c/505?download=1&name=${encodeURIComponent('Clip from stream - Maticus - 2026-10-26')}`);
    });

    await check('a clip revoked after the cached read: no chapter metadata or download row (07:07)', async () => {
        live.clips[505].visibility = 'private';
        const page = await t.get('/c/505');
        assert.ok(!page.text.includes('/c/505/download/video'), 'no download row for a revoked clip');
        assert.ok(!page.text.includes('<track kind="chapters"'), 'no chapters track for a revoked clip');
        assert.ok(!page.text.includes('Birds at the feeder'), 'no chapter metadata for a revoked clip');
        live.clips[505].visibility = 'public';
    });

    await check('a clip re-cut after the cached read: chapters follow the fresh window (07:20)', async () => {
        live.clips[505].start_time = 100;   // the trim moved: the 900 s moment falls outside the cut
        try {
            const page = await t.get('/c/505');
            assert.ok(!page.text.includes('A robot drives by'), 'no in-window chapter from the old cut');
        } finally { live.clips[505].start_time = 871.5; }
    });

    await check('a corrected source start: the share-link conversion follows the fresh source (07:29)', async () => {
        const started = live.vods[6026].stream_started_at;
        live.vods[6026].stream_started_at = '2026-10-26 20:55:19';   // corrected +100 s after the cached read
        try {
            const res = await t.get('/c/505?t=2026-10-26T21:08:39Z');
            assert.strictEqual(res.status, 200, 'no redirect computed from the stale cached source start');
        } finally { live.vods[6026].stream_started_at = started; }
    });

    await check('a clip re-pointed after the cached read: the full-recording link follows the current source (07:41)', async () => {
        live.clips[505].vod_id = 6030;   // re-pointed at a different (private) recording after caching
        try {
            const page = await t.get('/c/505');
            assert.ok(!page.text.includes('/v/6026?t=871.5'), 'no full-recording link built from the cached source');
            assert.ok(!page.text.includes('ovv-full-rec'), 'no full-recording button while the current source is unreadable');
            assert.ok(!page.text.includes('/c/505/download/video'), 'no download offers while the linked source is unreadable');
            assert.ok(!page.text.includes('"isPartOf"'), 'JSON-LD omits partOf entirely while the current source is unreadable -- no link the page itself hides (08:58)');
        } finally { live.clips[505].vod_id = 6026; }
    });

    await check('a private recording: its owner downloads it (a signed link), anyone else finds nothing', async () => {
        assert.strictEqual((await t.get('/v/6030/download/transcript.txt')).status, 404);
        assert.strictEqual((await t.get('/v/6030/download/video', { as: sam })).status, 404);
        const mine = await t.get('/v/6030/download/transcript.txt', { as: maticus });
        assert.strictEqual(mine.status, 200);
        assert.strictEqual(mine.headers.get('cache-control'), 'private, no-store');
        // Anonymous public bytes revalidate (06:56): never a five-minute shared-cache
        // window for a translation or archive after revocation.
        const pubTxt = await t.get('/v/6026/download/transcript.txt');
        assert.strictEqual(pubTxt.headers.get('cache-control'), 'public, no-cache', 'anonymous public text must revalidate');
        const pubZip = await t.get('/v/6026/download/all.zip');
        assert.strictEqual(pubZip.headers.get('cache-control'), 'public, no-cache', 'the anonymous public ZIP must revalidate');
        assert.ok(mine.text.includes('[0:01] secret'));
        const chs = await t.get('/v/6030/download/chapters.txt', { as: maticus });
        assert.strictEqual(chs.text, '0:00 Start\n0:05 Private moment\n', 'its chapters, read from Live as the owner');
        const v = await t.get('/v/6030/download/video', { as: maticus });
        assert.ok(/^https:\/\/openvibe\.media\/v\/6030\?exp=1&sig=s&download=1/.test(v.headers.get('location')), v.headers.get('location'));
        const page = await t.get('/v/6030', { as: maticus });
        assert.ok(page.text.includes('Private moment'), 'the owner\'s page shows its chapters too');
        // Renamed owner (re-check 10:57): same subject, new username — private downloads and the ZIP
        // follow the subject gate, not the cached username read; a squatter on the freed name gets 404.
        const renamed = { ...maticus, username: 'Maticus2' };
        const rchs = await t.get('/v/6030/download/chapters.txt', { as: renamed });
        assert.strictEqual(rchs.status, 200, 'the renamed owner downloads private chapters');
        assert.strictEqual(rchs.headers.get('cache-control'), 'private, no-store', 'renamed-owner chapters are never shared-cached');
        assert.ok(rchs.text.includes('Private moment'), 'renamed-owner chapters carry the private moments, read as the owner');
        const rzip = await t.get('/v/6030/download/all.zip', { as: renamed });
        assert.strictEqual(rzip.status, 200, 'the renamed owner downloads the ZIP');
        assert.strictEqual(rzip.headers.get('cache-control'), 'private, no-store', 'the renamed owner\'s ZIP is never shared-cached');
        const rfiles = unzip(rzip.buffer);
        const rname = Object.keys(rfiles).find((k) => k.endsWith('.chapters.txt'));
        assert.ok(rname && rfiles[rname].toString().includes('Private moment'), 'the renamed owner\'s ZIP carries the private chapters');
        const squatter = t.network.addUser('Maticus');
        assert.strictEqual((await t.get('/v/6030/download/chapters.txt', { as: squatter })).status, 404, 'the username squatter finds no private download');
    });

    await check('a share revoked during ZIP assembly receives no archive (07:07)', async () => {
        let release;
        let enteredResolve;
        thumbHold = { wait: new Promise((r) => { release = r; }), entered: () => enteredResolve && enteredResolve() };
        const entered = new Promise((r) => { enteredResolve = r; });
        const pending = t.get('/v/6026/download/all.zip');
        await entered;   // assembly is under way (cover fetch in flight)
        live.vods[6026].visibility = 'private';   // revoked mid-assembly
        release();
        thumbHold = null;
        const res = await pending;
        assert.strictEqual(res.status, 404, 'the completed archive is not sent after revocation');
        live.vods[6026].visibility = 'public';
    });

    await check('a share revoked during assembly: no translated file and no info.json (07:20)', async () => {
        // Both sends assemble behind the language-inventory probe (textFiles for info.json,
        // the per-file route for a translated track): hold it, revoke, release.
        const realLangs = t.ctx.videoAi && t.ctx.videoAi.objectCaptionLangs;
        let releaseLangs;
        let langsEnteredResolve;
        t.ctx.videoAi = t.ctx.videoAi || {};
        t.ctx.videoAi.objectCaptionLangs = async () => {
            langsEnteredResolve && langsEnteredResolve();
            await new Promise((r) => { releaseLangs = r; });
            return [{ lang: 'en', source_lang: 'en' }, { lang: 'es', source_lang: 'en' }];
        };
        try {
            let langsEntered = new Promise((r) => { langsEnteredResolve = r; });
            const pendingInfo = t.get('/v/6026/download/info.json');
            await langsEntered;
            live.vods[6026].visibility = 'private';
            releaseLangs();
            assert.strictEqual((await pendingInfo).status, 404, 'info.json is not sent after revocation during assembly');
            live.vods[6026].visibility = 'public';   // entry gate must pass; revocation lands mid-read below
            langsEntered = new Promise((r) => { langsEnteredResolve = r; });
            const pendingTr = t.get('/v/6026/download/transcript.es.vtt');
            await langsEntered;
            live.vods[6026].visibility = 'private';
            releaseLangs();
            assert.strictEqual((await pendingTr).status, 404, 'a translated file is not sent after revocation during its read');
        } finally {
            if (realLangs) t.ctx.videoAi.objectCaptionLangs = realLangs; else delete t.ctx.videoAi.objectCaptionLangs;
            live.vods[6026].visibility = 'public';
        }
    });

    await check('source changed during ZIP assembly: the old source\'s archive is not sent (07:52)', async () => {
        let release;
        let enteredResolve;
        thumbHold = { wait: new Promise((r) => { release = r; }), entered: () => enteredResolve && enteredResolve() };
        const entered = new Promise((r) => { enteredResolve = r; });
        const pending = t.get('/c/505/download/all.zip');
        try {
            await entered;   // assembly under way on source 6026 (cover fetch in flight)
            live.clips[505].vod_id = 6031;   // re-pointed mid-assembly at another readable recording
            release();
            assert.strictEqual((await pending).status, 404, 'bytes built from the old source are refused after the change');
        } finally { thumbHold = null; release(); live.clips[505].vod_id = 6026; }
    });

    await check('source object replaced mid-assembly behind the same legacy id: the old object\'s archive is not sent (08:21)', async () => {
        let release;
        let enteredResolve;
        thumbHold = { wait: new Promise((r) => { release = r; }), entered: () => enteredResolve && enteredResolve() };
        const entered = new Promise((r) => { enteredResolve = r; });
        const pending = t.get('/c/505/download/all.zip');
        const origObjectId = live.vods[6026].object_id;
        try {
            await entered;   // assembly under way on the original source object
            live.vods[6026].object_id = 'med_01M37V0D6026ABJECT00000002';   // same legacy id 6026, a replacement object
            release();
            assert.strictEqual((await pending).status, 404, 'bytes built from the replaced object are refused');
        } finally { thumbHold = null; release(); live.vods[6026].object_id = origObjectId; }
    });

    await check('an unlisted recording: files and ZIP download with the link, never shared-cached (re-check)', async () => {
        const txt = await t.get('/v/6031/download/transcript.txt');
        assert.strictEqual(txt.status, 200, `an unlisted transcript downloads (${txt.status})`);
        assert.ok(txt.text.includes('linked secret'));
        assert.strictEqual(txt.headers.get('cache-control'), 'private, no-store', 'unlisted files are never shared-cached');
        const info = await t.get('/v/6031/download/info.json');
        assert.strictEqual(info.status, 200);
        assert.strictEqual(info.headers.get('cache-control'), 'private, no-store', 'unlisted details are never shared-cached');
        const zip = await t.get('/v/6031/download/all.zip');
        assert.strictEqual(zip.status, 200);
        assert.strictEqual(zip.headers.get('cache-control'), 'private, no-store', 'the unlisted ZIP is never shared-cached');
    });

    await check('an unknown file or id is a 404', async () => {
        assert.strictEqual((await t.get('/v/6026/download/secrets.txt')).status, 404);
        assert.strictEqual((await t.get('/v/6026/download/..%2Fetc')).status, 404);
        assert.strictEqual((await t.get('/v/99999/download/info.json')).status, 404);
    });

    await check('a replaced clip uses one current object for video, cue seeks, and download languages', async () => {
        const original = live.clips[506];
        const objA = 'med_01M37V0DA506ABJECT00000001';
        const objB = 'med_01M37V0DB506ABJECT00000002';
        const fileA = 'https://media.test/fixture-clip-a.mp4';
        const fileB = 'https://media.test/fixture-clip-b.mp4';
        const hlsB = 'https://media.test/fixture-clip-b.m3u8';
        const watchId = 'fixture0506';
        const clipA = { ...original, object_id: objA, file_url: fileA,
            ai_transcript_json: [{ start: 1, end: 3, text: 'Synthetic first clip cue' }] };
        const clipB = { ...original, object_id: objB, file_url: fileB, hls_url: hlsB,
            ai_transcript_json: [{ start: 9, end: 11, text: 'Synthetic replacement clip cue' }] };
        live.clips[506] = clipA;
        const realLangs = t.ctx.videoAi.objectCaptionLangs;
        const realResolve = t.ctx.media.watchResolve;
        t.ctx.media.watchResolve = async (id) => id === watchId
            ? { ok: true, data: { kind: 'clip', id: 506 } } : { ok: false };
        t.ctx.videoAi.objectCaptionLangs = async (objectId) => {
            assert.ok(objectId === objA || objectId === objB, 'probe only the known synthetic objects');
            return [{ lang: 'en', source_lang: 'en' }, { lang: objectId === objA ? 'es' : 'fr', source_lang: 'en' }];
        };
        const menuOf = (text) => text.slice(text.indexOf('<details class="ovv-dl"'), text.indexOf('</details>', text.indexOf('<details class="ovv-dl"')));
        const playerOf = (text) => (/<video class="ovv-player"[^>]*>/.exec(text) || [])[0] || '';
        try {
            const first = await t.get('/c/506');
            assert.strictEqual(first.status, 200);
            assert.ok(playerOf(first.text).includes(`src="${fileA}"`), 'the legacy playback starts with object A');
            assert.match(first.text, /data-ovv-seek="1"[^>]*>[^]*?Synthetic first clip cue/);
            assert.ok(menuOf(first.text).includes('href="/c/506/download/transcript.es.vtt"'), 'object A lists Spanish');

            live.clips[506] = clipB; // Same legacy id; the catalog could still hold object A.
            const second = await t.get('/c/506');
            assert.strictEqual(second.status, 200);
            assert.ok(menuOf(second.text).includes('href="/c/506/download/transcript.fr.vtt"'), 'object B lists French');
            assert.ok(!menuOf(second.text).includes('transcript.es.vtt'), 'no stale Spanish link the download route would 404');
            assert.ok(playerOf(second.text).includes(`src="${fileB}"`), 'the replacement transcript and player use the same current object');
            assert.ok(playerOf(second.text).includes(`data-ovv-hls="${hlsB}"`), 'the replacement HLS belongs to the same player');
            assert.match(second.text, /data-ovv-seek="9"[^>]*>[^]*?Synthetic replacement clip cue/);
            assert.ok(!second.text.includes(fileA) && !second.text.includes('Synthetic first clip cue'), 'no stale object A metadata');

            const watchPath = `/watch?v=${watchId}`;
            live.clips[506] = { ...clipB, watch_id: watchId };
            const numbered = await t.get('/c/506?t=9');
            assert.strictEqual(numbered.status, 301);
            assert.strictEqual(numbered.headers.get('location'), `${watchPath}&t=9`);
            assert.strictEqual(numbered.headers.get('cache-control'), 'private, no-store');
            const watch = await t.get(watchPath);
            assert.strictEqual(watch.status, 200);
            assert.ok(playerOf(watch.text).includes(fileB) && watch.text.includes('Synthetic replacement clip cue'));

            live.clips[506] = { ...live.clips[506], title: 'Unpublished synthetic replacement', visibility: 'private' };
            for (const path of ['/c/506', watchPath]) {
                const revoked = await t.get(path);
                assert.strictEqual(revoked.status, 404, 'a warm earlier response is not access to the clip or its metadata');
                assert.strictEqual(revoked.headers.get('cache-control'), 'private, no-store');
                assert.strictEqual(revoked.headers.get('location'), null);
                if (path === '/c/506') assert.ok(!revoked.text.includes(watchId), 'the numbered 404 does not disclose the watch id');
                assert.ok(!revoked.text.includes(fileA) && !revoked.text.includes(fileB) && !revoked.text.includes('Unpublished synthetic replacement'));
                assert.ok(!revoked.text.includes('Synthetic first clip cue') && !revoked.text.includes('Synthetic replacement clip cue'));
            }
        } finally {
            t.ctx.videoAi.objectCaptionLangs = realLangs;
            t.ctx.media.watchResolve = realResolve;
            live.clips[506] = original;
        }
    });

    await check('a clip: its translations ride the Download menu like a recording\'s (08:21)', async () => {
        const clipObj = 'med_01M37V0DC506ABJECT00000001';
        live.clips[506].object_id = clipObj;
        live.clips[506].ai_transcript_json = [{ start: 0, end: 2, text: 'Hello from the unlisted clip' }];
        t.media.seedCaptions('c', 506, 'es', 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHola desde el clip\n');
        const realLangs = t.ctx.videoAi && t.ctx.videoAi.objectCaptionLangs;
        t.ctx.videoAi = t.ctx.videoAi || {};
        t.ctx.videoAi.objectCaptionLangs = async (objectId) => {
            assert.strictEqual(objectId, clipObj, 'the clip probe asks for the clip payload\'s object');
            return [{ lang: 'en', source_lang: 'en' }, { lang: 'es', source_lang: 'en' }];
        };
        try {
            const page = await t.get('/c/506');
            assert.strictEqual(page.status, 200);
            const menu = page.text.slice(page.text.indexOf('<details class="ovv-dl"'), page.text.indexOf('</details>', page.text.indexOf('<details class="ovv-dl"')));
            assert.ok(menu.includes('href="/c/506/download/transcript.es.vtt"'), 'the clip menu lists the Spanish transcript');
            assert.ok(menu.includes('Transcript (Spanish)'), 'the clip menu names the language');
            const vtt = await t.get('/c/506/download/transcript.es.vtt');
            assert.strictEqual(vtt.status, 200, `the clip Spanish VTT downloads (${vtt.status})`);
            assert.ok(vtt.text.includes('Hola desde el clip'), 'the clip VTT carries the translation');
        } finally {
            if (realLangs) t.ctx.videoAi.objectCaptionLangs = realLangs; else delete t.ctx.videoAi.objectCaptionLangs;
            delete live.clips[506].object_id;
            delete live.clips[506].ai_transcript_json;
        }
    });

    await check('a clip: chapter downloads rebased from its source recording, in the menu and the zip (M40)', async () => {
        const page = await t.get('/c/505');
        assert.strictEqual(page.status, 200);
        const menu = page.text.slice(page.text.indexOf('<details class="ovv-dl"'), page.text.indexOf('</details>', page.text.indexOf('<details class="ovv-dl"')));
        assert.ok(menu.includes('href="/c/505/download/chapters.vtt"'), 'the clip menu lists chapter downloads');
        const vtt = await t.get('/c/505/download/chapters.vtt');
        assert.strictEqual(vtt.status, 200, `the clip chapters.vtt downloads (${vtt.status})`);
        assert.ok(vtt.text.includes('Birds at the feeder'), 'the covering chapter opens the clip downloads');
        assert.ok(vtt.text.includes('00:00:28.500') && vtt.text.includes('robot drives by'), 'the in-window chapter rebases fractionally to 28.5 s (900 - 871.5)');
        const txt = await t.get('/c/505/download/chapters.txt');
        assert.strictEqual(txt.status, 200);
        assert.ok(txt.text.includes('A robot drives by'), 'TXT carries the rebased chapters');
        assert.strictEqual(txt.headers.get('cache-control'), 'public, no-cache', 'public chapter downloads are no-cache: a disconnected cache can never serve them stale after revocation');
        const z = await t.get('/c/505/download/all.zip');
        assert.strictEqual(z.headers.get('cache-control'), 'public, no-cache', 'the public ZIP is no-cache too');
        assert.strictEqual(z.status, 200);
        const files = unzip(z.buffer);
        const names = Object.keys(files);
        assert.ok(names.some((n) => n.endsWith('.chapters.vtt')), `the zip carries the clip chapters (${names.join(', ')})`);
        const pic = await t.get('/c/505/download/thumbnail');
        assert.strictEqual(pic.status, 200, 'the public clip thumbnail downloads');
        assert.strictEqual(pic.headers.get('cache-control'), 'public, no-cache', 'the public thumbnail is no-cache, never shared-served stale after revocation');
        const etag = pic.headers.get('etag');
        if (etag) {
            // A conditional request is answered by origin under the same policy (no-cache means a shared
            // cache must revalidate before it may serve anything, so a fresh copy cannot outlive revocation).
            const cond = await t.get('/c/505/download/thumbnail', { headers: { 'if-none-match': etag } });
            assert.ok(cond.status === 200 || cond.status === 304, 'origin answers the conditional thumbnail request');
            assert.strictEqual(cond.headers.get('cache-control'), 'public, no-cache', 'and under the same no-cache policy');
        }
        assert.strictEqual((await t.get('/c/999/download/chapters.vtt')).status, 404, 'an unknown clip 404s');
        // Revoked source access (re-check 10:57): the chapters above warmed every cache while the
        // source was public; once Live says the source is private, a guest's clip downloads and ZIP
        // are gone, and the source owner still reads them, private no-store.
        live.vods[6026].creator_subject_id = maticus.subject;   // as Live's overlay sends it
        live.vods[6026].visibility = 'private';
        assert.strictEqual((await t.get('/c/505/download/chapters.txt')).status, 404, 'a guest finds no clip chapters once the source is private');
        assert.strictEqual((await t.get('/c/505/download/all.zip')).status, 404, 'a guest finds no clip ZIP once the source is private');
        const srcOwn = await t.get('/c/505/download/chapters.txt', { as: maticus });
        assert.strictEqual(srcOwn.status, 200, 'the source owner still downloads the clip chapters');
        assert.strictEqual(srcOwn.headers.get('cache-control'), 'private, no-store', 'source-owner downloads are never shared-cached');
        assert.strictEqual((await t.get('/c/505/download/thumbnail')).status, 404, 'a guest finds no clip thumbnail once the source is private');
        const picOwn = await t.get('/c/505/download/thumbnail', { as: maticus });
        assert.strictEqual(picOwn.status, 200, 'the source owner still downloads the clip thumbnail');
        assert.strictEqual(picOwn.headers.get('cache-control'), 'private, no-store', 'source-owner thumbnails are never shared-cached');
        live.vods[6026].visibility = 'public';
        // Unlisted clip (re-check): downloads serve, but never with a shared cache header.
        const unl = await t.get('/c/506/download/chapters.txt');
        assert.strictEqual(unl.status, 200, 'an unlisted clip\'s chapters download with the link');
        assert.strictEqual(unl.headers.get('cache-control'), 'private, no-store', 'unlisted downloads are never shared-cached');
        const unlZip = await t.get('/c/506/download/all.zip');
        assert.strictEqual(unlZip.headers.get('cache-control'), 'private, no-store', 'the unlisted ZIP is never shared-cached');
    });

    await check('translated transcript downloads: stored language in every format, unstored 404s, menu lists it (M37)', async () => {
        t.media.objects.set('med_01M37V0D6026ABJECT00000001', {
            id: 'med_01M37V0D6026ABJECT00000001', app_id: 'live', legacy_ref: 'legacy:live:vod:6026',
            visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/webm', size_bytes: 10,
            content_hash: 'x', owner_subject: 'user:Maticus', filename: 'vod6026.webm', created_at: '2026-10-26T10:00:00.000Z',
        });
        t.media.seedCaptions('v', 6026, 'es', 'WEBVTT\n\n00:00:11.000 --> 00:00:14.500\nQué pasa, chicos\n\n00:00:20.000 --> 00:00:22.000\nFish &amp; chips &lt;3\n');
        t.media.seedCaptions('v', 6026, 'zh-Hant-TW', 'WEBVTT\n\n00:00:11.000 --> 00:00:14.500\n大家好\n');
        const probeTokens = [];
        const realLangs = t.ctx.videoAi && t.ctx.videoAi.objectCaptionLangs;
        t.ctx.videoAi = t.ctx.videoAi || {};
        t.ctx.videoAi.objectCaptionLangs = async (objectId, token) => {
            probeTokens.push(token || null);
            assert.ok(['med_01M37V0D6026ABJECT00000001', 'med_01M37V0D6030ABJECT00000003'].includes(objectId), `the probe asks for the payload's object (${objectId})`);
            return [{ lang: 'en', source_lang: 'en' }, { lang: 'es', source_lang: 'en' }, { lang: 'zh-Hant-TW', source_lang: 'en' }];
        };
        try {
            const vtt = await t.get('/v/6026/download/transcript.es.vtt');
            assert.strictEqual(vtt.status, 200, `the es VTT downloads (${vtt.status})`);
            assert.ok(vtt.text.includes('Qué pasa, chicos'), 'the VTT carries the translation');
            assert.ok(vtt.text.includes('Fish &amp; chips &lt;3') && !vtt.text.includes('&amp;amp;'), 'entities decode once, then re-escape once');
            assert.ok((vtt.headers.get('content-disposition') || '').includes('transcript.es.vtt'), 'the file is named for its language');
            const srt = await t.get('/v/6026/download/transcript.es.srt');
            assert.strictEqual(srt.status, 200);
            assert.ok(srt.text.includes('1\n00:00:11,000 --> 00:00:14,500\nQué pasa, chicos'), 'SRT carries the translation as numbered cues');
            const txt = await t.get('/v/6026/download/transcript.es.txt');
            assert.strictEqual(txt.status, 200);
            assert.ok(txt.text.includes('Fish & chips <3'), 'TXT carries the decoded translation');
            assert.strictEqual((await t.get('/v/6026/download/transcript.fr.vtt')).status, 404, 'an unstored language 404s, never the source relabelled');
            const src = await t.get('/v/6026/download/transcript.vtt');
            assert.strictEqual(src.status, 200);
            assert.ok(src.text.includes('What is up'), 'the source download is unchanged');
            const page = await t.get('/v/6026');
            assert.strictEqual(page.status, 200);
            const menu = page.text.slice(page.text.indexOf('<details class="ovv-dl"'), page.text.indexOf('</details>', page.text.indexOf('<details class="ovv-dl"')));
            assert.ok(menu.includes('href="/v/6026/download/transcript.es.vtt"'), 'the menu lists the Spanish transcript');
            assert.ok(menu.includes('Transcript (Spanish)'), 'the menu names the language');
            const zres = await t.get('/v/6026/download/all.zip');
            assert.strictEqual(zres.status, 200, `the ZIP downloads (${zres.status})`);
            const zfiles = unzip(zres.buffer);
            assert.ok(Object.keys(zfiles).some((n) => n.endsWith('.transcript.es.vtt')), 'the ZIP carries the Spanish transcript');
            assert.ok(Object.keys(zfiles).some((n) => n.endsWith('.transcript.es.srt')), '...in every format');
            assert.ok(zfiles[Object.keys(zfiles).find((n) => n.endsWith('.transcript.es.vtt'))].includes('Qué pasa, chicos'), 'the zipped Spanish VTT carries the translation');
            // Script+region tags (05:45): the menu and ZIP offer zh-Hant-TW, so the direct
            // route must serve it too -- one canonical validator on every path.
            assert.ok(menu.includes('href="/v/6026/download/transcript.zh-Hant-TW.vtt"'), 'the menu lists the zh-Hant-TW transcript');
            const zh = await t.get('/v/6026/download/transcript.zh-Hant-TW.vtt');
            assert.strictEqual(zh.status, 200, `the zh-Hant-TW VTT downloads (${zh.status})`);
            assert.ok(zh.text.includes('大家好'), 'the direct zh-Hant-TW download carries the translation');
            assert.ok(Object.keys(zfiles).some((n) => n.endsWith('.transcript.zh-Hant-TW.vtt')), 'the ZIP carries the zh-Hant-TW transcript');
            // Revoked inventory (20:53): the same probe the routes use comes back empty --
            // the ZIP drops the translations but keeps the source transcript.
            t.ctx.videoAi.objectCaptionLangs = async () => [];
            const zres2 = await t.get('/v/6026/download/all.zip');
            assert.strictEqual(zres2.status, 200);
            const znames2 = Object.keys(unzip(zres2.buffer));
            assert.ok(!znames2.some((n) => n.includes('.transcript.es.')), 'revoked inventory: no translated transcripts in the ZIP');
            assert.ok(znames2.some((n) => n.endsWith('.transcript.vtt')), 'the source transcript still zips');
            t.ctx.videoAi.objectCaptionLangs = async (objectId, token) => {
                probeTokens.push(token || null);
                return [{ lang: 'en', source_lang: 'en' }, { lang: 'es', source_lang: 'en' }];
            };

            // Real tenant boundary on the stub: the media-hub tenant cannot resolve the live-owned
            // object (the old service-token resolver silently failed here in production).
            const svc = { Authorization: `Bearer ${SERVICE_TOKEN}` };
            assert.strictEqual((await fetch(`${t.media.url}/api/v2/media-hub/objects/${encodeURIComponent('legacy:live:vod:6026')}`, { headers: svc })).status, 404, 'cross-tenant resolve is refused');
            assert.strictEqual((await fetch(`${t.media.url}/api/v2/live/objects/${encodeURIComponent('legacy:live:vod:6026')}`, { headers: svc })).status, 200, 'the owning tenant resolves it');

            // Restricted (private) item: anonymous and stranger get nothing; the owner, probing as
            // themselves, downloads the translation.
            t.media.objects.set('med_01M37V0D6030ABJECT00000003', {
                id: 'med_01M37V0D6030ABJECT00000003', app_id: 'live', legacy_ref: 'legacy:live:vod:6030',
                visibility: 'private', lifecycle_status: 'ready', mime_type: 'video/webm', size_bytes: 10,
                content_hash: 'x', owner_subject: 'user:Maticus', filename: 'vod6030.webm', created_at: '2026-10-26T10:00:00.000Z',
            });
            t.media.seedCaptions('v', 6030, 'es', 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nSecreto traducido\n', 'private');
            assert.strictEqual((await t.get('/v/6030/download/transcript.es.vtt')).status, 404, 'anonymous finds no translation of a private recording');
            const asOwner = await t.get('/v/6030/download/transcript.es.vtt', { as: maticus });
            assert.strictEqual(asOwner.status, 200, `the owner downloads the private translation (${asOwner.status})`);
            assert.ok(asOwner.text.includes('Secreto traducido'));
            assert.strictEqual((await t.get('/v/6030/download/transcript.es.vtt', { as: sam })).status, 404, 'a stranger finds no translation of a private recording');
            assert.ok(probeTokens.some(Boolean), 'the private probe rode the viewer token');
            // Without the projection (pre-M41 Live shape) translations degrade away entirely.
            assert.deepStrictEqual(await dl.translationEntriesFor({ videoAi: t.ctx.videoAi }, 'vod', { id: 6026 }, null), [], 'no projected object id -> no translations, never a guess');
        } finally {
            if (realLangs) t.ctx.videoAi.objectCaptionLangs = realLangs; else delete t.ctx.videoAi.objectCaptionLangs;
        }
    });

    await check('a restricted caption on a public-shaped detail: viewer bytes are private no-store (re-check 10:57)', async () => {
        // Live's detail for 6026 says public (the shape every earlier check warmed), but the stored
        // Spanish track is restricted in Media: only a viewer's token reads it, so its bytes must
        // never carry a shared cache header.
        t.media.seedCaptions('v', 6026, 'es', 'WEBVTT\n\n00:00:11.000 --> 00:00:14.500\nQué pasa, chicos\n', 'private');
        const realLangs = t.ctx.videoAi && t.ctx.videoAi.objectCaptionLangs;
        t.ctx.videoAi = t.ctx.videoAi || {};
        t.ctx.videoAi.objectCaptionLangs = async () => [{ lang: 'en', source_lang: 'en' }, { lang: 'es', source_lang: 'en' }];
        try {
            assert.strictEqual((await t.get('/v/6026/download/transcript.es.vtt')).status, 404, 'anonymous finds no restricted caption');
            const mine = await t.get('/v/6026/download/transcript.es.vtt', { as: maticus });
            assert.strictEqual(mine.status, 200, `the viewer downloads the restricted caption (${mine.status})`);
            assert.ok(mine.text.includes('Qué pasa, chicos'));
            assert.strictEqual(mine.headers.get('cache-control'), 'private, no-store', 'viewer-authorized caption bytes are never shared-cached, whatever the detail says');
        } finally {
            if (realLangs) t.ctx.videoAi.objectCaptionLangs = realLangs; else delete t.ctx.videoAi.objectCaptionLangs;
        }
    });

    await t.close();
    await live.close();
    done();
})();
