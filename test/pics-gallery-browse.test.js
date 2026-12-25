'use strict';
/**
 * The public gallery's browse (plan 76): the JSON is the typed pics.gallery@1 contract, a card keeps the picture's
 * shape and readable who/views/likes with exact values, and a search or a tag never drops the filter already chosen.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const sharp = require('sharp');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');

function picsGet(t) {
    return (p, o = {}) => new Promise((resolve, reject) => {
        const headers = { Host: 'openvibe.pics', ...(o.headers || {}) };
        if (o.as) headers.cookie = t.signIn(o.as);
        let body = null;
        if (o.json !== undefined) { body = Buffer.from(JSON.stringify(o.json)); headers['content-type'] = 'application/json'; headers['content-length'] = String(body.length); }
        const u = new URL(t.base + p);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: o.method || (body ? 'POST' : 'GET'), headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, text, json: () => JSON.parse(text) });
            });
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

const formOf = (text) => (text.match(/<form class="ovp-gallery-search"[\s\S]*?<\/form>/) || [''])[0];
const cardOf = (text, slug) => (text.match(new RegExp(`<article class="ovp-gallery-card"[^>]*>(?:(?!</article>)[\\s\\S])*?/i/${slug}"[\\s\\S]*?</article>`)) || [''])[0];

(async () => {
    const t = await boot(); const get = picsGet(t);
    const a = t.network.addUser('browseauthor'); const b = t.network.addUser('browsereader');
    const same = { 'sec-fetch-site': 'same-origin' };
    try {
        const upload = async (title, width, height, tags) => {
            const buffer = await sharp({ create: { width, height, channels: 3, background: '#357' } }).png().toBuffer();
            const image = (await t.ctx.pics.upload({ requester: `user:${a.subject}` }, { buffer, name: `${title}.png` }, { title, keepBoth: true })).image;
            const out = await get(`/api/v1/images/${image.slug}/publication`, { as: a, json: { listed: true, tags }, headers: same });
            assert.equal(out.status, 200, out.text);
            return image;
        };
        const tall = await upload('Tall forest', 90, 160, ['forest', 'tall']);
        const wide = await upload('Wide lake', 160, 90, ['lake']);
        assert.equal((await get(`/api/v1/images/${tall.slug}/like`, { as: b, method: 'PUT', headers: same })).status, 200);

        await check('the gallery JSON is the typed pics.gallery@1 contract on every sort, search and tag', async () => {
            for (const query of ['', '?sort=new', '?sort=rising', '?tag=forest', '?q=lake', '?limit=1', '?limit=1&cursor=1', '?q=nothing-here']) {
                const out = await get(`/api/v1/gallery${query}`);
                assert.equal(out.status, 200, out.text);
                const checked = contracts.validate('pics.gallery@1', out.json());
                assert.ok(checked.valid, `${query}: ${JSON.stringify(checked.errors)}`);
            }
            const one = (await get('/api/v1/gallery?tag=forest')).json().pictures;
            assert.deepEqual(one.map((p) => [p.slug, p.width, p.height, p.likes, p.views, p.author, p.tags]),
                [[tall.slug, 90, 160, 1, 0, 'browseauthor', ['forest', 'tall']]]);
        });

        await check('a card keeps the picture shape and readable who, views and likes with exact values', async () => {
            const home = await get('/');
            assert.equal(home.status, 200);
            const card = cardOf(home.text, tall.slug);
            assert.ok(card, 'the published picture has a card');
            assert.match(card, /<img [^>]*width="90" height="160"/, 'a tall picture stays tall');
            assert.match(cardOf(home.text, wide.slug), /<img [^>]*width="160" height="90"/, 'a wide picture stays wide');
            assert.match(card, /<a href="\/i\/[^"]+" title="Tall forest">Tall forest<\/a>/, 'a cut-off title can still be read whole');
            assert.match(card, /class="ovp-gc-by" title="browseauthor"/, 'a cut-off name can still be read whole');
            assert.match(card, /title="1 like"/);
            assert.match(card, /<span class="ovp-sr">1 like<\/span>/);
            assert.match(card, /<span class="ovp-sr">0 views<\/span>/);
        });

        await check('on a phone the likes stay on the card for eyes and screen readers', () => {
            const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'pics.css'), 'utf8');
            assert.ok(!/\.ovp-gc-n[^{]*\{[^}]*display:\s*none/.test(css), 'no width hides a count');
            assert.ok(!/\.ovp-gc-meta[^{]*\{[^}]*display:\s*none/.test(css), 'no width hides the meta line');
        });

        await check('searching inside a tag keeps the tag, and a tag keeps the order', async () => {
            const tagged = await get('/?tag=forest&sort=new');
            assert.equal(tagged.status, 200);
            const form = formOf(tagged.text);
            assert.match(form, /<input type="hidden" name="tag" value="forest">/, 'the search form carries the chosen tag');
            assert.match(form, /<input type="hidden" name="sort" value="new">/);
            assert.ok(cardOf(tagged.text, tall.slug).includes('href="/?sort=new&amp;tag=tall"'), 'a tag link keeps the order');
            const both = await get('/?tag=forest&q=lake');
            assert.ok(!cardOf(both.text, wide.slug) && !cardOf(both.text, tall.slug), 'words and tag both apply');
            assert.ok(cardOf((await get('/?tag=forest&q=tall')).text, tall.slug), 'words inside the tag find it');
            const plain = formOf((await get('/')).text);
            assert.ok(!plain.includes('name="tag"') && !plain.includes('name="sort"'), 'no empty filters on the plain gallery');
            assert.ok(cardOf((await get('/')).text, tall.slug).includes('href="/?tag=tall"'), 'the default order stays out of the link');
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
