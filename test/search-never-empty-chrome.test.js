'use strict';
// Real anonymous Video pages, mock public Live feed/Search aggregates, no live service or personal search history.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http'), os = require('node:os');
const { boot } = require('./helpers/boot');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES, deriveTokens } = require('openvibe-shared/builtin-themes');
const { safeRecentWords } = require('../server/video/search-reads');
const print = (...args) => process.stdout.write(args.join(' ')+'\n');
const state = { top:'ready', recent:'safe' }, requests=[];
const now=() => new Date().toISOString();
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json','x-ov-fresh-read':'1'}});
const item=(id,kind='vod',views=100,extra={})=>({ id,kind,views,title:`Public ${kind} ${id}`,created_at:now(),duration_seconds:kind==='clip'?6:60,channel:{username:'fixture'}, ...extra });
const vods=Array.from({length:16},(_,i)=>item(101+i,'vod',100-i*3));
const clips=Array.from({length:5},(_,i)=>item(201+i,'clip',98-i*6));
const privateRows=[item(901,'vod',900,{visibility:'private',title:'PRIVATE_901'}),item(902,'vod',800,{audience:'people',title:'PEOPLE_902'}),item(903,'vod',700,{is_public:false,title:'NOTPUBLIC_903'}),item(904,'vod',600,{status:'processing',title:'PENDING_904'}),item(905,'vod',500,{visibility:'unlisted',title:'UNLISTED_905'})];
const trends=[{query:'Gaming',searches:12},{query:'gaming',searches:25},{query:'music',searches:7},{query:'Robotics',searches:6},
    {query:'Fixture Person',searches:100},{query:'private-address.example',searches:100},{query:'name@example.test',searches:100},
    {query:'<script>unsafe</script>',searches:100},{query:'unapproved-word',searches:100},{query:'coding',searches:2},{query:'travel',suggested:true,searches:20},{query:'crafts',searches:'99'}];
