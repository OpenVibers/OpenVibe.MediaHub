'use strict';
/**
 * A stand-in for OpenVibe.Media: a small local HTTP server that implements exactly the object-API v2 endpoints
 * MediaHub calls, with Media's own behaviour where it matters to this service:
 *
 *   POST   /api/v2/:app/objects                          init (single-part or a multipart session)
 *   PUT    /api/v2/:app/objects/:id/content              the bytes, exactly size_bytes of them
 *   POST   /api/v2/:app/objects/:id/complete             hash, size and lifecycle → ready
 *   POST   /api/v2/:app/objects/:id/multipart            (re)start a session
 *   GET    /api/v2/:app/objects/:id/multipart/:uid       parts received and what is missing (resume)
 *   PUT    /api/v2/:app/objects/:id/multipart/:uid/parts/:n   one part, exactly part_size bytes (the last less)
 *   POST   /api/v2/:app/objects/:id/multipart/:uid/complete   assemble into the object
 *   DELETE /api/v2/:app/objects/:id/multipart/:uid       abort
 *   GET    /api/v2/:app/objects/:id                      metadata
 *   POST   /api/v2/:app/objects/:id/rotate               a quarter turn by the owner (x-ov-subject)
 *   GET    /api/v2/:app/objects/:id/download             a short-lived signed URL (host-independent signature)
 *   DELETE /api/v2/:app/objects/:id                      soft delete
 *   GET    /o/:id?exp&sig                                the bytes, with the signature checked
 *
 * The Network service token is required on everything under /api/v2 (x-ov-subject names the owner at init), so a
 * test can prove MediaHub never asks Media for anything with the wrong credential. `.requests`
 * records every call ({ method, path, query, authorization, subject, bytes }) for the assertions that need it.
 *
 * Behaviour knobs: `setDown(true)` makes every call answer 503; `setTokenRejects(true)` answers 401 as a bad token
 * would; `objects`/`bytesOf(id)` are what the store holds; `deleted` lists the ids Media was asked to delete.
 */
const http = require('http');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');

const SERVICE_TOKEN = 'svc-media';
const SIGN_SECRET = 'stand-in-media-signing-secret';

const sign = (objectId, exp) => crypto.createHmac('sha256', SIGN_SECRET).update(`get\n${objectId}\n${exp}`).digest('base64url');

