'use strict';
// A membership's storage (the owner's decision of 12-07 §10: Plus 100 GB, Pro 250 GB; free accounts 25 GB). The drive
// reads the person's membership from OpenVibe.Billing's entitlements (kind 'membership', scope = the plan) with a
// service token for openvibe.billing, scope billing.entitlement.check. The usage bar and the upload check both use the
// person's own limit; Billing down or unreachable leaves the free amount, never less.
//
//   node test/drive-membership.test.js
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { upload, bytes } = require('./helpers/drive');

const MB = 1024 * 1024;

(async () => {
    // OpenVibe.Billing's GET /api/v1/entitlements/:subject, for the plans this test hands out.
    const plans = new Map();
    let billingDown = false;
    const seen = [];
    const billing = http.createServer((req, res) => {
        seen.push({ url: req.url, auth: Boolean(req.headers.authorization) });
        const m = /^\/api\/v1\/entitlements\/(usr_[0-9A-HJKMNP-TV-Z]{26})$/.exec(req.url);
        if (billingDown || !m) { res.writeHead(billingDown ? 503 : 404, { 'content-type': 'application/json' }); return res.end('{}'); }
        const plan = plans.get(m[1]);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ subject: m[1], entitlements: plan ? [{ kind: 'membership', scope: plan, active: true }] : [{ kind: 'subscription', scope: 'usr_x', active: true }] }));
    });
    await new Promise((ok) => billing.listen(0, '127.0.0.1', ok));

    const t = await boot({
        env: {
            OV_BILLING_INTERNAL_URL: `http://127.0.0.1:${billing.address().port}`,
            MEDIAHUB_QUOTA_BYTES: String(4 * MB),
            MEDIAHUB_PLUS_QUOTA_BYTES: String(10 * MB),
            MEDIAHUB_PRO_QUOTA_BYTES: String(25 * MB),
            MEDIAHUB_MAX_FILE_BYTES: String(8 * MB),
            MEDIAHUB_PART_BYTES: String(5 * MB),
        },
    });
    const kim = t.network.addUser('kim');
    const sam = t.network.addUser('sam');
    const lee = t.network.addUser('lee');
    const ana = t.network.addUser('ana');
    plans.set(sam.subject, 'plus');
    plans.set(lee.subject, 'pro');
    plans.set(ana.subject, 'pro');
    const limitOf = async (u) => (await t.get('/api/v1/usage', { as: u })).json().usage.bytes_limit;

    await check('each person\'s storage follows their membership: free, Plus, Pro', async () => {
        assert.strictEqual(await limitOf(kim), 4 * MB, 'no membership: the free amount');
        assert.strictEqual(await limitOf(sam), 10 * MB, 'Plus');
        assert.strictEqual(await limitOf(lee), 25 * MB, 'Pro');
        assert.ok(seen.length >= 3 && seen.every((r) => r.auth), 'Billing is asked with a service token');
        const asked = t.network.tokenRequests ? t.network.tokenRequests.filter((r) => r.audience === 'openvibe.billing') : [];
        if (t.network.tokenRequests) assert.ok(asked.some((r) => r.scope === 'billing.entitlement.check'), 'the token is for billing.entitlement.check');
    });

    await check('the upload check uses the member\'s own limit', async () => {
        // 6 MB is over the free 4 MB and under Plus's 10 MB.
        const free = await upload(t, kim, bytes(6 * MB, 'kim-big'), { name: 'big.bin' });
        assert.ok(free.status >= 400 && free.status < 500, `the free account is refused: ${free.status} ${free.text.slice(0, 200)}`);
        assert.strictEqual(free.json().code, 'file.quota');
        const plus = await upload(t, sam, bytes(6 * MB, 'sam-big'), { name: 'big.bin' });
        assert.strictEqual(plus.status, 201, `a Plus member stores it: ${plus.status} ${plus.text.slice(0, 200)}`);
    });

    await check('Billing down leaves the free amount, never less', async () => {
        billingDown = true;
        assert.strictEqual(await limitOf(ana), 4 * MB, 'unreadable is no membership (ana was never read before)');
        billingDown = false;
    });

    await t.close();
    billing.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
