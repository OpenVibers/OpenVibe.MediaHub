'use strict';
/**
 * OpenVibe.Video's public streaming capability discovery (Streaming Core order step 8): GET
 * /api/v1/streaming/capabilities on the video host describes what MediaHub serves (HLS and MP4 egress, no
 * streaming ingest) in streaming.capabilities@1, anonymously and CORS-open, with no keys, secrets or per-item
 * offers; HEAD/OPTIONS follow; other hosts, paths and methods never answer it; an unavailable contract registry
 * answers 503 no-store.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');
const { capabilities, mountPublicCapabilities, PATH, REF } = require('../server/http/streaming-capabilities');

const EXPECTED = {
    service: 'media-hub',
    ingest: [],
    egress: [
        { tech: 'hls', latency_class: 'standard', enabled: true },
        { tech: 'mp4', latency_class: 'standard', enabled: true },
    ],
    transcode: { allowed: false, targets: [] },
};

function vreq(base, path, { host = 'openvibe.video', method = 'GET', headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: { Host: host, ...headers } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                resolve({ status: res.statusCode, headers: res.headers, text: buf.toString('utf8'), json() { return JSON.parse(buf.toString('utf8')); } });
            });
        });
        req.on('error', reject);
        req.end();
    });
}

(async () => {
    // Pure shape: only the video egress techs; no URL, key or per-item offer.
    const doc = capabilities({ video: { url: 'https://openvibe.video' } });
    assert.deepStrictEqual(doc, EXPECTED);
    assert.strictEqual(contracts.validate(REF, doc).valid, true, 'the descriptor validates as streaming.capabilities@1');
    assert.ok(!JSON.stringify(doc).includes('https://'), 'no endpoint, key or per-item URL in the descriptor');

    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video' } });
    try {
        await check('GET /api/v1/streaming/capabilities on openvibe.video: contract-valid JSON, public cache, CORS open', async () => {
            const r = await vreq(t.base, PATH);
            assert.strictEqual(r.status, 200, r.text);
            assert.match(r.headers['content-type'] || '', /^application\/json/);
            assert.strictEqual(r.headers['cache-control'], 'public, max-age=60, must-revalidate');
            assert.strictEqual(r.headers['access-control-allow-origin'], '*');
            assert.strictEqual(r.headers['cross-origin-resource-policy'], 'cross-origin');
            assert.deepStrictEqual(r.json(), EXPECTED);
            assert.strictEqual(contracts.validate(REF, r.json()).valid, true);
        });

        await check('HEAD and OPTIONS preflight work; unsafe preflights are refused', async () => {
            const head = await vreq(t.base, PATH, { method: 'HEAD' });
            assert.strictEqual(head.status, 200);
            assert.match(head.headers['content-type'] || '', /^application\/json/);
            assert.strictEqual(head.headers['cache-control'], 'public, max-age=60, must-revalidate');
            assert.strictEqual(head.headers['access-control-allow-origin'], '*');
            assert.strictEqual(head.text, '', 'HEAD has no body');

            const pre = await vreq(t.base, PATH, { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'Accept, Content-Type' } });
            assert.strictEqual(pre.status, 204);
            assert.strictEqual(pre.headers['cache-control'], 'no-store');
            assert.strictEqual(pre.headers['access-control-allow-methods'], 'GET, HEAD, OPTIONS');
            assert.strictEqual(pre.headers['access-control-allow-headers'], 'Accept, Content-Type');
            assert.strictEqual(pre.headers['access-control-allow-origin'], '*');

            const badMethod = await vreq(t.base, PATH, { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST' } });
            assert.strictEqual(badMethod.status, 403);
            const badHeader = await vreq(t.base, PATH, { method: 'OPTIONS', headers: { 'Access-Control-Request-Headers': 'X-Evil' } });
            assert.strictEqual(badHeader.status, 403);
        });

        await check('only the exact video-host resource answers; drive host and other paths/methods do not', async () => {
            const drive = await vreq(t.base, PATH, { host: 'openvibe.download' });
            assert.strictEqual(drive.status, 404, drive.text);
            const trailing = await vreq(t.base, PATH + '/');
            assert.strictEqual(trailing.status, 404, trailing.text);
            const post = await vreq(t.base, PATH, { method: 'POST' });
            assert.ok(post.status >= 400, 'POST is not the capability resource');
        });
    } finally { await t.close(); }

    await check('an unavailable contract registry answers 503 no-store, not an unvalidated document', async () => {
        const app = express();
        mountPublicCapabilities(app, { config: { video: { url: 'https://openvibe.video' } }, contracts: { resolve() { throw new Error('no registry'); } } });
        const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
        try {
            const base = `http://127.0.0.1:${server.address().port}`;
            const r = await vreq(base, PATH);
            assert.strictEqual(r.status, 503);
            assert.strictEqual(r.headers['cache-control'], 'no-store');
            assert.deepStrictEqual(r.json(), { error: 'Streaming capabilities unavailable' });
        } finally { await new Promise((resolve) => server.close(resolve)); }
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
