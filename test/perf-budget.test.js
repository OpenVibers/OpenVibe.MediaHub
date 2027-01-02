'use strict';
// Size budgets for openvibe.download's home page (roadmap WS-T task 1, openvibe-shared/perf-budget): the
// server as it runs (a fresh database), measured without a browser. Budgets sit about 10% above the
// 2026-10-08 measurement (see below); raising one is a decision to state in the commit.
//   node test/perf-budget.test.js
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { measure, check, format } = require('openvibe-shared/perf-budget');

// Budgets are set from the numbers measured on 2026-10-08 (the real ones, fresh database), rounded up with about 10%
// headroom; file counts are the measured counts and external files stay at 0.
const BUDGETS = {
    htmlRawKB: 95.5, // 95.5 openvibe-shared v4.534.0 (2026-12-26: measured 95.1, raised by pin-bump from 95); 95 openvibe-shared v4.531.0 (2026-12-26: measured 94.9, raised by pin-bump from 94); 94 openvibe-shared v4.505.0 (2026-12-24: measured 93.5, raised by pin-bump from 92.5; the no-training signals the Pics AI training switch needs); 92.5 openvibe-shared v4.479.0 (2026-12-21: measured 92.2, raised by pin-bump from 89.5); 89.5 openvibe-shared v4.422.0 (2026-12-13: measured 89.1, raised by pin-bump from 86); 86 openvibe-shared v4.405.0 (2026-12-11: measured 86, raised by pin-bump from 85.5); 85.5 openvibe-shared v4.391.0 (2026-12-10: measured 85.1, raised by pin-bump from 85); 85 openvibe-shared v4.345.0 (2026-11-28: measured 84.7, raised by pin-bump from 84.5); 84.5 openvibe-shared v4.336.0 (2026-11-21: measured 84.3, raised by pin-bump from 84); 84 openvibe-shared v4.291.0 (2026-11-17: measured 83.9, raised by pin-bump from 77.5); 77.5 openvibe-shared v4.285.0 (2026-11-16: measured 77.2, raised by pin-bump from 77); 77 (2026-11-16): measured 76.7 with Download as "You are here" and Video a link; 76.5 openvibe-shared v4.256.0 (2026-11-14: measured 76.5, raised by pin-bump from 64); 64 openvibe-shared v4.227.0 (2026-11-12: measured 64, raised by pin-bump from 63.5); 63.5 openvibe-shared v4.202.0 (2026-11-11: measured 63.2, raised by pin-bump from 62.5); 62.5 (2026-11-10: measured 61.8 with openvibe-shared 4.192.0: the small player's script tag, the footer's online strip, the site name's dropdown); 60.4: measured 58.4 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
                       // FAQPage JSON-LD) and next steps on the network; was 29.7 at 27.5
    htmlBrotliKB: 16, // 16 openvibe-shared v4.531.0 (2026-12-26: measured 15.7, raised by pin-bump from 15.5); 15.5 openvibe-shared v4.479.0 (2026-12-21: measured 15.2, raised by pin-bump from 15); 15 openvibe-shared v4.422.0 (2026-12-13: measured 14.8, raised by pin-bump from 14.3); 14.3 openvibe-shared v4.345.0 (2026-11-28: measured 14.1); 14 openvibe-shared v4.291.0 (2026-11-17: measured 13.9, raised by pin-bump from 13.5); 13.5 (2026-11-10: measured 13.1 with openvibe-shared 4.192.0, as above); 12.6 before; 12.3 (2026-11-07: nine features on the home); 10.6 openvibe-shared 4.22.0: the navbar's magnifier search button and More dropdown (search.js and loading.js load only when used); 9.4 on 10-22 (the same sections); was 7.7 at 7.1
    jsFiles: 7, // 7 openvibe-shared v4.583.0 (2026-12-30: measured 7, raised by pin-bump from 6); 6: /shared/ov-glyphs.js in place of Font Awesome's stylesheet (2026-11-01, plan L54 K4); was: 5 (theme-loader, web-runtime, navbar, footer, boost: openvibe-shared/shell)
    jsRawKB: 401,   // 400.5 with openvibe-shared 4.80.0: 33 more solid glyphs in ov-glyphs.js (2026-11-01); 393.9 with openvibe-shared 4.77.0: the navbar loads the glyphs when a page first shows an icon (2026-11-01); 393: 393: /shared/ov-glyphs.js in place of Font Awesome (2026-11-01, plan L54 K4; Font Awesome's CSS and font were external, uncounted, and heavier); 328.2 openvibe-shared 4.70.0 (2026-11-01: the app bar, busy(), skeletons, view transitions); 324.8 with openvibe-shared 4.66.0: the mark with depth and motion, ov-fx loaded on request (2026-10-31); 323.2 with openvibe-shared 4.59.0: the Pair mark beside the name, set in the brand face (2026-10-31); 321.1 with openvibe-shared 4.53.0: the footer's columns fold on phones (2026-10-30); 318.1 with openvibe-shared 4.52.0: the Dock's loader and its Chats tab (2026-10-30); 315.6 with openvibe-shared 4.48.0 (the site switcher on the mark, the menu's Start tab and quick tools; Kit's touch hit areas and the phone navbar fix, 4.44-4.47.3); 307.8 with openvibe-shared 4.43.0 (room.css carries the kit tokens, 4.39.1; the kit's 4.39.0 rules); 300.5 openvibe-shared 4.25.0: the menu's orb beside the brand, both balances on phones, messages, the account sheet on phones and the bar stepping away on phones; 293 openvibe-shared 4.22.0: the navbar's magnifier search button and More dropdown (search.js and loading.js load only when used); 287.2 Shared 4.17.0: OpenCoins and Vibes chips (wallet: true) in the navbar; 273.2 with Shared 4.15.0 (2026-10-27: the compact footer opens into the whole one, the pulse line); 264.3 with Shared 4.13.0; 239.8
    jsBrotliKB: 98,   // 97.6 with openvibe-shared 4.80.0 (2026-11-01); 96.1 with openvibe-shared 4.77.0 (2026-11-01); 96: 96: /shared/ov-glyphs.js in place of Font Awesome (2026-11-01, plan L54 K4); 80.2 openvibe-shared 4.70.0 (2026-11-01: the app bar, busy(), skeletons, view transitions); 79.5 with openvibe-shared 4.59.0: the Pair mark beside the name, set in the brand face (2026-10-31); 78.2 with openvibe-shared 4.52.0: the Dock's loader and its Chats tab (2026-10-30); 77.6 with openvibe-shared 4.48.0 (the site switcher on the mark, the menu's Start tab and quick tools; Kit's touch hit areas and the phone navbar fix, 4.44-4.47.3); 76.1 with openvibe-shared 4.43.0 (room.css carries the kit tokens, 4.39.1; the kit's 4.39.0 rules); 74.2 openvibe-shared 4.25.0: the menu's orb beside the brand, both balances on phones, messages, the account sheet on phones and the bar stepping away on phones; 70.5 Shared 4.17.0: OpenCoins and Vibes chips (wallet: true) in the navbar; 67.9 Shared 4.15.0; 65.3 Shared 4.12.0: the light/dark switch, the seasonal mark and the theme pairs; 56.5
    cssFiles: 5, // 5 openvibe-shared v4.576.0 (2026-12-29: measured 5, raised by pin-bump from 3); 3 openvibe-shared v4.547.0 (2026-12-27: measured 3, raised by pin-bump from 2); 2 (app.css + the cached /shared/showcase.css)
    cssRawKB: 104, // 104 openvibe-shared v4.604.0 (2027-01-02: measured 103.6, raised by pin-bump from 103.5); 103.5 openvibe-shared v4.600.0 (2027-01-01: measured 103.4, raised by pin-bump from 103); 103 openvibe-shared v4.598.0 (2027-01-01: measured 102.6, raised by pin-bump from 102.5); 102.5 openvibe-shared v4.576.0 (2026-12-29: measured 102.2, raised by pin-bump from 93); 93 openvibe-shared v4.559.0 (2026-12-28: measured 92.8, raised by pin-bump from 91.5); 91.5 openvibe-shared v4.554.0 (2026-12-27: measured 91.1, raised by pin-bump from 91); 91 openvibe-shared v4.549.0 (2026-12-27: measured 90.7, raised by pin-bump from 90); 90 openvibe-shared v4.547.0 (2026-12-27: measured 90, raised by pin-bump from 63.5); 63.5 openvibe-shared v4.515.0 (2026-12-24: measured 63.1, raised by pin-bump from 62.2); 62.2 (2026-12-20: measured 61.9, app.css comments shortened with no rule change — headroom follow-up to #758, muse7); 62.5 (2026-12-16: measured 62.2, softer status pills, from 62); 62 openvibe-shared v4.345.0 with the watch page rows, channel Follow and code size (2026-11-28: measured 61.7); 61.5 openvibe-shared v4.291.0 (2026-11-17: measured 61.1, raised by pin-bump from 54); 54 openvibe-shared v4.284.0 (2026-11-16: measured 53.8, raised by pin-bump from 53.5); 53.5 openvibe-shared v4.256.0 (2026-11-14: measured 53.4, raised by pin-bump from 53); 53 openvibe-shared v4.250.0 on main of 2026-11-14 (CI measured 52.1); 52 openvibe-shared v4.250.0 (2026-11-14: measured 51.9, raised by pin-bump from 50); 50 openvibe-shared v4.229.0 (2026-11-12: measured 49.6, raised by pin-bump from 45.7); 45.7: measured 40.7 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssBrotliKB: 19.5, // 19.5 openvibe-shared v4.604.0 (2027-01-02: measured 19.1, raised by pin-bump from 19); 19 openvibe-shared v4.576.0 (2026-12-29: measured 18.8, raised by pin-bump from 17); 17 openvibe-shared v4.559.0 (2026-12-28: measured 16.6, raised by pin-bump from 16.5); 16.5 openvibe-shared v4.547.0 (2026-12-27: measured 16.1, raised by pin-bump from 11.3); 11.3 openvibe-shared v4.345.0 with the watch page rows, channel Follow and code size (2026-11-28: measured 11.1); 11 openvibe-shared v4.291.0 (2026-11-17: measured 11, raised by pin-bump from 10); 10 openvibe-shared v4.256.0 (2026-11-14: measured 9.6, raised by pin-bump from 9.5); 9.5 openvibe-shared v4.250.0 (2026-11-14: measured 9.4, raised by pin-bump from 9); 8.4 (2026-11-02: the drive scene, MOTION-1); 7.5 with 2026-11-01: phone table cards (2026-11-01); 7.2 with openvibe-shared 4.48.0 (the site switcher on the mark, the menu's Start tab and quick tools; Kit's touch hit areas and the phone navbar fix, 4.44-4.47.3); 5.4 with Shared 4.13.0 (2026-10-26: account links); 3.7; 4.2 with the drive previews (10-15)
    externalFiles: 0,   // 0
};

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

(async () => {
    // A database of its own (not the shared dev PGlite in data/pglite, and not whatever the caller's
    // DATABASE_URL names), so the measurement is the server on a fresh database and the run leaves nothing.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-budget-'));
    const pgliteDir = path.join(dir, 'pglite');
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test',
            DATABASE_URL: '', DATABASE_DIRECT_URL: '', VALKEY_URL: '', MEDIAHUB_PGLITE_DIR: pgliteDir,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const base = `http://127.0.0.1:${port}`;
    try {
        let up = false;
        for (let i = 0; i < 600 && !up; i++) {
            up = await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up, `the server did not start:\n${stderr}`);
        assert.ok(fs.existsSync(pgliteDir), 'the server did not use the isolated database (MEDIAHUB_PGLITE_DIR)');
        const m = await measure({ base });
        const over = check(m, BUDGETS);
        assert.deepStrictEqual(over, [], format(m, over));
        console.log(format(m));
        console.log('perf budget: all checks passed');
    } finally {
        child.kill();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
