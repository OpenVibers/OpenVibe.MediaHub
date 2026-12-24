'use strict';
/**
 * M6-1 (OpenVibe.Pics slice of MediaHub): one shared home summary (≤160)
 * serves the served home HTML/OG/X, its JSON-LD and the llms.txt summary;
 * the home title leads with the searched words and fits 60 with the brand
 * suffix the layout appends (previously 68 chars, clipping). Video is
 * muse5's #757 lane and untouched here.
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { renderPage } = require('../server/pics/layout');

const SHARED = 'Upload a picture and get a link to share or embed anywhere: albums, any size or format, and location and camera details removed from every picture.';
const config = { baseUrl: 'https://openvibe.pics' };
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

function hostGet(t, p, headers = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(t.base + p);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers: { ...headers, Host: 'openvibe.pics' }, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

(async () => {
    const t = await boot();
    try {
        await check('the served Pics home serves the shared summary and a fitting suffixed title', async () => {
            const res = await hostGet(t, '/');
            assert.strictEqual(res.status, 200);
            assert.strictEqual(titleOf(res.text), 'Share and embed pictures with a link · OpenVibe.Pics');
            assert.ok(titleOf(res.text).length <= 60, `home title too long (${titleOf(res.text).length})`);
            assert.strictEqual(metaOf(res.text, 'og:title'), titleOf(res.text));
            assert.strictEqual(metaOf(res.text, 'twitter:title'), titleOf(res.text));
            assert.strictEqual(metaOf(res.text, 'description'), SHARED);
            assert.strictEqual(metaOf(res.text, 'og:description'), SHARED);
            assert.strictEqual(metaOf(res.text, 'twitter:description'), SHARED);
            assert.ok(SHARED.length <= 160, `shared summary too long (${SHARED.length})`);
            assert.ok(res.text.includes(SHARED), 'JSON-LD carries the shared summary');
        });

        await check('parsed JSON-LD: one WebSite identity with the shared summary; the home WebPage carries it too', async () => {
            const res = await hostGet(t, '/');
            const blocks = [...res.text.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map((m) => JSON.parse(m[1]));
            const nodes = blocks.flatMap((b) => (b['@graph'] || [b]));
            const site = nodes.find((b) => b['@type'] === 'WebSite');
            const pageNode = nodes.find((b) => b['@type'] === 'WebPage');
            assert.ok(site && pageNode, 'WebSite and WebPage nodes present');
            assert.strictEqual(nodes.length, 5, 'home JSON-LD node count');
            assert.deepStrictEqual(nodes.map((n) => n['@type']).sort(), ['FAQPage', 'Organization', 'WebApplication', 'WebPage', 'WebSite'], 'home JSON-LD node types (any order)');
            assert.strictEqual(nodes.filter((n) => n['@type'] === 'WebSite').length, 1, 'exactly one WebSite node');
            assert.strictEqual(site.description, SHARED, 'WebSite description is the shared summary');
            assert.ok(String(site['@id']).endsWith('#site'), `WebSite id: ${site['@id']}`);
            assert.strictEqual(pageNode.description, SHARED, 'WebPage description is the shared summary');
            assert.ok(String(pageNode['@id']).endsWith('/#page'), `WebPage id: ${pageNode['@id']}`);
            assert.strictEqual(pageNode.isPartOf['@id'], site['@id'], 'WebPage is part of the WebSite');
        });

        await check('layout, pages and the agent manifest share the one summary constant', async () => {
            const { DESCRIPTION } = require('../server/pics/summary');
            assert.strictEqual(DESCRIPTION, SHARED, 'the summary module is the shared text');
            const descriptor = require('../server/pics/agent-descriptor');
            assert.strictEqual(descriptor.purpose, SHARED, 'agent manifest purpose is the shared summary');
        });

        await check('served agent manifest carries the shared summary with the expected shape', async () => {
            const res = await hostGet(t, '/.well-known/agent.json');
            assert.strictEqual(res.status, 200);
            const manifest = JSON.parse(res.text);
            assert.strictEqual(manifest.purpose, SHARED, 'served manifest purpose is the shared summary');
            // 12 since openvibe-shared 4.492.0 (#946): `search` names the per-site /.well-known/search facade.
            assert.strictEqual(Object.keys(manifest).length, 12, 'served manifest key count');
            assert.strictEqual(manifest.search, 'https://openvibe.pics/.well-known/search', 'served manifest names the site search');
            // The facade answers in Markdown only, so ask the way an agent reads the layer.
            const search = await hostGet(t, '/.well-known/search?q=cat', { Accept: 'text/markdown' });
            assert.notStrictEqual(search.status, 404, 'the search the manifest names is served on openvibe.pics');
            assert.ok(/^# Search/.test(search.text), `the search facade answers: ${search.text.slice(0, 80)}`);
            assert.deepStrictEqual(manifest.policy.auth, ['none', 'Network OIDC'], 'served manifest auth methods');
        });

        await check('served llms.txt summary is the shared summary', async () => {
            const llms = await hostGet(t, '/llms.txt');
            assert.strictEqual(llms.status, 200);
            assert.ok(llms.text.includes(`> ${SHARED}`), 'llms.txt summary is the shared summary');
        });

        await check('layout defaults match the served home head', async () => {
            const html = String(renderPage({ baseUrl: 'https://openvibe.pics', path: '/', index: true, viewer: { kind: 'anonymous' }, body: '<p>x</p>' }));
            assert.strictEqual(titleOf(html), 'Share pictures, fast and open · OpenVibe.Pics');
            assert.strictEqual(metaOf(html, 'description'), SHARED);
        });
    } finally {
        await t.close?.();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
