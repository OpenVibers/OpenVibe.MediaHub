'use strict';
// Actual public watch renderer + Shared Save hydration; all identities and service reads are synthetic.
// Until Shared releases its row-color opt-in, set OV_SHARED_ACTION_CSS to the reviewed candidate file
// to run the whole-row palette check; the pinned release still runs the local row and geometry checks.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { parseHTML } = require('linkedom');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES, deriveTokens } = require('openvibe-shared/builtin-themes');
const { boot } = require('./helpers/boot');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('watch-actions-one-row-chrome: required Chrome missing');
    process.stdout.write('watch-actions-one-row-chrome: skipped (no Chrome)\n'); process.exit(0);
}
const root = path.join(__dirname, '..'), shared = path.dirname(require.resolve('openvibe-shared/serve'));
const smallActions = fs.readFileSync(process.env.OV_SHARED_ACTION_CSS || path.join(shared,'ov-small-actions.css'),'utf8');
const sharedRowContract = smallActions.includes('--ov-row-paper') && smallActions.includes('--ov-row-ink');
const output = (...a) => process.stdout.write(a.join(' ')+'\n');
const json = (data, status=200) => new Response(JSON.stringify(data), {status,headers:{'content-type':'application/json','x-ov-fresh-read':'1','cache-control':'no-store'}});
const realFetch = globalThis.fetch;
let creator;
const vod = () => ({ id:101, stream_id:101, object_id:'med_01M35V0D101ABJECT000000001', title:'A synthetic recording', description:'Fixture only', duration_seconds:45,
    created_at:'2026-12-27T09:30:00Z', stream_started_at:'2026-12-27T09:30:00Z', stream_ended_at:'2026-12-27T09:30:45Z', visibility:'public',
    username:'fixture', display_name:'Fixture', creator_subject_id:creator, thumbnail_url:null, playback_url:'https://openvibe.media/v/101',
    file_url:'https://openvibe.media/v/101', view_count:3, is_recording:false, ai_transcript_json:null });