const realFetch=globalThis.fetch;
async function fetchImpl(input, opts) {
    const u=new URL(String(input));
    if(u.hostname==='127.0.0.1') return realFetch(input,opts);
    if(!['live.test','search.test','chat.test'].includes(u.hostname)) throw new Error('No external calls in fixture');
    assert.equal(opts?.credentials,'omit','public producer read, no account token');
    requests.push([u.hostname,u.pathname,u.search]);
    if(u.pathname==='/api/content/feed'){
        const isClip=u.searchParams.get('type')==='clips';
        if(u.searchParams.get('sort')==='top'){
            assert.equal(u.searchParams.get('window'),'week');
            assert.equal(u.searchParams.get('limit'),'12');
            assert.equal(u.searchParams.get('fresh'),'1');
            if(state.top==='unavailable') return json({},503);
            return json({items:state.top==='ready'?(isClip?clips:[...privateRows,...vods,vods[0],item('bad/id','vod',999)]):[],next:null});
        }
        return json({items:state.top==='all-empty'?[]:isClip?clips:vods,next:null});
    }
    if(u.pathname==='/api/vods') return json({vods:vods.map(x=>({...x,visibility:'public',view_count:x.views,username:'fixture'})),hasMore:false,total:vods.length});
    if(u.pathname==='/api/clips') return json({clips:[],hasMore:false,total:0});
    if(u.pathname==='/api/streams') return json({streams:[]});
    if(u.pathname==='/api/v1/trending'){
        assert.equal(u.searchParams.get('site'),'openvibe.video');assert.equal(u.searchParams.get('limit'),'20');
        return state.recent==='error'?json({},503):json({site:'openvibe.video',updated_at:now(),trending:state.recent==='safe'?trends:trends.slice(4)});
    }
    if(u.pathname==='/api/v1/search'){
        const q=u.searchParams.get('q'),kind=u.searchParams.get('type');
        if(q==='offline')return json({},503);
        const cats={category:[{value:'gaming',count:7},{value:'music',count:2}],channel:[]};
        const match=(q==='gaming'||u.searchParams.get('facet.category')==='gaming')&&kind==='vod';
        return json({results:match?[{type:'vod',id:'101',title:'Public vod 101',facets:{channel:'fixture',duration_seconds:60,category:'gaming'},published_at:now()}]:[],next_cursor:null,facets:cats});
    }
    return json({},404);
}
function answer(base, route){
    const addr=new URL(base);
    return new Promise((resolve,reject)=>{
        const req=http.get({hostname:addr.hostname,port:addr.port,path:route,headers:{Host:'openvibe.video',Accept:'text/html'}},res=>{
            const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,text:Buffer.concat(chunks).toString('utf8')}));
        });req.on('error',reject);
    });
}
const titles=text=>[...text.matchAll(/<h3 class="ovv-card-title"><a href="([^"]+)">([^<]+)<\/a>/g)].map(m=>[m[1],m[2]]);
const mainOf=text=>text.match(/<main id="main" class="page ovv-page">[\s\S]*?<\/main>/)?.[0];
const topicEnvelope=(trending,at=now(),site='openvibe.video')=>({trending,updated_at:at,site});
(async()=>{
    let t,server,browser,tmp;
    try {
        t=await boot({env:{MEDIAHUB_VIDEO_URL:'https://openvibe.video',MEDIAHUB_LIVE_URL:'http://live.test',MEDIAHUB_CHAT_URL:'http://chat.test',MEDIAHUB_LIVE_PUBLIC_URL:'https://openvibe.live',MEDIAHUB_SEARCH_URL:'http://search.test',MEDIAHUB_VIDEO_SEARCH:'off'},fetchImpl});
        const blank=await answer(t.base,'/search');
        assert.equal(blank.status,200);
        assert.match(blank.text,/<h2 id="h-search-popular">Popular this week<\/h2>/,'no typing needed for real weekly cards');
        const rows=titles(blank.text);
        assert.equal(rows.length,12,'combined feeds capped at twelve');
        assert.deepEqual(rows.slice(0,3),[['/v/101','Public vod 101'],['/c/201','Public clip 201'],['/v/102','Public vod 102']],'actual source ordering and distinct clip/recording IDs');
        assert.equal(new Set(rows.map(r=>r[0])).size,12);
        assert.doesNotMatch(blank.text,/PRIVATE_901|PEOPLE_902|NOTPUBLIC_903|PENDING_904|UNLISTED_905|bad\/id|Fixture Person|private-address\.example|name@example\.test|unapproved-word|unsafe<\/script>/);
        assert.match(blank.text,/href="\/search\?q=gaming">gaming<\/a>/);
        assert.match(blank.text,/href="\/search\?q=music">music<\/a>/);
        assert.doesNotMatch(blank.text,/href="\/search\?q=(coding|travel|crafts)"/);
        assert.equal((blank.text.match(/href="\/search\?q=gaming">gaming<\/a>/g)||[]).length,1,'same approved topic deduplicated');
        assert.match(blank.text,/href="\/category\/gaming"/,'category is native link before typing');
        assert.match(blank.text,/data-ov-trending="off"/,'generic unscreened suggestions disabled on this field');
        assert.ok(requests.some(([host,p,q])=>host==='live.test'&&p==='/api/content/feed'&&q.includes('window=week')));
        const found=await answer(t.base,'/search?q=gaming&type=vod&category=gaming');
        assert.equal(found.status,200);assert.match(found.text,/Results for “gaming”/);
        assert.deepEqual(titles(found.text),[['/v/101','Public vod 101']]);
        assert.doesNotMatch(found.text,/h-search-popular/);
        assert.match(found.text,/<input type="hidden" name="type" value="vod">/);
        assert.match(found.text,/<input type="hidden" name="category" value="gaming">/);
        const noMatch=await answer(t.base,'/search?q='+encodeURIComponent('<no>'));
        assert.equal(noMatch.status,200);assert.match(noMatch.text,/Nothing for “&lt;no&gt;”/);
        assert.doesNotMatch(noMatch.text,/<no>/);assert.deepEqual(titles(noMatch.text),rows,'same popular fallback on no matches');
        const cat=await answer(t.base,'/category/gaming');assert.equal(cat.status,200);assert.match(cat.text,/<h1>Gaming<\/h1>/);
        const outage=await answer(t.base,'/search?q=offline');assert.equal(outage.status,503);
        assert.match(outage.text,/Search cannot be read right now/);assert.doesNotMatch(outage.text,/Nothing for/);assert.deepEqual(titles(outage.text),rows);
        state.recent='unsafe';const unsafe=await answer(t.base,'/search');assert.doesNotMatch(unsafe.text,/Recent public searches/);
        state.recent='error';const unavailable=await answer(t.base,'/search');assert.doesNotMatch(unavailable.text,/Recent public searches/);
        state.recent='safe';state.top='all-empty';const empty=await answer(t.base,'/search');assert.match(empty.text,/No videos to show right now/);assert.equal(titles(empty.text).length,0);
        state.top='empty';const quiet=await answer(t.base,'/search');assert.match(quiet.text,/Latest public videos/);assert.equal(titles(quiet.text).length,12);assert.doesNotMatch(quiet.text,/Popular this week/);
        state.top='unavailable';const missing=await answer(t.base,'/search');assert.match(missing.text,/Latest public videos/);
        state.top='ready';
        assert.deepEqual(safeRecentWords(topicEnvelope(trends)),['gaming','music','robotics']);
        assert.deepEqual(safeRecentWords(topicEnvelope(trends,'2000-01-01T00:00:00Z')),[]);
        assert.deepEqual(safeRecentWords(topicEnvelope(trends,now(),'wrong.test')),[]);
        assert.deepEqual(safeRecentWords(topicEnvelope(trends,new Date(Date.now()+120000).toISOString())),[]);
        print('search-never-empty: HTTP/public/filter/escaped/empty/unknown/safe aggregate passed');
        if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()){if(process.env.OV_REQUIRE_BROWSER==='1')throw new Error('required Chrome missing');print('search-never-empty-chrome: skipped (no Chrome)');return;}
        const shared=path.dirname(require.resolve('openvibe-shared/serve')),root=path.join(__dirname,'..');
        server=http.createServer(async(req,res)=>{
            const u=new URL(req.url,'http://localhost');
            if(['/','/search','/category/gaming'].includes(u.pathname)){
                const mode=u.searchParams.get('theme')==='light'?'light':'dark';u.searchParams.delete('theme');
                const a=await answer(t.base,u.pathname+(u.search||''));
                const theme=BUILTIN_THEMES.find(x=>x.id===(mode==='light'?'paper':'vibe'));
                const tokens=Object.entries(deriveTokens(theme.variables,theme.mode)).map(([k,v])=>k+':'+v).join(';');
                res.writeHead(a.status,{'content-type':'text/html','content-security-policy':"default-src 'self';style-src 'self' 'unsafe-inline';img-src 'self' data:"});
                return res.end(`<!doctype html><html data-theme-mode="${mode}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/shared/kit.css"><link rel="stylesheet" href="/shared/kit-data.css"><link rel="stylesheet" href="/shared/kit-layout.css"><link rel="stylesheet" href="/css/app.css"><link rel="stylesheet" href="/css/video.css"><style>:root{${tokens};color-scheme:${mode}}</style><body>${String(mainOf(a.text)).replace(/<script[\s\S]*?<\/script>/g,'')}</body></html>`);
            }
            if(['/shared/kit.css','/shared/kit-data.css','/shared/kit-layout.css'].includes(u.pathname)){res.writeHead(200,{'content-type':'text/css'});return res.end(fs.readFileSync(path.join(shared,path.basename(u.pathname))));}
            if(['/css/app.css','/css/video.css'].includes(u.pathname)){res.writeHead(200,{'content-type':'text/css'});return res.end(fs.readFileSync(path.join(root,'public',u.pathname)));}
            res.writeHead(404);res.end();
        });
        await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
        tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ovv-search-'));browser=await h.launch({tmpDir:tmp,args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        for(const width of [390,1280])for(const mode of ['dark','light']){
            const context=await browser.newContext(),p=await h.openPage(browser,context,{width,height:800,js:false,block:['https://*']});
            try{
                await p.goto(base+'/search?theme='+mode);
                const search=await p.evaluate(`(()=>{const r=n=>{const b=n.getBoundingClientRect();return [b.left,b.top,b.right,b.bottom,b.width,b.height]};return {width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,cards:document.querySelectorAll('.ovv-search-popular .ovv-card').length,first:r(document.querySelector('.ovv-search-popular .ovv-card')),topic:r(document.querySelector('.ovv-recent-searches a')),button:r(document.querySelector('.ovv-search button')),input:r(document.querySelector('#ovv-q'))}})()`);
                assert.ok(search.width<=width&&search.width>=width-20);assert.equal(search.scroll,search.width,'no sideways scroll');assert.equal(search.cards,12);
                assert.ok(search.first[2]<=search.width&&search.first[1]<800,'public card visible within the first viewport');
                assert.ok(search.topic[4]>=44&&search.topic[5]>=44,'topic chip is touch-sized');
                assert.ok(search.input[5]>=44&&search.button[5]>=44,'input and submit have touch-size targets');
                await p.evaluate("document.querySelector('.ovv-recent-searches a').focus()");
                assert.equal(await p.evaluate("document.activeElement.getAttribute('href')"),'/search?q=gaming');
                const link=await p.evaluate("document.querySelector('.ovv-recent-searches a').getAttribute('href')");assert.equal(link,'/search?q=gaming');
                await p.goto(base+link+'&theme='+mode);assert.equal(await p.evaluate("document.querySelector('h1').textContent"),'Results for “gaming”');
                await p.goto(base+'/?theme='+mode);
                const home=await p.evaluate(`(()=>{const r=n=>{const b=n.getBoundingClientRect(),s=getComputedStyle(n);return {left:b.left,top:b.top,right:b.right,bottom:b.bottom,w:b.width,h:b.height,white:s.whiteSpace,shrink:s.flexShrink,lineHeight:parseFloat(s.lineHeight)}};return {width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,heading:r(document.querySelector('.ovv-app-head h1')),sign:r(document.querySelector('.ovv-feed-signin'))}})()`);
                assert.equal(home.scroll,home.width);assert.equal(home.sign.white,'nowrap');assert.equal(home.sign.shrink,'0');
                assert.ok(home.sign.h>=44&&home.sign.right<=home.width&&home.sign.left>=home.heading.right,'sign in is alongside and fits');
                assert.ok(home.heading.w>=Math.min(200,width*.5)&&home.heading.h<=home.heading.lineHeight*4+1&&home.sign.w>=44,`the headline has the row beside Sign in (${home.heading.w.toFixed(0)} px wide, ${home.heading.h.toFixed(0)} high)`);print(width,mode,'no-JS cards12, overflow0, Sign in',home.sign.w.toFixed(1)+'×'+home.sign.h.toFixed(1),'headline',home.heading.w.toFixed(1));
            }finally{await p.close();await context.dispose();}
        }
    }finally{if(browser)await browser.close();if(server)await new Promise(r=>{server.closeAllConnections();server.close(r);});if(t)await t.close();if(tmp)fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{process.stderr.write((e.stack||String(e))+'\n');process.exitCode=1;});
