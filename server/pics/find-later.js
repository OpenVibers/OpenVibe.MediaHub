'use strict';
/**
 * "Find it later" on OpenVibe.Pics (plan 3.3c, 12-11): the owner of a picture turns it on, and OpenVibe.Vision's private
 * Find can then find it by words or by another picture. Off by default, the owner's choice per picture: a 224-pixel JPEG
 * of it goes to Vision's index (POST /api/v1/index) with the person's own Network token, so it lands in their index and
 * nobody else's, with the picture's page as the result; Vision keeps the embedding, never the picture. Turning it off
 * (or deleting the picture) takes it out again (DELETE /api/v1/index/:item_id). Who can open the picture never changes.
 *
 *   createFindLater({ s, media, config, fetchImpl }) → { enabled, on(row, viewer), off(row, viewer), itemOf(row) }
 *     on/off → { ok: true, row } | { ok: false, status, code, detail }
 *
 * Off without OV_VISION_INTERNAL_URL, or with MEDIAHUB_PICS_FIND_LATER=off.
 */
const sharp = require('sharp');

function createFindLater({ s, media, config, fetchImpl = globalThis.fetch, log = console }) {
    const url = String((config.vision && config.vision.internalUrl) || '').replace(/\/+$/, '');
    const enabled = Boolean(url) && config.pics.findLater !== false;
    const itemOf = (row) => `pics:${row.id}`;
    const no = (status, code, detail) => ({ ok: false, status, code, detail });
    const call = (method, path, token, body) => fetchImpl(url + path, {
        method,
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
    });

    async function on(row, viewer) {
        if (!enabled) return no(503, 'pics.find_off', 'Find is not available here.');
        if (!viewer || !viewer.token) return no(401, 'pics.sign_in', 'Sign in again to turn on Find it later.');
        if (row.state !== 'active') return no(409, 'pics.not_active', 'A hidden picture cannot be found later.');
        const got = await media.bytes(row.thumb_object_id || row.object_id);
        if (!got.ok) return no(502, 'pics.media_unavailable', 'The picture could not be read just now. Try again in a minute.');
        let jpeg;
        try {
            jpeg = await sharp(Buffer.from(await got.res.arrayBuffer()), { animated: false }).rotate()
                .resize({ width: 224, height: 224, fit: 'outside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer();
        } catch { return no(422, 'pics.unreadable', 'This picture could not be read for Find.'); }
        try {
            const res = await call('POST', '/api/v1/index', viewer.token, {
                item_id: itemOf(row), image: `data:image/jpeg;base64,${jpeg.toString('base64')}`, result_url: `${config.pics.url}/i/${row.slug}`,
            });
            if (res.status !== 201) {
                log.warn(`[pics] find-later: Vision answered ${res.status} for ${row.id}`);
                return no(502, 'pics.find_failed', 'Find could not take the picture just now. Try again in a minute.');
            }
        } catch (err) {
            log.warn(`[pics] find-later: Vision did not answer for ${row.id}: ${err && err.message}`);
            return no(502, 'pics.find_failed', 'Find could not take the picture just now. Try again in a minute.');
        }
        const at = new Date(s.now()).toISOString();
        await s.db.exec('UPDATE pics_images SET find_later_at = $1 WHERE id = $2', [at, row.id]);
        return { ok: true, row: { ...row, find_later_at: at } };
    }

    async function off(row, viewer) {
        if (!viewer || !viewer.token) return no(401, 'pics.sign_in', 'Sign in again to turn off Find it later.');
        if (enabled) {
            try {
                const res = await call('DELETE', `/api/v1/index/${encodeURIComponent(itemOf(row))}`, viewer.token);
                if (!res.ok) return no(502, 'pics.find_failed', 'Find could not forget the picture just now. Try again in a minute.');
            } catch { return no(502, 'pics.find_failed', 'Find could not forget the picture just now. Try again in a minute.'); }
        }
        await s.db.exec('UPDATE pics_images SET find_later_at = NULL WHERE id = $1', [row.id]);
        return { ok: true, row: { ...row, find_later_at: null } };
    }

    return { enabled, on, off, itemOf };
}

module.exports = { createFindLater };