async function upstream(url, opts) {
    const u = new URL(String(url));
    if (u.hostname==='127.0.0.1') return realFetch(url,opts);
    if (!['live.test','chat.test'].includes(u.hostname)) throw new Error('No external requests in this fixture');
    if (u.pathname==='/api/vods/101') return json({vod:vod(),clips:[]});
    if (/^\/api\/vods\/101\/memories$/.test(u.pathname)) return json({memories:[]});
    if (/^\/api\/chat\/101\/(?:events|replay)$/.test(u.pathname)) return json({events:[],messages:[]});
    if (u.pathname==='/api/vods'||u.pathname==='/api/clips') return json({vods:[],clips:[],total:0,hasMore:false});
    return json({error:'not found'},404);
}
const files = new Set(['ov-save.js','ov-save.css','ov-glyphs.js','ov-glyphs.css','ov-glyphs-font.css','ov-glyphs.svg','ov-glyphs.woff2','ov-glyphs-light.woff2','ov-glyphs-thin.woff2','ov-glyphs-bold.woff2','ov-glyphs-solid.woff2','ov-small-actions.css','kit.css','kit-data.css','kit-layout.css']);
const types = {'.css':'text/css','.js':'application/javascript','.woff2':'font/woff2','.svg':'image/svg+xml'};
function fixturePage(head, mode) {
    const theme=BUILTIN_THEMES.find(t=>t.id===(mode==='light'?'paper':'vibe'));
    const tokens=Object.entries(deriveTokens(theme.variables,theme.mode)).map(([k,v])=>k+':'+v).join(';');
    const cleaned=head.replace(/<script[\s\S]*?<\/script>/g,'');
    return `<!doctype html><html lang="en" data-theme-mode="${mode}" data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,">
    <link rel="stylesheet" href="/shared/kit.css"><link rel="stylesheet" href="/shared/kit-data.css"><link rel="stylesheet" href="/shared/kit-layout.css">
    <link rel="stylesheet" href="/css/app.css"><link rel="stylesheet" href="/css/video.css"><link rel="stylesheet" href="/shared/ov-small-actions.css"><link rel="stylesheet" href="/shared/ov-glyphs.css">
    <style>:root{${tokens};color-scheme:${mode}}.ovv-page{max-width:1280px}</style></head><body>
    <main class="page ovv-page"><div class="ovv-watch"><div class="ovv-col ovv-col--main">${cleaned}</div></div>
    <div id="outside" style="margin-top:16px"><button class="ov-save" type="button">Outside Save</button></div></main>
    <script>window.OVSaveFrame=location.origin+'/fixture';</script><script src="/shared/ov-glyphs.js" defer></script><script src="/shared/ov-save.js" defer></script></body></html>`;
}
const measure = `(() => {
  const row=document.querySelector('.ovv-watch .ovv-actions'),r=row.getBoundingClientRect();
  const controls=[...row.querySelectorAll(':scope > .ovv-btn, :scope > details > summary.ovv-btn')];
  const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d');
  const rgba=s=>{ctx.clearRect(0,0,1,1);ctx.fillStyle='#123456';ctx.fillStyle=s;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data];};
  const lum=a=>a.slice(0,3).map(x=>{x/=255;return x<=.04045?x/12.92:Math.pow((x+.055)/1.055,2.4);}).reduce((n,x,i)=>n+x*[.2126,.7152,.0722][i],0);
  const style=n=>{const c=getComputedStyle(n),b=n.getBoundingClientRect(),paper=rgba(c.backgroundColor),ink=rgba(c.color),line=rgba(c.borderTopColor),a=lum(paper),d=lum(ink);return {text:n.textContent.trim().replace(/\\s+/g,' '),paper,ink,line,outline:c.outlineStyle,outlineWidth:parseFloat(c.outlineWidth),cursor:c.cursor,opacity:c.opacity,forced:c.forcedColorAdjust,ratio:(Math.max(a,d)+.05)/(Math.min(a,d)+.05),w:b.width,h:b.height,left:b.left,right:b.right,top:b.top,bottom:b.bottom,visible:b.width>0&&b.height>0};};
  const rc=getComputedStyle(row);
  return {controls:controls.map(style),row:[r.left,r.right],width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,
    paper:rc.getPropertyValue('--ov-row-paper').trim(),ink:rc.getPropertyValue('--ov-row-ink').trim(),line:rc.getPropertyValue('--ov-row-line').trim(),outside:style(document.querySelector('#outside button'))};
})()`;
(async () => {
    let t, server, browser, tmp;
    try {
        t=await boot({env:{MEDIAHUB_VIDEO_URL:'https://openvibe.video',MEDIAHUB_LIVE_URL:'http://live.test',MEDIAHUB_CHAT_URL:'http://chat.test',MEDIAHUB_LIVE_PUBLIC_URL:'https://openvibe.live',MEDIAHUB_SEARCH_URL:'http://live.test',MEDIAHUB_VIDEO_SEARCH:'off'},fetchImpl:upstream});
        creator=t.network.addUser('fixture').subject;
        const viewer=t.network.addUser('fixture_viewer');
        const response=await new Promise((resolve,reject)=>{
            const address=new URL(t.base);
            const rq=http.get({hostname:address.hostname,port:address.port,path:'/v/101',headers:{Host:'openvibe.video',Cookie:t.signIn(viewer),Accept:'text/html'}},res=>{
                const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,text:Buffer.concat(chunks).toString('utf8')}));
            });rq.on('error',reject);
        });
        assert.equal(response.status,200,'real recording renderer answers the mock recording');
        const doc=parseHTML(response.text).document, head=doc.querySelector('.ovv-watch .ovv-head');
        assert.ok(head&&head.querySelector('.ovv-actions [data-ov-save]')&&head.querySelector('.ovv-actions [data-ov-share-sheet]'),'watch renderer provides real Save and Share');
        server=http.createServer((req,res)=>{
            const url=new URL(req.url,'http://local'),name=path.basename(url.pathname);
            if(url.pathname==='/watch'){res.writeHead(200,{'content-type':'text/html','content-security-policy':"default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'"});return res.end(fixturePage(head.outerHTML,url.searchParams.get('theme')==='light'?'light':'dark'));}
            if(url.pathname==='/fixture/saved/state'){res.writeHead(200,{'content-type':'application/json'});return res.end('{"saved":[]}');}
            if(url.pathname.startsWith('/shared/')&&files.has(name)){res.writeHead(200,{'content-type':types[path.extname(name)]});return res.end(name==='ov-small-actions.css'?smallActions:fs.readFileSync(path.join(shared,name)));}
            if(['/css/app.css','/css/video.css'].includes(url.pathname)){res.writeHead(200,{'content-type':'text/css'});return res.end(fs.readFileSync(path.join(root,'public',url.pathname)));}
            res.writeHead(404);res.end();
        });
        await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
        tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ovv-action-row-'));
        browser=await h.launch({tmpDir:tmp,args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        for(const width of [390,1280])for(const mode of ['dark','light']){
            const context=await browser.newContext(),p=await h.openPage(browser,context,{width,height:800,block:['https://*']});
            try {
                await p.goto(base+'/watch?theme='+mode,{maxMs:7000});
                await h.eventually(async()=>assert.ok(await p.evaluate("!!document.querySelector('.ovv-actions [data-ov-save].ov-save:not([hidden])')")));
                const initial=await p.evaluate(measure);
                output(width,mode,'geometry',JSON.stringify({width:initial.width,scroll:initial.scroll,row:initial.row,controls:initial.controls.map(x=>[x.text,x.visible,x.w,x.h,x.paper,x.ink,x.line,x.ratio.toFixed(2)])}));
                assert.ok(initial.paper&&initial.ink&&initial.line,'the actual watch action row supplies the three Shared row tokens');
                assert.equal(initial.scroll,initial.width,'no page overflow');
                assert.ok(initial.controls.filter(x=>x.visible).every(x=>x.w>=44&&x.h>=44&&x.left>=initial.row[0]-1&&x.right<=initial.row[1]+1),'visible row hit boxes fit');
                const names=initial.controls.filter(x=>x.visible).map(x=>x.text);
                for(const label of ['Save','Share','Playlist','Clip','More'])assert.ok(names.some(x=>x.includes(label)),label+' visible');
                assert.equal(names.includes('Download'),width===1280,'Download moves to More only on phone');
                const equalPalette=(a,b)=>{assert.deepEqual([a.paper,a.ink,a.line],[b.paper,b.ink,b.line]);};
                const local=initial.controls.find(x=>x.text==='Playlist');
                for(const c of initial.controls.filter(x=>x.visible&&((sharedRowContract)||!['Save','Share'].includes(x.text)))){equalPalette(c,local);assert.ok(c.ratio>=4.5,c.text+' contrast '+c.ratio);}
                assert.notDeepEqual(initial.outside.paper,local.paper,'outside Save keeps its separate safe default');
                // Further state assertions exercise the actual selectors using Chrome's forced pseudo states
                // and DOM attributes (no clicks or real writes to Save/Like/share actions).
                await p.send('DOM.enable');await p.send('CSS.enable');
                const {root:docRoot}=await p.send('DOM.getDocument');
                const {nodeIds}=await p.send('DOM.querySelectorAll',{nodeId:docRoot.nodeId,selector:'.ovv-watch .ovv-actions > .ovv-btn, .ovv-watch .ovv-actions > details > summary.ovv-btn'});
                for(const pseudo of [['hover'],['hover','active'],['focus-visible']]){
                    let expected=null;
                    for(let i=0;i<nodeIds.length;i++){
                        if(!initial.controls[i].visible||(!sharedRowContract&&['Save','Share'].includes(initial.controls[i].text)))continue;
                        await p.send('CSS.forcePseudoState',{nodeId:nodeIds[i],forcedPseudoClasses:pseudo});
                        const c=(await p.evaluate(measure)).controls[i];
                        if(expected){try{equalPalette(c,expected);}catch(e){output('state mismatch',pseudo.join('+'),JSON.stringify(c),JSON.stringify(expected));throw e;}}else expected=c;
                        assert.ok(c.ratio>=4.5,c.text+' '+pseudo+' contrast '+c.ratio);
                        if(pseudo[0]==='focus-visible')assert.ok(c.outline!=='none'&&c.outlineWidth>=2,c.text+' has visible focus ring');
                        await p.send('CSS.forcePseudoState',{nodeId:nodeIds[i],forcedPseudoClasses:[]});
                    }
                }
                await p.evaluate("document.querySelectorAll('.ovv-actions > .ovv-btn,.ovv-actions > details > summary.ovv-btn').forEach(b=>b.setAttribute('aria-disabled','true'))");
                const disabled=await p.evaluate(measure);
                for(const c of disabled.controls.filter(x=>x.visible&&(sharedRowContract||!['Save','Share'].includes(x.text)))){equalPalette(c,local);assert.equal(c.cursor,'default');assert.ok(c.ratio>=4.5);}
                await p.evaluate("document.querySelectorAll('.ovv-actions [aria-disabled=true]').forEach(b=>b.removeAttribute('aria-disabled'));document.querySelector('.ovv-actions [data-ov-save]').setAttribute('aria-pressed','true');document.querySelector('.ovv-actions [data-ov-save]').setAttribute('aria-busy','true')");
                const saved=(await p.evaluate(measure)).controls.find(x=>x.text==='Save');
                if(sharedRowContract){assert.notDeepEqual(saved.paper,local.paper,'selected Save stays distinct');assert.ok(saved.ratio>=4.5,'selected Save contrast '+saved.ratio);assert.equal(saved.cursor,'progress');}
                await p.evaluate("document.querySelector('.ovv-actions [data-ov-save]').setAttribute('aria-pressed','false');document.querySelector('.ovv-actions [data-ov-save]').removeAttribute('aria-busy')");
                await p.evaluate("document.querySelector('.ovv-actions .ovv-like').setAttribute('aria-pressed','true')");
                const liked=(await p.evaluate(measure)).controls.find(x=>x.text.startsWith('Like'));
                assert.notDeepEqual(liked.ink,local.ink,'Liked state keeps its distinct red');assert.ok(liked.ratio>=4.5,'liked contrast '+liked.ratio);
                await p.evaluate("document.querySelector('.ovv-actions .ovv-like').setAttribute('aria-pressed','false')");
                await p.send('Emulation.setEmulatedMedia',{features:[{name:'forced-colors',value:'active'}]});
                const forced=await p.evaluate(measure);
                assert.ok(forced.controls.filter(x=>x.visible).every(x=>x.ratio>=4.5),'forced-colors keeps browser-selected legible ink and paper: '+JSON.stringify(forced.controls.filter(x=>x.visible).map(x=>[x.text,x.paper,x.ink,x.ratio])));
                await p.send('Emulation.setEmulatedMedia',{features:[{name:'forced-colors',value:'none'}]});
                output(width,mode,'row action palette',sharedRowContract?'full Shared candidate':'local; awaiting Shared release','min contrast',Math.min(...initial.controls.filter(x=>x.visible&& (sharedRowContract||!['Save','Share'].includes(x.text))).map(x=>x.ratio)).toFixed(2),'overflow',initial.scroll-initial.width);
            }finally{await p.close();await context.dispose();}
        }
    }finally{if(browser)await browser.close();if(server)await new Promise(r=>{server.closeAllConnections();server.close(r);});if(t)await t.close();if(tmp)fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{process.stderr.write((e.stack||String(e))+'\n');process.exitCode=1;});
