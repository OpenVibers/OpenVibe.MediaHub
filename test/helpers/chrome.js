'use strict';
/**
 * Real Chrome for MediaHub's browser tests, through openvibe-shared/browser-harness: no Playwright and nothing
 * loaded from a developer's folder, so a check runs wherever there is a Chrome (CHROME_BIN or the usual paths).
 *
 *   const { skipReason, start, tab } = require('./helpers/chrome');
 *   const skip = skipReason('my-check'); if (skip) { console.log(`my-check: skipped (${skip})`); process.exit(0); }
 *   const browser = await start({ args: ['--host-resolver-rules=MAP pics.test 127.0.0.1'] });
 *   const page = await tab(browser, { width: 390, height: 844, touch: true, scheme: 'dark' });
 *   await page.goto(url); await page.click('.button'); await page.waitFor(() => document.title === 'Done');
 *
 * OV_SKIP_BROWSER=1 skips on purpose; OV_REQUIRE_BROWSER=1 makes a missing Chrome an error instead of a skip.
 * Every action is a real input event (mouse, touch or key, through the DevTools protocol) at the element's
 * centre, after the element is there, still and the one the point hits; waits are polls (harness.eventually).
 */
const fs = require('fs');
const h = require('openvibe-shared/browser-harness');

/** '' to run; a reason to skip; throws when OV_REQUIRE_BROWSER=1 and there is no Chrome. */
function skipReason(label) {
    if (process.env.OV_SKIP_BROWSER === '1') return 'OV_SKIP_BROWSER=1';
    if (h.findChrome()) return '';
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error(`${label}: OV_REQUIRE_BROWSER=1 but no Chrome (set CHROME_BIN)`);
    return 'no Chrome; set CHROME_BIN';
}

const start = ({ args = [] } = {}) => h.launch({ args: ['--disable-dev-shm-usage', ...args] });

