'use strict';
// Real watch routes and shipped player scripts, all service/media answers synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { boot } = require('./helpers/boot');
let driver;
for (const p of [process.env.PLAYWRIGHT_PATH, process.env.PLAYWRIGHT_MODULE, 'playwright-core', 'playwright']) {
    try { if (p) { driver = require(p); break; } } catch { /* try the next driver */ }
}
const chrome = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !driver || !fs.existsSync(chrome)) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('watch-overlays-chrome: required Chrome/driver missing');
    console.log('watch-overlays-chrome: skipped (no browser)'); process.exit(0);
}

const title = 'A very long recording title for the watch page, with chapters and all the things that can appear over a player';
const OID = 'med_01M36C11P201ABJECT00000001';
const captions = [{ start: 0, end: 3.5, text: 'One line here' }, { start: 3.5, end: 6, text: 'A second caption that has a much longer line to wrap into two readable rows on a narrow phone' }];
const base = { title, duration_seconds: 6, description: 'Synthetic fixture only.', visibility: 'public', username: 'fixture', display_name: 'Fixture',
    created_at: '2026-10-12T09:30:00.000Z', stream_started_at: '2026-10-12T09:30:00.000Z', stream_ended_at: '2026-10-12T09:30:06.000Z',
    ai_transcript_json: captions, view_count: 20, is_recording: false };
const pips = [{ vod_id: 920, title: 'Corner camera', from: 0, to: 6, offset: 0, x: .73, y: .7, w: .25, muted: true }];
const tape = { url: 'https://openvibe.bot/stage/tape/rob_fixture', segments: [{ from: 0, to: 6, at: 1791797400000 }] };
const vod = (id, all = true) => ({ ...base, id, stream_id: id, object_id: OID, source_revision: 'a'.repeat(64),
    playback_url: 'https://openvibe.media/v/' + id, file_url: 'https://openvibe.media/v/' + id,
    ...(all ? { pips, stage_tape: tape, content_labels: { labels: ['18+', 'spoilers'] } } : { pips: [], ai_transcript_json: null }),
    ...(id === 902 ? { stream_offset_sec: 30 } : {}) });
const clip = { ...base, id: 910, vod_id: 901, start_time: 0, end_time: 6, object_id: 'med_01M36C11P201ABJECT00000002',
    source_revision: crypto.createHash('sha256').update(JSON.stringify(['clip',910,901,0,6,'a'.repeat(64)])).digest('hex'),
    playback_url: 'https://openvibe.media/c/910', file_url: 'https://openvibe.media/c/910', source_streamer_username: 'fixture',
    source_streamer_display_name: 'Fixture', content_labels: { labels: ['18+', 'spoilers'] } };
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', 'x-ov-fresh-read': '1', 'cache-control': 'no-store' } });
const emptySteps = { task: null, stream_id: null, steps: [] }; // Live server/media-proxy/vods.js:725
const realFetch = globalThis.fetch;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function fetchImpl(url, opts) {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') return realFetch(url, opts); // only boot's local Network/Media mocks
    if (u.hostname !== 'live.test' && u.hostname !== 'chat.test') throw new Error('unexpected external server request in fixture');
    const p = u.pathname;
    let m;
    if ((m = /^\/api\/vods\/(\d+)$/.exec(p))) {
        const id = Number(m[1]);
        if (id === 920) return json({ vod: { ...vod(id, false), title: 'Corner camera' }, clips: [] });
        if ([901, 902, 903, 904, 905, 906].includes(id)) return json({ vod: vod(id, id <= 902), clips: [] });
    }
    if (p === '/api/clips/910') return json({ clip });
    if ((m = /^\/api\/vods\/(\d+)\/agent-steps$/.exec(p))) {
        if (+m[1] <= 902) return json({ task: 'The fixture task', stream_id: 'fixture', steps: [{ offset_seconds: 0, title: 'First step', status: 'started' }, { offset_seconds: 3, title: 'Second step', status: 'started' }] });
        if (+m[1] === 904) return json(null);
        if (+m[1] === 905) return json({ error: 'VOD not found' }, 404);
        if (+m[1] === 906) await sleep(100);
        return json(emptySteps);
    }
    if ((m = /^\/api\/vods\/(\d+)\/memories$/.exec(p))) return json({ memories: +m[1] <= 902 ? [{ offset_seconds: 0, description: 'Opening chapter', tags: [] }, { offset_seconds: 3, description: 'Second chapter', tags: [] }] : [] });
    if (/\/api\/vods\/\d+\/sounds$/.test(p)) return json({ cues: [] });
    if (p === '/api/streams/902/history') return json({ stream_id: 902, parts: [{ part: 1, vod_id: 901, at: 0, end: 6 }, { part: 2, vod_id: 902, at: 30, end: 36 }], shapes: [] });
    if (/\/api\/chat\/\d+\/events$/.test(p)) return json({ events: [] });
    if (/\/api\/chat\/\d+\/replay$/.test(p)) return json({ messages: [] });
    if (p === '/api/vods' || p === '/api/clips') return json({ vods: [], clips: [], total: 0, hasMore: false });
    if (p === '/api/content/feed') return json({ items: [], next: null });
    return json({ error: 'not found' }, 404);
}

