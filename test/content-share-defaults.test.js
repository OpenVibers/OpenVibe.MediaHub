'use strict';
const assert = require('assert');
const http = require('http');
const sharp = require('sharp');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video' } });
    const owner = t.network.addUser('owner');
    const other = t.network.addUser('other');
    const reader = t.network.addUser('reader');
    const same = { 'sec-fetch-site': 'same-origin' };
    const requester = (user) => `user:${user.subject}`;
    const share = (kind, id) => t.ctx.sharing.shareOf(kind, id);
    const hostRequest = (host, path, user, { method = 'GET', json } = {}) => new Promise((resolve, reject) => {
        const url = new URL(t.base + path);
        const body = json === undefined ? null : Buffer.from(JSON.stringify(json));
        const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname + url.search,
            method, headers: { Host: host, ...(user ? { Cookie: t.signIn(user) } : {}),
                ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Sec-Fetch-Site': 'same-origin' } : {}) } }, (res) => {
            const parts = [];
            res.on('data', (part) => parts.push(part));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
    const hostGet = (host, path, user) => hostRequest(host, path, user);
    let sequence = 0;
    const picture = async (user, audience) => {
        const n = ++sequence;
        const buffer = await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: n, g: n * 7, b: 99 } } }).png().toBuffer();
        const out = await t.ctx.pics.upload({ requester: requester(user) }, { buffer, name: `${n}.png` }, { audience });
        assert.strictEqual(out.ok, true, JSON.stringify(out));
        return out.image;
    };
    const video = async (user, audience) => await t.ctx.videoUploads.start({ requester: requester(user), username: 'owner' }, {
        title: `Video ${++sequence}`, size: 12, contentType: 'video/mp4', name: 'clip.mp4', audience,
    });
    try {
        await check('each kind saves a personal default and rejects an invalid audience', async () => {
            for (const kind of ['picture', 'album', 'video', 'download']) {
                const get = await t.get(`/api/v1/share-defaults/${kind}`, { as: owner });
                assert.strictEqual(get.status, 200, get.text);
                assert.strictEqual(get.json().audience, 'public');
            }
            assert.strictEqual((await t.get('/api/v1/share-defaults/picture', { as: other })).json().audience, 'public');
            const invalid = await t.get('/api/v1/share-defaults/picture', { as: owner, method: 'PUT', json: { audience: 'everyone-ish' }, headers: same });
            assert.strictEqual(invalid.status, 422);
            for (const [kind, audience] of [['picture', 'private'], ['album', 'people'], ['video', 'link']]) {
                const set = await t.get(`/api/v1/share-defaults/${kind}`, { as: owner, method: 'PUT', json: { audience }, headers: same });
                assert.strictEqual(set.status, 200, set.text);
                assert.strictEqual(set.json().audience, audience);
            }
            const videoHost = await hostGet('openvibe.video', '/api/v1/share-defaults/video', owner);
            assert.strictEqual(videoHost.status, 200, videoHost.text);
            assert.strictEqual(JSON.parse(videoHost.text).audience, 'link');
            const picsHost = await hostRequest('openvibe.pics', '/api/v1/share-defaults/picture', owner,
                { method: 'PUT', json: { audience: 'private' } });
            assert.strictEqual(picsHost.status, 200, picsHost.text);
        });

        let ownPic, otherPic, ownAlbum, otherAlbum, ownVideo, otherVideo;
        await check('new items use the saved choice, with a per-item override', async () => {
            ownPic = await picture(owner);
            otherPic = await picture(other);
            assert.strictEqual((await share('picture', ownPic.id)).audience, 'private');
            assert.strictEqual((await share('picture', otherPic.id)).audience, 'public');
            const overridePic = await picture(owner, 'public');
            assert.strictEqual((await share('picture', overridePic.id)).audience, 'public');
            ownAlbum = (await t.ctx.pics.createAlbum(requester(owner), { title: 'Owned album' })).album;
            otherAlbum = (await t.ctx.pics.createAlbum(requester(other), { title: 'Other album' })).album;
            assert.strictEqual((await share('album', ownAlbum.id)).audience, 'people');
            assert.strictEqual((await share('album', otherAlbum.id)).audience, 'public');
            ownVideo = await video(owner);
            otherVideo = await video(other);
            assert.strictEqual((await share('video', ownVideo.id)).audience, 'link');
            assert.strictEqual(ownVideo.visibility, 'unlisted');
            assert.strictEqual((await share('video', otherVideo.id)).audience, 'public');
            const overrideVideo = await video(owner, 'people');
            assert.strictEqual((await share('video', overrideVideo.id)).audience, 'people');
            assert.strictEqual(overrideVideo.visibility, 'private');
        });

        await check('apply to all changes only the person\'s own items and updates Media video visibility', async () => {
            for (const [kind, audience] of [['picture', 'link'], ['album', 'private'], ['video', 'private']]) {
                const set = await t.get(`/api/v1/share-defaults/${kind}`, { as: owner, method: 'PUT', json: { audience, apply: true }, headers: same });
                assert.strictEqual(set.status, 200, set.text);
                assert(set.json().changed >= 1);
            }
            assert.strictEqual((await share('picture', ownPic.id)).audience, 'link');
            assert.strictEqual((await share('picture', otherPic.id)).audience, 'public');
            assert.strictEqual((await share('album', ownAlbum.id)).audience, 'private');
            assert.strictEqual((await share('album', otherAlbum.id)).audience, 'public');
            assert.strictEqual((await share('video', ownVideo.id)).audience, 'private');
            assert.strictEqual((await share('video', otherVideo.id)).audience, 'public');
            assert.strictEqual((await t.ctx.videoUploads.byId(ownVideo.id)).visibility, 'private');
            assert.strictEqual(t.media.vods.get(Number(ownVideo.media_vod_id)).visibility, 'private');
        });

        await check('Specific people can open a ready Video watch route but a stranger cannot', async () => {
            const row = await video(owner, 'people');
            await t.ctx.sharing.addMembers({ subject: owner.subject }, 'video', row.id, [{ subject: { type: 'user', id: reader.subject }, role: 'viewer' }]);
            await t.ctx.s.db.exec("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [row.id]);
            const path = `/u/${row.id}`;
            const named = await hostGet('openvibe.video', path, reader);
            const stranger = await hostGet('openvibe.video', path, other);
            assert([200, 301].includes(named.status), named.text.slice(0, 300));
            assert.strictEqual(stranger.status, 404);
            if (named.status === 301) {
                const watch = await hostGet('openvibe.video', named.headers.location, reader);
                assert.strictEqual(watch.status, 200, watch.text.slice(0, 300));
                assert(watch.text.includes(`Video ${sequence}`));
                assert(watch.text.includes(`data-kind="video" data-id="${row.id}"`), 'the watch page opens the uniform Share sheet');
                assert.strictEqual((await hostGet('openvibe.video', named.headers.location, other)).status, 404);
            }
        });

        await check('a staff save on a Specific people video preserves the audience (06:06)', async () => {
            const staff = t.network.addUser('staff', { role: 'global_mod' });
            const row = ownVideo;
            await t.ctx.sharing.setAudience({ subject: owner.subject }, 'video', row.id, 'people');
            await t.ctx.sharing.addMembers({ subject: owner.subject }, 'video', row.id, [{ subject: { type: 'user', id: reader.subject }, role: 'viewer' }]);
            await t.ctx.s.db.exec("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [row.id]);
            const path = `/u/${row.id}`;
            let page = await hostGet('openvibe.video', path, staff);
            if (page.status === 301) page = await hostGet('openvibe.video', page.headers.location, staff);
            assert.strictEqual(page.status, 200, page.text.slice(0, 300));
            assert.ok(/<option value="people" selected/.test(page.text), 'the staff editor selects Specific people, not Private');
            assert.ok(!/name="visibility" value="private" checked/.test(page.text), 'no Private radio is picked for a staff save');
            const token = /name="aud_rev" value="([^"]+)"/.exec(page.text)?.[1];
            assert.ok(token && token.startsWith('people:'), `the staff form carries the people audience token (got ${token})`);
            const post = await new Promise((resolve, reject) => {
                const url = new URL(t.base + `${path}/manage`);
                const body = Buffer.from(new URLSearchParams({ title: 'Staff renamed it', audience: 'people', aud_rev: token }).toString());
                const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
                    headers: { Host: 'openvibe.video', Cookie: t.signIn(staff), 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': body.length, 'Sec-Fetch-Site': 'same-origin' } }, (res) => {
                    const parts = []; res.on('data', (c) => parts.push(c));
                    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
                });
                req.on('error', reject); req.write(body); req.end();
            });
            assert.strictEqual(post.status, 303, post.text.slice(0, 300));
            assert.strictEqual((await share('video', row.id)).audience, 'people', 'the staff save preserves Specific people instead of revoking invitees to Private');
            assert.strictEqual((await t.ctx.videoUploads.byId(row.id)).title, 'Staff renamed it', 'the staff title save landed');
            const named = await hostGet('openvibe.video', path, reader);
            assert([200, 301].includes(named.status), 'an invited reader still opens the video after the staff save');
        });

        await check('a stale manage form saves metadata only and cannot undo a concurrent privacy change (02:47)', async () => {
            const row = await video(owner, 'public');
            await t.ctx.s.db.exec("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [row.id]);
            const path = `/u/${row.id}`;
            let page = await hostGet('openvibe.video', path, owner);
            if (page.status === 301) page = await hostGet('openvibe.video', page.headers.location, owner);
            assert.strictEqual(page.status, 200, page.text.slice(0, 300));
            const token = /name="aud_rev" value="([^"]+)"/.exec(page.text)?.[1];
            assert.ok(token, 'the manage form carries its audience revision');
            // The owner narrows it in another tab; the first tab's form is now stale.
            await t.ctx.sharing.setAudience({ subject: owner.subject }, 'video', row.id, 'private');
            assert.strictEqual((await share('video', row.id)).audience, 'private');
            const post = await new Promise((resolve, reject) => {
                const url = new URL(t.base + `${path}/manage`);
                const body = Buffer.from(new URLSearchParams({ title: 'Renamed Via Post', visibility: 'public', aud_rev: token }).toString());
                const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
                    headers: { Host: 'openvibe.video', Cookie: t.signIn(owner), 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': body.length, 'Sec-Fetch-Site': 'same-origin' } }, (res) => {
                    const parts = []; res.on('data', (c) => parts.push(c));
                    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
                });
                req.on('error', reject); req.write(body); req.end();
            });
            assert.strictEqual(post.status, 303, post.text.slice(0, 300));
            assert.ok(String(post.headers.location).includes('aud=stale'), 'the stale audience save says so');
            assert.strictEqual((await share('video', row.id)).audience, 'private', 'the stale Public choice did not undo the Private flip');
            const after = await t.ctx.videoUploads.byId(row.id);
            assert.strictEqual(after.visibility, 'private', 'the visibility column follows the surviving audience');
            assert.strictEqual(after.title, 'Renamed Via Post', 'the metadata still saved');
            assert.strictEqual(t.media.vods.get(Number(after.media_vod_id)).visibility, 'private', 'Media was never told to widen it back');
        });

        await check('audience writes need the revision, run as the actor, and lose revision races cleanly (02:58)', async () => {
            const managePost = (path, user, form) => new Promise((resolve, reject) => {
                const url = new URL(t.base + path);
                const body = Buffer.from(new URLSearchParams(form).toString());
                const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
                    headers: { Host: 'openvibe.video', Cookie: t.signIn(user), 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': body.length, 'Sec-Fetch-Site': 'same-origin' } }, (res) => {
                    const parts = []; res.on('data', (c) => parts.push(c));
                    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
                });
                req.on('error', reject); req.write(body); req.end();
            });
            const formToken = async (row) => {
                let page = await hostGet('openvibe.video', `/u/${row.id}`, owner);
                if (page.status === 301) page = await hostGet('openvibe.video', page.headers.location, owner);
                assert.strictEqual(page.status, 200, page.text.slice(0, 300));
                return /name="aud_rev" value="([^"]+)"/.exec(page.text)?.[1];
            };
            const readyVideo = async () => { const row = await video(owner, 'public'); await t.ctx.s.db.exec("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [row.id]); return row; };

            // Fresh token: the authoritative write lands with every hook.
            const fresh = await readyVideo();
            // An unchanged valid selection submits normally but must not perform an audience write.
            const sameToken = await formToken(fresh);
            const realSharingUpdate = t.ctx.sharing.update;
            let writes = 0;
            t.ctx.sharing.update = async (...a) => { writes++; return realSharingUpdate(...a); };
            try {
                const result = await managePost(`/u/${fresh.id}/manage`, owner, { title: 'Same audience', visibility: 'public', aud_rev: sameToken });
                assert.strictEqual(result.status, 303, result.text.slice(0, 300));
                assert.ok(!String(result.headers.location).includes('aud=stale'));
                assert.strictEqual(writes, 0, 'an unchanged selection never invokes the sharing update');
                assert.strictEqual(await formToken(fresh), sameToken, 'an unchanged selection keeps the revision');
                assert.strictEqual((await t.ctx.videoUploads.byId(fresh.id)).title, 'Same audience');
            } finally { t.ctx.sharing.update = realSharingUpdate; }

            const okPost = await managePost(`/u/${fresh.id}/manage`, owner, { title: 'Fresh Title', audience: 'private', aud_rev: await formToken(fresh) });
            assert.strictEqual(okPost.status, 303, okPost.text.slice(0, 300));
            assert.ok(!String(okPost.headers.location).includes('aud=stale'), 'a current revision saves cleanly');
            assert.strictEqual((await share('video', fresh.id)).audience, 'private', 'the audience moved through Sharing');
            assert.strictEqual((await t.ctx.videoUploads.byId(fresh.id)).visibility, 'private', 'the visibility hook followed');
            assert.strictEqual(t.media.vods.get(Number(fresh.media_vod_id)).visibility, 'private', 'the Media hook followed');

            // Missing revision: metadata only, audience untouched.
            const noRev = await readyVideo();
            await t.ctx.sharing.setAudience({ subject: owner.subject }, 'video', noRev.id, 'private');
            const noRevPost = await managePost(`/u/${noRev.id}/manage`, owner, { title: 'No Token Title', visibility: 'public' });
            assert.ok(String(noRevPost.headers.location).includes('aud=stale'), 'a missing revision is a stale audience save');
            assert.strictEqual((await share('video', noRev.id)).audience, 'private', 'no revision, no audience change');
            assert.strictEqual((await t.ctx.videoUploads.byId(noRev.id)).title, 'No Token Title', 'metadata still saved');

            // Race during the write: the revision moves between the handler check and
            // the Sharing update; the write loses and the metadata-first split holds.
            const raced = await readyVideo();
            const raceToken = await formToken(raced);
            writes = 0;
            t.ctx.sharing.update = async (...a) => {
                writes++;
                await t.ctx.sharing.setAudience({ subject: owner.subject }, 'video', raced.id, 'private');
                return realSharingUpdate(...a);
            };
            try {
                const racePost = await managePost(`/u/${raced.id}/manage`, owner, { title: 'Race Title', visibility: 'unlisted', aud_rev: raceToken });
                assert.strictEqual(racePost.status, 303, racePost.text.slice(0, 300));
                assert.strictEqual(writes, 1, 'a real change reaches the atomic audience write');
                assert.ok(String(racePost.headers.location).includes('aud=stale'), 'a lost revision race reports stale');
            } finally { t.ctx.sharing.update = realSharingUpdate; }
            assert.strictEqual((await share('video', raced.id)).audience, 'private', 'the racing flip stands; the stale write did not land');
            assert.strictEqual((await t.ctx.videoUploads.byId(raced.id)).title, 'Race Title', 'metadata saved before the audience lost');
        });

        await check('an unregistered legacy upload takes the same staff policy and atomic write (03:27)', async () => {
            const legacyRow = await video(owner, 'private');
            await t.ctx.s.db.exec("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [legacyRow.id]);
            await t.ctx.s.db.exec("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(legacyRow.id)]);
            assert.ok(!(await share('video', legacyRow.id)), 'the legacy row has no share row');
            let staffErr = null;
            try { await t.ctx.videoUploads.update(legacyRow, { visibility: 'public', actor: { subject: other.subject, staff: true } }); }
            catch (e) { staffErr = e; }
            assert.ok(staffErr, `a staff widening of an unregistered legacy upload is refused by the same verified policy (got ${staffErr && (staffErr.code || staffErr.message)})`);
            assert.strictEqual((await share('video', legacyRow.id)).audience, 'private', 'still private after the refused widening');
            assert.strictEqual((await t.ctx.videoUploads.byId(legacyRow.id)).visibility, 'private', 'the column did not move either');
            // The staff attempt reaches the same atomic write and Sharing itself refuses
            // the widening, without moving the audience. The owner's edit then lands
            // through the registered path the attempt left behind.
            const updated = await t.ctx.videoUploads.update(await t.ctx.videoUploads.byId(legacyRow.id), { visibility: 'public', actor: { subject: owner.subject } });
            assert.strictEqual((await share('video', legacyRow.id)).audience, 'public', 'the fresh edit writes through Sharing');
            assert.strictEqual(updated.visibility, 'public', 'the visibility hook followed');
            assert.strictEqual(t.media.vods.get(Number(updated.media_vod_id)).visibility, 'public', 'the Media hook followed');
        });

        await check('a legacy upload\'s first audience change saves in one go, by chip and by Edit, with no refresh and retry', async () => {
            const managePost = (path, user, form) => new Promise((resolve, reject) => {
                const url = new URL(t.base + path);
                const body = Buffer.from(new URLSearchParams(form).toString());
                const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
                    headers: { Host: 'openvibe.video', Cookie: t.signIn(user), 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': body.length, 'Sec-Fetch-Site': 'same-origin' } }, (res) => {
                    const parts = []; res.on('data', (c) => parts.push(c));
                    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
                });
                req.on('error', reject); req.write(body); req.end();
            });
            const legacyVideo = async (user) => {
                const row = await t.ctx.videoUploads.start({ requester: requester(user), username: user.username }, {
                    title: `Legacy ${++sequence}`, size: 12, contentType: 'video/mp4', name: 'clip.mp4', audience: 'private',
                });
                await t.ctx.s.db.exec("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [row.id]);
                await t.ctx.s.db.exec("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(row.id)]);
                assert.ok(!(await share('video', row.id)), 'the legacy row has no share row');
                let page = await hostGet('openvibe.video', `/u/${row.id}`, user);
                if (page.status === 301) page = await hostGet('openvibe.video', page.headers.location, user);
                assert.strictEqual(page.status, 200, `legacy page ${page.status}: ${page.text.slice(0, 300)}`);
                const token = /name="aud_rev" value="([^"]+)"/.exec(page.text)?.[1];
                assert.ok(token && token.startsWith('legacy:'), `the legacy form carries its legacy token (got ${token})`);
                return { row, token };
            };
            // The owner-bar chip posts only the audience and the token. (Other, not owner:
            // the owner is near the 10-a-day upload limit the later checks still need.)
            const chip = await legacyVideo(other);
            const chipPost = await managePost(`/u/${chip.row.id}/manage`, other, { audience: 'link', aud_rev: chip.token });
            assert.strictEqual(chipPost.status, 303, `chip post ${chipPost.status}: ${chipPost.text.slice(0, 300)}`);
            assert.ok(String(chipPost.headers.location).includes('saved=1'), 'the chip save says it saved');
            assert.ok(!String(chipPost.headers.location).includes('aud=stale'), 'the chip save is not stale');
            assert.strictEqual((await share('video', chip.row.id)).audience, 'link', 'the first chip change landed');
            assert.strictEqual((await t.ctx.videoUploads.byId(chip.row.id)).visibility, 'unlisted', 'the visibility column followed');
            assert.strictEqual(t.media.vods.get(Number(chip.row.media_vod_id)).visibility, 'unlisted', 'Media followed');
            // Edit posts the title with the visibility and the same token.
            const edit = await legacyVideo(other);
            const editPost = await managePost(`/u/${edit.row.id}/manage`, other, { title: 'Legacy edited', visibility: 'public', aud_rev: edit.token });
            assert.strictEqual(editPost.status, 303, `edit post ${editPost.status}: ${editPost.text.slice(0, 300)}`);
            assert.ok(String(editPost.headers.location).includes('saved=1'), 'the Edit save says it saved');
            assert.ok(!String(editPost.headers.location).includes('aud=stale'), 'the Edit save is not stale');
            assert.strictEqual((await share('video', edit.row.id)).audience, 'public', 'the first Edit change landed');
            const edited = await t.ctx.videoUploads.byId(edit.row.id);
            assert.strictEqual(edited.visibility, 'public', 'the visibility column followed');
            assert.strictEqual(edited.title, 'Legacy edited', 'the title saved with it');
            assert.strictEqual(t.media.vods.get(Number(edit.row.media_vod_id)).visibility, 'public', 'Media followed');
        });

        await check('a registration race refuses the stale form instead of adopting the racer revision (03:37)', async () => {
            const raced = await video(owner, 'private');
            await t.ctx.s.db.exec("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [raced.id]);
            await t.ctx.s.db.exec("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(raced.id)]);
            // The race lands INSIDE the legacy branch: another writer registers the upload
            // at PUBLIC between the branch's share check and its own register call.
            const realRegister = t.ctx.sharing.register;
            t.ctx.sharing.register = async () => {
                await realRegister(requester(owner), 'video', raced.id, 'public');
                throw Object.assign(new Error('Sharing already registered'), { status: 409, code: 'share.exists' });
            };
            let raceErr = null;
            try { await t.ctx.videoUploads.update(raced, { visibility: 'unlisted', actor: { subject: owner.subject } }); }
            catch (e) { raceErr = e; }
            finally { t.ctx.sharing.register = realRegister; }
            assert.ok(raceErr && raceErr.status === 412, `the stale form is refused for a refresh (got ${raceErr && raceErr.code})`);
            assert.strictEqual((await share('video', raced.id)).audience, 'public', 'the racer audience stands; the stale write did not land');
            // Same-audience race (03:48): the competing registration matches what the form
            // saw, but it is still THEIRS -- a failed registration rejects regardless.
            const raced2 = await video(owner, 'private');
            await t.ctx.s.db.exec("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [raced2.id]);
            await t.ctx.s.db.exec("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(raced2.id)]);
            t.ctx.sharing.register = async () => {
                await realRegister(requester(owner), 'video', raced2.id, 'private');
                throw Object.assign(new Error('Sharing already registered'), { status: 409, code: 'share.exists' });
            };
            let raceErr2 = null;
            try { await t.ctx.videoUploads.update(raced2, { visibility: 'unlisted', actor: { subject: owner.subject } }); }
            catch (e) { raceErr2 = e; }
            finally { t.ctx.sharing.register = realRegister; }
            assert.ok(raceErr2 && raceErr2.status === 412, `a same-audience raced registration still refuses the stale form (got ${raceErr2 && raceErr2.code})`);
            assert.strictEqual((await share('video', raced2.id)).audience, 'private', 'the stale transition did not land on the winner revision');
            // Idempotent-register race: the SDK register SUCCEEDS by returning the
            // winner row (no throw) -- revision proof rejects it anyway.
            const raced3 = raced2;
            await t.ctx.s.db.exec("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [raced3.id]);
            await t.ctx.s.db.exec("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(raced3.id)]);
            t.ctx.sharing.register = async () => {
                await realRegister(requester(owner), 'video', raced3.id, 'private');
                await t.ctx.sharing.update(requester(owner), 'video', raced3.id, { audience: 'private' }, { ifMatch: '"1"' });
            };
            let raceErr3 = null;
            try { await t.ctx.videoUploads.update(raced3, { visibility: 'unlisted', actor: { subject: owner.subject } }); }
            catch (e) { raceErr3 = e; }
            finally { t.ctx.sharing.register = realRegister; }
            assert.ok(raceErr3 && raceErr3.status === 412, `an idempotent raced registration still refuses the stale form (got ${raceErr3 && raceErr3.code})`);
            assert.strictEqual((await share('video', raced3.id)).audience, 'private', 'the stale transition did not land on the winner revision');
            // Revision-1 race: the winner registers at the SAME audience without
            // advancing the revision, and our register succeeds idempotently. That row
            // is indistinguishable from our own registration and has had no write since,
            // so the first change lands in this same save (bound to revision 1); only a
            // winner who advanced the revision (above) is refused as stale.
            const raced4 = raced3;
            await t.ctx.s.db.exec("UPDATE video_uploads SET status = 'ready' WHERE id = $1", [raced4.id]);
            await t.ctx.s.db.exec("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(raced4.id)]);
            t.ctx.sharing.register = async () => {
                await realRegister(requester(owner), 'video', raced4.id, 'private');
            };
            let raceErr4 = null;
            try { await t.ctx.videoUploads.update(raced4, { visibility: 'public', actor: { subject: owner.subject } }); }
            catch (e) { raceErr4 = e; }
            finally { t.ctx.sharing.register = realRegister; }
            assert.ok(!raceErr4, `a revision-1 registration lands the first change in the same save (got ${raceErr4 && raceErr4.code})`);
            assert.strictEqual((await share('video', raced4.id)).audience, 'public', 'the first change landed on the revision-1 row');
            assert.strictEqual(Number((await share('video', raced4.id)).revision), 2, 'the landed change advanced the row past revision 1');
        });

        await check('owner pages include the saved choices and apply controls', async () => {
            const pics = await hostGet('openvibe.pics', '/mine', owner);
            assert.strictEqual(pics.status, 200, pics.text.slice(0, 200));
            assert(pics.text.includes('Apply to all my existing pictures'));
            const albums = await hostGet('openvibe.pics', '/albums', owner);
            assert.strictEqual(albums.status, 200, albums.text.slice(0, 200));
            assert(albums.text.includes('Apply to all my existing albums'));
            const videos = await hostGet('openvibe.video', '/me/videos', owner);
            assert.strictEqual(videos.status, 200, videos.text.slice(0, 200));
            assert(videos.text.includes('Apply to all my existing videos'));
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