async function startMedia({ maxSingle = 256 * 1024 * 1024 } = {}) {
    const objects = new Map();     // id → { id, size_bytes, mime_type, content_hash, lifecycle_status, visibility, owner_subject, filename, bytes }
    const sessions = new Map();    // id → { id, object_id, part_size, total_size, parts_expected, status, parts: Map }
    const requests = [];
    const deleted = [];
    const vods = new Map();        // OpenVibe.Video uploads: id → { id, title, visibility, user_id, bytes, types, status }
    const clipCaptions = new Map(); // "clipId|lang" → WebVTT text (seeded by tests)
    const clipCaptionRevs = new Map(); // "clipId|lang" → the clip stamp the track was generated against (x-ov-caption-rev)
    const captions = new Map();    // "v6026|es" → WebVTT text (seeded by tests)
    const vodCaptions = new Map(); // "vodId|lang" → WebVTT text (seeded by tests)
    const deletedVods = [];
    const vodState = { duration: 42.5, completeFails: false };
    let vodSeq = 0;
    // The id a row answers to at openvibe.video/watch?v=: 11 URL-safe base64 characters, minted once per VOD.
    const watchIdOf = (id) => crypto.createHash('sha256').update(`watch:${id}`).digest('base64url').slice(0, 11);
    const state = { down: false, tokenRejects: false, downloadBusy: 0, downloadCalls: 0 };
    let seq = 0;

    const json = (res, status, body) => {
        const text = JSON.stringify(body);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
        res.end(text);
    };
    const problem = (res, status, code, detail) => json(res, status, { type: `https://openvibe.media/problems/${code}`, title: 'Error', status, code, detail });

    const readRaw = (req) => new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });

    const publicObject = (o) => ({
        id: o.id, app_id: o.app_id, kind: 'file', visibility: o.visibility, lifecycle_status: o.lifecycle_status,
        mime_type: o.mime_type, size_bytes: o.size_bytes, content_hash: o.content_hash,
        owner: { subject: o.owner_subject }, metadata: { filename: o.filename },
        created_at: o.created_at, updated_at: o.created_at, deleted_at: o.deleted_at || null,
    });

    const sessionPublic = (sess, { parts = true } = {}) => {
        const out = {
            upload_id: sess.id, object_id: sess.object_id, status: sess.status,
            part_size: sess.part_size, total_size: sess.total_size, parts_expected: sess.parts_expected,
            expires_at: new Date(Date.now() + 3600_000).toISOString(), created_at: sess.created_at,
        };
        if (parts) {
            const have = [...sess.parts.keys()].sort((a, b) => a - b);
            out.parts = have.map((n) => ({ part_number: n, size_bytes: sess.parts.get(n).length, sha256: sha256(sess.parts.get(n)) }));
            out.received_bytes = have.reduce((a, n) => a + sess.parts.get(n).length, 0);
            out.missing = [];
            for (let n = 1; n <= sess.parts_expected; n++) if (!sess.parts.has(n)) out.missing.push(n);
        }
        return out;
    };

    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const partSize = (sess, n) => (n < sess.parts_expected ? sess.part_size : sess.total_size - sess.part_size * (sess.parts_expected - 1));

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://x');
        const raw = req.method === 'PUT' || req.method === 'POST' ? await readRaw(req) : Buffer.alloc(0);
        const path = url.pathname;
        const entry = { method: req.method, path, query: url.search, authorization: req.headers.authorization || null, subject: req.headers['x-ov-subject'] || null, bytes: raw.length, idempotencyKey: req.headers['idempotency-key'] || null, ifMatch: req.headers['if-match'] || null };
        requests.push(entry);
        if (state.down) return problem(res, 503, 'media.down', 'Media is restarting');
        if (path === '/api/v1/views/counts' && req.method === 'GET' && state.viewCounts) {
            const real = url.searchParams.get('real') === '1';
            if (real && entry.authorization !== `Bearer ${SERVICE_TOKEN}`) return problem(res, 401, 'auth.required', 'Authentication required');
            const refs = JSON.parse(url.searchParams.get('refs') || '[]');
            return json(res, 200, { counts: await state.viewCounts(refs, real) });
        }
        // ── Stored caption tracks (/v/:id/captions.vtt, /c/:id/captions.vtt?lang=, the M37 upstream) ──
        const capMatch = /^\/(v|c)\/(\d+)\/captions\.vtt$/.exec(path);
        if (capMatch && req.method === 'GET') {
            const lang = url.searchParams.get('lang') || '';
            const hit = captions.get(`${capMatch[1]}${capMatch[2]}|${lang}`);
            if (hit) {
                // Restricted tracks ride only with a viewer token (never the bare service read, never anonymous).
                const auth = String(req.headers.authorization || '');
                const isViewer = auth.startsWith('Bearer ') && auth !== `Bearer ${SERVICE_TOKEN}`;
                if (hit.visibility !== 'public' && !isViewer) return problem(res, 404, 'media.not_found', 'No captions in that language');
                res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
                return res.end(hit.text);
            }
            // The #692 reader's upstream: seeded clip tracks with a generation-stamp header.
            if (capMatch[1] === 'c') {
                const text = clipCaptions.get(`${capMatch[2]}|${lang}`);
                if (text) {
                    // No default stamp: a track carries x-ov-caption-rev only when a test seeds
                    // the clip stamp it was generated against (Media sends none for unstamped).
                    const rev = clipCaptionRevs.get(`${capMatch[2]}|${lang}`);
                    res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', ...(rev ? { 'x-ov-caption-rev': rev } : {}) });
                    return res.end(text);
                }
            }
            // The M35 proxy's VOD tracks (seedVodCaptions) share this one handler.
            const text = capMatch[1] === 'v' ? vodCaptions.get(`${capMatch[2]}|${lang}`) : null;
            if (!text) return problem(res, 404, 'media.not_found', 'No captions in that language');
            res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
            return res.end(text);
        }
        if (!path.startsWith('/api/v2/') && !path.startsWith('/o/') && !path.startsWith('/api/v1/') && !path.startsWith('/v/')) return problem(res, 404, 'route.not_found', 'no such route');

        // ── A VOD's bytes at its signed address (/v/vod-<id>.mp4?exp=&sig=stand-in, what …/signed-url hands out), with
        // Range reads, so ffmpeg can read an upload the way it reads one from Media (the AI cut, server/video/cut.js).
        if (path.startsWith('/v/')) {
            const v = vods.get(Number((/^\/v\/vod-(\d+)\.mp4$/.exec(path) || [])[1]));
            if (!v || v.deleted || url.searchParams.get('sig') !== 'stand-in') return problem(res, 404, 'vod.not_found', 'VOD not found');
            const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
            if (range && range[1]) {
                const start = Number(range[1]);
                const end = range[2] ? Math.min(Number(range[2]), v.bytes.length - 1) : v.bytes.length - 1;
                if (start >= v.bytes.length) { res.writeHead(416, { 'Content-Range': `bytes */${v.bytes.length}` }); return res.end(); }
                res.writeHead(206, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${v.bytes.length}`, 'Content-Length': String(end - start + 1) });
                return res.end(v.bytes.subarray(start, end + 1));
            }
            res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': String(v.bytes.length) });
            return res.end(req.method === 'HEAD' ? undefined : v.bytes);
        }

        // ── The v1 VOD API OpenVibe.Video uploads use (/api/v1/:app/vods): create, chunks (multipart, appended in
        // order), complete (a probe stand-in: duration from vodState.duration, a thumbnail and the HLS URL), get, put,
        // delete. Needs the service token like the v2 API.
        if (path.startsWith('/api/v1/')) {
            if (state.tokenRejects || req.headers.authorization !== `Bearer ${SERVICE_TOKEN}`) return problem(res, 401, 'auth.required', 'Authentication required');
            const parts = path.split('/').filter(Boolean);   // api v1 :app vods [:id] [chunks|complete]
            if (parts[3] === 'watch') {
                // GET /api/v1/:app/watch/:watch_id → which item it is (a VOD here), or 404. One id space, as Media has.
                const wanted = String(parts[4] || '');
                const vod = [...vods.values()].find((v) => !v.deleted && v.watch_id === wanted);
                return vod ? json(res, 200, { kind: 'vod', id: vod.id }) : problem(res, 404, 'media.watch.not_found', 'No such watch id');
            }
            if (parts[3] === 'thumbnails') {
                // POST /api/v1/:app/thumbnails/vod/:id: the custom cover route (multipart 'thumbnail').
                const v = vods.get(Number(parts[5]));
                if (!v || v.deleted) return problem(res, 404, 'vod.not_found', 'VOD not found');
                if (parts[4] !== 'vod' || req.method !== 'POST') return problem(res, 404, 'route.not_found', 'no such route');
                const boundary = /boundary=([^;]+)/.exec(String(req.headers['content-type'] || ''));
                const piece = boundary ? raw.toString('latin1').split(`--${boundary[1]}`).find((x) => /name="thumbnail"/.test(x)) : null;
                if (!piece) return problem(res, 400, 'thumbnail.invalid', 'No image data provided');
                const at = piece.indexOf('\r\n\r\n');
                v.coverBytes = Buffer.from(piece.slice(at + 4, piece.length - 2), 'latin1');
                v.thumbnail_url = `/t/vod-${v.id}-cover.jpg`;
                return json(res, 200, { url: v.thumbnail_url });
            }
            if (parts[3] !== 'vods') return problem(res, 404, 'route.not_found', 'no such route');
            const vodPublicOf = (v) => ({
                id: v.id, watch_id: v.watch_id, title: v.title, visibility: v.visibility, user_id: v.user_id, is_recording: v.status !== 'ready',
                duration_seconds: v.status === 'ready' ? vodState.duration : 0, file_size: v.bytes.length,
                file_url: v.status === 'ready' ? `https://openvibe.media/v/vod-${v.id}.mp4` : null,
                hls_url: v.status === 'ready' ? `https://openvibe.media/o/med_vod${v.id}/master.m3u8` : null,
                thumbnail_url: v.status === 'ready' ? (v.thumbnail_url ? `https://openvibe.media${v.thumbnail_url}` : `https://openvibe.media/t/vod-${v.id}.jpg`) : null,
                meta: v.meta || {},
            });
            if (parts.length === 4 && req.method === 'POST') {
                const body = JSON.parse(raw.toString('utf8') || '{}');
                const id = ++vodSeq;
                if (body.user_id != null && !/^\d+$/.test(String(body.user_id))) return problem(res, 500, 'vod.create', 'invalid input syntax for type bigint');   // as Media's column refuses it
                vods.set(id, { id, watch_id: watchIdOf(id), title: body.title, visibility: body.visibility, user_id: body.user_id, meta: body.meta, bytes: Buffer.alloc(0), types: [], status: 'recording' });
                return json(res, 201, { id });
            }
            const v = vods.get(Number(parts[4]));
            if (!v || v.deleted) return problem(res, 404, 'vod.not_found', 'VOD not found');
            if (parts[5] === 'chunks' && req.method === 'POST') {
                // The multipart body's `chunk` file part: its bytes and its Content-Type (what Media names the file by).
                const boundary = /boundary=([^;]+)/.exec(String(req.headers['content-type'] || ''));
                if (!boundary) return problem(res, 400, 'vod.chunk', 'not multipart');
                const text = raw.toString('latin1');
                const piece = text.split(`--${boundary[1]}`).find((x) => /name="chunk"/.test(x));
                if (!piece) return problem(res, 400, 'vod.chunk', 'No chunk data');
                const head = piece.slice(0, piece.indexOf('\r\n\r\n'));
                const body = Buffer.from(piece.slice(piece.indexOf('\r\n\r\n') + 4, piece.length - 2), 'latin1');
                v.types.push((/content-type:\s*([^\r\n]+)/i.exec(head) || [])[1] || null);
                v.bytes = Buffer.concat([v.bytes, body]);
                return json(res, 200, { vodId: v.id, chunkIndex: v.types.length - 1, status: 'appended' });
            }
            if (parts[5] === 'complete' && req.method === 'POST') {
                if (vodState.completeFails) return problem(res, 500, 'vod.finalize', 'Failed to finalize VOD');
                v.status = 'ready';
                return json(res, 200, { vod: vodPublicOf(v) });
            }
            if (parts[5] === 'signed-url' && req.method === 'GET') return json(res, 200, { url: `https://openvibe.media/v/vod-${v.id}.mp4?exp=9999999999&sig=stand-in`, expires_in: Number(url.searchParams.get('ttl')) || 3600 });
            if (parts.length === 5 && req.method === 'GET') return json(res, 200, vodPublicOf(v));
            if (parts.length === 5 && req.method === 'PUT') { Object.assign(v, JSON.parse(raw.toString('utf8') || '{}')); return json(res, 200, vodPublicOf(v)); }
            if (parts.length === 5 && req.method === 'DELETE') { v.deleted = true; deletedVods.push(v.id); return json(res, 200, { ok: true }); }
            return problem(res, 404, 'route.not_found', 'no such route');
        }

        // ── The public bytes of an object (/o/:id), signature-checked like Media checks it ──
        if (path.startsWith('/o/')) {
            const id = decodeURIComponent(path.slice(3));
            const obj = objects.get(id);
            const exp = Number(url.searchParams.get('exp'));
            const sig = url.searchParams.get('sig') || '';
            const signed = Number.isInteger(exp) && exp * 1000 > Date.now() && sig === sign(id, exp);
            if (!obj || obj.visibility === 'private' && !signed) return problem(res, 404, 'media.object.not_found', 'No such object');
            if (obj.lifecycle_status === 'deleted') return problem(res, 410, 'media.object.deleted', 'Gone');
            if (obj.lifecycle_status !== 'ready') return problem(res, 404, 'media.object.not_found', 'No such object');
            const name = String(obj.filename || obj.id).replace(/["\\\r\n]/g, '_');
            const headers = {
                'Content-Type': obj.mime_type || 'application/octet-stream',
                'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,   // Media encodes; MediaHub never forwards it
                'X-Content-Type-Options': 'nosniff',
                'Accept-Ranges': 'bytes',
            };
            // ?w=&fmt= on an image: Media's resized variant (here a stand-in body naming the size; private needs the signature).
            const vw = url.searchParams.get('w');
            if (vw && /^image\/(jpeg|png|webp|gif|avif)$/.test(obj.mime_type || '')) {
                const fmt = url.searchParams.get('fmt') || 'webp';
                const body = Buffer.from(`variant:${vw}:${fmt}:${obj.id}`);
                res.writeHead(200, { ...headers, 'Content-Type': `image/${fmt}`, 'Content-Length': String(body.length) });
                return res.end(body);
            }
            // A Range read, as Media serves one for a packed or large object.
            const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
            if (range && (range[1] || range[2])) {
                const start = range[1] ? Number(range[1]) : Math.max(0, obj.bytes.length - Number(range[2]));
                const end = range[1] && range[2] ? Math.min(Number(range[2]), obj.bytes.length - 1) : obj.bytes.length - 1;
                const slice = obj.bytes.subarray(start, end + 1);
                res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${obj.bytes.length}`, 'Content-Length': String(slice.length) });
                return res.end(slice);
            }
            res.writeHead(200, { ...headers, 'Content-Length': String(obj.bytes.length) });
            return res.end(obj.bytes);
        }

        // ── Everything else is the tenant API, and needs the Network service token ──
        if (state.tokenRejects || req.headers.authorization !== `Bearer ${SERVICE_TOKEN}`) return problem(res, 401, 'auth.required', 'Authentication required');

        const rest = path.replace(/^\/api\/v2\//, '').split('/').filter(Boolean).map(decodeURIComponent);
        if (rest.length < 2 || rest[1] !== 'objects') return problem(res, 404, 'route.not_found', 'no such route');
        const tail = rest.slice(2);
        const parseJson = () => { try { return raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { return null; } };

        // POST /objects — init
        if (!tail.length && req.method === 'POST') {
            const body = parseJson();
            if (!body) return problem(res, 400, 'media.object.invalid', 'body is not JSON');
            const size = Number(body.size_bytes);
            if (!Number.isInteger(size) || size < 1) return problem(res, 400, 'media.object.invalid', 'size_bytes must be a positive integer');
            // No X-OV-Subject: the tenant's own object (Media's subjectFrom answers null); a malformed one is refused.
            const subject = req.headers['x-ov-subject'] || null;
            if (subject !== null && !ids.isSubjectId('user', subject)) return problem(res, 400, 'media.object.invalid', 'X-OV-Subject must be a user subject');
            const wantParts = body.multipart === true;
            if (!wantParts && size > maxSingle) return problem(res, 413, 'media.object.too_large', 'Single-part uploads are limited; send multipart: true');
            seq += 1;
            const obj = {
                id: ids.newId('media', 1_700_000_000_000 + seq), app_id: rest[0], visibility: body.visibility || 'private',
                lifecycle_status: 'uploading', mime_type: body.mime_type || null, size_bytes: size,
                content_hash: null, owner_subject: subject, filename: body.filename || null, bytes: null, x: true, init: body,
                created_at: new Date().toISOString(),
            };
            objects.set(obj.id, obj);
            const base = `/api/v2/${rest[0]}/objects/${obj.id}`;
            if (!wantParts) {
                const exp = Math.floor(Date.now() / 1000) + 3600;
                return json(res, 201, {
                    id: obj.id, object: publicObject(obj),
                    upload: { method: 'PUT', url: `${base}/content?token=t`, token: 't', expires_at: null, max_bytes: size, content_type: obj.mime_type, complete_url: `${base}/complete`, multipart_url: `${base}/multipart` },
                });
            }
            const sess = newSession(obj, body.part_size);
            return json(res, 201, {
                id: obj.id, object: publicObject(obj),
                upload: { method: 'multipart', url: null, token: null, expires_at: null, max_bytes: size, content_type: obj.mime_type, complete_url: `${base}/complete`, multipart_url: `${base}/multipart`, multipart: sessionPublic(sess, { parts: false }) },
            });
        }

        const obj = objects.get(tail[0]) || [...objects.values()].find((o) => o.legacy_ref === tail[0]) || null;
        if (!obj) return problem(res, 404, 'media.object.not_found', 'No such object in this namespace');
        // Real tenant boundary (M37 fix): an object seeded with an app_id resolves only in its own tenant.
        if (obj.app_id && obj.app_id !== rest[0]) return problem(res, 404, 'media.object.not_found', 'No such object in this namespace');
        const sub = tail.slice(1);

        // PUT /objects/:id/content
        if (sub.length === 1 && sub[0] === 'content' && req.method === 'PUT') {
            if (obj.lifecycle_status !== 'uploading') return problem(res, 409, 'media.object.not_uploading', `Object is ${obj.lifecycle_status}`);
            if (raw.length !== Number(obj.size_bytes)) return problem(res, 400, 'media.object.size_mismatch', `Declared ${obj.size_bytes} bytes, received ${raw.length}`);
            obj.bytes = raw;
            obj.content_hash = sha256(raw);
            return json(res, 200, { id: obj.id, size_bytes: raw.length, content_hash: obj.content_hash });
        }
        // POST /objects/:id/complete
        if (sub.length === 1 && sub[0] === 'complete' && req.method === 'POST') {
            if (!obj.bytes) return problem(res, 409, 'media.object.no_content', 'PUT the content first');
            obj.lifecycle_status = 'ready';
            return json(res, 200, publicObject(obj));
        }
        // POST /objects/:id/multipart
        if (sub.length === 1 && sub[0] === 'multipart' && req.method === 'POST') {
            const body = parseJson() || {};
            const sess = newSession(obj, body.part_size, Number(body.size_bytes) || Number(obj.size_bytes));
            return json(res, 201, sessionPublic(sess, { parts: false }));
        }
        if (sub[0] === 'multipart' && sub.length >= 2) {
            const sess = sessions.get(sub[1]);
            if (!sess || sess.object_id !== obj.id) return problem(res, 404, 'media.upload.not_found', 'No such upload for this object');
            // GET …/multipart/:uid — the resume answer
            if (sub.length === 2 && req.method === 'GET') return json(res, 200, sessionPublic(sess));
            // DELETE …/multipart/:uid — abort
            if (sub.length === 2 && req.method === 'DELETE') { sess.status = 'aborted'; sess.parts.clear(); return json(res, 200, sessionPublic(sess, { parts: false })); }
            // PUT …/multipart/:uid/parts/:n
            if (sub.length === 4 && sub[2] === 'parts' && req.method === 'PUT') {
                if (sess.status !== 'active') return problem(res, 409, 'media.upload.not_active', `The upload is ${sess.status}`);
                const n = Number(sub[3]);
                if (!Number.isInteger(n) || n < 1 || n > sess.parts_expected) return problem(res, 400, 'media.upload.invalid_part', `part_number must be 1-${sess.parts_expected}`);
                const want = partSize(sess, n);
                if (raw.length !== want) return problem(res, raw.length > want ? 413 : 400, 'media.upload.part_size_mismatch', `Part ${n} must be ${want} bytes`);
                sess.parts.set(n, raw);
                return json(res, 200, { part_number: n, size_bytes: raw.length, sha256: sha256(raw) });
            }
            // POST …/multipart/:uid/complete — assemble
            if (sub.length === 3 && sub[2] === 'complete' && req.method === 'POST') {
                if (sess.status !== 'active') return problem(res, 409, 'media.upload.not_active', `The upload is ${sess.status}`);
                const missing = [];
                for (let n = 1; n <= sess.parts_expected; n++) if (!sess.parts.has(n)) missing.push(n);
                if (missing.length) return problem(res, 409, 'media.upload.incomplete', `parts missing: ${missing.join(', ')}`);
                const parts = [];
                for (let n = 1; n <= sess.parts_expected; n++) parts.push(sess.parts.get(n));
                obj.bytes = Buffer.concat(parts);
                obj.content_hash = sha256(obj.bytes);
                obj.size_bytes = obj.bytes.length;
                obj.lifecycle_status = 'ready';
                sess.status = 'completed';
                return json(res, 200, publicObject(obj));
            }
        }
        // GET /objects/:id
        if (!sub.length && req.method === 'GET') return json(res, 200, publicObject(obj));
        // GET /objects/:id/download
        if (sub.length === 1 && sub[0] === 'download' && req.method === 'GET') {
            state.downloadCalls += 1;
            if (state.downloadBusy > 0) {
                state.downloadBusy -= 1;
                const body = JSON.stringify({ type: 'https://openvibe.media/problems/rate_limited', title: 'Too Many Requests', status: 429, code: 'media.rate_limited', detail: 'slow down' });
                res.writeHead(429, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Retry-After': '7' });
                return res.end(body);
            }
            if (obj.lifecycle_status === 'deleted') return problem(res, 410, 'media.object.deleted', 'Object was deleted');
            if (obj.lifecycle_status !== 'ready') return problem(res, 409, 'media.object.not_ready', `Object is ${obj.lifecycle_status}`);
            const asked = Number(url.searchParams.get('ttl'));
            const ttl = Number.isFinite(asked) && asked > 0 ? Math.min(3600, Math.max(30, asked)) : 300;
            const exp = Math.floor(Date.now() / 1000) + ttl;
            return json(res, 200, { url: `https://media.test/o/${encodeURIComponent(obj.id)}?exp=${exp}&sig=${sign(obj.id, exp)}`, expires_at: new Date(exp * 1000).toISOString(), public: false });
        }
        // POST /objects/:id/rotate
        if (sub.length === 1 && sub[0] === 'rotate' && req.method === 'POST') {
            if (!obj.owner_subject || req.headers['x-ov-subject'] !== obj.owner_subject) return problem(res, 403, 'media.rotate.forbidden', "Only the picture's owner can turn it");
            let body = {};
            try { body = JSON.parse(raw.toString() || '{}'); } catch { body = {}; }
            const degrees = Number(body.degrees);
            if (![90, 180, 270].includes(degrees)) return problem(res, 422, 'media.rotate.invalid', 'a turn is 90, 180 or 270 degrees');
            const fromHash = String(req.headers['if-match'] || body.expected_content_hash || '').trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1').toLowerCase() || null;
            const opKey = String(req.headers['idempotency-key'] || body.operation_id || '') || null;
            if (!obj.rotateReceipts) obj.rotateReceipts = new Map();
            // Same explicit Idempotency-Key replay: Media returns the current object without turning again.
            if (opKey && obj.rotateReceipts.has(opKey)) {
                const receipt = obj.rotateReceipts.get(opKey);
                if (receipt.degrees !== degrees) return problem(res, 409, 'media.rotate.idempotency_conflict', 'This operation id was already used for a different turn');
                return json(res, 200, { ...publicObject(obj), rotation: Number(obj.rotation) || 0, content_hash: obj.content_hash });
            }
            // Without a prior receipt, an If-Match naming older bytes is a stale click, not a second turn.
            if (fromHash && obj.content_hash && fromHash !== obj.content_hash) return problem(res, 412, 'media.rotate.stale', 'The picture changed since this turn was asked for; load it again and turn it from there');
            obj.rotation = ((Number(obj.rotation) || 0) + degrees) % 360;
            obj.content_hash = sha256(Buffer.concat([obj.bytes || Buffer.alloc(0), Buffer.from(String(obj.rotation))]));
            obj.turnCount = (Number(obj.turnCount) || 0) + 1;
            if (opKey) obj.rotateReceipts.set(opKey, { degrees, rotation: obj.rotation });
            return json(res, 200, { ...publicObject(obj), rotation: obj.rotation, content_hash: obj.content_hash });
        }
        // DELETE /objects/:id
        if (!sub.length && req.method === 'DELETE') {
            obj.lifecycle_status = 'deleted';
            obj.deleted_at = new Date().toISOString();
            deleted.push(obj.id);
            return json(res, 200, publicObject(obj));
        }
        return problem(res, 404, 'route.not_found', 'no such route');
    });

    function newSession(obj, requestedPartSize, total = Number(obj.size_bytes)) {
        const size = Number(requestedPartSize) || 8 * 1024 * 1024;
        seq += 1;
        const sess = {
            id: `up_${seq}${crypto.randomBytes(6).toString('hex')}`, object_id: obj.id, part_size: size,
            total_size: total, parts_expected: Math.max(1, Math.ceil(total / size)), status: 'active',
            parts: new Map(), created_at: new Date().toISOString(),
        };
        // An active session for the object is replaced, exactly as Media replaces it.
        for (const other of sessions.values()) if (other.object_id === obj.id && other.status === 'active') other.status = 'replaced';
        sessions.set(sess.id, sess);
        return sess;
    }

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    return {
        url, objects, sessions, requests, deleted, state, vods, deletedVods, vodState,
        bytesOf: (id) => (objects.get(id) && objects.get(id).bytes) || null,
        objectOf: (id) => objects.get(id) || null,
        seedClipCaptions: (id, lang, text) => clipCaptions.set(`${id}|${lang}`, text),
        seedClipCaptionRev: (id, lang, rev) => { if (rev == null) clipCaptionRevs.delete(`${id}|${lang}`); else clipCaptionRevs.set(`${id}|${lang}`, rev); },
        seedCaptions: (kind, id, lang, text, visibility = 'public') => captions.set(`${kind}${id}|${lang}`, { text, visibility }),
        setDown: (v) => { state.down = v; },
        setTokenRejects: (v) => { state.tokenRejects = v; },
        seedVodCaptions: (id, lang, text) => vodCaptions.set(`${id}|${lang}`, text),
        downloadCalls: () => state.downloadCalls,
        busyDownloads: (n = 1) => { state.downloadBusy = n; },
        reset: () => { requests.length = 0; },
        close: () => new Promise((r) => server.close(r)),
    };
}

module.exports = { startMedia, SERVICE_TOKEN, sign };
