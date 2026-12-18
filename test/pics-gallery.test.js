'use strict';
const assert = require('assert');
const sharp = require('sharp');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
function hostClient(t) {
    return (p, o = {}) => new Promise((resolve, reject) => {
        const headers = { Host: 'openvibe.pics', ...(o.headers || {}) };
        if (o.as) headers.cookie = t.signIn(o.as);
        let body = o.body;
        if (o.json !== undefined) { body = Buffer.from(JSON.stringify(o.json)); headers['content-type'] = 'application/json'; }
        if (o.form !== undefined) { body = Buffer.from(new URLSearchParams(o.form).toString()); headers['content-type'] = 'application/x-www-form-urlencoded'; }
        if (body != null) headers['content-length'] = String(Buffer.byteLength(body));
        const u = new URL(t.base + p);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: o.method || (body != null ? 'POST' : 'GET'), headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                const text = buf.toString('utf8');
                resolve({ status: res.statusCode, headers: { get: (k) => res.headers[String(k).toLowerCase()] || null }, text, buffer: buf, json() { return JSON.parse(text); } });
            });
        });
        req.on('error', reject);
        if (body != null) req.write(body);
        req.end();
    });
}


(async () => {
 const t = await boot(); const get = hostClient(t); const a = t.network.addUser('galleryauthor'); const b = t.network.addUser('reader');
 const same = { 'sec-fetch-site': 'same-origin' };
 try {
 const image = (await t.ctx.pics.upload({requester: `user:${a.subject}`}, {buffer: await sharp({create:{width:120,height:90,channels:3,background:'#246'}}).png().toBuffer(), name:'forest.png'}, {title:'Forest'})).image;
 await check('Pics comment writes require a signed-in person', async () => {
   const out = await get(`/api/v1/images/${image.slug}/comments`, { json: { message: 'hello' }, headers: same });
   assert.equal(out.status, 401, out.text);
 });
 const pub = (as, json) => get(`/api/v1/images/${image.slug}/publication`, { as, json, headers: same });
 await check('resumable chunks enforce ownership, offsets and idempotent completion', async () => {
   const bytes = await sharp({create:{width:31,height:41,channels:3,background:'#a42'}}).png().toBuffer();
   const created = await get('/api/v1/uploads',{as:a,json:{size:bytes.length,content_type:'image/png'},headers:same});
   assert.equal(created.status,201,created.text); const u=created.json();
   assert.equal((await get(`/api/v1/uploads/${u.id}`,{as:b})).status,404);
   const send = (offset, body) => get(`/api/v1/uploads/${u.id}`,{as:a,method:'PATCH',body,headers:{...same,'content-type':'application/octet-stream','upload-offset':String(offset)}});
   assert.equal((await send(1,bytes)).status,409);
   assert.equal((await send(0,bytes)).status,200);
   const complete = () => get(`/api/v1/uploads/${u.id}/complete`,{as:a,method:'POST',headers:same});
   const first = await complete(); assert.equal(first.status,201,first.text);
   const again = await complete(); assert.equal(again.status,200,again.text); assert.equal(first.json().id,again.json().id);
 });
 await check('new uploads are unlisted: reachable by their link, never in the gallery', async () => {
   assert.equal((await get(`/i/${image.slug}`)).status,200);
   assert.equal((await get(`/api/v1/pictures/${image.id}`)).status,200);
   assert.equal((await get('/api/v1/gallery')).json().pictures.length,0);
   const linkOnly = await get(`/i/${image.slug}`,{as:a});
   assert.equal(linkOnly.status,200);
   assert.ok(!linkOnly.text.includes('data-ov-page-open=') && !linkOnly.text.includes('data-ov-views-real='), 'unlisted pictures do not report opens or expose real counts');
 });
 await check('publishing requires owner, same origin and valid tags', async () => {
   // The picture is visible by its link, so a stranger is refused, not told it is missing.
   assert.equal((await pub(b,{listed:true})).status,403);
   assert.equal((await get(`/api/v1/images/${image.slug}/publication`,{as:a,json:{listed:true}})).status,403);
   assert.equal((await pub(a,{listed:true,tags:['<script>']})).status,422);
   assert.equal((await pub(a,{listed:true,tags:['forest']})).status,200);
 });
 await check('public gallery, search, HTML and indexing expose only published pictures', async () => {
   const list = (await get('/api/v1/gallery?tag=forest')).json(); assert.equal(list.pictures.length,1); assert.equal(list.pictures[0].title,'Forest');
   assert.equal((await get('/api/v1/gallery?q=unmatched')).json().pictures.length,0);
   const home = await get('/'); assert.equal(home.status,200,home.text); assert.ok(home.text.includes('Forest'));
   const page = await get(`/i/${image.slug}`); assert.ok(page.text.includes('ImageObject')); assert.ok(page.text.includes('index, follow'));
   assert.ok(home.text.includes(`data-ov-view="media:object:${image.object_id}"`), 'the currently public gallery card emits an impression ref');
   assert.ok(page.text.includes(`data-ov-page-open="media:object:${image.object_id}"`), 'the currently public detail emits an open ref');
   assert.ok(!page.text.includes(`data-ov-view="media:object:${image.object_id}"`), 'an open is not also an impression');
   assert.ok((await get('/sitemap.xml')).text.includes(`/i/${image.slug}`));
 });
 await check('likes and daily views are idempotent and public-only', async () => {
   for(let i=0;i<2;i++) assert.equal((await get(`/api/v1/images/${image.slug}/like`,{as:b,method:'PUT',headers:same})).status,200);
   await get(`/i/${image.slug}`); await get(`/i/${image.slug}`);
   const row = (await get('/api/v1/gallery')).json().pictures[0]; assert.equal(row.likes,1); assert.equal(row.views,1);
 });
 await check('narrowing sharing removes picture from discovery immediately', async () => {
   await t.ctx.sharing.setAudience({kind:'user',subject:a.subject},'picture',image.id,'private');
   assert.equal((await get('/api/v1/gallery')).json().pictures.length,0);
   assert.equal((await get(`/api/v1/pictures/${image.id}`)).status,404);
   assert.equal((await get(`/i/${image.slug}/thumb.webp`)).status,404);
   const ownerPage = await get(`/i/${image.slug}`, {as:a});
   assert.equal(ownerPage.status,200);
   assert.ok(!ownerPage.text.includes('data-ov-page-open=') && !ownerPage.text.includes('data-ov-views-real='), 'revocation also removes the owner page view ref');
 });
 await check('real picture counts require all three current owners to agree around the protected read', async () => {
   const photo = (await t.ctx.pics.upload({ requester: `user:${a.subject}` },
       { buffer: await sharp({create:{width:63,height:73,channels:3,background:'#725'}}).png().toBuffer(), name:'authority.png' },
       { title:'Authority fixture', keepBoth:true })).image;
   const pathname = `/i/${photo.slug}`;
   const mainPath = `/api/v2/media-hub/objects/${photo.object_id}`;
   const aView = { kind:'user', subject:a.subject };
   const bView = { kind:'user', subject:b.subject };
   const ownerRead = (r) => r.path === '/api/v1/views/counts' && new URLSearchParams(r.query).has('real');
   const objectRead = (r) => r.method === 'GET' && r.path === mainPath;
   let changeWhileReading = null;
   t.media.state.viewCounts = async (refs, real) => {
     if (real && changeWhileReading) await changeWhileReading();
     return Object.fromEntries(refs.map((r) => [`${r.service}:${r.kind}:${r.id}`, {
       views: 456, ...(real ? { real: { watched: 789 } } : {}),
     }]));
   };
   const inspect = async (as, exposed, fetched = exposed) => {
     t.media.reset();
     const out = await get(pathname, { as });
     assert.equal(out.status, 200);
     assert.match(out.text, />456 views</, 'the public counter works independently');
     assert.ok(out.text.includes(`data-ov-page-open="media:object:${photo.object_id}"`));
     assert.equal(out.text.includes('data-ov-views-real='), exposed);
     assert.equal(t.media.requests.some(ownerRead), fetched);
     if (exposed) assert.match(out.headers.get('cache-control'), /private.*no-store/);
     return t.media.requests.slice();
   };
   try {
     assert.equal((await get(`/api/v1/images/${photo.slug}/publication`, { as:a, json:{listed:true}, headers:same })).status, 200);
     const good = await inspect(a, true);
     const i = good.findIndex(ownerRead);
     assert.ok(good.slice(0, i).some(objectRead) && good.slice(i + 1).some(objectRead), 'the exact Media owner is read both before and after real counts');
     await inspect(b, false);
     await inspect(undefined, false);

     // Complete an actual SDK transfer while the previous owner's analytics are in flight. The SDK moved the share,
     // not the old picture and Media rows. The response must discard the counts; subsequent requests must not fetch them.
     const transfer = await t.ctx.sharing.transfer(aView, 'picture', photo.id, { to:{ type:'user', id:b.subject } });
     changeWhileReading = async () => {
       changeWhileReading = null;
       await t.ctx.sharing.accept(bView, 'picture', photo.id, transfer.id);
     };
     await inspect(a, false, true);
     assert.deepEqual((await t.ctx.sharing.shareOf('picture', photo.id)).owner_subject, { type:'user', id:b.subject });
     await inspect(a, false);
     await inspect(b, false);

     // Repair only the old picture row: the backing object still belongs to the old subject.
     await t.ctx.s.db.query('UPDATE pics_images SET owner = $2 WHERE id = $1', [photo.id, `user:${b.subject}`]);
     await inspect(b, false);
     t.media.objectOf(photo.object_id).owner_subject = b.subject;
     await inspect(b, true);
     await inspect(a, false);
     // Even if the share stays unchanged, a backing-owner change during the metrics fetch vetoes serialization.
     changeWhileReading = () => { t.media.objectOf(photo.object_id).owner_subject = a.subject; };
     await inspect(b, false, true);
   } finally {
     t.media.state.viewCounts = null;
     await t.ctx.s.db.query('UPDATE pics_images SET listed = false WHERE id = $1', [photo.id]);
   }
 });
 await check('moderation removes public pictures and owner can unpublish', async () => {
   assert.equal((await pub(a,{listed:true})).status,200);
   await t.ctx.s.db.query("UPDATE pics_images SET state = 'hidden' WHERE id = $1",[image.id]);
   assert.equal((await get('/api/v1/gallery')).json().pictures.length,0);
   assert.equal((await pub(a,{listed:true})).status,422);
   assert.equal((await pub(a,{listed:false})).status,200);
 });
 } finally { await t.close(); } done();
})().catch(e=>{process.stderr.write(e.stack+'\n');process.exit(1);});
