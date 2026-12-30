'use strict';
// Many requests per test file: the per-address limits would answer 429 part-way. The per-caller limits
// (server/http/caller-limits.js) count nobody unless a test asks: boot({ callerLimits: true, limitsNow }).
process.env.MEDIAHUB_RATE_LIMIT_PER_MIN = process.env.MEDIAHUB_RATE_LIMIT_PER_MIN || '100000';
process.env.MEDIAHUB_API_RATE_LIMIT_PER_MIN = process.env.MEDIAHUB_API_RATE_LIMIT_PER_MIN || '100000';
/**
 * Boots OpenVibe.MediaHub on a temp database with a mock Network (test/helpers/mocks.js), captures every log line, and
 * returns a small HTTP client. Every test file gets its own.
 *
 *   const t = await boot();
 *   t.get(path, { as: user, bearer, json, form, headers, method, cookie })
 *   t.signIn(user) → cookie header value (media-hub_at = a Network user token, as after /auth/callback)
 *   t.logs(), t.dbDump()
 */
const http = require('http');
const { startNetwork } = require('./mocks');
const { startMedia } = require('./media');
const { skipsIn } = require('openvibe-shared/test-runner');

// A `<label>: skipped (<why>)` line still reaches stdout: swallowed here, the runner never sees it and counts the
// skipped file as passed (and OV_REQUIRE_CHROME=1 cannot fail a skipped *-chrome test).
const captured = [];
for (const m of ['log', 'info', 'warn', 'error']) {
    const orig = console[m].bind(console);
    console[m] = (...a) => {
        const line = a.map(String).join(' ');
        captured.push(line);
        if (process.env.VERBOSE) orig(...a);
        else for (const skip of skipsIn(line)) process.stdout.write(skip + '\n');
    };
}

async function boot(opts = {}) {
    const network = await startNetwork(opts.network || {});
    // The stand-in for OpenVibe.Media (test/helpers/media.js): the bytes' real home, in this process.
    const media = opts.media === false ? null : await startMedia(opts.media || {});
    const env = {
        NODE_ENV: 'test', PORT: '0', BASE_URL: 'https://openvibe.download', TRUST_PROXY: '1',
        OV_NETWORK_URL: network.url, OV_NETWORK_INTERNAL_URL: network.url,
        OV_OAUTH_CLIENT_ID: 'media-hub', OV_OAUTH_CLIENT_SECRET: 'media-hub-secret', COOKIE_SECURE: 'false',
        ...(media ? { MEDIAHUB_MEDIA_URL: media.url } : {}),
        ...(opts.env || {}),
    };
    for (const [k, v] of Object.entries(opts.env || {})) if (v === null) delete env[k];
    const configLib = require('../../server/config');
    const { createApp } = require('../../server/app');
    const log = { log: (...a) => captured.push(a.map(String).join(' ')), warn: (...a) => captured.push(a.map(String).join(' ')), error: (...a) => captured.push(a.map(String).join(' ')), info: (...a) => captured.push(a.map(String).join(' ')) };

    const config = configLib.load(env);
    const { createStore } = require('../../server/db');
    const testdb = await require('./db').testDb();
    const store = createStore(testdb.db, { now: opts.now });
    const built = await createApp({ config, store, log, telemetrySink: opts.telemetrySink, limitsNow: opts.limitsNow, callerLimits: opts.callerLimits === true,
        fetchImpl: opts.fetchImpl, indexnow: opts.indexnow });
    await built.ctx.keys.ensure();
    const server = await new Promise((resolve) => { const s = http.createServer(built.app); s.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const signIn = (user) => `media-hub_at=${network.userToken(user)}`;

    async function get(p, o = {}) {
        const headers = { ...(o.headers || {}) };
        if (o.as) headers.cookie = [signIn(o.as), headers.cookie].filter(Boolean).join('; ');
        if (o.cookie) headers.cookie = o.cookie;
        if (o.bearer) headers.authorization = `Bearer ${o.bearer}`;
        let body = o.body;
        if (o.json !== undefined) { body = JSON.stringify(o.json); headers['content-type'] = 'application/json'; }
        // An empty form is still a POST with a body (urlencoded ""), not a GET: the route is a write either way.
        if (o.form !== undefined) { body = new URLSearchParams({ ...o.form }).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
        const sendsBody = body !== undefined && body !== null;
        const res = await fetch(base + p, { method: o.method || (sendsBody ? 'POST' : 'GET'), headers, body: sendsBody ? body : undefined, redirect: 'manual' });
        const buf = Buffer.from(await res.arrayBuffer());
        const text = buf.toString('utf8');
        return { status: res.status, headers: res.headers, text, buffer: buf, json() { return JSON.parse(text); } };
    }

    async function dbDump() {
        const db = built.ctx.s.db;
        const tables = (await db.many("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()")).map((r) => r.name);
        return (await Promise.all(tables.map(async (tname) => JSON.stringify(await db.many(`SELECT * FROM "${tname}"`))))).join('\n');
    }

    const t = {
        base, network, media, config, ctx: built.ctx, app: built.app, get, signIn, dbDump,
        logs: () => captured.join('\n'),
        async close() {
            await new Promise((r) => server.close(r));
            built.ctx.keys.client.stop();
            await testdb.close();
            await network.close();
            if (media) await media.close();
        },
    };
    return t;
}

let failures = 0;
async function check(name, fn) {
    try { await fn(); process.stdout.write(`  ✓ ${name}\n`); } catch (e) { failures++; process.stdout.write(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')}\n`); }
}
function done() { process.stdout.write(failures ? `\n${failures} failed\n` : '\nall passed\n'); process.exit(failures ? 1 : 0); }

module.exports = { boot, check, done };
