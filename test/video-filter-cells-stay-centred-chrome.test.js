'use strict';
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { start } = require('./helpers/filter-chip-fixture');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    // The CI chrome lane sets OV_REQUIRE_BROWSER=1: there a missing Chrome is a failure, never a pass.
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('video-filter-cells-stay-centred-chrome: required Chrome missing');
    console.log('video-filter-cells-stay-centred-chrome: skipped (no Chrome, or OV_SKIP_BROWSER=1)');
    process.exit(0);
}

(async () => {
    const fixture = await start();
    let browser;
    try {
        browser = await h.launch({});
        for (const width of [390, 1280]) for (const scheme of ['dark', 'light']) {
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height: 900 });
            const theme = BUILTIN_THEMES.find(t => t.id === (scheme === 'light' ? 'paper' : 'vibe'));
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: theme.id, variables: theme.variables }))});localStorage.setItem('ov_display',JSON.stringify({scheme:'manual',seasonal:'off',motion:'full'}));` });
            await page.goto(fixture.url);
            await page.evaluate('document.fonts.ready.then(()=>true)');
            await page.send('DOM.enable'); await page.send('CSS.enable');
            const { root } = await page.send('DOM.getDocument');
            const { nodeIds } = await page.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '.ovv-filter-chip' });
            assert.equal(nodeIds.length, 10, 'All and every category render');
            let before;
            for (const state of ['default', 'hover', 'focus', 'active']) {
                for (const nodeId of nodeIds) await page.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: state === 'default' ? [] : state === 'focus' ? ['focus', 'focus-visible'] : [state] });
                await page.settle({ minMs: 250, maxMs: 500 });
                const rows = await page.evaluate(`Array.from(document.querySelectorAll('.ovv-filter-chip'), el => {
                    const r = el.getBoundingClientRect(), cell = el.querySelector('.ovv-filter-icon').getBoundingClientRect(), svg = el.querySelector('svg');
                    const ink = svg && svg.getBoundingClientRect();
                    return { key: el.dataset.ovvChip, x: r.x, y: r.y, width: r.width, height: r.height, cellY: cell.y + cell.height/2,
                        glyphX: ink && ink.x + ink.width/2 - (cell.x + cell.width/2), glyphY: ink && ink.y + ink.height/2 - (cell.y + cell.height/2),
                        cellWidth: cell.width, cellHeight: cell.height, transform: getComputedStyle(el.querySelector('.ovv-filter-icon')).transform };
                })`);
                for (const row of rows) {
                    assert.equal(row.transform, 'none', row.key + ' keeps its glyph upright in ' + state);
                    assert(row.height >= (width === 390 ? 44 : 36), 'chip remains a full target');
                    assert(Math.abs(row.cellY - row.y - row.height/2) <= 1, row.key + ' cell is centred in its chip');
                    assert(Math.abs(row.glyphX) <= 1 && Math.abs(row.glyphY) <= 1, row.key + ' drawing box stays in its grid cell');
                    assert.equal(row.cellWidth, 21); assert.equal(row.cellHeight, 21);
                }
                if (before) assert.deepEqual(rows, before, width + ' ' + scheme + ' ' + state + ' preserves all cell geometry');
                else before = rows;
            }
            assert(await page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), 'rail scroll does not overflow the page');
            await page.close(); await context.dispose();
        }
        console.log('Video filter cells keep their size, centre and orientation at both widths and themes through hover, focus and press');
    } finally { if (browser) await browser.close(); await fixture.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
