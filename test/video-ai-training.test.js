'use strict';
/**
 * No AI training, per person, on OpenVibe.Video (server/ai-training.js): with MEDIAHUB_AI_TRAINING_SIGNALS=on, the
 * watch page of a recording, clip or upload, its Markdown twin, and the person's own page /@name say noai, noimageai
 * (robots meta and X-Robots-Tag; the twin ai-train=no) when that person turned off "Use my public posts for AI
 * training" on OpenVibe.Network. The pages stay index, follow. A person who left it on changes nothing; a Network
 * that does not answer says no; a page never waits on Network for it. Switched off, nothing changes and Network is
 * never asked.
 *
 * Network's POST /internal/ai-training/check is a stub here at fetch; the events come signed to /internal/events.
 */
const assert = require('assert');
const http = require('http');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/boot');

const SECRET = 'ai-training-events-secret-0123456789abcdef';
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

/** OpenVibe.Live as a stub: kim's and sam's recordings, a clip sam cut from kim's stream, and one of sam's own. */
function startLive(subjects) {
    const long = { description: 'A long stream with things said about it.', duration_seconds: 3600, created_at: '2026-12-01T10:00:00.000Z',
        stream_started_at: '2026-12-01 10:00:00', visibility: 'public', file_url: 'https://openvibe.media/v/x.mp4', playback_url: 'https://openvibe.media/v/x.mp4' };
    // Rows are built per request: the subjects are the stand-in Network's, filled in once it has the people.
    const vodsNow = () => new Map([
        [701, { ...long, id: 701, stream_id: 91, title: 'Kim streams', username: 'kim', display_name: 'Kim', creator_subject_id: subjects.kim }],
        [702, { ...long, id: 702, stream_id: 92, title: 'Sam streams', username: 'sam', display_name: 'Sam', creator_subject_id: subjects.sam }],
        // Made before Live sent creator_subject_id: the owner is found by name.
        [703, { ...long, id: 703, stream_id: 93, title: 'Lee streams', username: 'lee', display_name: 'Lee' }],
        [704, { ...long, id: 704, stream_id: 94, title: 'Nia streams', username: 'nia', display_name: 'Nia', creator_subject_id: subjects.nia }],
        // Nobody on Network has this name, and Live sent no id: the owner cannot be found.
        [706, { ...long, id: 706, stream_id: 96, title: 'Ghost streams', username: 'ghost', display_name: 'Ghost' }],
        [705, { ...long, id: 705, stream_id: 95, title: 'Ola streams', username: 'ola', display_name: 'Ola', creator_subject_id: subjects.ola }],
        [707, { ...long, id: 707, stream_id: 97, title: 'Pia streams', username: 'pia', display_name: 'Pia', creator_subject_id: subjects.pia }],
    ]);
    const clip = { duration_seconds: 30, created_at: '2026-12-01T11:00:00.000Z', visibility: 'public', status: 'ready', file_url: 'https://openvibe.media/c/x.mp4', playback_url: 'https://openvibe.media/c/x.mp4' };
    const clipsNow = () => new Map([
        [801, { ...clip, id: 801, stream_id: 91, title: 'Sam cut Kim', username: 'sam', source_streamer_username: 'kim', creator_subject_id: subjects.sam, channel_subject_id: subjects.kim }],
        [802, { ...clip, id: 802, stream_id: 92, title: 'Sam cut Sam', username: 'sam', creator_subject_id: subjects.sam }],
        // Cut from a recording, with no source_streamer_username: the streamer is the channel subject / the recording's owner.
        [803, { ...clip, id: 803, stream_id: 91, vod_id: 701, start_time: 60, end_time: 90, title: 'Sam cut Kim unnamed', username: 'sam', creator_subject_id: subjects.sam, channel_subject_id: subjects.kim }],
        [804, { ...clip, id: 804, stream_id: 96, vod_id: 706, start_time: 60, end_time: 90, title: 'Sam cut Ghost', username: 'sam', creator_subject_id: subjects.sam }],
        [805, { ...clip, id: 805, stream_id: 92, vod_id: 702, start_time: 60, end_time: 90, title: 'Sam recut Sam', username: 'sam', creator_subject_id: subjects.sam }],
        // Made before Live sent creator_subject_id: the maker is found by name (as 703), and a name nobody has is no.
        [806, { ...clip, id: 806, stream_id: 93, title: 'Lee cut Lee', username: 'lee' }],
        [807, { ...clip, id: 807, stream_id: 96, title: 'Ghost cut Ghost', username: 'ghost' }],
    ]);
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        req.resume();
        req.on('end', () => {
            const v = /^\/api\/vods\/(\d+)$/.exec(url.pathname);
            if (v) { const row = vodsNow().get(Number(v[1])); if (url.searchParams.get('fresh') === '1') res.setHeader('x-ov-fresh-read', '1'); return row ? json(200, { vod: row, clips: [] }) : json(404, {}); }
            const c = /^\/api\/clips\/(\d+)$/.exec(url.pathname);
            if (c) { const row = clipsNow().get(Number(c[1])); if (url.searchParams.get('fresh') === '1') res.setHeader('x-ov-fresh-read', '1'); return row ? json(200, { clip: row }) : json(404, {}); }
            if (url.pathname === '/api/vods') {
                const who = String(url.searchParams.get('username') || '').toLowerCase();
                return json(200, { vods: [...vodsNow().values()].filter((r) => r.username === who), hasMore: who === 'kim' });
            }
            if (url.pathname === '/api/clips') return json(200, { clips: [] });
            // Live's content feed (/llms-full.txt): its items name the streamer, and for a clip its maker too.
            if (url.pathname === '/api/content/feed') {
                const item = (kind, r) => ({ kind, id: r.id, title: r.title, description: `${r.title}: what was said.`, creator_subject_id: r.creator_subject_id || null,
                    ...(kind === 'clip' ? { channel_subject_id: r.channel_subject_id || r.creator_subject_id || null, ai: false } : {}) });
                return json(200, { items: url.searchParams.get('type') === 'clips' ? [...clipsNow().values()].map((r) => item('clip', r)) : [...vodsNow().values()].map((r) => item('vod', r)), next: null });
            }
            return json(404, { error: 'not found' });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

/** Network's /internal/ai-training/check at fetch: `use` per subject, `down` answers 503, `hold` keeps it waiting. */
function stubCheck() {
    const st = { use: new Map(), revision: new Map(), down: false, hold: null, calls: [], tokens: [], names: [] };
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(String(url));
        if (u.pathname === '/oauth/token') st.tokens.push(String(init.body || ''));
        if (u.pathname === '/internal/identity/resolve') st.names.push(u.searchParams.get('username'));
        if (u.pathname !== '/internal/ai-training/check') return globalThis.fetch(url, init);
        const body = JSON.parse(String(init.body || '{}'));
        st.calls.push(body.subjects);
        if (st.hold) await st.hold;
        if (st.down) return new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } });
        const subjects = {};
        for (const s of body.subjects) if (st.use.has(s)) subjects[s] = { use_for_training: st.use.get(s), revision: st.revision.get(s) || 1 };
        return new Response(JSON.stringify({ subjects, checked_at: new Date().toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    return { st, fetchImpl };
}

function vget(t, p, headers = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(t.base + p);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers: { Host: 'openvibe.video', ...headers } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

const robotsOf = (text) => { const m = /<meta name="robots" content="([^"]*)"/.exec(text); return m ? m[1] : null; };
const says = (r) => ({ status: r.status, robots: robotsOf(r.text), header: String(r.headers['x-robots-tag'] || '') });

function assertNo(r, what) {
    assert.strictEqual(r.status, 200, `${what}: ${r.text.slice(0, 200)}`);
    const robots = robotsOf(r.text);
    assert.ok(/\bnoai\b/.test(robots) && /\bnoimageai\b/.test(robots), `${what}: robots meta says noai (${robots})`);
    assert.ok(/^index, follow\b/.test(robots) && !/noindex/.test(robots), `${what}: still index, follow (${robots})`);
    assert.ok(/\bnoai\b/.test(String(r.headers['x-robots-tag'] || '')), `${what}: X-Robots-Tag says noai (${r.headers['x-robots-tag']})`);
}
function assertYes(r, what) {
    assert.strictEqual(r.status, 200, `${what}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(robotsOf(r.text), 'index, follow', `${what}: the robots meta is as before`);
    assert.ok(!/noai/.test(String(r.headers['x-robots-tag'] || '')), `${what}: no noai header (${r.headers['x-robots-tag']})`);
}
function assertTwinNo(r, what) {
    assert.strictEqual(r.status, 200, `${what}: ${r.text.slice(0, 200)}`);
    assert.match(String(r.headers['content-signal']), /ai-train=no/, `${what}: Content-Signal`);
    assert.match(r.text, /^signal: .*ai-train=no/m, `${what}: frontmatter`);
    assert.match(String(r.headers['x-robots-tag'] || ''), /noai/, `${what}: header`);
}

(async () => {
    const { st, fetchImpl } = stubCheck();
    const people = {};
    const live = await startLive(people);
    const env = (on) => ({ MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_CHAT_URL: live.url,
        MEDIAHUB_EVENTS_SECRET: SECRET, MEDIAHUB_VIDEO_SEARCH: 'off', ...(on ? { MEDIAHUB_AI_TRAINING_SIGNALS: 'on' } : {}) });
    const t = await boot({ fetchImpl, env: env(true) });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const lee = t.network.addUser('lee');
    Object.assign(people, { kim: kim.subject, sam: sam.subject });
    st.use.set(kim.subject, false);
    st.use.set(sam.subject, true);
    st.use.set(lee.subject, true);
    const deliver = (payload) => {
        const event = { event_id: `evt_${Math.random().toString(16).slice(2)}`, event_type: 'network.ai_training.changed', source: 'network', version: 1, at: new Date().toISOString(), payload };
        const body = Buffer.from(JSON.stringify({ event }));
        return t.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
    };
    const upload = async (id, owner, vodId) => {
        t.media.vods.set(vodId, { id: vodId, title: 'Home video', visibility: 'public', bytes: 1000, types: ['video/mp4'], status: 'ready' });
        await t.ctx.s.db.exec(`INSERT INTO video_uploads (id, owner, owner_username, title, description, visibility, media_vod_id, content_type, size_bytes, part_size, parts_expected, parts_received, status, state, created_at, updated_at, ready_at, duration_seconds, views)
            VALUES ($1, $2, $3, 'Home video', 'A long home video with words about it.', 'public', $4, 'video/mp4', 1000, 1000, 1, 1, 'ready', 'active', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', 3600, 0)`,
        [id, owner, owner.slice(5) === kim.subject ? 'kim' : 'sam', vodId]);
    };
    await upload('vup_01J0000000000000000000000K', `user:${kim.subject}`, 961);
    await upload('vup_01J0000000000000000000000S', `user:${sam.subject}`, 962);

    try {
        await check('first paint never waits: a person not known yet says no at once, and is read behind the page', async () => {
            let release;
            st.hold = new Promise((r) => { release = r; });   // Network holds this read
            const started = Date.now();
            const r = await vget(t, '/v/701');
            assert.ok(Date.now() - started < 1500, 'the page did not wait on the check');
            assertNo(r, 'kim, unknown yet');
            await settle();
            assert.deepStrictEqual(st.calls, [[kim.subject]], 'one read, behind the page');
            assertNo(await vget(t, '/v/701'), 'kim, while the read waits');
            assert.strictEqual(st.calls.length, 1, 'no second read while one is on its way');
            st.hold = null;
            release();
            await settle();
        });

        await check('owner off: the recording page, its twin and its header say no; still index, follow', async () => {
            assertNo(await vget(t, '/v/701'), 'kim\'s recording');
            assertTwinNo(await vget(t, '/v/701.md'), 'kim\'s recording twin');
        });

        await check('owner on changes nothing: page, twin and header as with the switch off', async () => {
            await vget(t, '/v/702'); await settle();
            assertYes(await vget(t, '/v/702'), 'sam\'s recording');
            const twin = await vget(t, '/v/702.md');
            assert.strictEqual(twin.status, 200);
            assert.match(String(twin.headers['content-signal']), /ai-train=yes/);
            assert.ok(!/noai/.test(String(twin.headers['x-robots-tag'] || '')));
        });

        await check('a clip says no when its maker or the streamer it was cut from said no', async () => {
            await vget(t, '/c/801'); await vget(t, '/c/802'); await settle();
            assertNo(await vget(t, '/c/801'), 'sam\'s clip of kim\'s stream');
            assertTwinNo(await vget(t, '/c/801.md'), 'its twin');
            assertYes(await vget(t, '/c/802'), 'sam\'s clip of sam\'s stream');
        });

        await check('a clip of a recording with no streamer name: the channel subject and the recording\'s owner still count', async () => {
            const idle = () => t.ctx.aiTraining.idle();
            await vget(t, '/c/803'); await idle();
            assertNo(await vget(t, '/c/803'), 'sam\'s clip of kim\'s recording, no source_streamer_username');
            assertTwinNo(await vget(t, '/c/803.md'), 'its twin');
            await vget(t, '/c/804'); await idle();
            assertNo(await vget(t, '/c/804'), 'a clip of a recording whose owner cannot be found');
            assertTwinNo(await vget(t, '/c/804.md'), 'its twin');
            await vget(t, '/c/805'); await idle();
            assertYes(await vget(t, '/c/805'), 'sam\'s clip of sam\'s own recording');
        });

        await check('an upload follows its uploader', async () => {
            await vget(t, '/u/vup_01J0000000000000000000000K'); await settle();
            assertNo(await vget(t, '/u/vup_01J0000000000000000000000K'), 'kim\'s upload');
            await vget(t, '/u/vup_01J0000000000000000000000S'); await settle();
            assertYes(await vget(t, '/u/vup_01J0000000000000000000000S'), 'sam\'s upload');
        });

        await check('the person\'s own page /@name, every page of it', async () => {
            assertNo(await vget(t, '/@kim'), 'kim\'s page');
            assertNo(await vget(t, '/@kim?page=2'), 'kim\'s page 2');
            assertYes(await vget(t, '/@sam'), 'sam\'s page');
            assertYes(await vget(t, '/@sam?page=2'), 'sam\'s page 2');
        });

        await check('a recording made before Live sent the owner\'s id is read by name', async () => {
            await vget(t, '/v/703'); await settle();
            assertYes(await vget(t, '/v/703'), 'lee\'s older recording');
            await vget(t, '/v/706'); await settle();
            assertNo(await vget(t, '/v/706'), 'a recording whose owner cannot be found');
        });

        await check('a clip made before Live sent the maker\'s id is read by name; its player still has no subject', async () => {
            await vget(t, '/c/806'); await settle();
            const lees = await vget(t, '/c/806');
            assertYes(lees, 'lee\'s older clip');
            // The switch is read by name; the face and the views subject never are (this PR's rule).
            assert.ok(!/data-ovv-subject=/.test(lees.text), 'no player subject from a name');
            await vget(t, '/c/807'); await settle();
            assertNo(await vget(t, '/c/807'), 'a clip whose maker cannot be found');
        });

        await check('an off event applies at once; a repeated or older one changes nothing', async () => {
            st.revision.set(sam.subject, 1);
            const off = await deliver({ subject_id: sam.subject, use_for_training: false, revision: 5 });
            assert.strictEqual(off.json().outcome, 'applied');
            const calls = st.calls.length;
            assertNo(await vget(t, '/v/702'), 'sam, right after the event');
            assertNo(await vget(t, '/c/802'), 'sam\'s clip too');
            assert.strictEqual((await deliver({ subject_id: sam.subject, use_for_training: false, revision: 5 })).json().outcome, 'stale');
            assert.strictEqual((await deliver({ subject_id: sam.subject, use_for_training: true, revision: 4 })).json().outcome, 'stale');
            await settle();
            assertNo(await vget(t, '/v/702'), 'sam stays off after a late "on"');
            assert.ok(st.calls.length - calls <= 1, 'the event needed no Network round per page');
            // Turned on again (newer): believed once the reader answers it, then the page is as before.
            st.use.set(sam.subject, true); st.revision.set(sam.subject, 6);
            assert.strictEqual((await deliver({ subject_id: sam.subject, use_for_training: true, revision: 6 })).json().outcome, 'applied');
            await settle();
            assertYes(await vget(t, '/v/702'), 'sam on again');
        });

        await check('Network not answering says no, on the page and the twin, before and after the failed read', async () => {
            const nia = t.network.addUser('nia');
            people.nia = nia.subject;
            st.use.set(nia.subject, true);
            st.down = true;
            await upload('vup_01J0000000000000000000000N', `user:${nia.subject}`, 963);
            const p = '/u/vup_01J0000000000000000000000N';
            assertNo(await vget(t, p), 'nia, first paint');
            await settle();
            assertNo(await vget(t, p), 'nia, after a 503');
            assertNo(await vget(t, '/v/704'), 'nia\'s recording');
            assertTwinNo(await vget(t, '/v/704.md'), 'nia\'s recording twin');
            st.down = false;
        });

        await check('five loads at once of a person not read yet ask Network once', async () => {
            const ora = t.network.addUser('ora');
            st.use.set(ora.subject, true);
            await upload('vup_01J0000000000000000000000Q', `user:${ora.subject}`, 964);
            await settle(10_100);   // past the reader's quiet time after the 503 above
            const before = st.calls.length;
            let release;
            st.hold = new Promise((r) => { release = r; });
            const rs = await Promise.all([1, 2, 3, 4, 5].map(() => vget(t, '/u/vup_01J0000000000000000000000Q')));
            for (const r of rs) assertNo(r, 'ora, not read yet');
            st.hold = null;
            release();
            await settle();
            assert.deepStrictEqual(st.calls.slice(before), [[ora.subject]]);
            assertYes(await vget(t, '/u/vup_01J0000000000000000000000Q'), 'ora once read');
        });

        await check('an off event while a check is on its way: the late "on" answer does not undo it', async () => {
            const ola = t.network.addUser('ola');
            people.ola = ola.subject;
            st.use.set(ola.subject, true); st.revision.set(ola.subject, 1);
            let release;
            st.hold = new Promise((r) => { release = r; });
            assertNo(await vget(t, '/v/705'), 'ola, not read yet');
            await settle();
            assert.strictEqual((await deliver({ subject_id: ola.subject, use_for_training: false, revision: 2 })).json().outcome, 'applied');
            st.hold = null;
            release();
            await settle();
            assertNo(await vget(t, '/v/705'), 'ola stays off');
            assertTwinNo(await vget(t, '/v/705.md'), 'ola\'s twin');
        });

        await check('a feed refresh learns a "no", then the same revision as an event: the page says no at once', async () => {
            const pia = t.network.addUser('pia');
            people.pia = pia.subject;
            st.use.set(pia.subject, true); st.revision.set(pia.subject, 1);
            await vget(t, '/v/707'); await t.ctx.aiTraining.idle();
            assertYes(await vget(t, '/v/707'), 'pia, read on');
            // Pia turns off; the feed asks Network right then and leaves her out.
            st.use.set(pia.subject, false); st.revision.set(pia.subject, 2);
            assert.ok(!(await vget(t, '/llms-full.txt')).text.includes('Pia streams'), 'the feed leaves pia out');
            // The event for that change comes after: the reader already holds revision 2, so it is stale.
            assert.strictEqual((await deliver({ subject_id: pia.subject, use_for_training: false, revision: 2 })).json().outcome, 'stale');
            assertNo(await vget(t, '/v/707'), 'pia\'s recording after the feed and the stale event');
            assertTwinNo(await vget(t, '/v/707.md'), 'its twin');
        });

        await check('/llms-full.txt leaves out a recording or clip of a person who said no, asked again right then', async () => {
            const full = (await vget(t, '/llms-full.txt')).text;
            for (const title of ['Sam streams', 'Sam cut Sam', 'Nia streams']) assert.ok(full.includes(`### ${title}`), `${title} is listed`);
            // kim and ola said no; sam's clip of kim's stream is kim's too; lee's and the ghost's rows name nobody Live knows.
            for (const title of ['Kim streams', 'Sam cut Kim', 'Ola streams', 'Lee streams', 'Ghost streams']) assert.ok(!full.includes(title), `${title} is left out`);
            assert.ok(!full.includes('Kim streams: what was said.'), 'and so is what they said');
            // Asked now, not from a page's kept answer: sam turns off and the next build leaves sam out.
            st.use.set(sam.subject, false); st.revision.set(sam.subject, 7);
            const again = (await vget(t, '/llms-full.txt')).text;
            assert.ok(!again.includes('Sam streams') && !again.includes('Sam cut Sam'), 'sam left out on the next build');
            // Network down: what the reader last knew stands (sam off at 7, nia on); a failed read is never a yes.
            st.use.set(sam.subject, true); st.revision.set(sam.subject, 8);
            st.down = true;
            const down = (await vget(t, '/llms-full.txt')).text;
            st.down = false;
            assert.ok(!down.includes('Sam streams') && !down.includes('Kim streams'), 'a failed check turns nobody on');
            assert.ok(down.includes('### Nia streams') && down.includes('OpenVibe.Live'), 'the last answers and the site links stay');
            assert.ok((await vget(t, '/llms-full.txt')).text.includes('### Sam streams'), 'sam on again once Network answers');
            // llms.txt stays a list of links, without the people it was filtered by.
            const brief = (await vget(t, '/llms.txt')).text;
            assert.ok(!/usr_/.test(brief), 'no subject ids in llms.txt');
        });

        await check('the token asks Network for network.ai_training.read', async () => {
            assert.ok(st.tokens.some((b) => /audience=openvibe\.network/.test(b) && /scope=network\.ai_training\.read/.test(b)), st.tokens.join('\n'));
        });

        await check('the subscription adds network.ai_training.changed only while the switch is on', async () => {
            const { startSubscriptions } = require('../server/events-consumer');
            const topicsWith = async (on) => {
                const posted = [];
                const fake = async (url, init = {}) => {
                    const u = new URL(String(url));
                    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
                    if (u.pathname === '/oauth/token') return reply(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 300 });
                    if (init.method === 'GET') return reply(200, { subscriptions: [] });
                    posted.push(JSON.parse(init.body).topic_pattern);
                    return reply(201, { id: `sub_${posted.length}` });
                };
                const sub = startSubscriptions({ config: { ...t.config, aiTrainingSignals: on }, port: 1, secret: SECRET, eventsUrl: 'http://events.invalid', fetchImpl: fake, log: { log() {}, warn() {} } });
                await settle(100);
                sub.stop();
                return posted;
            };
            assert.ok((await topicsWith(true)).includes('network.ai_training.changed'));
            assert.ok(!(await topicsWith(false)).includes('network.ai_training.changed'));
        });
    } finally {
        await t.close();
    }

    // Switched off (the default): nothing changes and Network is never asked.
    const off = stubCheck();
    const t2 = await boot({ fetchImpl: off.fetchImpl, env: env(false) });
    try {
        const kim = t2.network.addUser('kim');
        const sam = t2.network.addUser('sam');
        t2.network.addUser('lee');
        Object.assign(people, { kim: kim.subject, sam: sam.subject });
        off.st.use.set(kim.subject, false);
        await check('switched off: a later page of /@name asks Network nothing, as before', async () => {
            assertYes(await vget(t2, '/@sam?page=2'), 'sam\'s page 2');
            await settle();
            assert.deepStrictEqual(off.st.names, [], 'no identity lookup for a later page');
            const full = (await vget(t2, '/llms-full.txt')).text;
            assert.ok(full.includes('Kim streams'), 'llms-full.txt as before');
        });

        await check('switched off: an owner who said no gets the page as before, and Network is not asked', async () => {
            for (const p of ['/v/701', '/c/801', '/@kim']) assertYes(await vget(t2, p), p);
            const twin = await vget(t2, '/v/701.md');
            assert.match(String(twin.headers['content-signal']), /ai-train=yes/);
            await settle();
            assert.deepStrictEqual(off.st.calls, []);
            const body = Buffer.from(JSON.stringify({ event: { event_id: 'evt_off', event_type: 'network.ai_training.changed', source: 'network', version: 1, at: new Date().toISOString(), payload: { subject_id: kim.subject, use_for_training: false, revision: 9 } } }));
            const r = await t2.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            assert.strictEqual(r.json().outcome, 'off', 'no reader on: the outcome main\'s Pics reader gives while off');
            assertYes(await vget(t2, '/v/701'), 'after the event');
        });
    } finally {
        await t2.close();
    }

    // Beside OpenVibe.Pics' reader (server/pics/ai-training.js, MEDIAHUB_PICS_AI_TRAINING_SIGNALS): one event, both told.
    await check('one AI training event reaches both readers that are on, and either switch subscribes to it', async () => {
        const { eachAiTraining } = require('../server/ai-training');
        const said = (out) => ({ enabled: true, applyEvent: () => out });
        assert.strictEqual(eachAiTraining().applyEvent({}), 'off');
        assert.strictEqual(eachAiTraining({ enabled: false, applyEvent: () => 'applied' }).applyEvent({}), 'off', 'a reader that is off is not asked');
        assert.strictEqual(eachAiTraining(said('stale'), said('applied')).applyEvent({}), 'applied');
        assert.strictEqual(eachAiTraining(said('invalid'), said('stale')).applyEvent({}), 'stale');
        assert.strictEqual(eachAiTraining(said('invalid'), said('invalid')).applyEvent({}), 'invalid');

        const { topicsFor } = require('../server/events-consumer');
        const has = (config) => topicsFor(config).includes('network.ai_training.changed');
        assert.ok(has({ pics: { aiTrainingSignals: false }, aiTrainingSignals: true }), 'Video\'s switch alone subscribes');
        assert.ok(has({ pics: { aiTrainingSignals: true }, aiTrainingSignals: false }), 'Pics\' switch alone subscribes');
        assert.ok(!has({ pics: { aiTrainingSignals: false }, aiTrainingSignals: false }), 'both off: no subscription');

        const both = stubCheck();
        const t3 = await boot({ fetchImpl: both.fetchImpl, env: { ...env(true), MEDIAHUB_PICS_AI_TRAINING_SIGNALS: '1' } });
        try {
            const ana = t3.network.addUser('ana');
            both.st.use.set(ana.subject, true);
            // Both readers know ana is on.
            assert.strictEqual(await t3.ctx.picsAiTraining.mayTrain(`user:${ana.subject}`), true, 'Pics: on');
            t3.ctx.aiTraining.trainNow([ana.subject]); await t3.ctx.aiTraining.idle();
            assert.strictEqual(t3.ctx.aiTraining.trainNow([ana.subject]), true, 'Video: on');
            const body = Buffer.from(JSON.stringify({ event: { event_id: 'evt_both', event_type: 'network.ai_training.changed', source: 'network', version: 1, at: new Date().toISOString(), payload: { subject_id: ana.subject, use_for_training: false, revision: 5 } } }));
            const r = await t3.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            assert.strictEqual(r.json().outcome, 'applied');
            assert.strictEqual(t3.ctx.aiTraining.trainNow([ana.subject]), false, 'Video heard the off');
            assert.strictEqual(await t3.ctx.picsAiTraining.mayTrain(`user:${ana.subject}`, { wait: false }), false, 'Pics heard the off');
        } finally {
            await t3.close();
        }
    });
    await live.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
