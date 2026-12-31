'use strict';
// Public display metadata only: fake gallery and new-face cards, and a fake fresh preference reader.
// The real Markdown twin entry point, no real pictures, account changes, upload or external service.
const assert = require('node:assert/strict');
const http = require('node:http');
const { boot } = require('./helpers/boot');
const gallery = require('../server/pics/gallery');
const subjects = ['A','B','C'].map(c => 'usr_' + '0'.repeat(25) + c);
const names = ['Eligible','Declined','Unknown'];
const row = (title, owner, i) => ({ id: 'fixture-' + i, slug: 'fixture-' + i, title, owner, author_name: 'Fixture ' + i, alt: title, width: 80, height: 90, tags: '[]', likes: 0, views: 0 });
const rows = [...subjects.map((s,i) => row(names[i]+' Picture', 'user:'+s,i+1)), row('Malformed Picture','not-a-person',4), row('Anon Picture',null,5),row('Second Eligible Picture','user:'+subjects[0],6)];
const pictures = subjects.map((s,i) => { const id='med_'+String(i+1).repeat(26); return { subject:s, name:names[i]+' Face', object_id:id, url:'https://openvibe.media/o/'+id, ref:{service:'network',type:'avatar',id} }; });
let prefs = new Map([[subjects[0],true],[subjects[1],false]]), down=false, holdNext=null;
const checks=[];
const json = (body,status=200)=>new Response(JSON.stringify(body), {status,headers:{'content-type':'application/json'}});
const fakeFetch = async (url,init={})=>{
    const u = new URL(String(url));
    if (u.pathname === '/api/v1/profile-pictures') return json({pictures});
    if (u.pathname === '/internal/ai-training/check') {
        const batch=JSON.parse(String(init.body)).subjects; checks.push([...batch]);
        if (down) return json({},503);
        const answer={subjects:Object.fromEntries(batch.filter(s=>prefs.has(s)).map(s=>[s,{use_for_training:prefs.get(s),revision:prefs.get(s)?1:2}])),checked_at:new Date().toISOString()};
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
    gallery.browse=async()=>({rows:rows.map(r=>({...r})),next:'30',by:'',sort:'popular',q:'',tag:'',offset:0,limit:30});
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
        prefs.set(subjects[0],false);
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
        await t.close(); t=null;
        const before=checks.length;
        t=await boot({env:{MEDIAHUB_PICS_AI_TRAINING_SIGNALS:'0'},fetchImpl:fakeFetch});
        includes(await get(t,'/index.md'),all);assert.equal(checks.length,before,'switch off keeps old copy and does not check');
        process.stdout.write('pics-home-markdown-training: ordinary HTML, all twin forms, one batch, changed, outage, switch-off pass\n');
    }finally{gallery.browse=real;if(t)await t.close();}
})().catch(e=>{process.stderr.write((e.stack||String(e))+'\n');process.exitCode=1;});