// The real app's Video virtual host, streamed to a local browser. This is
// not a second HTML fixture, and avoids buffering every asset through CDP.
async function frontOf(base) {
    const u = new URL(base);
    const server = http.createServer((req,res) => {
        const q = http.request({ hostname: u.hostname, port: u.port, path: req.url, method: req.method,
            headers: { ...req.headers, host: 'openvibe.video', connection: 'close' } }, reply => {
            res.writeHead(reply.statusCode, reply.headers); reply.pipe(res);
        });
        q.on('error',()=>{if(!res.headersSent) res.writeHead(502);res.end();});
        res.on('close',()=>{if(!res.writableFinished) q.destroy();});
        req.pipe(q);
    });
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    return { base: 'http://127.0.0.1:'+server.address().port,
        close:()=>new Promise(r=>{server.close(r);server.closeAllConnections();}) };
}
function localVideo(route, bytes) {
    const req=route.request(), range=req.headers().range;
    const m=/^bytes=(\d+)-(\d*)$/.exec(range||'');
    const first=m ? Number(m[1]):0, last=m && m[2] ? Math.min(Number(m[2]),bytes.length-1):bytes.length-1;
    const headers={'content-type':'video/webm','accept-ranges':'bytes','access-control-allow-origin':'*','content-length':String(last-first+1)};
    if(m) headers['content-range']=`bytes ${first}-${last}/${bytes.length}`;
    return route.fulfill({status:m?206:200,headers,body:req.method()==='HEAD'?'':bytes.subarray(first,last+1)});
}

// Every visible control must be the thing a pointer hits, and no overlay may cover one.
const inspectPage = (pg) => pg.evaluate(() => {
    const player = document.querySelector('.ov-player-bar');
    const track = document.querySelector('.ovtl-track');
    const visible = el => { const r=el.getBoundingClientRect(), s=getComputedStyle(el); return r.width>0 && r.height>0 && s.visibility!=='hidden' && s.display!=='none' && +s.opacity!==0; };
    const hit = (el,x,y) => { const got=document.elementFromPoint(x,y); return got && el.contains(got) ? null : [el.className, got?.className?.toString(), x,y]; };
    const box = track.getBoundingClientRect(), misses=[];
    for(let i=0;i<=20;i++) { const bad=hit(track,box.left+2+(box.width-4)*i/20,box.top+box.height/2); if(bad) misses.push(bad); }
    const buttons=[...player.closest('.ov-player').querySelectorAll('button,summary,input')].filter(el=>!el.closest('.ovv-overlay-plane,.ov-player-capmenu[hidden]') && visible(el) && getComputedStyle(el).pointerEvents!=='none');
    for(const b of buttons) { const r=b.getBoundingClientRect(), bad=hit(b,r.left+r.width/2,r.top+r.height/2); if(bad) misses.push(bad); }
    const intersects=(a,b)=>a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top;
    const controlBoxes=[box,...buttons.map(b=>b.getBoundingClientRect())];
    const overlap=[...document.querySelectorAll('.ovv-agent-overlay,.ovc-card')].filter(visible).filter(el=>controlBoxes.some(b=>intersects(el.getBoundingClientRect(),b))).map(el=>({name:el.className, box:el.getBoundingClientRect().toJSON(), controls:[track,...buttons].filter(b=>intersects(el.getBoundingClientRect(),b.getBoundingClientRect())).map(b=>[b.className,b.getBoundingClientRect().toJSON()])}));
    return { misses, overlap, buttons: buttons.length, caption: [...document.querySelectorAll('.ovc-card')].filter(visible).map(x=>x.textContent),
        track: { x:box.left, y:box.top+box.height/2,w:box.width }, moment: !!document.querySelector('.ovv-moment'), scroll: document.documentElement.scrollWidth > innerWidth+1,
        theme: document.documentElement.dataset.themeMode };
});

