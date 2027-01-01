'use strict';
// The real Video virtual host with invented public cards and a loopback-only browser. No media, account, or live service.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { boot } = require('./helpers/boot');
let driver;
for (const p of [process.env.PLAYWRIGHT_PATH, process.env.PLAYWRIGHT_MODULE, 'playwright-core', 'playwright']) {
    try { if (p) { driver = require(p); break; } } catch { /* optional driver */ }
}
const chrome = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !driver || !fs.existsSync(chrome)) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('video-home-filters-chrome: required Chrome/driver missing');
    console.log('video-home-filters-chrome: skipped (no browser)'); process.exit(0);
}
const labels = { gaming: 'Gaming', desktop: 'Desktop', irl: 'IRL', robot: 'Robot', other: 'Other', travel: 'Travel', music: 'Music' };
const choices = ['desktop','gaming','irl','gaming','robot','gaming','other','gaming','travel','gaming','music', ...Array(22).fill('gaming'), ...Array(4).fill('desktop')];
const vods = choices.map((k,i) => ({ id: i+1, title: `${labels[k]} recording ${i+1}`, stream_category:k, visibility:'public', username:'fixture', display_name:'Fixture', duration_seconds:60,
    created_at:new Date(Date.UTC(2026,11,20,12)-i*3600000).toISOString(), view_count:1, thumbnail_url:null }));
