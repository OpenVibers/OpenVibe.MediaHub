'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright');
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


module.exports = async ({ t, object, reader }) => {
    const front = await httpsFront(t.base);
    const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--host-resolver-rules=MAP openvibe.pics 127.0.0.1', '--ignore-certificate-errors'] });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#294d56"/><circle cx="300" cy="240" r="110" fill="#f3c998"/><path d="M90 600v-50a210 210 0 01420 0v50" fill="#c17b72"/></svg>';
    try {
        fs.mkdirSync(process.env.PICS_SHOT_DIR, { recursive: true });
        for (const width of [390, 1280]) for (const mode of ['dark', 'light']) {
            const context = await browser.newContext({ viewport: { width, height: width >= 1280 ? 860 : 1000 }, colorScheme: mode, deviceScaleFactor: 1 });
            try {
                await context.addCookies([{ name: 'media-hub_at', value: t.network.userToken(reader), domain: 'openvibe.pics', path: '/', secure: true, sameSite: 'Lax' }]);
                await context.addInitScript(() => localStorage.setItem('ov_display', JSON.stringify({ scheme: 'auto', at: Date.now() })));
                const page = await context.newPage();
                const errors = [];
                page.on('pageerror', (e) => errors.push(e.message));
                page.on('console', (e) => { if (e.type() === 'error' && /Content Security Policy|violates.*directive/.test(e.text())) errors.push(e.text()); });
                await page.route('https://openvibe.network/**', (r) => r.fulfill({ status: 204, body: '' }));
                await page.route('https://openvibe.cam/**', (r) => r.fulfill({ status: 204, body: '' }));
                await page.route('https://openvibe.media/**', (r) => r.fulfill(r.request().url().includes('/o/') ? { contentType: 'image/svg+xml', body: svg } : { contentType: 'application/json', body: '{"counts":{}}' }));
                for (const [url, name] of [['/new-faces', 'pics-new-faces'], [`/faces/${object}`, 'pics-picture']]) {
                    await page.goto(`https://openvibe.pics:${front.port}${url}`, { waitUntil: 'load' });
                    await page.locator('.ovp-face img, .ovp-face-picture img').first().waitFor();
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
                    assert.deepStrictEqual(errors, [], `${name}/${width}/${mode}`);
                    await page.screenshot({ path: path.join(process.env.PICS_SHOT_DIR, `${name}-${width}-${mode}.png`), fullPage: true });
                }
            } finally { await context.close(); }
        }
        console.log('Real Chrome: Pics New faces and shared picture at 390/1280 dark/light, no overflow or script/CSP errors');
    } finally { await browser.close(); await front.close(); }
};
