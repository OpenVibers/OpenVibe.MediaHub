'use strict';
// Public display metadata only: fake gallery and new-face cards, and a fake fresh preference reader.
// The real Markdown twin entry point, no real pictures, account changes, upload or external service.
const assert = require('node:assert/strict');
const http = require('node:http');
const { boot } = require('./helpers/boot');
const gallery = require('../server/pics/gallery');
const subjects = ['A','B','C'].map(c => 'usr_' + '0'.repeat(25) + c);
const names = ['Eligible','Declined','Unknown'];
const row = (title, owner, i) => ({ id: 'fixture-' + i, slug: 'fixture-' + i, object_id: 'med_' + String(i).padStart(26, '0'), title, owner, author_name: 'Fixture ' + i, alt: title, width: 80, height: 90, tags: '[]', likes: 0, views: 0 });
const rows = [...subjects.map((s,i) => row(names[i]+' Picture', 'user:'+s,i+1)), row('Malformed Picture','not-a-person',4), row('Anon Picture',null,5),row('Second Eligible Picture','user:'+subjects[0],6)];
const pictures = subjects.map((s,i) => { const id='med_'+String(i+1).repeat(26); return { subject:s, name:names[i]+' Face', object_id:id, url:'https://openvibe.media/o/'+id, ref:{service:'network',type:'avatar',id} }; });
let prefs = new Map([[subjects[0],true],[subjects[1],false]]), down=false, holdNext=null, holdViews=null, browseFails=0;
const withdrawnFaces = new Set();
// Each change is a newer revision, as Network's are.
const revs = new Map([[subjects[0],1],[subjects[1],2]]);
const setPref = (subject, yes) => { prefs.set(subject, yes); revs.set(subject, (revs.get(subject) || 0) + 1); };
const checks=[];
const json = (body,status=200)=>new Response(JSON.stringify(body), {status,headers:{'content-type':'application/json'}});
const fakeFetch = async (url,init={})=>{
    const u = new URL(String(url));
    if (u.pathname === '/api/v1/profile-pictures') return json({pictures: pictures.filter(p => !withdrawnFaces.has(p.object_id))});
    // Media's view counts for the gallery rows (server/views/media-views.js decorate), held when a test asks.
    if (u.pathname === '/api/v1/views/counts') { const held=holdViews;holdViews=null; if(held){held.started();await held.wait;} return json({counts:{}}); }
    if (u.pathname === '/internal/ai-training/check') {
        const batch=JSON.parse(String(init.body)).subjects; checks.push([...batch]);
        if (down) return json({},503);
        const answer={subjects:Object.fromEntries(batch.filter(s=>prefs.has(s)).map(s=>[s,{use_for_training:prefs.get(s),revision:revs.get(s)}])),checked_at:new Date().toISOString()};
        const held=holdNext;holdNext=null;
        if(held){held.started();await held.wait;}
        return json(answer);
    }
    if (u.hostname==='127.0.0.1' || u.hostname==='localhost') return fetch(url,init);
    return json({},503); // no external requests
};
const get = (t,path,headers={}) => new Promise((resolve,reject)=>{
    const u=new URL(t.base+path);http.get({hostname:u.hostname,port:u.port,path:u.pathname+u.search,headers:{Host:'openvibe.pics',...headers}},res=>{
        const parts=[];res.on('data',p=>parts.push(p));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(parts).toString('utf8')}));
    }).on('error',reject);
});
const includes = (out, labels) => { for(const label of labels) assert.ok(out.text.includes(label),label+' present'); };
const excludes = (out, labels) => { for(const label of labels) assert.ok(!out.text.includes(label),label+' omitted'); };
(async()=>{
    const real=gallery.browse;
    gallery.browse=async()=>{ if(browseFails){browseFails-=1;throw new Error('fixture: gallery read failed');} return {rows:rows.map(r=>({...r})),next:'30',by:'',sort:'popular',q:'',tag:'',offset:0,limit:30}; };
    let t;
    try {
        t=await boot({env:{MEDIAHUB_PICS_AI_TRAINING_SIGNALS:'1'},fetchImpl:fakeFetch});
        const all=rows.map(r=>r.title).concat(pictures.map(p=>p.name));
        const html=await get(t,'/');
        assert.equal(html.status,200);includes(html,all);assert.equal(checks.length,0,'ordinary HTML does not check training');
        const md=await get(t,'/index.md');
        assert.equal(md.status,200);
        includes(md,['Eligible Picture','Second Eligible Picture','Eligible Face','Anon Picture','More pictures']);
        excludes(md,['Declined Picture','Unknown Picture','Malformed Picture','Declined Face','Unknown Face']);
        assert.equal(md.headers['cache-control'],'private, no-store');
        assert.equal(checks.length,1);assert.deepEqual([...checks[0]].sort(),subjects.slice().sort(),'one fresh batch across both sets, deduplicated');
        for(const [p,h] of [['/',{Accept:'text/markdown'}],['/?format=markdown',{}]]) {
            const prior=checks.length,out=await get(t,p,h);
            assert.equal(out.status,200);excludes(out,['Declined Picture','Unknown Face']);includes(out,['Eligible Face','Anon Picture']);
            assert.equal(out.headers['cache-control'],'private, no-store');assert.equal(checks.length,prior+1);
        }
        // A fresh check must fail closed even when this person was allowed by the preceding read.
        down=true;
        const stale=await get(t,'/index.md',{'If-None-Match':md.headers.etag});
        assert.equal(stale.status,200);excludes(stale,['Eligible Picture','Eligible Face']);includes(stale,['Anon Picture']);
        down=false;
        includes(await get(t,'/index.md'),['Eligible Picture','Eligible Face']);
        // Two overlapping successful reads with the same affirmative revision both retain the eligible cards.
        let releaseSame, beganSame;
        const sameStarted=new Promise(r=>{beganSame=r;});
        holdNext={started:beganSame,wait:new Promise(r=>{releaseSame=r;})};
        const sameOlder=get(t,'/index.md'); await sameStarted;
        includes(await get(t,'/index.md'),['Eligible Picture','Eligible Face']);
        releaseSame(); includes(await sameOlder,['Eligible Picture','Eligible Face']);
        // An older affirmative answer finishing after a newer completed twin must not reintroduce the card.
        let release, began;
        const started=new Promise(r=>{began=r;});
        holdNext={started:began,wait:new Promise(r=>{release=r;})};
        const older=get(t,'/index.md'); await started;
        setPref(subjects[0],false);
        const newer=await get(t,'/index.md');
        excludes(newer,['Eligible Picture','Eligible Face']);
        release(); const delayed=await older;
        excludes(delayed,['Eligible Picture','Eligible Face']);includes(delayed,['Anon Picture']);
        const changed=await get(t,'/index.md',{'If-None-Match':md.headers.etag});
        assert.equal(changed.status,200,'old copy is not confirmed after changed preference');excludes(changed,['Eligible Picture','Eligible Face']);includes(changed,['Anon Picture']);
        down=true;
        const unavailable=await get(t,'/index.md');
        excludes(unavailable,['Eligible Picture','Eligible Face','Declined Face','Unknown Picture']);includes(unavailable,['Anon Picture']);
        assert.equal(unavailable.headers['cache-control'],'private, no-store');
        includes(await get(t,'/'),all);
        down=false;
        // Every address Shared renders as the home keeps its copy out of shared caches, /.md and //index.md too.
        for(const [p,h] of [['/.md',{}],['//index.md',{Accept:'text/markdown'}],['/index.md?format=markdown',{}]]) {
            const out=await get(t,p,h);
            assert.equal(out.status,200,p);assert.ok(/^text\/markdown/.test(out.headers['content-type']),p+' is the twin');
            excludes(out,['Declined Picture','Eligible Picture']);includes(out,['Anon Picture']);
            assert.equal(out.headers['cache-control'],'private, no-store',p+' is not kept in a shared cache');
        }
        // The preference batch is the last read before the page is written: a change during the view-counts read counts.
        setPref(subjects[0],true);
        const holdCounts = async (during) => {
            let release, began; const started=new Promise(r=>{began=r;});
            holdViews={started:began,wait:new Promise(r=>{release=r;})};
            const out=get(t,'/index.md'); await started; await during(); release(); return out;
        };
        const kept=await holdCounts(async()=>{});
        assert.equal(kept.status,200);includes(kept,['Eligible Picture','Second Eligible Picture','Eligible Face','Anon Picture']);
        const optedOut=await holdCounts(async()=>{ setPref(subjects[0],false); });
        assert.equal(optedOut.status,200);excludes(optedOut,['Eligible Picture','Second Eligible Picture','Eligible Face']);includes(optedOut,['Anon Picture']);
        // home-face-withdrawn-during-training-check: the face is withdrawn while the training check is held;
        // the twin must not render its name or URL from the list read before that check.
        setPref(subjects[0],true);
        let releaseFace, beganFace;
        const faceStarted=new Promise(r=>{beganFace=r;});
        holdNext={started:beganFace,wait:new Promise(r=>{releaseFace=r;})};
        const faceOutPromise=get(t,'/index.md'); await faceStarted;
        withdrawnFaces.add(pictures[0].object_id);
        releaseFace();
        const faceOut=await faceOutPromise;
        assert.equal(faceOut.status,200);
        assert.ok(!faceOut.text.includes('Eligible Face') && !faceOut.text.includes(pictures[0].url),
            'home-face-withdrawn-during-training-check: a face withdrawn during the training check shows no name or URL');
        assert.ok(faceOut.text.includes('Eligible Picture'),
            'home-face-withdrawn-during-training-check: the still-eligible gallery picture keeps its card');
        withdrawnFaces.delete(pictures[0].object_id);
        const page=await get(t,'/');
        assert.equal(page.status,200);includes(page,all);assert.ok(!page.text.includes('This Markdown copy'),'the HTML home is unchanged');
        // A home render that fails is no copy at all, never one made from the unfiltered HTML home (Shared's auto fallback).
        setPref(subjects[0],true);
        browseFails=1;
        const failed=await get(t,'/index.md');
        assert.equal(failed.status,503);assert.equal(failed.headers['retry-after'],'30');
        assert.equal(failed.headers['cache-control'],'private, no-store');
        excludes(failed,['Declined Picture','Unknown Picture','Declined Face','Eligible Picture']);
        browseFails=0;
        const again=await get(t,'/index.md');
        assert.equal(again.status,200);includes(again,['Eligible Picture','Anon Picture']);excludes(again,['Declined Picture']);
        await t.close(); t=null;
        const before=checks.length;
        t=await boot({env:{MEDIAHUB_PICS_AI_TRAINING_SIGNALS:'0'},fetchImpl:fakeFetch});
        includes(await get(t,'/index.md'),all);assert.equal(checks.length,before,'switch off keeps old copy and does not check');
        process.stdout.write('pics-home-markdown-training: ordinary HTML, all twin forms, one batch, changed, outage, late opt-out, failed render, switch-off pass\n');
    }finally{gallery.browse=real;if(t)await t.close();}
})().catch(e=>{process.stderr.write((e.stack||String(e))+'\n');process.exitCode=1;});
