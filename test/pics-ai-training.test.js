'use strict';
/**
 * "Use my public posts for AI training" on OpenVibe.Pics (server/pics/ai-training.js, MEDIAHUB_PICS_AI_TRAINING_SIGNALS).
 * Through the real routes, a stand-in Network (POST /internal/ai-training/check, test/helpers/mocks.js) and signed
 * Events deliveries on POST /internal/events:
 *   off    the picture page, its album and its files say noai, noimageai; the page stays index, follow
 *   on     nothing changes
 *   files  use only the answer already kept: never a wait, at most one check per person, off until known
 *   304    a copy kept while the person was on, revalidated after they turn off, gets noai, noimageai
 *   events an off applies at once with no call; a repeated or older event is stale
 *   down   Network not answering is off; the clock moved past the recheck keeps the files' last answer
 *   switch off, nothing changes and Network is never asked
 */
const assert = require('assert');
const http = require('http');
const sharp = require('sharp');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/boot');

const SECRET = 'p'.repeat(48);
const SAME = { 'sec-fetch-site': 'same-origin' };

function hostClient(t) {
    return (p, o = {}) => new Promise((resolve, reject) => {
        const headers = { Host: 'openvibe.pics', ...(o.headers || {}) };
        if (o.as) headers.cookie = t.signIn(o.as);
        const body = o.json !== undefined ? Buffer.from(JSON.stringify(o.json)) : null;
        if (body) { headers['content-type'] = 'application/json'; headers['content-length'] = String(body.length); }
        const u = new URL(t.base + p);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: o.method || (body ? 'POST' : 'GET'), headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

const png = (color) => sharp({ create: { width: 400, height: 300, channels: 3, background: color } }).png().toBuffer();
const robotsMeta = (text) => (/<meta name="robots" content="([^"]*)"/.exec(text) || [])[1] || '';
const saysNoAi = (value) => /\bnoai\b/.test(String(value || '')) && /\bnoimageai\b/.test(String(value || ''));

async function publishedPicture(t, get, user, color, title) {
    const out = await t.ctx.pics.upload({ requester: `user:${user.subject}` }, { buffer: await png(color), name: `${title}.png` }, { title });
    assert.ok(out.ok, JSON.stringify(out));
    const pub = await get(`/api/v1/images/${out.image.slug}/publication`, { as: user, json: { listed: true }, headers: SAME });
    assert.equal(pub.status, 200, pub.text);
    return out.image;
}

(async () => {
    let clock = Date.parse('2026-12-24T10:00:00Z');
    const t = await boot({ now: () => clock, env: { MEDIAHUB_PICS_AI_TRAINING_SIGNALS: '1', MEDIAHUB_EVENTS_SECRET: SECRET } });
    const get = hostClient(t);
    const net = t.network;
    const off = net.addUser('notraining');
    const on = net.addUser('trainingok');
    const later = net.addUser('latecomer');
    const quiet = net.addUser('networkdown');
    const kept = net.addUser('keptcopy');
    net.setAiTraining(off.subject, false, 2);
    const checks = () => net.aiTrainingChecks.length;
    const asked = (subject) => net.aiTrainingChecks.filter((batch) => batch.includes(subject)).length;
    const deliver = (payload, { source = 'network' } = {}) => {
        const body = Buffer.from(JSON.stringify({ event: { event_id: `evt_${Math.random().toString(16).slice(2)}`, event_type: 'network.ai_training.changed', version: 1, source, occurred_at: new Date(clock).toISOString(), payload } }));
        return t.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
    };
    try {
        const offPic = await publishedPicture(t, get, off, '#123', 'Harbour');
        const onPic = await publishedPicture(t, get, on, '#456', 'Meadow');
        const latePic = await publishedPicture(t, get, later, '#789', 'Dunes');
        const quietPic = await publishedPicture(t, get, quiet, '#9ab', 'Ridge');
        const keptPic = await publishedPicture(t, get, kept, '#cde', 'Cliffs');

        await check('the person is off: the page says noai in its header and meta, and stays public and searchable', async () => {
            const page = await get(`/i/${offPic.slug}`);
            assert.equal(page.status, 200, page.text.slice(0, 300));
            assert.ok(saysNoAi(page.headers['x-robots-tag']), `header: ${page.headers['x-robots-tag']}`);
            const meta = robotsMeta(page.text);
            assert.ok(saysNoAi(meta), `meta: ${meta}`);
            assert.ok(/^index, follow\b/.test(meta) && !/noindex/.test(meta), `still index, follow: ${meta}`);
            assert.ok(page.text.includes('ImageObject'), 'still described for search');
            assert.ok((await get('/sitemap.xml')).text.includes(`/i/${offPic.slug}`), 'still in the sitemap');
            assert.ok((await get('/')).text.includes('Harbour'), 'still in the gallery');
            assert.equal(asked(off.subject), 1, 'one check for the person');
        });

        await check('the person is off: the picture, its sizes and its thumbnail say noai, noimageai, from the kept answer', async () => {
            const before = checks();
            for (const p of [`/i/${offPic.slug}.png`, `/i/${offPic.slug}/w/320.webp`, `/i/${offPic.slug}/thumb.webp`]) {
                const file = await get(p);
                assert.equal(file.status, 200, `${p}: ${file.status}`);
                assert.equal(file.headers['x-robots-tag'], 'noindex, noai, noimageai', p);
            }
            assert.equal(checks(), before, 'the files asked Network nothing');
        });

        await check('the twin: the Markdown copy, asked by Accept or by .md, says ai-train=no and noai', async () => {
            const twin = await get(`/i/${offPic.slug}`, { headers: { accept: 'text/markdown' } });
            assert.equal(twin.status, 200);
            assert.ok(/text\/markdown/.test(twin.headers['content-type']), twin.headers['content-type']);
            assert.ok(/ai-train=no/.test(twin.headers['content-signal'] || ''), `Content-Signal: ${twin.headers['content-signal']}`);
            assert.ok(/signal: search=yes, ai-input=yes, ai-train=no/.test(twin.text), twin.text.slice(0, 200));
            assert.ok(saysNoAi(twin.headers['x-robots-tag']), `header: ${twin.headers['x-robots-tag']}`);
            const onTwin = await get(`/i/${onPic.slug}`, { headers: { accept: 'text/markdown' } });
            assert.ok(/ai-train=yes/.test(onTwin.text) && !/ai-train=no/.test(onTwin.headers['content-signal'] || ''), 'the on person keeps yes');
            const md = await get(`/i/${offPic.slug}.md`);
            assert.equal(md.status, 200, md.text.slice(0, 200));
            assert.ok(/ai-train=no/.test(md.headers['content-signal'] || ''), `Content-Signal: ${md.headers['content-signal']}`);
            assert.ok(saysNoAi(md.headers['x-robots-tag']), `header: ${md.headers['x-robots-tag']}`);
        });

        await check('the album of a person who is off says noai too', async () => {
            const made = await t.ctx.pics.createAlbum(`user:${off.subject}`, { title: 'Coast' });
            const album = made.album || made;
            await t.ctx.pics.addToAlbum(album, offPic);
            const page = await get(`/a/${album.slug}`, { as: off });
            assert.equal(page.status, 200, page.text.slice(0, 300));
            assert.ok(saysNoAi(page.headers['x-robots-tag']), `header: ${page.headers['x-robots-tag']}`);
            assert.ok(saysNoAi(robotsMeta(page.text)));
        });

        await check('the person is on: nothing changes', async () => {
            const page = await get(`/i/${onPic.slug}`);
            assert.equal(page.status, 200);
            assert.ok(!page.headers['x-robots-tag'], `header: ${page.headers['x-robots-tag']}`);
            assert.equal(robotsMeta(page.text), 'index, follow');
            assert.equal((await get(`/i/${onPic.slug}.png`)).headers['x-robots-tag'], 'noindex');
        });

        await check('a person not known yet: two files at once make one check, and both say no while it runs', async () => {
            const before = asked(later.subject);
            // Network keeps its answer back until both files are served, so the check is on its way for both however
            // slowly the runner resizes the thumbnail.
            const release = net.holdAiTraining();
            let x;
            let y;
            try {
                [x, y] = await Promise.all([get(`/i/${latePic.slug}.png`), get(`/i/${latePic.slug}/thumb.webp`)]);
            } finally {
                release();
            }
            assert.equal(x.headers['x-robots-tag'], 'noindex, noai, noimageai');
            assert.equal(y.headers['x-robots-tag'], 'noindex, noai, noimageai');
            // Joins the check on its way (or reads its kept answer): no second check.
            assert.equal(await t.ctx.picsAiTraining.mayTrain(`user:${later.subject}`), true);
            assert.equal(asked(later.subject) - before, 1, 'one check for both');
            assert.equal((await get(`/i/${latePic.slug}.png`)).headers['x-robots-tag'], 'noindex', 'known now: on');
        });

        await check('an off event applies at once with no call; the same event again and an older on are stale', async () => {
            const before = checks();
            const r = await deliver({ subject_id: on.subject, use_for_training: false, revision: 5 });
            assert.equal(r.status, 200, r.text);
            assert.equal(r.json().outcome, 'applied');
            assert.equal((await get(`/i/${onPic.slug}.png`)).headers['x-robots-tag'], 'noindex, noai, noimageai');
            assert.ok(saysNoAi((await get(`/i/${onPic.slug}`)).headers['x-robots-tag']));
            assert.equal(checks(), before, 'no Network call');
            assert.equal((await deliver({ subject_id: on.subject, use_for_training: false, revision: 5 })).json().outcome, 'stale');
            assert.equal((await deliver({ subject_id: on.subject, use_for_training: true, revision: 3 })).json().outcome, 'stale');
            assert.equal((await get(`/i/${onPic.slug}.png`)).headers['x-robots-tag'], 'noindex, noai, noimageai', 'the late on did not bring it back');
            assert.equal((await deliver({ subject_id: on.subject, use_for_training: true, revision: 6 }, { source: 'chat' })).json().outcome, 'ignored:source');
            net.setAiTraining(on.subject, false, 5);
        });

        await check('a copy kept while the person was on: after they turn off, its revalidation (304) says noai, noimageai', async () => {
            assert.equal((await get(`/i/${keptPic.slug}`)).status, 200);
            const first = await get(`/i/${keptPic.slug}.png`);
            assert.equal(first.headers['x-robots-tag'], 'noindex');
            assert.ok(first.headers.etag, 'the file has a tag');
            const before = checks();
            assert.equal((await deliver({ subject_id: kept.subject, use_for_training: false, revision: 3 })).json().outcome, 'applied');
            const again = await get(`/i/${keptPic.slug}.png`, { headers: { 'if-none-match': first.headers.etag } });
            assert.equal(again.status, 304);
            assert.equal(again.headers['x-robots-tag'], 'noindex, noai, noimageai', 'the kept copy learns the person said no');
            assert.equal(checks(), before, 'no Network call');
            net.setAiTraining(kept.subject, false, 3);
        });

        await check('Network not answering: the page says no', async () => {
            net.setAiTrainingDown(true);
            const page = await get(`/i/${quietPic.slug}`);
            assert.equal(page.status, 200);
            assert.ok(saysNoAi(page.headers['x-robots-tag']), `header: ${page.headers['x-robots-tag']}`);
            assert.ok(saysNoAi(robotsMeta(page.text)));
            assert.equal((await get(`/i/${quietPic.slug}.png`)).headers['x-robots-tag'], 'noindex, noai, noimageai');
        });

        await check('past the recheck with Network down: the last answer stands (on stays on, off stays off), one recheck each', async () => {
            clock += 6 * 60 * 1000;
            const before = asked(later.subject);
            const [x, y] = await Promise.all([get(`/i/${latePic.slug}.png`), get(`/i/${latePic.slug}/thumb.webp`)]);
            assert.equal(x.headers['x-robots-tag'], 'noindex', 'on stays on');
            assert.equal(y.headers['x-robots-tag'], 'noindex', 'on stays on');
            assert.equal((await get(`/i/${offPic.slug}.png`)).headers['x-robots-tag'], 'noindex, noai, noimageai', 'off stays off');
            await new Promise((r) => setTimeout(r, 100));
            assert.equal(asked(later.subject) - before, 1, 'one recheck for both files');
            net.setAiTrainingDown(false);
        });

        await check('/llms-full.txt names no picture of the person', async () => {
            const full = await get('/llms-full.txt');
            assert.equal(full.status, 200);
            assert.ok(!full.text.includes(offPic.slug) && !full.text.includes('Harbour'));
        });

        await check('the Events subscription holds the topic only while the switch is on', async () => {
            const { topicsFor } = require('../server/events-consumer');
            assert.ok(topicsFor(t.config).includes('network.ai_training.changed'));
            assert.ok(!topicsFor({ ...t.config, pics: { ...t.config.pics, aiTrainingSignals: false } }).includes('network.ai_training.changed'));
        });
    } finally {
        await t.close();
    }

    const t2 = await boot({ env: { MEDIAHUB_EVENTS_SECRET: SECRET } });
    const get2 = hostClient(t2);
    try {
        await check('switch off (the default): a person who is off changes nothing and Network is never asked', async () => {
            assert.equal(t2.config.pics.aiTrainingSignals, false);
            const person = t2.network.addUser('offbutnoswitch');
            t2.network.setAiTraining(person.subject, false, 9);
            const pic = await publishedPicture(t2, get2, person, '#321', 'Valley');
            const page = await get2(`/i/${pic.slug}`);
            assert.ok(!page.headers['x-robots-tag']);
            assert.equal(robotsMeta(page.text), 'index, follow');
            assert.equal((await get2(`/i/${pic.slug}.png`)).headers['x-robots-tag'], 'noindex');
            const tag = (await get2(`/i/${pic.slug}.png`)).headers.etag;
            const again = await get2(`/i/${pic.slug}.png`, { headers: { 'if-none-match': tag } });
            assert.equal(again.status, 304);
            assert.ok(!again.headers['x-robots-tag'], `the 304 is as before: ${again.headers['x-robots-tag']}`);
            assert.equal(t2.network.aiTrainingChecks.length, 0);
        });
    } finally {
        await t2.close();
    }
    done();
})();
