'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { boot, check, done } = require('./helpers/boot');

const site = 'https://openvibe.video';
const watchable = '/api/v1/video/watchable';
const latest = watchable + '/latest';
const playlists = '/api/v1/video/users/{username}/playlists';
const publicPaths = [watchable, latest, playlists];

function request(base, path, { host = 'openvibe.video', headers = {}, method = 'GET', json } = {}) {
    return new Promise((resolve, reject) => {
        const body = json === undefined ? undefined : JSON.stringify(json);
        const h = {
            host, ...headers,
            ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
        };
        const req = http.request(base + path, { method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('error', reject);
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
            });
        });
        req.on('error', reject);
        req.end(body);
    });
}

async function startLive() {
    const vod = {
        id: 71, title: 'Public recording', username: 'reader', duration_seconds: 71,
        created_at: '2026-10-12T10:00:00.000Z', visibility: 'public', playback_url: 'https://openvibe.media/v/71',
    };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        let status = 200;
        let body;
        if (url.pathname === '/api/vods/71') body = { vod, clips: [] };
        else if (url.pathname === '/api/content/feed') {
            body = { items: url.searchParams.get('type') === 'vods' ? [vod] : [], next: null };
        } else {
            status = 404;
            body = { error: 'not found' };
        }
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

// Exercise response schemas in the served document against the actual HTTP router.
function conforms(spec, schema, value) {
    if (schema.$ref) return conforms(spec, spec.components.schemas[schema.$ref.split('/').pop()], value);
    const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
    assert.ok([].concat(schema.type).includes(kind), `expected ${schema.type}, got ${kind}`);
    if (Object.hasOwn(schema, 'const')) assert.equal(value, schema.const);
    if (schema.enum) assert.ok(schema.enum.includes(value));
    if (kind === 'array') for (const item of value) conforms(spec, schema.items, item);
    if (kind === 'object') {
        for (const key of schema.required) assert.ok(Object.hasOwn(value, key), `missing ${key}`);
        for (const [key, field] of Object.entries(value)) {
            assert.ok(Object.hasOwn(schema.properties, key), `undocumented response field: ${key}`);
            conforms(spec, schema.properties[key], field);
        }
    }
    if (kind === 'string' && schema.format === 'uri') assert.doesNotThrow(() => new URL(value));
    if (kind === 'string' && schema.format === 'date-time') assert.ok(Number.isFinite(Date.parse(value)));
    if (kind === 'integer' && Object.hasOwn(schema, 'minimum')) assert.ok(value >= schema.minimum);
}

(async () => {
    const live = await startLive();
    const t = await boot({
        callerLimits: true,
        env: { MEDIAHUB_VIDEO_URL: site, MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIMITS_MINUTE: '3' },
    });
    try {
        const read = (path, opts) => request(t.base, path, opts);
        const spec = (await read('/openapi.json')).json();
        function assertResponse(path, status, contentType, response) {
            assert.equal(response.status, status, response.text);
            assert.equal(response.headers['content-type'].split(';')[0], contentType);
            conforms(spec, spec.paths[path].get.responses[status].content[contentType].schema, response.json());
        }

        await check('Video advertises just its three public GETs on the Video origin', async () => {
            const r = await read('/openapi.json', { headers: { 'x-forwarded-proto': 'http' } });
            assert.equal(r.status, 200);
            assert.match(r.headers['content-type'], /^application\/json\b/);
            assert.equal(r.headers['cache-control'], 'public, max-age=300');
            assert.match(r.headers.vary, /\bHost\b/);
            assert.equal(spec.openapi, '3.1.0');
            assert.equal(spec.info.title, 'OpenVibe.Video public read API');
            assert.deepEqual(r.json().servers, [{ url: site }]);
            assert.deepEqual(Object.keys(spec.paths).sort(), publicPaths.slice().sort());
            for (const methods of Object.values(spec.paths)) {
                assert.deepEqual(Object.keys(methods), ['get']);
                assert.equal(methods.get.requestBody, undefined);
                assert.equal(methods.get.security, undefined);
            }
            assert.equal(spec.security, undefined);
            const redirect = await read('/api/v1/openapi.json');
            assert.equal(redirect.status, 308);
            assert.equal(redirect.headers.location, '/openapi.json');
        });

        await check('Video discovery identifies working same-host HTML, Markdown and JSON', async () => {
            const r = await read('/.well-known/agent.json');
            assert.equal(r.status, 200);
            const manifest = r.json();
            assert.equal(manifest.docs, site + '/docs');
            assert.equal(manifest.openapi, site + '/openapi.json');
            assert.deepEqual(manifest.mcp, { transport: 'streamable-http', url: 'https://openvibe.services/mcp' }, 'Video advertises the network MCP server');
            const doc = await read(new URL(manifest.docs).pathname);
            assert.equal(doc.status, 200);
            assert.match(doc.headers['content-type'], /^text\/html\b/);
            assert.match(doc.headers.link, /<https:\/\/openvibe\.video\/docs\.md>/);
            assert.ok(doc.text.includes('href="/openapi.json"'));
            assert.equal((doc.text.match(/<main(?:\s|>)/g) || []).length, 1, 'only the layout owns the main landmark');
            for (const path of publicPaths) assert.ok(doc.text.includes(`GET ${path}`), path);
            for (const [path, headers] of [['/docs.md', {}], ['/docs', { accept: 'text/markdown' }]]) {
                const md = await read(path, { headers });
                assert.equal(md.status, 200);
                assert.match(md.headers['content-type'], /^text\/markdown\b/);
                assert.ok(md.text.includes('Public Video API') && md.text.includes('/openapi.json'));
                assert.ok(md.text.includes(`canonical: "${site}/docs"`));
            }
            const llms = await read('/llms.txt');
            assert.equal(llms.status, 200);
            assert.ok(llms.text.includes(`${site}/docs.md`) && llms.text.includes(`${site}/openapi.json`), llms.text);
        });

        await check('Video llms carries one agent Command line block and its published recipes run on fixtures', async () => {
            const llms = await read('/llms.txt');
            assert.strictEqual((llms.text.match(/^## Command line$/gm) || []).length, 1, 'one Command line section');
            const cliAt = llms.text.indexOf('## Command line');
            const optAt = llms.text.indexOf('\n## Optional\n');
            assert.ok(cliAt > 0 && optAt > cliAt, 'Command line before Optional');
            const cli = llms.text.slice(cliAt, optAt);
            assert.ok(cli.includes(`curl -fsS "https://openvibe.video/api/v1/video/watchable/latest?limit=1" | jq ".items | length"`), 'latest recipe');
            assert.ok(cli.includes('Accept: text/markdown') && cli.includes('https://openvibe.video/docs'), 'docs Markdown recipe');
            assert.ok(cli.includes('https://openvibe.video/llms.txt'), 'llms recipe');
            for (const link of ['https://openvibe.video/.well-known/agent.json', 'https://openvibe.video/.well-known/mcp.json', 'https://openvibe.video/openapi.json', 'https://openvibe.network/agents']) assert.ok(cli.includes(link), `${link} linked`);
            const full = await read('/llms-full.txt');
            assert.strictEqual((full.text.match(/^## Command line$/gm) || []).length, 1, 'one Command line section in llms-full');
            assert.ok(full.text.indexOf('## Command line') < full.text.indexOf('## About'), 'recipes come before the pages');

            const { execFile } = require('child_process');
            const { promisify } = require('util');
            const pexec = promisify(execFile);
            const cmds = cli.split('\n').filter((l) => l.startsWith('curl -fsS '));
            assert.strictEqual(cmds.length, 3, 'three published commands');
            const fixtureBase = `http://127.0.0.1:${new URL(t.base).port}`;
            const run = async (cmd) => (await pexec('bash', ['-c', cmd.replaceAll('https://openvibe.video', fixtureBase).replace(/^curl -fsS /, 'curl -fsS -H "Host: openvibe.video" ')], { encoding: 'utf8', timeout: 15000 })).stdout;
            const latestOut = await run(cmds[0]);
            assert.strictEqual(latestOut.trim(), '1', 'published jq recipe sees the fixture recording');
            const docsMd = await run(cmds[1]);
            assert.ok(docsMd.includes('Public Video API'), 'published docs command prints the real Markdown docs');
            const llmsHead = await run(cmds[2]);
            assert.ok(llmsHead.includes('# OpenVibe.Video') && llmsHead.includes('> Videos people upload'), 'published llms command prints the site map');
        });

        await check('both advertised Video MCP discovery aliases point to the Network server only', async () => {
            for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
                const r = await read(path);
                assert.equal(r.status, 200);
                assert.match(r.headers['content-type'], /^application\/json\b/);
                const card = r.json();
                assert.equal(card.site, 'openvibe.video');
                assert.equal(card.agentCard, site + '/.well-known/agent.json');
                assert.deepEqual(card.servers.map(({ url, transport }) => [url, transport]), [
                    ['https://openvibe.services/mcp', 'streamable-http'],
                ]);
                for (const host of ['openvibe.download', 'openvibe.pics']) {
                    const other = await read(path, { host });
                    assert.ok(!other.text.includes(site + '/.well-known/agent.json'), `${host} does not get the Video MCP card`);
                }
            }
            const head = await read('/.well-known/mcp.json', { method: 'HEAD' });
            assert.equal(head.status, 200);
            assert.equal(head.text, '');
            assert.equal((await read('/.well-known/mcp.json/extra')).status, 404);
            assert.equal((await read('/mcp')).status, 404);
        });

        await check('existing Download and Pics OpenAPI documents are unchanged and not Video docs', async () => {
            for (const host of ['openvibe.download', 'openvibe.pics']) {
                const r = await read('/openapi.json', { host });
                assert.equal(r.status, 200);
                const existing = r.json();
                assert.equal(existing.info.title, 'OpenVibe.MediaHub API');
                assert.equal(new URL(existing.servers[0].url).hostname, host);
                assert.ok(existing.paths['/api/v1/files']);
                assert.equal(existing.paths[watchable], undefined);
                assert.ok(!(await read('/docs', { host })).text.includes('Public Video API'));
                assert.equal((await read(watchable, { host })).status, 404);
            }
        });

        await check('watchable and recent watchables match the published schemas', async () => {
            const one = await read(watchable + '?url=' + encodeURIComponent(site + '/v/71'));
            assertResponse(watchable, 200, 'application/json', one);
            assert.equal(one.json().file_url, 'https://openvibe.media/v/71');
            assert.equal(one.json().page_url, site + '/v/71');
            const missing = await read(watchable);
            assertResponse(watchable, 400, 'application/problem+json', missing);
            const unavailable = await read(watchable + '?url=' + encodeURIComponent(site + '/v/99'));
            assertResponse(watchable, 404, 'application/problem+json', unavailable);
            const list = await read(latest + '?limit=1');
            assertResponse(latest, 200, 'application/json', list);
            assert.deepEqual(list.json().items.map((item) => [item.title, item.file_url]), [['Public recording', undefined]]);
        });

        await check('anonymous paginated lists contain public playlists only and accurately describe refusal', async () => {
            const owner = t.network.addUser('reader');
            const bearer = t.network.userToken(owner);
            for (const [title, visibility] of [['First visible', 'public'], ['Second visible', 'public'], ['Unlisted', 'unlisted'], ['Private', 'private']]) {
                const created = await read('/api/v1/video/playlists', {
                    method: 'POST', json: { title, visibility }, headers: { authorization: `Bearer ${bearer}` },
                });
                assert.equal(created.status, 201, created.text);
            }
            const url = (handle) => playlists.replace('{username}', handle);
            const response = await read(url('reader') + '?limit=1');
            assertResponse(playlists, 200, 'application/json', response);
            assert.deepEqual(response.json().playlists.map((row) => row.title), ['Second visible']);
            assert.ok(response.json().next_cursor);
            const next = await read(url('reader') + '?limit=1&cursor=' + encodeURIComponent(response.json().next_cursor));
            assertResponse(playlists, 200, 'application/json', next);
            assert.deepEqual(next.json().playlists.map((row) => row.title), ['First visible']);
            assert.equal(next.json().next_cursor, null);
            assertResponse(playlists, 404, 'application/problem+json', await read(url('no_such_person')));
            const limited = await read(url('reader'));
            assertResponse(playlists, 429, 'application/problem+json', limited);
            assert.match(limited.headers['retry-after'], /^\d+$/);
        });
    } finally {
        await t.close();
        await live.close();
    }
    done();
})().catch((error) => { console.error(error); process.exit(1); });
