'use strict';
/**
 * M6-1 (OpenVibe.Download slice of MediaHub): the layout fallback description
 * is discovery's shared summary (the static text the llms.txt summary and the
 * no-quota home description serve), and the default title leads with the
 * tagline and carries the brand suffix. The home page's quota-based dynamic
 * title/description (homeDescription) are unchanged.
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const http = require('http');
const express = require('express');
const { renderPage } = require('../server/render/layout');
const { createDiscoveryRoutes, homeJsonLd, DESCRIPTION } = require('../server/http/discovery');

const SHARED = 'A private drive on your OpenVibe account: upload files, share them with links you can take back, and back up a folder from your computer.';
const config = { baseUrl: 'https://openvibe.download' };
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

function get(server, path) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path, agent: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (d) => { body += d; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });
}

let failed = 0;
const check = async (name, fn) => {
    try { await fn(); console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
};

(async () => {
    await check('the layout defaults are the shared summary and suffixed tagline title', () => {
        const html = String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>' }));
        assert.strictEqual(titleOf(html), 'Your files, shared on your terms · OpenVibe.Download');
        assert.ok(titleOf(html).length <= 60, `default title too long (${titleOf(html).length})`);
        assert.strictEqual(metaOf(html, 'description'), SHARED);
        assert.strictEqual(metaOf(html, 'og:description'), SHARED);
        assert.strictEqual(metaOf(html, 'twitter:description'), SHARED);
        assert.ok(SHARED.length <= 160, `shared summary too long (${SHARED.length})`);
        assert.strictEqual(DESCRIPTION, SHARED, 'discovery DESCRIPTION is the shared summary');
        assert.ok(JSON.stringify(homeJsonLd(config)).includes(SHARED), 'homeJsonLd carries the shared summary');
    });

    await check('served llms.txt summary is the shared summary', async () => {
        const app = express();
        app.use(createDiscoveryRoutes({ config }));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        try {
            const llms = await get(server, '/llms.txt');
            assert.strictEqual(llms.status, 200);
            assert.ok(llms.body.includes(`> ${SHARED}`), 'llms.txt summary is the shared summary');
        } finally { server.close(); }
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