const KEYS = {
    Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
    Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
    Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
    Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
    Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
};
const glob = (s) => new RegExp('^' + s.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
const matcher = (m) => (m instanceof RegExp ? (u) => m.test(u) : typeof m === 'function' ? m : (u) => glob(m).test(u));
const call = (fn, arg) => (typeof fn === 'function' ? `(${fn})(${arg === undefined ? '' : JSON.stringify(arg)})` : fn);
let tagged = 0;

/**
 * A tab in a fresh browser context. width/height, touch (touch input on), mobile (mobile viewport rules), scheme
 * ('dark' | 'light', the prefers-color-scheme), init (scripts before any page script), cookies (Network.setCookie
 * objects), routes ([{ url: glob | RegExp | fn, respond: async (req) => ({ status, headers, body }) | 'abort' |
 * undefined to let it through }]).
 */
async function tab(browser, { width = 1280, height = 720, touch = false, mobile = false, scheme = null, init = [], cookies = [], routes = [] } = {}) {
    const context = await browser.newContext();
    const raw = await h.openPage(browser, context, { width, height });
    const send = raw.send;
    // The harness gives a phone width touch and the mobile viewport; a test asks for what it needs.
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    await send('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    if (scheme) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
    for (const source of init) await send('Page.addScriptToEvaluateOnNewDocument', { source: call(source) });
    for (const c of cookies) {
        const { success } = await send('Network.setCookie', c);
        if (success === false) throw new Error(`cookie ${c.name} was refused`);
    }
    if (routes.length) {
        const rules = routes.map((r) => ({ ...r, test: matcher(r.url) }));
        raw.on('Fetch.requestPaused', async (p) => {
            const req = { url: p.request.url, method: p.request.method, headers: p.request.headers };
            const rule = rules.find((r) => r.test(req.url));
            try {
                const out = rule ? await rule.respond(req) : undefined;
                if (out === 'abort') return await send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Failed' });
                if (!out) return await send('Fetch.continueRequest', { requestId: p.requestId });
                const responseHeaders = [];
                for (const [name, v] of Object.entries(out.headers || {})) for (const value of [].concat(v)) responseHeaders.push({ name, value: String(value) });
                await send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: out.status || 200, responseHeaders, body: Buffer.from(out.body || '').toString('base64') });
            } catch (e) {
                raw.state.errors.push({ source: 'route', text: `route ${req.url}: ${e.message}`, url: req.url });
                send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Failed' }).catch(() => {});
            }
        });
        await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    }

    const evaluate = (fn, arg) => raw.evaluate(call(fn, arg));
    const fired = (method, timeout) => new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => { done = true; reject(new Error(`${method}: not fired in ${timeout} ms`)); }, timeout);
        raw.on(method, () => { if (!done) { done = true; clearTimeout(timer); resolve(); } });
    });
    const loaded = async (begin, { until = 'load', timeout = 15000 } = {}) => {
        const event = fired(until === 'domcontentloaded' ? 'Page.domContentEventFired' : 'Page.loadEventFired', timeout);
        const r = await begin();
        if (r && r.errorText) throw new Error(`navigation failed: ${r.errorText}`);
        await event;
    };
    const waitFor = (fn, arg, { timeout = 10000, message } = {}) => h.eventually(async () => {
        const v = await evaluate(fn, arg);
        if (!v) throw new Error(message || `still false after ${timeout} ms: ${String(fn).replace(/\s+/g, ' ').slice(0, 160)}`);
        return v;
    }, { timeout, every: 50 });
    /** The centre of `selector`'s element once it is in view, still for a frame and the element hit there. */
    const point = (selector, { timeout = 8000, scroll = true } = {}) => h.eventually(async () => {
        const r = await evaluate(async ({ sel, scroll }) => {
            const el = document.querySelector(sel);
            if (!el) return { why: 'no element ' + sel };
            const box = () => { const b = el.getBoundingClientRect(); return [b.left, b.top, b.width, b.height].map((n) => Math.round(n * 10) / 10).join(); };
            const before = el.getBoundingClientRect();
            if (scroll && (before.top < 0 || before.bottom > innerHeight || before.left < 0 || before.right > innerWidth)) el.scrollIntoView({ block: 'center', inline: 'center' });
            const a = box();
            await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
            if (box() !== a) return { why: sel + ' is still moving' };
            const b = el.getBoundingClientRect();
            if (!b.width || !b.height) return { why: sel + ' has no size' };
            const x = b.left + b.width / 2, y = b.top + b.height / 2;
            const hit = document.elementFromPoint(x, y);
            if (!hit || (hit !== el && !el.contains(hit))) return { why: `${sel} is covered at its centre by ${hit ? hit.tagName.toLowerCase() + '.' + String(hit.className) : 'nothing'}` };
            return { x, y };
        }, { sel: selector, scroll });
        if (r.why) throw new Error(r.why);
        return r;
    }, { timeout, every: 50 });
    const at = async (target) => (typeof target === 'string' ? point(target) : target);
    const mouse = (type, { x, y }, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', ...extra });
    const key = async (name, type) => {
        const k = KEYS[name] || { key: name, code: name.length === 1 ? 'Key' + name.toUpperCase() : name, text: name.length === 1 ? name : undefined };
        if (type === 'keyUp') return send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode });
        return send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...k, unmodifiedText: k.text });
    };

    const page = {
        raw, send, evaluate, waitFor,
        goto: (url, o) => loaded(() => send('Page.navigate', { url }), o),
        reload: (o) => loaded(() => send('Page.reload', { ignoreCache: false }), o),
        url: () => evaluate('location.href'),
        count: (selector) => evaluate((s) => document.querySelectorAll(s).length, selector),
        /** fn(element, arg) in the page; fails when nothing matches. */
        $eval: (selector, fn, arg) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) throw new Error('no element ' + ${JSON.stringify(selector)}); return (${fn})(el, ${arg === undefined ? 'undefined' : JSON.stringify(arg)}); })()`),
        visible: (selector) => evaluate((s) => { const el = document.querySelector(s); if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden'; }, selector),
        box: (selector) => evaluate((s) => { const el = document.querySelector(s); if (!el || !el.getClientRects().length) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }, selector),
        point,
        move: async (target) => mouse('mouseMoved', await at(target)),
        down: async (target) => { const p = await at(target); await mouse('mouseMoved', p); await mouse('mousePressed', p, { buttons: 1, clickCount: 1 }); },
        up: async (target) => mouse('mouseReleased', await at(target), { buttons: 0, clickCount: 1 }),
        click: async (target) => {
            const p = await at(target);
            await mouse('mouseMoved', p);
            await mouse('mousePressed', p, { buttons: 1, clickCount: 1 });
            await mouse('mouseReleased', p, { buttons: 0, clickCount: 1 });
        },
        tap: async (target) => {
            const p = await at(target);
            await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: p.x, y: p.y }] });
            await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        },
        focus: async (selector) => {
            const ok = await evaluate((s) => { const el = document.querySelector(s); if (!el) return false; el.focus(); return document.activeElement === el; }, selector);
            if (!ok) throw new Error(`${selector} did not take focus`);
        },
        press: async (name) => { await key(name, 'keyDown'); await key(name, 'keyUp'); },
        /** Selectors for the elements Chrome's accessibility tree gives `role` and exactly `name` (visible ones only). */
        role: async (role, name, { within } = {}) => {
            const { root } = await send('DOM.getDocument', { depth: 0 });
            let nodeId = root.nodeId;
            if (within) ({ nodeId } = await send('DOM.querySelector', { nodeId, selector: within }));
            if (!nodeId) return [];
            const { nodes } = await send('Accessibility.queryAXTree', { nodeId, role, ...(name === undefined ? {} : { accessibleName: name }) });
            const out = [];
            for (const n of nodes) {
                if (n.ignored || !n.backendDOMNodeId) continue;
                const { object } = await send('DOM.resolveNode', { backendNodeId: n.backendDOMNodeId });
                const id = String(++tagged);
                await send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: 'function (id) { this.setAttribute("data-ovt-node", id); }', arguments: [{ value: id }] });
                out.push(`[data-ovt-node="${id}"]`);
            }
            return out;
        },
        addStyle: (css) => evaluate((c) => new Promise((ok) => { const s = document.createElement('style'); s.textContent = c; document.head.appendChild(s); requestAnimationFrame(() => ok(true)); }), css),
        /** A PNG of the viewport, the whole page (fullPage) or one element (selector). */
        screenshot: async ({ path: file, fullPage = false, selector } = {}) => {
            let clip;
            if (selector) clip = await evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height, scale: 1 }; }, selector);
            else if (fullPage) clip = await evaluate(() => ({ x: 0, y: 0, width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight, scale: 1 }));
            // Only a whole page is captured beyond the viewport (that capture lays the page out again).
            const { data } = await send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip, captureBeyondViewport: fullPage && !selector } : {}) });
            const png = Buffer.from(data, 'base64');
            if (file) fs.writeFileSync(file, png);
            return png;
        },
        /** Uncaught exceptions ('exception'), or everything Chrome logged as an error (console, CSP, failed loads). */
        errors: (kind) => raw.state.errors.filter((e) => !kind || e.source === kind).map((e) => e.text + (e.url ? ` (${e.url})` : '')),
        close: async () => { await raw.close(); await context.dispose(); },
    };
    return page;
}

/** For checks that something does NOT happen: a fixed window is the check itself, never a wait for readiness. */
const hold = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { skipReason, start, tab, hold, eventually: h.eventually };
