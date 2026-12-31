'use strict';
// The upload's existing management endpoint on isolated synthetic metadata. No real uploads or users.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { boot, check, done } = require('./helpers/boot');
const nativeFetch=globalThis.fetch;
const onlyLocal=(url,opts)=>{const u=new URL(typeof url==='string'?url:url.url||String(url));if(!['127.0.0.1','localhost','[::1]'].includes(u.hostname))throw Error('External fetch blocked by fixture');return nativeFetch(url,opts);};
function request(t,path,{cookie,form}={}){return new Promise((resolve,reject)=>{
    const u=new URL(t.base+path),headers={Host:'openvibe.video',...(cookie?{cookie}:{}),...(form?{'sec-fetch-site':'same-origin','content-type':'application/x-www-form-urlencoded'}:{})};
    const req=http.request({hostname:u.hostname,port:u.port,path:u.pathname+u.search,method:form?'POST':'GET',headers},res=>{const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString('utf8')}));});
    req.on('error',reject);req.end(form?new URLSearchParams(form).toString():undefined);
});}
const menuOf=html=>{const m=html.match(/<details class="ovv-pop ovv-vis-menu"[^>]*>([\s\S]*?)<\/details>/);assert.ok(m,'the upload card has a native visibility menu');return m[1];};
const revisionOf=html=>{const m=html.match(/name="aud_rev" value="([^"]+)"/);assert.ok(m,'form revision');return m[1];};
(async()=>{
    globalThis.fetch=onlyLocal;let t;
    try{
        t=await boot({fetchImpl:onlyLocal,env:{MEDIAHUB_DRILL:'1',MEDIAHUB_LIVE_URL:'http://127.0.0.1:1'}});
        const user=t.network.addUser('fixturevideo'),cookie=t.signIn(user),at='2026-12-28T00:00:00Z';
        const make=async(n,audience)=>{const id='vup_'+String(n).padStart(26,'0'),vis=audience==='public'?'public':audience==='link'?'unlisted':'private';t.media.vods.set(n,{id:n,title:'Fixture upload',visibility:vis,status:'processing',bytes:0,types:[]});
            await t.ctx.s.db.query(`INSERT INTO video_uploads (id,owner,owner_username,title,description,visibility,media_vod_id,content_type,size_bytes,part_size,parts_expected,parts_received,status,state,created_at,updated_at) VALUES ($1,$2,$3,'Fixture upload','Fixture description',$4,$5,'video/mp4',10,10,1,1,'processing','active',$6,$6)`,[id,`user:${user.subject}`,user.username,vis,n,at]);
            await t.ctx.sharing.register(`user:${user.subject}`,'video',id,audience);return id;};
        const id=await make(701,'public'),people=await make(702,'people');const page=async(which=id,path='')=>request(t,`/u/${which}${path}`,{cookie});
        await check('owner chip opens a native menu, with the same revision as the editor',async()=>{
            const r=await page();assert.equal(r.status,200);const menu=menuOf(r.text);assert.match(menu,new RegExp(`action="/u/${id}/manage"`));assert.equal(revisionOf(menu),revisionOf(r.text.match(/<details class="ovv-panel ovv-owner"[\s\S]*?<\/details>/)[0]));
            assert.match(menu,/name="visibility" value="public" aria-pressed="true"/);assert.match(menu,/name="visibility" value="unlisted"/);assert.match(menu,/name="visibility" value="private"/);assert.doesNotMatch(menu,/name="(?:title|description)"/);
        });
        await check('chip-only save carries its rendered revision, then stale page reports only the unsaved choice',async()=>{
            const initial=revisionOf(menuOf((await page()).text));
            const first=await request(t,`/u/${id}/manage`,{cookie,form:{visibility:'private',aud_rev:initial}});assert.equal(first.status,303);assert.ok(first.headers.location.includes('saved=1'));
            const current=await page();assert.match(menuOf(current.text),/name="visibility" value="private" aria-pressed="true"/);const currentRev=revisionOf(menuOf(current.text));assert.notEqual(currentRev,initial);
            const old=await request(t,`/u/${id}/manage`,{cookie,form:{visibility:'unlisted',aud_rev:initial}});assert.equal(old.status,303);assert.match(old.headers.location,/aud=stale/);assert.doesNotMatch(old.headers.location,/saved=1/);
            const missed=await request(t,old.headers.location,{cookie});assert.equal(missed.status,200);assert.match(missed.text,/Who can see it was changed elsewhere/);assert.doesNotMatch(missed.text,/Your title and description were/);assert.equal(revisionOf(menuOf(missed.text)),currentRev);
            const next=await request(t,`/u/${id}/manage`,{cookie,form:{visibility:'unlisted',aud_rev:currentRev}});assert.equal(next.status,303);assert.doesNotMatch(next.headers.location,/aud=stale/);
            const last=await page();assert.match(menuOf(last.text),/name="visibility" value="unlisted" aria-pressed="true"/);const metadata=await t.ctx.videoUploads.byId(id);assert.equal(metadata.title,'Fixture upload');assert.equal(metadata.description,'Fixture description');
        });
        await check('the existing Specific people audience has its own label, revision and choice',async()=>{
            const r=await page(people);assert.equal(r.status,200);const menu=menuOf(r.text);assert.match(menu,/Specific people/);assert.match(menu,/name="audience" value="people" aria-pressed="true"/);assert.match(menu,/name="audience" value="link"/);assert.ok(revisionOf(menu).startsWith('people:'));
        });
        const h=require('openvibe-shared/browser-harness');
        if (h.findChrome() && process.env.OV_SKIP_BROWSER !== '1') await check('actual printed chip at 390/1280 in both themes: keyboard, 44 px controls and no sideways overflow',async()=>{
            const menu=menuOf((await page(people)).text);
            const css=fs.readFileSync(path.join(__dirname,'../public/css/video.css'),'utf8');
            const fixture=http.createServer((req,res)=>{
                if(req.url==='/video.css'){res.writeHead(200,{'content-type':'text/css'});return res.end(css);}
                if(!req.url.startsWith('/fixture?')){res.writeHead(404);return res.end();}
                const light=req.url.endsWith('light');
                const tokens=light?'color-scheme:light;--bg-primary:#fff;--bg-secondary:#f5f7fa;--text-primary:#111827;--text-secondary:#374151;--border:#aaa;--accent:#174b87':'color-scheme:dark;--bg-primary:#101827;--bg-secondary:#172235;--text-primary:#fff;--text-secondary:#e2e8f0;--border:#65748a;--accent:#71aaff';
                res.writeHead(200,{'content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'none'; style-src 'self' 'unsafe-inline'; form-action 'none'"});
                res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/video.css"><style>:root{${tokens}}body{margin:0;padding:16px}</style></head><body><main class="ovv-watch ovv-watch--upload"><div class="ovv-col ovv-col--main"><div class="ovv-title-line"><div class="ovv-title-main"><span class="ovv-kind">Upload</span><h1 class="ovv-title">Fixture upload title</h1></div><div class="ovv-ownerbar"><span class="ovv-ownerbar-who">Your video</span><details class="ovv-pop ovv-vis-menu" data-ovv-menu>${menu}</details></div></div></div></main></body></html>`);
            });
            let browser;
            try{
                await new Promise(ok=>fixture.listen(0,'127.0.0.1',ok));
                browser=await h.launch({args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--no-proxy-server']});
                for(const width of [390,1280])for(const theme of ['light','dark']){
                    const c=await browser.newContext();try{
                        const p=await h.openPage(browser,c,{width,height:844,block:['https://*']});
                        if(width===390)await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                        await p.goto(`http://127.0.0.1:${fixture.address().port}/fixture?theme=${theme}`,{maxMs:7000});
                        await p.evaluate("document.querySelector('.ovv-vis-link').focus()");
                        assert.equal(await p.evaluate("document.activeElement===document.querySelector('.ovv-vis-link')"),true);
                        await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r',unmodifiedText:'\r'});
                        await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                        await h.eventually(async()=>assert.equal(await p.evaluate("document.querySelector('.ovv-vis-menu').open"),true));
                        const metric=await p.evaluate(`(() => {const b=e=>e.getBoundingClientRect(), chip=b(document.querySelector('.ovv-vis-link')),panel=b(document.querySelector('.ovv-pop-panel')), picks=[...document.querySelectorAll('.ovv-vis-pick')].map(e=>b(e).height);return {chip:chip.height,panelLeft:panel.left,panelRight:panel.right,picks,scroll:document.documentElement.scrollWidth,width:document.documentElement.clientWidth};})()`);
                        assert.ok(metric.chip>=44&&metric.picks.length===4&&metric.picks.every(n=>n>=44)&&metric.panelLeft>=0&&metric.panelRight<=metric.width+1&&metric.scroll<=metric.width+1,JSON.stringify(metric));
                        await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                        await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                        assert.equal(await p.evaluate("document.activeElement.classList.contains('ovv-vis-pick')"),true);
                        if(width===390){
                            const point=await p.evaluate("(() => {const b=document.querySelector('.ovv-vis-link').getBoundingClientRect();return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2)};})()");
                            const tap=async()=>{await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});};
                            await tap();await h.eventually(async()=>assert.equal(await p.evaluate("document.querySelector('.ovv-vis-menu').open"),false));
                            await tap();await h.eventually(async()=>assert.equal(await p.evaluate("document.querySelector('.ovv-vis-menu').open"),true));
                        }
                        process.stdout.write(`  ${width} ${theme}: ${JSON.stringify(metric)}\n`);
                    }finally{await c.dispose();}
                }
            }finally{if(browser)await browser.close();await new Promise(ok=>fixture.close(ok));}
        });
        else if(process.env.OV_REQUIRE_BROWSER==='1') throw Error('upload-visibility-chip: Chrome required');
        else process.stdout.write('upload-visibility-chip: browser part skipped (no Chrome)\n');
    }finally{if(t)await t.close();globalThis.fetch=nativeFetch;}
    done();
})().catch(e=>{process.stderr.write(String(e.stack||e)+'\n');process.exitCode=1});
