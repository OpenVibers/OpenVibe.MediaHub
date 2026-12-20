'use strict';
/**
 * The per-site /.well-known/search route reaches the shared agent layer on every MediaHub host: Video, Pics and
 * Download. The app gates before the agent router must forward GET/HEAD/QUERY for that path; Pics must also let a
 * QUERY through its twin-only method gate. Shared's real search handler is stubbed here so this test covers the
 * app's routing independent of the pinned Shared release.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const layerPath = require.resolve('openvibe-shared/agent-layer');
const layer = require(layerPath);
const realMount = layer.mount;
layer.mount = (app, opts) => {
    realMount(app, opts);
    app.use((req, res, next) => {
        const path = String(req.url || '').split('?')[0];
        if (res.headersSent || path !== '/.well-known/search' || !['GET', 'HEAD', 'QUERY'].includes(req.method)) return next();
        res.statusCode = 200;
        res.setHeader('content-type', 'text/markdown; charset=utf-8');
        res.setHeader('x-agent-site', String(opts.descriptor.id));
        return res.end(req.method === 'HEAD' ? undefined : `${opts.descriptor.id} ${req.method} search`);
    });
};

function request(base, host, method) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + '/.well-known/search?q=test');
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: { Host: host } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

(async () => {
    const t = await boot({ media: false });
    try {
        await check('Video, Pics and Download answer GET/HEAD/QUERY on /.well-known/search', async () => {
            for (const [host, id] of [['openvibe.video', 'video'], ['openvibe.pics', 'pics'], ['openvibe.download', 'download']]) {
                for (const method of ['GET', 'HEAD', 'QUERY']) {
                    const r = await request(t.base, host, method);
                    assert.strictEqual(r.status, 200, `${host} ${method}: ${r.status}`);
                    assert.strictEqual(r.headers['x-agent-site'], id, `${host} ${method} reached the ${id} agent router`);
                    if (method === 'HEAD') assert.strictEqual(r.text, '');
                    else assert.strictEqual(r.text, `${id} ${method} search`);
                }
            }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
