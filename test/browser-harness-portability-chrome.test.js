'use strict';
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');

function disposition(skip, required, chrome) {
    return skip ? 'skipped' : chrome ? 'run' : required ? 'missing' : 'skipped';
}
assert.equal(disposition(false, true, null), 'missing');
assert.equal(disposition(false, false, null), 'skipped');
assert.equal(disposition(true, true, '/fixture/chrome'), 'skipped');
assert.equal(disposition(false, true, '/fixture/chrome'), 'run');

(async () => {
    const chrome = h.findChrome();
    const result = disposition(process.env.OV_SKIP_BROWSER === '1', process.env.OV_REQUIRE_BROWSER === '1', chrome);
    if (result === 'missing') throw Error('browser-harness-portability-chrome: required Chrome missing');
    if (result === 'skipped') {
        console.log('browser-harness-portability-chrome: skipped (explicit skip or optional Chrome absent)');
        return;
    }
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
