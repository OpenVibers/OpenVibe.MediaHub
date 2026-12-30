'use strict';
// Screenshots of the drive and a file page at phone and desktop widths, dark and light, into <out dir>. A hand tool,
// not a test, and nothing runs it: no script or doc names it. It needs Playwright installed (not a dependency) and
// a Chrome the shared harness can find (CHROME_BIN or the usual paths).
//   npm install --no-save playwright-core && node scripts/shots-drive.js <out dir>
const { boot } = require('../test/helpers/boot');
const { SAME, bytes, upload, share } = require('../test/helpers/drive');
const { findChrome } = require('openvibe-shared/browser-harness');
const { chromium } = require('playwright-core');
const OUT = process.argv[2];
(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    for (const name of ['Taxes 2026', 'Photos', 'Band practice', 'Work projects']) await t.get('/folders', { as: kim, form: { name }, headers: SAME });
    const files = [
        ['Quarterly report final v3.pdf', 'application/pdf'], ['budget-2026.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
        ['pitch deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'], ['site-backup.zip', 'application/zip'],
        ['notes.md', 'text/markdown'], ['demo take 4.mp3', 'audio/mpeg'], ['launch trailer.mp4', 'video/mp4'], ['server.js', 'text/javascript'],
        ['letter to the landlord.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ];
    let first = null;
    for (const [name, contentType] of files) {
        const f = (await upload(t, kim, bytes(2000 + name.length * 997, name), { name, contentType })).json().file;
        if (!first) first = f;
    }
    await share(t, kim, { file_id: first.id, hours: 72 });
    const cookie = t.signIn(kim);
    const [cname, ...rest] = cookie.split('=');
    const b = await chromium.launch({ executablePath: findChrome() });
    const shots = [['/files', 'drive'], [`/files/${first.id}`, 'file'], ['/files?folder=__EMPTY__', 'empty']];
    const emptyFolder = (await t.get('/api/v1/folders', { as: kim })).json().folders.find((f) => f.name === 'Photos');
    for (const [w, scheme] of [[390, 'dark'], [1280, 'dark'], [1280, 'light'], [390, 'light']]) {
        const ctx = await b.newContext({ viewport: { width: w, height: w < 700 ? 844 : 900 }, deviceScaleFactor: 2, isMobile: w < 700, hasTouch: w < 700, colorScheme: scheme });
        await ctx.addCookies([{ name: cname, value: rest.join('='), url: t.base }]);
        const p = await ctx.newPage();
        const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
        for (const [path0, label] of shots) {
            const path = path0.replace('__EMPTY__', emptyFolder.id);
            await p.goto(t.base + path, { waitUntil: 'load' });
            await p.waitForTimeout(700);
            const docW = await p.evaluate(() => document.documentElement.scrollWidth);
            require('fs').appendFileSync(OUT + '/log.txt', [w, scheme, label, 'docW', docW, errs.length ? errs.join(' | ').slice(0, 300) : 'no errors'].join(' ') + '\n');
            await p.screenshot({ path: `${OUT}/dl-${label}-${w}-${scheme}.png`, fullPage: true });
            if (label === 'drive' && scheme === 'dark') {
                await p.click('.dr-new > summary');
                await p.waitForTimeout(400);
                await p.screenshot({ path: `${OUT}/dl-new-${w}.png` });
                await p.keyboard.press('Escape');
                await p.click('.dr-file:nth-child(2) .dr-more > summary');
                await p.waitForTimeout(300);
                await p.screenshot({ path: `${OUT}/dl-menu-${w}.png` });
                await p.keyboard.press('Escape');
                await p.click('.dr-view label:nth-child(2)');
                await p.waitForTimeout(300);
                await p.screenshot({ path: `${OUT}/dl-list-${w}.png`, fullPage: true });
                await p.click('.dr-view label:nth-child(1)');
            }
        }
        await ctx.close();
    }
    await b.close();
    await t.close();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
