'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { skipReason, start, tab } = require('./chrome');
function listen(server) { return new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port)); }); }

/** Start an HTTPS front for the app; Chrome's host resolver maps openvibe.pics to 127.0.0.1. */
async function httpsFront(base) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pics-cert-'));
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-subj', '/CN=openvibe.pics', '-days', '1'], { stdio: 'ignore' });
    const target = new URL(base);
    const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
        const upstream = http.request({ hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: 'openvibe.pics' } }, (r) => {
            res.writeHead(r.statusCode, r.headers);
            r.pipe(res);
        });
        upstream.on('error', () => { res.writeHead(502, { 'content-type': 'text/plain' }); res.end('proxy'); });
        req.pipe(upstream);
    });
    const port = await listen(server);
    return { server, port, dir, close: async () => { await new Promise((r) => server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); } };
}


/**
 * Pics' New faces and a shared picture in real Chrome at 390/1280, dark/light: theme, no sideways scroll, the person
 * and Follow shown, every picture decoded, 44 px buttons, the layout of the picture page, no script or CSP error.
 * Runs wherever there is a Chrome (skips with a line otherwise); PICS_SHOT_DIR also keeps a screenshot of each.
 */
module.exports = async ({ t, object, reader }) => {
    let skip = skipReason('profile-faces-chrome');
    try { if (!skip) execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch {
        if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('profile-faces-chrome: OV_REQUIRE_BROWSER=1 but openssl is not installed');
        skip = 'openssl is not installed';
    }
    if (skip) { process.stdout.write(`profile-faces-chrome: skipped (${skip})\n`); return; }
    const front = await httpsFront(t.base);
    const browser = await start({ args: ['--host-resolver-rules=MAP openvibe.pics 127.0.0.1', '--ignore-certificate-errors'] });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#294d56"/><circle cx="300" cy="240" r="110" fill="#f3c998"/><path d="M90 600v-50a210 210 0 01420 0v50" fill="#c17b72"/></svg>';
    const shots = process.env.PICS_SHOT_DIR;
    try {
        if (shots) fs.mkdirSync(shots, { recursive: true });
        for (const width of [390, 1280]) for (const mode of ['dark', 'light']) {
            const page = await tab(browser, {
                width, height: width >= 1280 ? 860 : 1000, scheme: mode,
                cookies: [{ name: 'media-hub_at', value: t.network.userToken(reader), domain: 'openvibe.pics', path: '/', secure: true, sameSite: 'Lax' }],
                init: ["localStorage.setItem('ov_display', JSON.stringify({ scheme: 'auto', at: Date.now() }))"],
                routes: [
                    { url: 'https://openvibe.network/*', respond: () => ({ status: 204, body: '' }) },
                    { url: 'https://openvibe.cam/*', respond: () => ({ status: 204, body: '' }) },
                    { url: 'https://openvibe.media/*', respond: (req) => (req.url.includes('/o/') ? { headers: { 'content-type': 'image/svg+xml' }, body: svg } : { headers: { 'content-type': 'application/json' }, body: '{"counts":{}}' }) },
                ],
            });
            try {
                for (const [url, name] of [['/new-faces', 'pics-new-faces'], [`/faces/${object}`, 'pics-picture']]) {
                    await page.goto(`https://openvibe.pics:${front.port}${url}`);
                    await page.waitFor(() => !!document.querySelector('.ovp-face img, .ovp-face-picture img'));
                    await page.evaluate(() => Promise.all([...document.querySelectorAll('.ovp-face img, .ovp-face-picture img')].map((i) => i.decode())));
                    const got = await page.evaluate(() => ({
                        theme: document.documentElement.getAttribute('data-theme-mode'),
                        overflow: document.documentElement.scrollWidth - innerWidth,
                        text: document.body.textContent,
                        buttons: [...document.querySelectorAll('.ovp-face-name button, .ovp-face-actions button, .ovp-face-actions a')].map((e) => ({ height: e.getBoundingClientRect().height, font: parseFloat(getComputedStyle(e).fontSize) })),
                        images: [...document.querySelectorAll('.ovp-face img, .ovp-face-picture img')].map((i) => i.complete && i.naturalWidth > 0),
                    }));
                    assert.equal(got.theme, mode, `${name}: theme`);
                    assert.ok(got.overflow <= 0, `${name}/${width}/${mode}: no overflow (${got.overflow})`);
                    assert.ok(got.text.includes('Bula_Mukhi') && got.text.includes('Follow'));
                    assert.ok(got.images.length && got.images.every(Boolean));
                    for (const b of got.buttons) { assert.ok(b.height >= 44, JSON.stringify(b)); assert.ok(b.font >= 12); }
                    if (name === 'pics-picture') {
                        const box = await page.evaluate(() => Object.fromEntries(Object.entries({ picture: '.ovp-face-picture', who: '.ovp-face-who', actions: '.ovp-face-actions', views: '.ovp-face-views', box: '#comments textarea, #comments form, #comments' })
                            .map(([k, sel]) => { const r = document.querySelector(sel).getBoundingClientRect(); return [k, { top: r.top, bottom: r.bottom, left: r.left, right: r.right }]; })));
                        // One kind of button in the row: Share (the shared share-sheet button) has the same ground,
                        // ink and edge as Follow and Make one like it beside it. A pressed toggle (Liked) may differ.
                        const looks = await page.evaluate(() => {
                            // Compare painted bytes: color-mix() serializes as color(srgb …), the same colour as rgb(…).
                            const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d');
                            const rgba = (s) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#123456'; ctx.fillStyle = s; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].join(','); };
                            return [...document.querySelectorAll('.ovp-face-actions > .ovk-btn, .ovp-face-actions > form > .ovk-btn')]
                                .filter((e) => e.getAttribute('aria-pressed') !== 'true')
                                .map((e) => { const c = getComputedStyle(e); return { text: e.textContent.trim(), share: e.hasAttribute('data-ov-share-sheet'), look: [c.backgroundColor, c.color, c.borderTopColor].map(rgba).join(' | ') }; });
                        });
                        const share = looks.find((l) => l.share);
                        assert.ok(share && looks.some((l) => l.text === 'Make one like it') && looks.some((l) => l.text.startsWith('Follow')), `${name}/${width}/${mode}: ${JSON.stringify(looks)}`);
                        for (const l of looks) assert.equal(l.look, share.look, `${name}/${width}/${mode}: ${l.text} and Share look alike ${JSON.stringify(looks)}`);
                        const where = `${name}/${width}/${mode}: ${JSON.stringify(box)}`;
                        if (width >= 1280) {
                            // Picture left, everything else beside it and above the fold of 1280×860.
                            for (const k of ['who', 'actions', 'views', 'box']) assert.ok(box[k].left >= box.picture.right, `${k} beside the picture ${where}`);
                            assert.ok(box.who.bottom <= box.actions.top && box.box.top < 860, `person, actions and the comment box above the fold ${where}`);
                        } else {
                            // One column: picture, the actions, the person, then comments.
                            assert.ok(box.picture.bottom <= box.actions.top && box.actions.bottom <= box.who.top && box.who.bottom <= box.box.top, where);
                        }
                    }
                    const errors = page.errors().filter((e) => /Content Security Policy|violates.*directive/.test(e)).concat(page.errors('exception'));
                    assert.deepStrictEqual(errors, [], `${name}/${width}/${mode}`);
                    if (shots) await page.screenshot({ path: path.join(shots, `${name}-${width}-${mode}.png`), fullPage: true });
                }
            } finally { await page.close(); }
        }
        process.stdout.write('Real Chrome: Pics New faces and shared picture at 390/1280 dark/light, no overflow or script/CSP errors\n');
    } finally { await browser.close(); await front.close(); }
};
