'use strict';
// Actual Radio GET page, with only an invented row and no audio or view service.
const assert = require('node:assert/strict');
const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { createRadioRoutes } = require('../server/radio/routes');
const shared = require('openvibe-shared/serve');
const h = require('openvibe-shared/browser-harness');
const id = 'rad_00000000000000000000000001';
const object = 'med_00000000000000000000000002';
const fixture = { id, object_id: object, title:'A synthetic track', artist:'Example artist',
    source_kind:'creator', licence:'creator_grant', licence_url:'https://example.invalid/licence',
    source_url:'https://example.invalid/source', changes_note:'Edited title only', ai_made:false };
const url = '/radio/tracks/' + id;
const ref = 'media:object:' + object;
const root = path.join(__dirname,'..');

(async()=>{
    const app = express();
    app.use('/css',express.static(path.join(root,'public/css')));
    app.use('/shared',shared.handler());
    let row = fixture;
    app.use(createRadioRoutes({ s:{db:{maybe:async()=>row}}, drive:{}, media:{},config:{baseUrl:'http://localhost'} }));
    const server = app.listen(0,'127.0.0.1');
    await new Promise(resolve=>server.once('listening',resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    let browser,tmpDir;
    try {
        const get=async()=>{const x=await fetch(base+url);return {status:x.status,body:await x.text()};};
        const page=await get();
        assert.equal(page.status,200);
        assert.match(page.body,/<main id="main"/,'site shell, not bare HTML');
        assert.match(page.body,/theme-loader\.js/,'shared theme');
        assert.match(page.body,/navbar\.js/,'shared frame');
        assert.match(page.body,/ov-views\.js/,'shared count script');
        assert.equal((page.body.match(new RegExp('data-ov-view-open="'+ref+'"','g'))||[]).length,1,'object’s existing stable view ref');
        assert.equal((page.body.match(new RegExp('data-ov-view-count="'+ref+'"','g'))||[]).length,1,'one count place, same object');
        assert.match(page.body,/A synthetic track/);
        assert.match(page.body,/Example artist/);
        assert.match(page.body,/Creator permission to stream/);
        assert.match(page.body,/Listen together on OpenVibe\.Party/);
        assert.ok(!/data-ov-views=/.test(page.body),'unknown number is not zero');
        row={...fixture,object_id:null};
        const unknown=await get();
        assert.equal(unknown.status,200);
        assert.ok(!/data-ov-view-(?:open|count)=/.test(unknown.body),'unknown object gets no ref');
        row=null;
        assert.equal((await get()).status,404,'missing track stays missing');
        row=fixture;
        if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()) {
            if(process.env.OV_REQUIRE_BROWSER==='1') throw Error('Chrome required');
            console.log('radio-track-view-place: HTML assertions pass; browser skipped');return;
        }
        tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'ov-radio-track-view-'));
        browser=await h.launch({tmpDir});
        for(const width of [390,1280]) for(const mode of ['light','dark']) {
            const p=await h.openPage(browser,await browser.newContext(),{width,height:844,
                block:['https://*','*/api/*','*/auth/*','*ov-views.js*','*navbar.js*','*web-runtime*','*boost.js*','*footer.js*','*history.js*']});
            await p.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:mode}]});
            await p.goto(base+url,{maxMs:4000});
            const x=await p.evaluate(`(()=> {
                OpenVibeThemeLoader.apply(${JSON.stringify(mode==='light'?'paper':'vibe')});
                const n=document.querySelector('[data-ov-view-count]');
                const emptyHidden=getComputedStyle(n.parentElement).display==='none';
                n.textContent='1,234,567 views';
                const a=document.querySelector('.radio-track-page'),r=n.getBoundingClientRect(),b=a.getBoundingClientRect(),audio=a.querySelector('audio'),links=[...a.querySelectorAll('a')];
                return {emptyHidden,mode:document.documentElement.getAttribute('data-theme-mode'),scheme:getComputedStyle(document.documentElement).colorScheme,background:getComputedStyle(document.body).backgroundColor,wide:document.documentElement.scrollWidth,count:n.textContent,inside:r.left>=b.left&&r.right<=b.right&&r.bottom<=b.bottom,audio:audio.getBoundingClientRect().width,links:links.map(n=>({width:n.getBoundingClientRect().width,height:n.getBoundingClientRect().height})),href:links[0].getAttribute('href')};
            })()`);
            assert.equal(x.mode,mode,`actual chosen theme: ${JSON.stringify(x)}`);
            assert.equal(x.scheme,mode);
            assert.ok(x.emptyHidden,'no blank count row before a number arrives');
            assert.ok(x.wide<=width&&x.inside&&x.audio<=width,'page and displayed count fit');
            assert.equal(x.count,'1,234,567 views');
            assert.ok(x.links.every(l=>l.width>=44&&l.height>=44),'track links have actual 44px targets');
            // Keyboard and touch reach the existing links; do not navigate or request any media.
            await p.evaluate("document.querySelector('.radio-track-page').addEventListener('click',e=>{e.preventDefault();window.tapped=e.target.closest('a')?.getAttribute('href')});document.querySelector('.radio-track-page a').focus()");
            for(const type of ['keyDown','keyUp']) await p.send('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
            assert.equal(await p.evaluate('window.tapped'),x.href,'keyboard link');
            if(width===390) {
                await p.evaluate('window.tapped=null');
                const pt=await p.evaluate("(()=>{const r=document.querySelector('.radio-track-page a').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
                await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[pt]});
                await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                assert.equal(await p.evaluate('window.tapped'),x.href,'touch link');
            }
            await p.close();
            console.log('radio track',width,mode,'ok');
        }
    }finally{if(browser)await browser.close();if(tmpDir)fs.rmSync(tmpDir,{recursive:true,force:true});await new Promise(resolve=>server.close(resolve));}
})().catch(e=>{console.error(e);process.exit(1);});