const clips = [{ id:1001,title:'Fixture clip',visibility:'public',username:'fixture',streamer_username:'fixture',duration_seconds:9,created_at:'2026-12-20T11:30:00Z' }];
const facets = [...new Set(choices)].map(value => ({value,count:choices.filter(x => x===value).length})).concat([{value:'outdoors',count:0}]);
const json = (x,status=200) => new Response(JSON.stringify(x),{status,headers:{'content-type':'application/json','x-ov-fresh-read':'1','cache-control':'no-store'}});
let facetGate;
const realFetch = globalThis.fetch;
async function fetchImpl(url,o) {
    const u=new URL(String(url)), p=u.pathname;
    if(u.hostname==='127.0.0.1') return realFetch(url,o); // boot's synthetic Network/Media mocks only
    if(u.hostname==='live.test') {
        const rows=p==='/api/vods'?vods:p==='/api/clips'?clips:[];
        if(p==='/api/vods'||p==='/api/clips') { const offset=Number(u.searchParams.get('offset'))||0,limit=Number(u.searchParams.get('limit'))||24; return json({[p.slice(5)]:rows.slice(offset,offset+limit),total:rows.length}); }
        if(p==='/api/streams') return json({streams:[{username:'fixturelive', title:'Fixture live now', viewer_count:2, category:'gaming'}]});
        if(p==='/api/content/feed') return json({items:[],next:null});
        const m=/^\/api\/vods\/(\d+)$/.exec(p); if(m) {const v=vods.find(x=>x.id===+m[1]);return v?json({vod:v,clips:[]}):json({},404);}
        return json({},404);
    }
    if(u.hostname==='search.test'&&p==='/api/v1/search') {
        if(u.searchParams.has('facets')) { if(facetGate) await facetGate; return json({results:[],facets:{category:facets,channel:[]}}); }
        const rows=vods.filter(v=>v.stream_category===u.searchParams.get('facet.category')),offset=u.searchParams.get('cursor')==='page2'?24:0;
        return json({results:rows.slice(offset,offset+24).map(v=>({type:'vod',id:v.id,title:v.title,published_at:v.created_at,facets:{channel:v.username,duration_seconds:60}})),next_cursor:rows.length>offset+24?'page2':null});
    }
    throw Error('unexpected external server request in fixture');
}
async function frontOf(base) {
    const u=new URL(base);
    const server=http.createServer((req,res)=>{
        const q=http.request({hostname:u.hostname,port:u.port,path:req.url,method:req.method,headers:{...req.headers,host:'openvibe.video',connection:'close'}},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});
        q.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});res.on('close',()=>{if(!res.writableFinished)q.destroy();});req.pipe(q);
    });
    await new Promise(r=>server.listen(0,'127.0.0.1',r));return {base:'http://127.0.0.1:'+server.address().port,close:()=>new Promise(r=>{server.close(r);server.closeAllConnections();})};
}
const waitForHome = p => p.waitForSelector('.ovv-app-feed .ovv-card');
const selected = (p,key) => p.waitForFunction(k=>document.querySelector('[data-ovv-home-feed]')?.dataset.ovvSelected===k&&document.querySelector('[data-ovv-home-filters] [aria-current]')?.dataset.ovvChip===k,key);
const gamingOnly = p => p.evaluate(()=>{ const titles=[...document.querySelectorAll('[data-ovv-home-feed] .ovv-card-title')].map(x=>x.textContent.trim()); return titles.length>0&&titles.every(x=>x.startsWith('Gaming recording')); });
(async()=>{
    const t=await boot({env:{MEDIAHUB_VIDEO_URL:'https://openvibe.video',MEDIAHUB_LIVE_URL:'http://live.test',MEDIAHUB_SEARCH_URL:'http://search.test',MEDIAHUB_VIDEO_SEARCH:'off'},fetchImpl});
    const front=await frontOf(t.base);let browser;
    try {
        browser=await driver.chromium.launch({executablePath:chrome,headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--disable-background-networking','--disable-extensions']});
        // First request after restart: no JavaScript, stored public counts, and Search cannot answer until released.
        await t.ctx.s.db.exec('INSERT INTO video_home_category_snapshot (singleton, categories, observed_at) VALUES (true, $1::jsonb, 1)',
            [JSON.stringify([{ value: 'gaming', count: 19 }])]);
        const noJS = await browser.newContext({ javaScriptEnabled:false, viewport:{ width:390, height:844 } });
        let release;
        facetGate = new Promise(resolve => { release = resolve; });
        try {
            await noJS.route('**/*', r => new URL(r.request().url()).hostname === '127.0.0.1' ? r.continue() : r.abort());
            const pg = await noJS.newPage(); await pg.goto(front.base + '/');
            const chip = pg.locator('[data-ovv-chip="category:gaming"]');
            assert.equal(await chip.getAttribute('title'), '19 recordings');
            await chip.click();
            assert.equal(new URL(pg.url()).search, '?category=gaming');
            assert.ok(await gamingOnly(pg), 'the saved native link opens only Gaming without script');
        } finally { release(); facetGate = null; await noJS.close(); }
        await fetch(front.base + '/home/filter-bar'); // finish this synthetic refresh before measuring the fresh rail
        for(const width of [320,390,768,1280,1900]) for(const theme of ['paper','vibe']) {
            const ctx=await browser.newContext({viewport:{width,height:844},hasTouch:width<700,serviceWorkers:'block',colorScheme:theme==='paper'?'light':'dark'});
            await ctx.addCookies([{name:'ov_theme_id',value:theme,url:front.base}]);
            await ctx.addInitScript(id=>localStorage.setItem('ov_theme',JSON.stringify({id})),theme);
            await ctx.route('**/*',r=>new URL(r.request().url()).hostname==='127.0.0.1'?r.continue():r.abort());
            const pg=await ctx.newPage();
            const response=await pg.goto(front.base+'/',{waitUntil:'domcontentloaded'});await waitForHome(pg);
            await pg.waitForFunction(()=>!!document.documentElement.dataset.themeMode);
            await pg.waitForFunction(()=>performance.getEntriesByName('first-contentful-paint').length>0);
            const fcp=await pg.evaluate(()=>performance.getEntriesByName('first-contentful-paint')[0].startTime),body=await response.body(),bytes=body.length,gz=require('node:zlib').gzipSync(body).length;
            process.stdout.write(`home filters ${width} ${theme} paint=${Math.round(fcp)}ms html=${bytes}B gzip=${gz}B\n`);
            // 87 KB raw: openvibe-shared 4.599.0's menu button (three app tiles behind the V, printed in the navbar's orb and
            // burger) grew this page from 83783 to 88043 bytes with no MediaHub markup changed (2027-01-01; was 85 KB).
            assert.ok(bytes < 87 * 1024 && gz < 16 * 1024, `home HTML exceeded the fixture budget: ${bytes} raw, ${gz} gzip`);
            await pg.waitForSelector('[data-ovv-home-filters] [data-ovv-chip="category:gaming"]');
            const geo=await pg.evaluate(()=>{const bar=document.querySelector('[data-ovv-home-filters]'),rail=bar.querySelector('[data-ovv-filter-scroll]'),chip=rail.querySelector('a'),r=chip.getBoundingClientRect();return{width:innerWidth,scroll:document.documentElement.scrollWidth,rail:rail.scrollWidth,railClient:rail.clientWidth,chipH:r.height,theme:document.documentElement.dataset.themeMode,icons:rail.querySelectorAll('[data-ov-icon]').length,chips:rail.querySelectorAll('a').length};});
            assert.ok(geo.scroll<=geo.width+1,`${width} ${theme}: page overflow ${JSON.stringify(geo)}`);
            assert.equal(geo.theme,theme==='paper'?'light':'dark');assert.equal(geo.icons,geo.chips);assert.ok(geo.chipH>=(width<700?44:36));
            assert.equal(await pg.locator('[data-ovv-chip="category:outdoors"]').count(),0);
            assert.equal(await pg.locator('[data-ovv-chip="category:gaming"]').getAttribute('title'),`${facets.find(x=>x.value==='gaming').count} recordings`);
            if(width<=390){assert.ok(geo.rail>geo.railClient);const next=pg.locator('[data-ovv-filter-next]');assert.ok(await next.isVisible());await next.click();await pg.waitForFunction(()=>document.querySelector('[data-ovv-filter-scroll]').scrollLeft>0);}
            if(width===390&&theme==='paper') {
                // Hold a fictional category's completed answer; choosing the still-visible All cancels it.
                await pg.evaluate(()=>{ const original=window.fetch; let release; const held=new Promise(r=>release=r);window.__releaseFilter=release;window.__filterWaiting=false;
                    window.fetch=async (...a)=>{const reply=await original(...a);if(String(a[0]).includes('category=desktop')) {window.__filterWaiting=true;await held;}return reply;}; });
                await pg.locator('[data-ovv-chip="category:desktop"]').click();await pg.waitForFunction(()=>window.__filterWaiting);
                await pg.locator('[data-ovv-chip="all"]').click();await pg.evaluate(()=>window.__releaseFilter());await pg.waitForTimeout(100);
                await selected(pg,'all');assert.equal(new URL(pg.url()).search,'','the late answer cannot replace the selected All view');
                await pg.reload({waitUntil:'domcontentloaded'});await selected(pg,'all');
            }
            await pg.evaluate(()=>{window.__sameDocument='fixture'; window.scrollTo(0,0);});
            await pg.locator('[data-ovv-chip="category:gaming"]').click();await selected(pg,'category:gaming');assert.ok(await gamingOnly(pg));
            assert.ok(pg.url().endsWith('/?category=gaming'));assert.equal(await pg.evaluate(()=>window.__sameDocument),'fixture');
            if(width===390&&theme==='paper'){
                // A filter page can load more with the same cursor and never append another category.
                await pg.evaluate(()=>window.scrollTo(0,document.body.scrollHeight));
                await pg.waitForFunction(n=>document.querySelectorAll('[data-ovv-home-feed] .ovv-card').length>=n,facets.find(x=>x.value==='gaming').count);
                assert.ok(await gamingOnly(pg));
                // Measure at the feed's last card: since openvibe-shared 4.545.0 the footer fills a phone screen, so at the
                // document's very end the bar has rightly left with its container (.ovv-app-home), like any sticky element.
                await pg.evaluate(()=>[...document.querySelectorAll('[data-ovv-home-feed] .ovv-card')].pop().scrollIntoView({block:'end'}));
                const sticky=await pg.evaluate(()=>{const r=document.querySelector('[data-ovv-filter-bar]').getBoundingClientRect(),n=document.querySelector('#navbar-mount')?.getBoundingClientRect();return{top:r.top,bottom:n?.bottom||0,scrolled:scrollY};});
                assert.ok(sticky.scrolled>1000&&sticky.top>=-1&&sticky.top<=sticky.bottom+2,`sticky below navbar ${JSON.stringify(sticky)}`);
                await pg.evaluate(()=>window.scrollTo(0,0));
            }
            await pg.evaluate(()=>history.back());await selected(pg,'all');assert.ok(!new URL(pg.url()).search);assert.equal(await pg.evaluate(()=>window.__sameDocument),'fixture');assert.ok(await pg.evaluate(()=>[...document.querySelectorAll('[data-ovv-home-feed] .ovv-card-title')].some(x=>!x.textContent.trim().startsWith('Gaming recording'))),'Back restores the mixed grid, not the filtered one');
            if(width===390&&theme==='paper'){
                // Back asks for All again; pressing All while Gaming is still drawn keeps that answer, it does not strand the page on Gaming.
                await pg.locator('[data-ovv-chip="category:gaming"]').click();await selected(pg,'category:gaming');
                await pg.evaluate(()=>{const original=window.fetch;let release;const held=new Promise(r=>release=r);window.__releaseBack=release;window.__backWaiting=false;
                    window.fetch=async(...a)=>{const reply=await original(...a);const u=new URL(String(a[0]),location.href);if(u.pathname==='/'&&!u.search&&!window.__backWaiting){window.__backWaiting=true;await held;}return reply;};});
                await pg.evaluate(()=>history.back());await pg.waitForFunction(()=>window.__backWaiting);
                assert.ok(!new URL(pg.url()).search);await pg.locator('[data-ovv-chip="all"]').click();
                await pg.evaluate(()=>window.__releaseBack());await selected(pg,'all');
            }
            await pg.locator('[data-ovv-chip="category:gaming"]').click();await selected(pg,'category:gaming');await pg.reload({waitUntil:'domcontentloaded'});await selected(pg,'category:gaming');assert.ok(await gamingOnly(pg));
            if(width===390&&theme==='vibe'){
                const first=pg.locator('[data-ovv-chip="all"]');await first.focus();await pg.keyboard.press('ArrowRight');assert.equal(await pg.evaluate(()=>document.activeElement.dataset.ovvChip),'category:gaming');
                await pg.evaluate(()=>{document.querySelector('[data-ovv-filter-scroll]').scrollLeft=0;});const r=await pg.locator('[data-ovv-filter-scroll]').boundingBox();await pg.mouse.move(r.x+r.width/2,r.y+r.height/2);await pg.mouse.wheel(0,100);await pg.waitForFunction(()=>document.querySelector('[data-ovv-filter-scroll]').scrollLeft>0);
                await pg.evaluate(()=>{document.querySelector('[data-ovv-filter-scroll]').scrollLeft=0;});await pg.mouse.move(r.x+r.width*.65,r.y+r.height/2);await pg.mouse.down();await pg.mouse.move(r.x+r.width*.25,r.y+r.height/2,{steps:8});await pg.mouse.up();assert.ok(await pg.evaluate(()=>document.querySelector('[data-ovv-filter-scroll]').scrollLeft>0));assert.ok(pg.url().includes('category=gaming'),'drag did not choose a filter');
            }
            await ctx.close();
        }
        {const ctx=await browser.newContext({javaScriptEnabled:false,viewport:{width:390,height:844}});await ctx.route('**/*',r=>new URL(r.request().url()).hostname==='127.0.0.1'?r.continue():r.abort());const p=await ctx.newPage();await p.goto(front.base+'/?category=gaming');assert.ok(await gamingOnly(p));assert.equal(await p.locator('[data-ovv-chip="category:gaming"]').getAttribute('aria-current'),'page');await p.goto(front.base+'/search');assert.ok(await p.locator('[data-ovv-filter-bar]').count());await ctx.close();}
        process.stdout.write(`video-home-filters-chrome: all mounted widths, themes, navigation, reload and no-JS filters passed\n`);
    } finally {if(browser)await browser.close();await front.close();await t.close();}
})().catch(e=>{console.error(e);process.exit(1)});
