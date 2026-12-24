'use strict';
/**
 * The Video upload page mounts Shared's duplicate prompt (upload-dedupe; plan new 88). The real public/js/video-upload.js
 * runs here with the real OVUpload.preflight and sha256 from openvibe-shared; only the page, fetch and XHR are stand-ins.
 *   - the picked file is hashed and looked up before anything starts; the owner's copy shows Open it / Use that one /
 *     Upload again on the file's row, and nothing is uploaded;
 *   - Upload again (pressed twice) starts once, with keep_both and the hash; Use that one opens the copy to edit;
 *   - a lookup that fails is not "no copy": the start sends the hash, and the server's 409 shows the same prompt,
 *     without hashing the file a second time (that hash can be skipped on a slower run);
 *   - a file removed while it is checked never starts; Retry after a failed start starts again.
 *
 *   node test/video-upload-duplicate-page.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'video-upload.js'), 'utf8');
const SHARED = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/files')), 'ov-upload.js'), 'utf8');
const BYTES = Buffer.alloc(64 * 1024, 5);
const HASH = crypto.createHash('sha256').update(BYTES).digest('hex');
const COPY = { duplicate: true, object: { id: 'vup_01J00000000000000000000000', name: 'Beach', date: '2026-12-01T10:00:00.000Z', address: '/watch?v=abcdefghijk', url: '/watch?v=abcdefghijk', edit_url: '/watch?v=abcdefghijk&edit=1' } };

function el(tag) {
    const n = {
        tagName: tag.toUpperCase(), className: '', textContent: '', children: [], listeners: {}, hidden: false, href: '', type: '', parent: null,
        classList: { add() {}, remove() {} },
        append(...kids) { for (const c of kids) { c.parent = n; n.children.push(c); } },
        appendChild(c) { n.append(c); return c; },
        remove() { if (n.parent) n.parent.children = n.parent.children.filter((c) => c !== n); n.parent = null; },
        addEventListener(type, fn) { (n.listeners[type] = n.listeners[type] || []).push(fn); },
        dispatchEvent() { return true; },
        click() { (n.listeners.click || []).forEach((fn) => fn({ preventDefault() {} })); },
        setAttribute() {}, getAttribute() { return null; }, showModal() {},
    };
    return n;
}
function all(root, out = []) { for (const c of root.children) { out.push(c); all(c, out); } return out; }
const button = (row, text) => all(row).find((n) => n.tagName === 'BUTTON' && n.textContent === text);
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10)); };

/** One page load. `answer(method, path, body)` returns { status, body } or throws (a dropped connection). */
function page(answer, { clock = performance } = {}) {
    const calls = [], puts = [], assigned = [];
    const status = el('p'), submit = el('button'), meterEl = el('ov-progress'), pickerRoot = el('div'), rules = el('button');
    submit.getAttribute = () => 'Save title and sharing';
    const form = {
        on: {}, elements: { title: { value: '' }, description: { value: '' }, audience: { value: 'private' } },
        querySelector: (sel) => ({ '[role=status]': status, 'button[type=submit]': submit, '[data-ov-upload-progress]': meterEl, '[data-ov-upload-picker]': pickerRoot, '[data-upload-rules]': rules })[sel],
        addEventListener(type, fn) { form.on[type] = fn; },
    };
    const sandbox = {
        console, setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto, performance: clock, navigator: { onLine: true },
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
        location: { assign(url) { assigned.push(url); } },
        addEventListener() {},
        document: {
            readyState: 'complete', head: el('head'), currentScript: null, createElement: el, addEventListener() {}, querySelectorAll: () => [],
            querySelector: (sel) => (sel === 'form[data-video-upload]' ? form : sel === '[data-upload-rules-sheet]' ? el('dialog') : null),
        },
        fetch: async (url, opts) => {
            const call = { method: (opts && opts.method) || 'GET', url, body: opts && opts.body ? JSON.parse(opts.body) : null };
            calls.push(call);
            const out = await answer(call.method, url, call.body);
            return { ok: out.status < 300, status: out.status, json: async () => out.body };
        },
        XMLHttpRequest: class {
            constructor() { this.upload = {}; }
            open(method, url) { this.url = url; }
            setRequestHeader() {}
            send() { puts.push(this.url); setTimeout(() => { this.status = 200; this.onload(); }, 0); }
        },
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(SHARED, sandbox, { filename: 'ov-upload.js' });
    const real = sandbox.OVUpload;
    assert.ok(real && typeof real.preflight === 'function', 'Shared has OVUpload.preflight');
    let pick = null, meter = null;
    const updates = [];
    sandbox.OVUpload = Object.assign({}, real, {
        progress: (_el, opts) => { meter = opts; return { update: (u) => updates.push(u) }; },
        picker: (_root, opts) => { pick = opts; return { add() {} }; },
    });
    vm.runInContext(PAGE, sandbox, { filename: 'video-upload.js' });
    const file = new File([BYTES], 'beach.mp4', { type: 'video/mp4' });
    const row = el('div');
    return {
        calls, puts, assigned, status, row, file, updates,
        choose() { pick.onFile(file, row); },
        remove() { pick.onRemove(file); },
        retry() { meter.onRetry(); },
        starts: () => calls.filter((c) => c.method === 'POST' && c.url === '/api/v1/videos'),
        lookups: () => calls.filter((c) => c.url.startsWith('/api/v1/videos/duplicate')),
    };
}

/** A server that takes the upload through: status, one part, complete. */
function server(over) {
    return async (method, url, body) => {
        const mine = over && await over(method, url, body);
        if (mine) return mine;
        if (url.startsWith('/api/v1/videos/duplicate')) return { status: 200, body: { duplicate: false } };
        if (method === 'POST' && url === '/api/v1/videos') return { status: 201, body: { upload: { id: 'vup_NEW', part_size: 8 * 1024 * 1024, parts_expected: 1 } } };
        if (url.endsWith('/status')) return { status: 200, body: { upload: { size: BYTES.length, status: 'uploading', parts_received: 0 } } };
        if (url.endsWith('/complete')) return { status: 202, body: { video: { id: 'vup_NEW', url: '/watch?v=newnewnewne' } } };
        return { status: 204, body: null };
    };
}

(async () => {
    // The owner's copy: the prompt, and nothing uploaded until a choice.
    let p = page(server((method, url) => (url.startsWith('/api/v1/videos/duplicate') ? { status: 200, body: COPY } : null)));
    p.choose();
    await settle();
    assert.strictEqual(p.lookups().length, 1, 'looked up once');
    assert.strictEqual(p.lookups()[0].url, `/api/v1/videos/duplicate?sha256=${HASH}`, 'with the file\'s real sha256');
    assert.strictEqual(p.starts().length, 0, 'nothing started while the person chooses');
    const actions = all(p.row).find((n) => n.className === 'ov-upload__duplicate-actions');
    assert.ok(actions, 'Shared\'s prompt is on the file\'s row');
    assert.strictEqual(all(actions).find((n) => n.tagName === 'A').href, COPY.object.address, 'Open it goes to the copy');
    assert.match(p.status.textContent, /already uploaded this video/);
    const again = button(p.row, 'Upload again');
    again.click(); again.click();
    await settle();
    assert.strictEqual(p.starts().length, 1, 'Upload again pressed twice starts once');
    assert.strictEqual(p.starts()[0].body.keep_both, true, 'a deliberate Keep both');
    assert.strictEqual(p.starts()[0].body.sha256, HASH);
    assert.deepStrictEqual(p.puts, ['/api/v1/videos/vup_NEW/parts/1'], 'then the bytes go up');

    // Use that one: open the copy to edit, upload nothing.
    p = page(server((method, url) => (url.startsWith('/api/v1/videos/duplicate') ? { status: 200, body: COPY } : null)));
    p.choose();
    await settle();
    button(p.row, 'Use that one').click();
    assert.deepStrictEqual(p.assigned, [COPY.object.edit_url]);
    assert.strictEqual(p.starts().length, 0);

    // A lookup that drops is not "no copy": the start carries the hash, and the server's 409 shows the prompt.
    p = page(server((method, url) => {
        if (url.startsWith('/api/v1/videos/duplicate')) throw new TypeError('Failed to fetch');
        if (method === 'POST' && url === '/api/v1/videos') return { status: 409, body: { code: 'upload.duplicate', detail: 'You already uploaded this video.', ...COPY } };
        return null;
    }));
    p.choose();
    await settle();
    assert.strictEqual(p.starts().length, 1);
    assert.strictEqual(p.starts()[0].body.sha256, HASH, 'the server asks again');
    assert.strictEqual(p.starts()[0].body.keep_both, undefined);
    assert.ok(button(p.row, 'Upload again'), 'the 409 shows the same prompt');
    assert.deepStrictEqual(p.puts, [], 'nothing uploaded');

    // The 409 already carries the copy: the prompt must not depend on hashing the file a second time. Shared's sha256
    // skips the hash when it measures hashing as slower than sending, so a device that is slower the second time (a
    // background tab, a busy CPU: the clock moves on 10 s during the sample) used to get no prompt, only "failed",
    // and every Retry sent the same start into the same 409, with no way to Upload again.
    let slow = false, now = 0;
    const clock = { now: () => (now += slow ? 10000 : 1) };
    p = page(server((method, url, body) => {
        if (url.startsWith('/api/v1/videos/duplicate')) { slow = true; throw new TypeError('Failed to fetch'); }
        if (method === 'POST' && url === '/api/v1/videos' && !body.keep_both) return { status: 409, body: { code: 'upload.duplicate', detail: 'You already uploaded this video.', ...COPY } };
        return null;
    }), { clock });
    p.choose();
    await settle();
    assert.strictEqual(p.starts().length, 1);
    assert.strictEqual(p.starts()[0].body.sha256, HASH, 'the first hash went with the start');
    assert.ok(button(p.row, 'Upload again'), 'the 409 shows the prompt without hashing again');
    assert.ok(!p.updates.some((u) => u.state === 'failed'), 'a copy is a choice, not a failure');
    button(p.row, 'Upload again').click();
    await settle();
    assert.strictEqual(p.starts().length, 2);
    assert.strictEqual(p.starts()[1].body.keep_both, true, 'Upload again keeps both');
    assert.strictEqual(p.puts.length, 1, 'and the bytes go up');

    // No copy: it starts with the hash at once.
    p = page(server());
    p.choose();
    await settle();
    assert.strictEqual(p.starts().length, 1);
    assert.strictEqual(p.starts()[0].body.sha256, HASH);
    assert.ok(!button(p.row, 'Upload again'), 'no prompt');
    assert.strictEqual(p.puts.length, 1);

    // Removed while it was checked: it never starts.
    let release;
    const held = new Promise((r) => { release = r; });
    p = page(server(async (method, url) => (url.startsWith('/api/v1/videos/duplicate') ? (await held, { status: 200, body: { duplicate: false } }) : null)));
    p.choose();
    await settle();
    p.remove();
    release();
    await settle();
    assert.strictEqual(p.starts().length, 0, 'a removed file is not uploaded');

    // Retry after the start itself failed starts again (it used to do nothing: there was no upload to continue).
    let refuse = true;
    p = page(server((method, url) => (method === 'POST' && url === '/api/v1/videos' && refuse ? { status: 503, body: { detail: 'Try again.' } } : null)));
    p.choose();
    await settle();
    assert.strictEqual(p.starts().length, 1);
    assert.ok(p.updates.some((u) => u.state === 'failed'), 'the meter says it failed');
    refuse = false;
    p.retry(); p.retry();
    await settle();
    assert.strictEqual(p.starts().length, 2, 'Retry starts again, once');
    assert.strictEqual(p.puts.length, 1, 'and the upload goes through');

    console.log('video upload duplicate page: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
