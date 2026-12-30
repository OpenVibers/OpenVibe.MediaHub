'use strict';
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const { skipReason } = require('./helpers/chrome');

// The skip decision every moved browser test takes (test/helpers/chrome.js skipReason), with Chrome found or not.
function decide(env, chrome) {
    const saved = { find: h.findChrome, skip: process.env.OV_SKIP_BROWSER, require: process.env.OV_REQUIRE_BROWSER };
    h.findChrome = () => chrome;
    for (const [k, v] of [['OV_SKIP_BROWSER', env.skip], ['OV_REQUIRE_BROWSER', env.require]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { return skipReason('fixture-check'); } catch (e) { return { threw: e.message }; } finally {
        h.findChrome = saved.find;
        for (const [k, v] of [['OV_SKIP_BROWSER', saved.skip], ['OV_REQUIRE_BROWSER', saved.require]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
}
assert.deepEqual(decide({ require: '1' }, null), { threw: 'fixture-check: OV_REQUIRE_BROWSER=1 but no Chrome (set CHROME_BIN)' }, 'required and no Chrome: an error, never a skip');
assert.equal(decide({}, null), 'no Chrome; set CHROME_BIN', 'optional and no Chrome: a skip with its reason');
assert.equal(decide({ skip: '1', require: '1' }, null), 'OV_SKIP_BROWSER=1', 'an explicit skip wins');
assert.equal(decide({ skip: '1' }, '/fixture/chrome'), 'OV_SKIP_BROWSER=1', 'an explicit skip skips with Chrome there too');
assert.equal(decide({ require: '1' }, '/fixture/chrome'), '', 'Chrome there: it runs');
assert.equal(decide({}, '/fixture/chrome'), '', 'Chrome there, nothing asked: it runs');

(async () => {
    const skip = skipReason('browser-harness-portability-chrome');
    if (skip) {
        console.log(`browser-harness-portability-chrome: skipped (${skip})`);
        return;
    }
    const chrome = h.findChrome();
    // A standalone, inert document. No site, API, credentials, media or network.
    const markup = '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<style>summary{min-height:44px;cursor:pointer}summary:focus-visible{outline:2px solid currentColor}</style>' +
        '<details><summary>Details</summary><p>Fixture answer</p></details>';
    const browser = await h.launch({ bin: chrome });
    try {
        for (const width of [390, 1280]) {
            const context = await browser.newContext();
            try {
                const page = await h.openPage(browser, context, { width, height: 844, block: ['http://*', 'https://*'] });
                try {
                    await page.goto('data:text/html,' + encodeURIComponent(markup));
                    const rect = await page.evaluate('JSON.stringify(document.querySelector("summary").getBoundingClientRect())');
                    const { x, y, width: w, height } = JSON.parse(rect);
                    assert(height >= 44);
                    assert.equal(await page.evaluate('document.querySelector("details").open'), false);
                    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x + w/2, y: y + height/2, button: 'left', clickCount: 1 });
                    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + w/2, y: y + height/2, button: 'left', clickCount: 1 });
                    await h.eventually(async () => assert.equal(await page.evaluate('document.querySelector("details").open'), true));
                    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
                    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                    await h.eventually(async () => assert.equal(await page.evaluate('document.querySelector("details").open'), false));
                    assert(await page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'));
                } finally { await page.close(); }
            } finally { await context.dispose(); }
        }
    } finally { await browser.close(); }
    console.log('Shared browser harness: portable Chrome discovery, actual mouse and keyboard disclosure at 390 and 1280.');
})().catch(error => { console.error(error); process.exitCode = 1; });
