'use strict';
// Synthetic public card metadata only. The training reader is a dummy; all other network reads are loopback stand-ins.
const assert = require('node:assert/strict');
const http = require('node:http');
const { boot, check, done } = require('./helpers/boot');
const { createAiTrainingSignals } = require('../server/ai-training');
const owner = n => `usr_${String(n).padStart(26, '0')}`;
const upload = n => `vup_${String(n).padStart(26, '0')}`;
const A=owner(1), B=owner(2), C=owner(3);
const at = '2026-12-28T10:00:00.000Z';
const row = (id,title,fields) => ({ id,title,visibility:'public',created_at:at,description:'Fictional card metadata',...fields });
const vods = [row(1,'Card alpha',{creator_subject_id:A}),row(2,'Card beta',{creator_subject_id:B}),row(3,'Card unknown',{})];
const clips = [row(4,'Clip alpha',{creator_subject_id:A,channel_subject_id:A}),row(5,'Clip beta',{creator_subject_id:A,channel_subject_id:B}),row(6,'Clip AI alpha',{ai:true,channel_subject_id:A}),row(7,'Clip AI beta',{ai:true,channel_subject_id:B})];
const fetchNative = globalThis.fetch;
async function onlyFixtures(url, init) {
    const u = new URL(typeof url === 'string' ? url : url.url || String(url));
    if (u.hostname === 'fixture-live.invalid') {
        let data = null;
        if (u.pathname === '/api/vods') data = {vods};
        if (u.pathname === '/api/clips') data = {clips:clips.map(({ai,...clip}) => ({...clip,auto_generated:ai === true}))};
        if (u.pathname === '/api/content/feed') data = {items:u.searchParams.get('type') === 'clips' ? clips : vods};
        return new Response(JSON.stringify(data || {}), {status:data ? 200 : 404,headers:{'content-type':'application/json'}});
    }
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost' && u.hostname !== '[::1]') throw new Error('No external requests in this fixture');
    return fetchNative(url, init);
}
function get(t, path, host = 'openvibe.video', headers = {}) {
    return new Promise((resolve,reject) => {
        const u=new URL(t.base+path);
        const req=http.request({hostname:u.hostname,port:u.port,path:u.pathname+u.search,headers:{Host:host,...headers}},res=>{
            const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,text:Buffer.concat(chunks).toString('utf8'),headers:res.headers}));
        });req.on('error',reject);req.end();
    });
}
(async()=>{
    // Keep every request inside this synthetic fixture, including helpers that use global fetch directly.
    globalThis.fetch=onlyFixtures;
    let t;
    const calls=[];let yes=new Set([A,C]);let unavailable=false;
    const reader={filter:async(subjects,opts)=>{calls.push({subjects:[...subjects],opts});if(unavailable)throw Error('fixture unavailable');return subjects.filter(s=>yes.has(s));}};
    try {
        t=await boot({media:false,fetchImpl:onlyFixtures,env:{MEDIAHUB_AI_TRAINING_SIGNALS:'on',MEDIAHUB_LIVE_URL:'https://fixture-live.invalid',MEDIAHUB_DRILL:'1'}});
        Object.assign(t.ctx.aiTraining,createAiTrainingSignals({enabled:true,reader}));
        for(const [n,who,title] of [[1,A,'Upload alpha'],[2,B,'Upload beta'],[3,C,'Upload gamma']]) {
            await t.ctx.s.db.query(`INSERT INTO video_uploads (id,owner,owner_username,title,description,visibility,content_type,size_bytes,part_size,parts_expected,parts_received,status,state,created_at,updated_at,ready_at,published_at) VALUES ($1,$2,$3,$4,'Fictional card','public','video/mp4',10,10,1,1,'ready','active',$5,$5,$5,$5)`,[upload(n),`user:${who}`,`fixture${n}`,title,at]);
        }
        const paths=['/llms.txt','/llms-full.txt','/feed.xml','/feed.atom','/api/v1/feed/public'];
        const tags = new Map();
        for (const p of paths) await check(`${p}: only allowed labels; one fresh batch`,async()=>{
            calls.length=0;const r=await get(t,p);assert.equal(r.status,200);
            const uploads=p==='/api/v1/feed/public';
            const rss=p.startsWith('/feed.');
            const included=uploads?['Upload alpha','Upload gamma']:rss?['Card alpha','Clip alpha','Clip AI alpha','Upload alpha','Upload gamma']:['Card alpha','Clip alpha','Clip AI alpha'];
            const omitted=uploads?['Upload beta']:rss?['Card beta','Card unknown','Clip beta','Clip AI beta','Upload beta']:['Card beta','Card unknown','Clip beta','Clip AI beta'];
            for(const title of included)assert.ok(r.text.includes(title),`${p} includes ${title}`);
            for(const title of omitted)assert.ok(!r.text.includes(title),`${p} omits ${title}`);
            assert.equal(calls.length,1);assert.deepEqual(calls[0].opts,{refresh:true});
            assert.equal(calls[0].subjects.length,new Set(calls[0].subjects).size);
            assert.deepEqual(calls[0].subjects.slice().sort(), (uploads || rss ? [A,B,C] : [A,B]).sort());
            assert.match(String(r.headers['cache-control']), /no-cache/);
            tags.set(p,r.headers.etag);
        });
        await check('conditional feed build uses a fresh choice even when nothing changes',async()=>{
            for(const p of ['/feed.xml','/feed.atom','/api/v1/feed/public']){calls.length=0;const r=await get(t,p,'openvibe.video',{'If-None-Match':tags.get(p)});assert.equal(r.status,304);assert.equal(calls.length,1);}
        });
        await check('a subsequent build follows the changed dummy choice, then unavailable gives no cards',async()=>{
            yes=new Set([B,C]);
            for(const p of paths){calls.length=0;const r=await get(t,p,'openvibe.video',tags.get(p)?{'If-None-Match':tags.get(p)}:{});assert.equal(r.status,200);assert.ok(!r.text.includes('Card alpha')&&!r.text.includes('Upload alpha'));assert.ok(r.text.includes(p==='/api/v1/feed/public'?'Upload beta':'Card beta'));assert.equal(calls.length,1);if(p==='/api/v1/feed/public')assert.ok(JSON.parse(r.text).withdrawn.some(w=>w.id===upload(1)), 'a previously shown dummy card has an ordinary removal receipt');}
            unavailable=true;
            for(const p of paths){calls.length=0;const r=await get(t,p);assert.equal(r.status,200);assert.ok(!r.text.includes('Card beta')&&!r.text.includes('Upload gamma'));assert.equal(calls.length,1);}
            unavailable=false;
        });
        await check('drive-host XML aliases have the same choice',async()=>{
            for(const p of ['/feed.xml','/feed.atom']){calls.length=0;const r=await get(t,p,'openvibe.download');assert.equal(r.status,200);assert.ok(r.text.includes('Upload beta')&&!r.text.includes('Upload alpha'));assert.equal(calls.length,1);}
        });
        await check('switch off leaves existing feed behavior and calls nobody',async()=>{
            t.ctx.aiTraining.enabled=false;
            for(const p of paths){calls.length=0;const r=await get(t,p);assert.equal(r.status,200);assert.ok(r.text.includes(p==='/api/v1/feed/public'?'Upload alpha':'Card alpha'));assert.equal(calls.length,0);}
        });
    }finally{if(t)await t.close();globalThis.fetch=fetchNative;}
    done();
})().catch(e=>{process.stderr.write(String(e.stack||e)+'\n');process.exitCode=1});
