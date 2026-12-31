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
        const JSON_FEED='/api/v1/feed/public';
        const filtered=['/llms.txt','/llms-full.txt','/feed.xml','/feed.atom'];
        const paths=[...filtered,JSON_FEED];
        const allUploads=['Upload alpha','Upload beta','Upload gamma'];
        // The JSON site feed is what Network builds the people-facing OpenVibe feed from: a `withdrawn` entry deletes
        // the card for every viewer. The training choice never touches it, and it never waits on Network.
        const jsonUntouched=async(label)=>{
            calls.length=0;const r=await get(t,JSON_FEED);assert.equal(r.status,200,label);
            const body=JSON.parse(r.text);
            for(const title of allUploads)assert.ok(body.items.some(i=>i.title===title),`${label}: JSON feed lists ${title}`);
            assert.deepEqual(body.withdrawn,[],`${label}: JSON feed withdraws nothing`);
            assert.equal(calls.length,0,`${label}: JSON feed never asks the training reader`);
            const gone=await t.ctx.s.db.many('SELECT source_id FROM video_feed_publications WHERE withdrawn');
            assert.deepEqual(gone,[],`${label}: no withdrawal receipt saved`);
            return r;
        };
        const tags = new Map();
        for (const p of filtered) await check(`${p}: only allowed labels; one fresh batch`,async()=>{
            calls.length=0;const r=await get(t,p);assert.equal(r.status,200);
            const rss=p.startsWith('/feed.');
            const included=rss?['Card alpha','Clip alpha','Clip AI alpha','Upload alpha','Upload gamma']:['Card alpha','Clip alpha','Clip AI alpha'];
            const omitted=rss?['Card beta','Card unknown','Clip beta','Clip AI beta','Upload beta']:['Card beta','Card unknown','Clip beta','Clip AI beta'];
            for(const title of included)assert.ok(r.text.includes(title),`${p} includes ${title}`);
            for(const title of omitted)assert.ok(!r.text.includes(title),`${p} omits ${title}`);
            assert.equal(calls.length,1);assert.deepEqual(calls[0].opts,{refresh:true});
            assert.equal(calls[0].subjects.length,new Set(calls[0].subjects).size);
            assert.deepEqual(calls[0].subjects.slice().sort(), (rss ? [A,B,C] : [A,B]).sort());
            assert.match(String(r.headers['cache-control']), /no-cache/);
            tags.set(p,r.headers.etag);
        });
        await check(`${JSON_FEED}: switch on, every public upload listed, training choice not applied`,async()=>{
            const r=await jsonUntouched('first build');tags.set(JSON_FEED,r.headers.etag);
        });
        await check('conditional feed build uses a fresh choice even when nothing changes',async()=>{
            for(const p of ['/feed.xml','/feed.atom']){calls.length=0;const r=await get(t,p,'openvibe.video',{'If-None-Match':tags.get(p)});assert.equal(r.status,304);assert.equal(calls.length,1);}
            calls.length=0;const r=await get(t,JSON_FEED,'openvibe.video',{'If-None-Match':tags.get(JSON_FEED)});assert.equal(r.status,304);assert.equal(calls.length,0);
        });
        await check('a subsequent build follows the changed dummy choice, then unavailable gives no cards',async()=>{
            yes=new Set([B,C]);
            for(const p of filtered){calls.length=0;const r=await get(t,p,'openvibe.video',tags.get(p)?{'If-None-Match':tags.get(p)}:{});assert.equal(r.status,200);assert.ok(!r.text.includes('Card alpha')&&!r.text.includes('Upload alpha'));assert.ok(r.text.includes('Card beta'));assert.equal(calls.length,1);}
            unavailable=true;
            for(const p of filtered){calls.length=0;const r=await get(t,p);assert.equal(r.status,200);assert.ok(!r.text.includes('Card beta')&&!r.text.includes('Upload gamma'));assert.equal(calls.length,1);}
            unavailable=false;
        });
        await check(`${JSON_FEED}: an owner turning training off, or a failed check, withdraws no shown upload`,async()=>{
            yes=new Set([B,C]);
            await jsonUntouched('owner of a shown upload turned training off');
            unavailable=true;
            await jsonUntouched('training check unavailable');
            unavailable=false;
            const r=await get(t,JSON_FEED,'openvibe.video',{'If-None-Match':tags.get(JSON_FEED)});
            assert.equal(r.status,304,'the JSON feed is unchanged by the training choice');
        });
        await check('drive-host XML aliases have the same choice',async()=>{
            for(const p of ['/feed.xml','/feed.atom']){calls.length=0;const r=await get(t,p,'openvibe.download');assert.equal(r.status,200);assert.ok(r.text.includes('Upload beta')&&!r.text.includes('Upload alpha'));assert.equal(calls.length,1);}
        });
        await check('switch off leaves existing feed behavior and calls nobody',async()=>{
            t.ctx.aiTraining.enabled=false;
            for(const p of paths){calls.length=0;const r=await get(t,p);assert.equal(r.status,200);assert.ok(r.text.includes(p===JSON_FEED?'Upload alpha':'Card alpha'));assert.equal(calls.length,0);}
        });
    }finally{if(t)await t.close();globalThis.fetch=fetchNative;}
    done();
})().catch(e=>{process.stderr.write(String(e.stack||e)+'\n');process.exitCode=1});
