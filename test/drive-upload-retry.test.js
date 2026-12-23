'use strict';
/**
 * Recoverable drive uploads (plan 154, 12-23).
 *
 * 1. The start answer lists every part as missing. It said `missing: []`, which Shared's transfer engine reads as
 *    "every part arrived": a page upload sent no part and its complete was refused ("parts missing").
 * 2. A complete sent again (its answer lost) answers the same file, never a second copy; two at once reach Media once;
 *    a Media failure lets the next try finish; another person, a binned file and an expired session get nothing.
 * 3. The tray's Try again continues the same upload, through the real page script and the real engine, against this
 *    app: with or without the engine's memory, one tap is one retry, and a failed check is never read as "start fresh".
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./helpers/boot');
const { SAME, bytes, sha256 } = require('./helpers/drive');

const MB = 1024 * 1024;
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    // Media's assemble can be held (two completes at once) or fail once (Media busy), through the app's own fetch.
    // With `repeat`, a complete sent again for a session Media already assembled answers that object, as the real
    // OpenVibe.Media does (the stand-in says 409).
    const media = { hold: null, failNext: false, repeat: false };
    const assembled = new Map();
    const fetchImpl = async (url, o = {}) => {
        const where = new URL(String(url)).pathname;
        if (/\/multipart\/[^/]+\/complete$/.test(where) && (o.method || 'GET') === 'POST') {
            if (media.failNext) { media.failNext = false; return new Response(JSON.stringify({ code: 'media.busy', detail: 'busy' }), { status: 503, headers: { 'content-type': 'application/problem+json' } }); }
            if (media.hold) await media.hold;
            if (media.repeat && assembled.has(where)) return new Response(assembled.get(where), { status: 200, headers: { 'content-type': 'application/json' } });
            const res = await fetch(url, o);
            if (res.ok) assembled.set(where, await res.clone().text());
            return res;
        }
        return fetch(url, o);
    };
    let clock = Date.parse('2026-12-23T10:00:00Z');
    const t = await boot({ fetchImpl, now: () => clock, env: { MEDIAHUB_PART_BYTES: String(5 * MB), MEDIAHUB_MAX_FILE_BYTES: String(20 * MB), MEDIAHUB_UPLOADS_PER_DAY: '100' } });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const db = t.ctx.s.db;
    const api = (p, o = {}) => t.get(p, { as: kim, headers: SAME, ...o });
    const mediaCompletes = () => t.media.requests.filter((r) => r.method === 'POST' && /\/multipart\/[^/]+\/complete$/.test(r.path)).length;
    const filesNamed = async (name) => (await api('/api/v1/files')).json().files.filter((f) => f.name === name);

    /** Start and send every part; answers the upload (not completed). */
    async function sent(name, data = bytes(6 * MB, name), audience) {
        const up = (await api('/api/v1/files', { json: { name, size: data.length, content_type: 'application/octet-stream', audience } })).json().upload;
        for (let n = 1; n <= up.parts_expected; n++) {
            const r = await api(`/api/v1/uploads/${up.id}/parts/${n}`, { method: 'PUT', body: data.subarray((n - 1) * up.part_size, n * up.part_size) });
            assert.strictEqual(r.status, 200, r.text);
        }
        return up;
    }
    const complete = (id, as = kim) => t.get(`/api/v1/uploads/${id}/complete`, { as, json: {}, headers: SAME });

    await check('a new upload says every part is still to send', async () => {
        const r = await api('/api/v1/files', { json: { name: 'new.bin', size: 6 * MB, content_type: 'application/octet-stream' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.deepStrictEqual(r.json().upload.missing, [1, 2]);
    });

    await check('a complete sent again answers the same file, and the resume route says it is complete', async () => {
        const up = await sent('again.bin');
        const first = await complete(up.id);
        assert.strictEqual(first.status, 201, first.text);
        const second = await complete(up.id);
        assert.strictEqual(second.status, 200, second.text);
        assert.strictEqual(second.json().file.id, first.json().file.id);
        assert.strictEqual((await filesNamed('again.bin')).length, 1, 'one file, not two');
        const st = await api(`/api/v1/uploads/${up.id}`);
        assert.strictEqual(st.status, 200, st.text);
        assert.deepStrictEqual([st.json().upload.status, st.json().upload.missing, st.json().upload.file_id], ['complete', [], first.json().file.id]);
        const late = await api(`/api/v1/uploads/${up.id}/parts/1`, { method: 'PUT', body: bytes(5 * MB) });
        assert.strictEqual(late.status, 409, 'a part after the end is refused');
        assert.strictEqual((await complete(up.id, sam)).status, 404, 'another person gets nothing');
        assert.strictEqual((await t.get(`/api/v1/uploads/${up.id}`, { as: sam })).status, 404);
    });

    await check('two completes at once reach Media once and make one file', async () => {
        const up = await sent('twice.bin');
        let release;
        media.hold = new Promise((r) => { release = r; });
        const before = mediaCompletes();
        const both = Promise.all([complete(up.id), sleep(150).then(() => complete(up.id))]);
        await sleep(400);
        release();
        media.hold = null;
        const answers = await both;
        assert.deepStrictEqual(answers.map((a) => a.status).sort(), [201, 409], answers.map((a) => a.text).join(' | '));
        assert.strictEqual(answers.find((a) => a.status === 409).json().code, 'upload.finishing');
        assert.strictEqual(mediaCompletes() - before, 1, 'Media assembled it once');
        assert.strictEqual((await complete(up.id)).status, 200, 'and the next try answers the file');
        assert.strictEqual((await filesNamed('twice.bin')).length, 1);
    });

    await check('a Media failure while finishing lets the next try finish', async () => {
        const up = await sent('busy.bin');
        media.failNext = true;
        const failed = await complete(up.id);
        assert.ok(failed.status >= 400, failed.text);
        const st = await api(`/api/v1/uploads/${up.id}`);
        assert.strictEqual(st.json().upload.status, 'open');
        const again = await complete(up.id);
        assert.strictEqual(again.status, 201, again.text);
    });

    await check('a file deleted since is no answer: the upload is not found', async () => {
        const up = await sent('gone.bin');
        const file = (await complete(up.id)).json().file;
        assert.strictEqual((await api(`/api/v1/files/${file.id}`, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await complete(up.id)).status, 404);
        assert.strictEqual((await api(`/api/v1/uploads/${up.id}`)).status, 404);
    });

    await check('a share chosen since is kept; one the first call never made is made', async () => {
        const up = await sent('shared.bin', undefined, 'private');
        const file = (await complete(up.id)).json().file;
        const audience = () => db.value("SELECT audience FROM shares WHERE kind = 'download' AND resource_id = $1", [file.id]);
        assert.strictEqual(await audience(), 'private');
        await db.exec("UPDATE shares SET audience = 'public' WHERE kind = 'download' AND resource_id = $1", [file.id]);
        assert.strictEqual((await complete(up.id)).status, 200);
        assert.strictEqual(await audience(), 'public', 'the later choice stands');
        await db.exec("DELETE FROM shares WHERE kind = 'download' AND resource_id = $1", [file.id]);
        assert.strictEqual((await complete(up.id)).status, 200);
        assert.strictEqual(await audience(), 'private', 'registered with the upload\'s own audience');
    });

    await check('after the session expires the finished row goes, and its file stays', async () => {
        const a = await sent('old-a.bin');
        const fa = (await complete(a.id)).json().file;
        const b = await sent('old-b.bin');
        await complete(b.id);
        clock += 7 * 3600 * 1000;
        const aborts = () => t.media.requests.filter((r) => r.method === 'DELETE' && /\/multipart\//.test(r.path)).length;
        const before = aborts();
        assert.strictEqual((await api(`/api/v1/uploads/${a.id}`)).status, 404);
        assert.strictEqual(aborts(), before, 'a finished upload is never aborted in Media');
        assert.strictEqual((await api(`/files/${fa.id}/download`)).status, 200, 'the file still downloads');
        await api('/api/v1/files', { json: { name: 'next.bin', size: 10, content_type: 'application/octet-stream' } });
        assert.strictEqual(Number(await db.value('SELECT count(*) FROM mh_uploads WHERE file_id IS NOT NULL AND expires_at <= $1', [new Date(clock).toISOString()])), 0, 'the next upload clears them');
        clock -= 7 * 3600 * 1000;
    });

    await check('a stop between storing the file and marking the upload finished never leaves two files', async () => {
        // Media answers a complete sent again with the same object (OpenVibe.Media server/objects/routes.js), so a
        // claim taken again after a stop reaches a "ready" answer: the file must be stored once, not again.
        const up = await sent('stopped.bin');
        const drive = require('../server/drive/store');
        const mark = drive.setUploadFile;
        drive.setUploadFile = async () => { drive.setUploadFile = mark; throw new Error('connection lost'); };
        const first = await complete(up.id);
        assert.strictEqual(first.status, 500, first.text);
        const objects = () => db.value('SELECT count(*)::int FROM mh_files WHERE object_id = (SELECT object_id FROM mh_uploads WHERE id = $1)', [up.id]);
        // Past the stale-claim window too: a process that stopped there holds its claim until then.
        clock += 11 * 60 * 1000;
        media.repeat = true;
        try {
            const again = await complete(up.id);
            assert.strictEqual(again.status, 201, again.text);
            assert.strictEqual((await complete(up.id)).status, 200);
        } finally { media.repeat = false; clock -= 11 * 60 * 1000; }
        assert.strictEqual((await filesNamed('stopped.bin')).length, 1, 'one file');
        assert.strictEqual(await objects(), 1, 'one drive row for the Media object');
    });

    // ── The page: the real upload.js and Shared's real engine in a DOM, speaking to this app ──
    let linkedom;
    try { linkedom = require('linkedom'); } catch (e) { console.log('drive-upload-retry: page part skipped (no linkedom)'); }
    const cookie = t.signIn(kim);
    function page({ memory, engine = true }) {
        const { document, window } = linkedom.parseHTML('<html><body><div data-drive><form data-upload><input type="file"></form></div></body></html>');
        const net = { lose: 0, failStatus: 0, starts: 0, completes: 0 };
        const call = async (url, o = {}) => {
            const method = o.method || 'GET';
            if (method === 'POST' && url === '/api/v1/files') net.starts += 1;
            if (method === 'GET' && /^\/api\/v1\/uploads\/[^/]+$/.test(url) && net.failStatus) { net.failStatus -= 1; return new Response('{"detail":"busy"}', { status: 500 }); }
            const body = o.body && typeof o.body.arrayBuffer === 'function' ? Buffer.from(await o.body.arrayBuffer()) : o.body;
            const res = await fetch(t.base + url, { method, body, headers: { ...(o.headers || {}), cookie, 'sec-fetch-site': 'same-origin' } });
            if (/\/complete$/.test(url)) {
                net.completes += 1;
                if (net.lose) { net.lose -= 1; await res.arrayBuffer(); throw new TypeError('Failed to fetch'); }   // done there, the answer lost
            }
            return res;
        };
        class XHR {
            open(method, url) { this.method = method; this.url = url; this.headers = {}; this.upload = {}; }
            setRequestHeader(k, v) { this.headers[k] = v; }
            getResponseHeader() { return null; }
            abort() { if (this.onabort) this.onabort(); }
            send(body) {
                call(this.url, { method: this.method, body, headers: this.headers }).then(async (r) => { this.status = r.status; this.responseText = await r.text(); this.onload(); }, () => this.onerror());
            }
        }
        const kept = new Map();
        const localStorage = memory
            ? { getItem: (k) => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) }
            : { getItem() { throw new Error('private window'); }, setItem() { throw new Error('private window'); }, removeItem() {} };
        const ctx = {
            document, window: null, navigator: {}, localStorage, location: { pathname: '/files', href: t.base + '/files' },
            fetch: call, XMLHttpRequest: XHR, AbortController, Response, Promise, JSON, Math, Date, Set, Map, Array, Object, Error, TypeError,
            setTimeout, clearTimeout, performance, Blob, File, Uint8Array, addEventListener() {}, removeEventListener() {},
        };
        ctx.window = ctx;
        vm.createContext(ctx);
        if (engine) vm.runInContext(read('node_modules/openvibe-shared/ov-transfer.js'), ctx);
        vm.runInContext(read('public/js/upload.js'), ctx);
        assert.strictEqual(!!ctx.OVTransfer, engine, 'the engine is on the page when the pin has it');
        const drop = (file) => {
            const ev = new window.Event('drop', { bubbles: true, cancelable: true });
            Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
            document.body.dispatchEvent(ev);
        };
        const row = () => document.querySelector('.dr-tray li:last-child');
        const settled = async () => {
            for (let i = 0; i < 400; i++) {
                const r = row();
                if (r && /is-(done|bad)/.test(r.className) && !/Waiting|%/.test(r.querySelector('.dr-tray-state').textContent)) return r;
                await sleep(25);
            }
            throw new Error(`the tray never settled: ${row() && row().outerHTML}`);
        };
        return { net, drop, settled, document };
    }

    await check('the page uploads a file in parts through the engine', async () => {
        if (!linkedom) return;
        const p = page({ memory: true });
        const data = bytes(6 * MB, 'page-upload');
        p.drop(new File([data], 'page.bin'));
        const r = await p.settled();
        assert.match(r.className, /is-done/, r.outerHTML);
        const id = r.querySelector('a').getAttribute('href').replace('/files/', '');
        assert.strictEqual(sha256((await api(`/files/${id}/download`)).buffer), sha256(data), 'the bytes arrived');
    });

    for (const [memory, engine, label] of [[true, true, 'engine memory'], [false, true, 'private window'], [false, false, 'no engine']]) {
        await check(`Try again after a lost answer finishes the same upload, once (${label})`, async () => {
            if (!linkedom) return;
            const p = page({ memory, engine });
            const name = `retry-${memory}-${engine}.bin`;
            p.net.lose = 1;
            p.drop(new File([bytes(6 * MB, name)], name));
            let r = await p.settled();
            assert.match(r.className, /is-bad/, r.outerHTML);
            assert.strictEqual((await filesNamed(name)).length, 1, 'the server made it; only the answer was lost');
            const again = r.querySelector('button.dr-tray-retry');
            assert.ok(again, 'a failed row offers Try again');
            assert.strictEqual(again.textContent, 'Try again');
            // A failed check is not "start again": the retry stops, and nothing new is started.
            p.net.failStatus = 1;
            again.dispatchEvent(new p.document.defaultView.Event('click'));
            again.dispatchEvent(new p.document.defaultView.Event('click'));
            r = await p.settled();
            assert.match(r.className, /is-bad/, r.outerHTML);
            assert.strictEqual(p.net.starts, 1, 'no second upload was started');
            r.querySelector('button.dr-tray-retry').dispatchEvent(new p.document.defaultView.Event('click'));
            r = await p.settled();
            assert.match(r.className, /is-done/, r.outerHTML);
            assert.strictEqual(r.querySelectorAll('button.dr-tray-retry').length, 0);
            const files = await filesNamed(name);
            assert.strictEqual(files.length, 1, 'still one file');
            assert.strictEqual(r.querySelector('a').getAttribute('href'), `/files/${files[0].id}`, 'Open is that file');
            assert.strictEqual(p.net.starts, 1);
            assert.strictEqual(p.net.completes, 2, 'two taps on the first Try again were one retry');
            assert.strictEqual(p.document.querySelector('.dr-tray-head span').textContent, '1 file uploaded');
        });
    }

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