const bytes = fs.readFileSync(path.join(__dirname, 'fixtures/vod-main.webm'));
const camera = fs.readFileSync(path.join(__dirname, 'fixtures/vod-pip.webm'));
const started = Date.now();
(async () => {
    const t = await boot({ env: {
        MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: 'http://live.test', MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live',
        MEDIAHUB_CHAT_URL: 'http://chat.test', MEDIAHUB_SEARCH_URL: 'http://live.test', MEDIAHUB_VIDEO_SEARCH: 'off',
        MEDIAHUB_BOT_URL: 'https://openvibe.bot', MEDIAHUB_DRILL: '1'
    }, fetchImpl });
    const front = await frontOf(t.base);
    process.stdout.write('watch-overlays-chrome: actual app ready\n');
    let browser;
    try {
        browser = await driver.chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-background-networking', '--disable-extensions'] });
        for (const [width,height] of [[390,844],[1280,800]]) for (const theme of ['paper','vibe']) {
            const ctx = await browser.newContext({ viewport: { width,height }, serviceWorkers:'block', colorScheme: theme === 'paper' ? 'light' : 'dark' });
            await ctx.addCookies([{name:'ov_theme_id',value:theme,url:front.base}]);
            await ctx.addInitScript(id=>{localStorage.setItem('ov_theme',JSON.stringify({id}));localStorage.setItem('ov_display',JSON.stringify({seasonal:'off',scheme:'manual',at:Date.now()}));},theme);
            await ctx.route('**/*', async route => {
                const u = new URL(route.request().url());
                if (u.origin === front.base) return route.continue();
                if (u.hostname === 'openvibe.media') {
                    if (u.pathname.startsWith('/v1/timelines/')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ object_id: OID, revision: 1, ranges: [{ from_ms: 0, to_ms: 6000 }], gaps: [], markers: [], thumbnails: null }), headers: { 'access-control-allow-origin': '*' } });
                    if (/^\/[vc]\/\d+$/.test(u.pathname)) return localVideo(route,u.pathname.endsWith('/920') ? camera : bytes);
                }
                if (u.hostname === 'openvibe.bot' && u.pathname === '/stage/tape/rob_fixture') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>html,body{background:transparent;margin:0}b{position:absolute;right:8px;top:8px;color:white;background:#235;padding:5px}</style><b>Robot stage (fixture)</b>' });
                return route.abort(); // no live service, including metrics, tracking or remote pictures
            });
            const pg = await ctx.newPage(); pg.setDefaultTimeout(8000);
            for (const [name,route] of [['recording','/v/901?t=0'],['part','/v/902?t=0'],['clip','/c/910?t=0']]) {
                const label = `${name} ${width} ${theme}`;
                await pg.goto(front.base + route + '&ov-try=' + theme, { waitUntil: 'domcontentloaded', timeout: 15000 });
                await pg.waitForFunction(() => document.querySelector('video[data-ovv-video]')?.readyState >= 1 && document.querySelector('.ov-player-bar'), null, { timeout: 10000 });
                const wrap = pg.locator('.ovv-player-wrap');
                // This is harmless synthetic video, but run the installed
                // maturity and content-label UI as the page really uses it.
                await pg.waitForFunction(() => ['open','locked'].includes(document.querySelector('.ovv-player-wrap')?.getAttribute('data-ov-gate-state')), null, {timeout:5000});
                if (await wrap.getAttribute('data-ov-gate-state') === 'locked') {
                    const yes = pg.getByRole('button', { name: /Yes, I.m 18 or older/ });
                    if (!await yes.isVisible()) await wrap.locator('.ov-gate-cover').click();
                    await yes.click();
                }
                await pg.waitForFunction(() => document.querySelector('.ovv-player-wrap')?.getAttribute('data-ov-gate-state')==='open' && !document.querySelector('.ov-gate-layer'), null, {timeout:5000});
                if (await wrap.getAttribute('data-ov-labels-state')==='blur') await wrap.locator('.ov-labels-gate').click();
                await pg.waitForFunction(()=>!document.querySelector('.ovv-player-wrap .ov-labels-gate,.ovv-player-wrap .ov-gate-cover,.ovv-player-wrap.ov-labels-cover'),null,{timeout:5000});
                assert.equal(await wrap.locator('.ov-labels-gate,.ov-gate-cover').count(),0,label+' opened label leaves no cover');
                await pg.waitForSelector('.ovtl-track', { timeout: 10000 });
                await pg.evaluate(() => { const v = document.querySelector('video[data-ovv-video]'); v.pause(); v.currentTime = 1; });
                await pg.waitForFunction(() => Math.abs(document.querySelector('video[data-ovv-video]').currentTime - 1)<.25);
                if (name !== 'clip') {
                    await pg.waitForSelector('.ovv-agent-overlay:not([hidden])', { timeout: 5000 });
                    await pg.waitForSelector('.ovv-pip:not([hidden])', { timeout: 5000 });
                    await pg.waitForSelector('.ovv-stage-tape', { timeout: 5000 });
                }
                // Show real controls with a pointer, not by changing their CSS or dispatching a synthetic seek.
                const rect = await pg.locator('.ov-player-bar').boundingBox();
                await pg.mouse.move(rect.x + rect.width/2, rect.y + rect.height-10);
                await pg.waitForFunction(()=>Number(getComputedStyle(document.querySelector('.ov-player-bar')).opacity)>.98);
                const inspect = () => inspectPage(pg);
                await pg.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
                let result = await inspect();
                assert.deepEqual(result.overlap, [], label + ' early decoration overlap ' + JSON.stringify(result));
                await pg.waitForFunction(() => document.querySelector('.ovc-card')?.textContent.includes('One line'), null, {timeout:7000});
                result = await inspect();
                assert.equal(result.theme, theme === 'paper' ? 'light' : 'dark', label + ' theme');
                assert.ok(result.buttons >= 4, label + ' actual buttons');
                assert.deepEqual(result.misses, [], label + ' hit tests ' + JSON.stringify(result));
                assert.deepEqual(result.overlap, [], label + ' overlays do not cover controls ' + JSON.stringify(result));
                assert.equal(result.scroll, false, label + ' fits');
                if (name !== 'clip') assert.ok(result.moment, label + ' chapter moment strip exists');
                if (name==='recording' && process.env.OV_OVERLAY_SCREENSHOTS) await pg.screenshot({ path: path.join(process.env.OV_OVERLAY_SCREENSHOTS,`watch-${width}-${theme}.png`) });
                const tr = result.track;
                await pg.mouse.move(tr.x+tr.w*.2,tr.y); await pg.mouse.down(); await pg.mouse.move(tr.x+tr.w*.95,tr.y,{steps:5});
                await pg.evaluate(() => new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
                await pg.mouse.up();
                await pg.waitForFunction(() => document.querySelector('video[data-ovv-video]').currentTime > 5, null, { timeout: 5000 }).catch(async e=>{process.stderr.write(JSON.stringify(await pg.evaluate(()=>({time:document.querySelector('video[data-ovv-video]').currentTime, slider:document.querySelector('.ovtl-track')?.outerHTML.slice(0,400)})))+'\n');throw e;});
                await pg.waitForFunction(() => [...document.querySelectorAll('.ovc-card')].some(c=>c.textContent.includes('second caption')),null,{timeout:7000});
                await pg.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
                result = await inspect();
                assert.deepEqual(result.misses, [], label + ' two-line hit tests');
                assert.deepEqual(result.overlap, [], label + ' two-line caption clear of controls');
                assert.ok(result.caption.length>=2, label+' the previous and current caption are both mounted');
                process.stdout.write('ok ' + label + '\n');
            }
            if (width===390 && theme==='paper') {
            await pg.evaluate((oid)=>localStorage.setItem('ovt-pos:'+oid,'2000'),OID);
            await pg.goto(front.base+'/v/901?ov-try='+theme,{waitUntil:'domcontentloaded'});
            await pg.waitForFunction(()=>Math.abs(document.querySelector('video[data-ovv-video]')?.currentTime-2)<.35,null,{timeout:8000});
            // Distinct ids avoid stale cache carrying a previous optional answer.
            for (const id of [903,904,905,906]) {
                await pg.goto(front.base+'/v/'+id+'?ov-try='+theme, { waitUntil: 'domcontentloaded' });
                await pg.waitForSelector('.ov-player-bar');
                assert.equal(await pg.locator('.ovv-agent-overlay,.ovv-stage-tape,.ovv-pip,.ovc-card').count(), 0, `missing optional data ${id}`);
            }
            // native-captions-without-dom-track: an in-band or script-added captions
            // TextTrack has real cues but no <track> element. It is still rendered,
            // read hidden (no second native layer), and stays clear of the controls.
            const openPlain = async (id) => {
                await pg.goto(front.base+'/v/'+id+'?t=0&ov-try='+theme, { waitUntil: 'domcontentloaded' });
                await pg.waitForFunction(() => document.querySelector('video[data-ovv-video]')?.readyState >= 1 && document.querySelector('.ov-player-bar'), null, { timeout: 10000 });
                await pg.waitForSelector('.ovtl-track', { timeout: 10000 });
                assert.equal(await pg.locator('video[data-ovv-video] track').count(), 0, `fixture ${id} has no DOM track`);
                await pg.evaluate(() => { const v = document.querySelector('video[data-ovv-video]'); v.pause(); v.currentTime = 1; });
                await pg.waitForFunction(() => Math.abs(document.querySelector('video[data-ovv-video]').currentTime - 1)<.25);
            };
            await openPlain(903);
            await pg.evaluate(() => { const tr = document.querySelector('video[data-ovv-video]').addTextTrack('captions', 'In-band', 'en'); tr.mode = 'hidden'; tr.addCue(new VTTCue(0, 5, 'Native caption one')); });
            await pg.waitForFunction(() => [...document.querySelectorAll('.ovc-card')].some(c=>c.textContent.includes('Native caption one')), null, { timeout: 5000 })
                .catch(e => { throw new Error('native-captions-without-dom-track: populated in-band captions were not rendered ('+e.message+')'); });
            const bar = await pg.locator('.ov-player-bar').boundingBox();
            await pg.mouse.move(bar.x + bar.width/2, bar.y + bar.height-10);
            await pg.waitForFunction(()=>Number(getComputedStyle(document.querySelector('.ov-player-bar')).opacity)>.98);
            await pg.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
            const native = await inspectPage(pg);
            assert.deepEqual(native.misses, [], 'native captions hit tests ' + JSON.stringify(native));
            assert.deepEqual(native.overlap, [], 'native captions clear of controls ' + JSON.stringify(native));
            assert.equal(await pg.evaluate(() => [...document.querySelector('video[data-ovv-video]').textTracks].filter(t => t.kind === 'captions' && t.mode === 'showing').length), 0, 'no native caption layer');
            // The same track type filling later (HLS adds cues as it plays): attach when the first cue lands.
            await openPlain(904);
            await pg.evaluate(() => { const tr = document.querySelector('video[data-ovv-video]').addTextTrack('subtitles', 'In-band', 'en'); tr.mode = 'hidden'; window.__ovLateTrack = tr; });
            await pg.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
            assert.equal(await pg.locator('.ovc').count(), 0, 'an empty in-band track draws no caption layer');
            await pg.evaluate(() => window.__ovLateTrack.addCue(new VTTCue(0, 5, 'Late native cue')));
            await pg.waitForFunction(() => [...document.querySelectorAll('.ovc-card')].some(c=>c.textContent.includes('Late native cue')), null, { timeout: 5000 });
            process.stdout.write('ok native-captions-without-dom-track\n');
            }
            await ctx.close();
        }
        assert.ok(Date.now()-started<120000, 'the mounted matrix remains under two minutes');
        process.stdout.write('watch-overlays-chrome: complete in '+Math.round((Date.now()-started)/1000)+'s\n');
    } finally { if(browser) await browser.close(); await front.close(); await t.close(); }
})().catch(e=>{process.stderr.write(String(e.stack||e)+'\n');process.exit(1);});
