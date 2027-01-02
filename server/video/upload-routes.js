'use strict';
const { peopleFor, keptFor, setTrainingHeader } = require('./training-metadata');

/**
 * Uploads on openvibe.video (server/video/uploads.js): the pages and the part API.
 *
 *   GET  /upload                     the form (title, description, visibility, the file); public/js/video-upload.js sends it
 *   GET  /api/v1/videos/duplicate?sha256=  the person's own finished copy of these bytes → { duplicate, object }
 *   POST /api/v1/videos              start: { title, description, visibility, size, content_type, name, sha256, keep_both }
 *                                    → { upload }, or 409 upload.duplicate with the same { duplicate, object }
 *   PUT  /api/v1/videos/:id/parts/:n one 8 MB part, in order (application/octet-stream)
 *   POST /api/v1/videos/:id/complete close the file; Media finishes it in the background → { video: { id, url } }
 *   GET  /u/:id                      the watch page (processing: it says so and reloads itself)
 *   POST /u/:id/manage | /u/:id/delete | /u/:id/report
 *   POST /u/:id/cut                  the owner queues an AI cut (server/video/cut.js): pauses, tight or highlights
 *   POST /api/v1/videos/:id/cuts     the same as JSON { mode } → 202 { cut };  GET …/cuts → { cuts }
 *   GET  /me/videos                  your uploads, with their state
 *   GET  /record                     record from the camera or the screen in the browser (public/js/video-record.js)
 *   POST /api/v1/videos/recordings   start: { title, description, visibility, content_type } → { upload }
 *   PUT  /api/v1/videos/:id/chunks/:n  the recording's next piece (up to 9 MB), in order, while it records
 *
 * Every write is a signed-in person's (a session on openvibe.video) from openvibe.video itself (Sec-Fetch-Site or
 * Origin). Reports are open to anyone who can see the video, one per person (or per keyed address) per video.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const cache = require('openvibe-shared/cache-policy');
const { sameOrigin } = require('../http/principal');
const { ownerSubject } = require('../ai-training');
const { html, raw, notice, askAgent } = require('../render/html');
const { iconUnder } = require('./thumb-fallback');
const { pinButton } = require('./profile-pin');
const { markAttr } = require('../render/name-mark');
const { companion, momentAt, momentStrip, deleteAction, actionMenu } = require('./watch-ui');
const { draftScope, draftSavedPath } = require('./manage-draft');
const { downloadMenu, sendText, transcriptFormats, chapterFormats, infoJson, fileBase, disposition, zip } = require('./downloads');
const { finiteScalar, chapterRows, normaliseStoredChapters, effectiveUploadChapters } = require('./upload-chapters');

/** An AI overview that is the analyser's own measurements (no model wrote it: "Length analysed: 2:13. Streams: …"),
 *  never shown as the video's summary (the owner's phone, 11-18). ai-edit.js asks for a model's summary again. */
const isFactsOverview = (t) => /^Length analysed:/.test(String(t || '').trim());

/** A cue time only as a finite scalar (23:51): a boolean or array decoy-coerces through
 *  Number() (true -> 1s, [5] -> 5s), so anything but a finite number or a numeric string
 *  is not a time at all -- null, never a guessed second. Shared in ./upload-chapters.js. */
/**
 * The transcript as lines a person reads (11-18: one 133-second segment showed as "1 lines"): a long segment is split at
 * its sentences, short ones joined to about a line, each line timed in proportion to where its words fall.
 */
function transcriptLines(segments) {
    const out = [];
    for (const g of Array.isArray(segments) ? segments : []) {
        const text = String((g && g.text) || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        // Strict bounds (23:21): a blank or non-numeric start is not zero -- the cue is
        // malformed and skipped whole rather than timed at 0 and offered a clip form.
        const rawStart = finiteScalar(g.start);
        if (rawStart == null || rawStart < 0) continue;
        const start = rawStart;
        // A known end rides along on the line (M44): without it a cue spoken 0-5s before a gap to 20s would
        // clip as 0-20s. Split lines get their proportional end too; no known end, no end carried.
        const endScalar = finiteScalar(g.end);
        const knownEnd = endScalar != null && endScalar > start ? endScalar : null;
        const end = knownEnd != null ? knownEnd : start;
        const parts = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [text];
        if (parts.length < 2 || end - start < 8) { out.push(knownEnd != null ? { start, text, end } : { start, text }); continue; }
        let at = 0, buf = '', from = 0;
        for (const part of parts) {
            if (!buf) from = at;
            buf = buf ? `${buf} ${part.trim()}` : part.trim();
            at += part.length;
            if (buf.length >= 44) {
                const lineStart = start + (end - start) * (from / text.length);
                const lineEnd = Math.max(lineStart, start + (end - start) * (at / text.length));
                out.push(knownEnd != null ? { start: lineStart, text: buf, end: lineEnd } : { start: lineStart, text: buf });
                buf = '';
            }
        }
        if (buf) {
            const lineStart = start + (end - start) * (from / text.length);
            out.push(knownEnd != null ? { start: lineStart, text: buf, end } : { start: lineStart, text: buf });
        }
    }
    return out.slice(0, 5000);
}
const RELATED_STOP = new Set(['this', 'that', 'with', 'from', 'your', 'have', 'what', 'when', 'into', 'about', 'video', 'videos', 'just', 'like', 'more', 'some']);
const { UploadError, VISIBILITY, audienceOf } = require('./uploads');
const { isId } = require('./live-client');
const { ShareError } = require('openvibe-sdk/share');
const { createCommentsClient, CommentError } = require('./comments-client');
const { renderThread } = require('openvibe-shared/thread');
// The composer under videos and pictures is the flat skin (Shared 4.364.0; the owner, 12-05: "I do like this style and
// theme of these comment section here under videos"): a tinted well without a border, kept apart from the forum's classic.
const skinFlat = (html) => `<div data-ovc-skin="flat">${html}</div>`;
const { multipart: commentMultipart, readCommentForm } = require('../comments/form');

const REASON_TEXT = {
    child_safety: 'It sexualises or endangers a child', violence: 'Violence or a threat', harassment: 'Harassment or someone\'s private details',
    sexual: 'Sexual content', copyright: 'It is my work, used without permission', spam: 'Spam or a scam', other: 'Something else',
};

function problem(res, err) {
    const e = err instanceof UploadError || err instanceof ShareError ? err : null;
    if (!e) throw err;
    return res.status(e.status).type('application/problem+json').json({ type: 'about:blank', status: e.status, code: e.code, detail: e.detail });
}

/** The JSON part API (mounted before the site's urlencoded parser: parts are raw bytes). */
function createUploadApi({ ctx, config }) {
    const up = ctx.videoUploads;
    const studioUrl = String((config.video && config.video.studioUrl) || 'https://openvibe.studio').replace(/\/+$/, '');
    const studioEditUrl = (row) => (config.video && config.video.studioVideoEdit
        ? `${studioUrl}/edit?media=${encodeURIComponent(row.id)}&from=video` : null);
    const r = express.Router();
    r.use((req, res, next) => { res.set('Cache-Control', cache.htmlHeaders({ private: true })); next(); });
    const who = (req) => (req.viewer && req.viewer.kind === 'user' && req.viewer.subject
        ? { requester: `user:${req.viewer.subject}`, username: req.viewer.username || null } : null);
    const guard = (req, res) => {
        if (!who(req)) { problem(res, new UploadError(401, 'auth.required', 'Sign in to upload a video.')); return false; }
        if (!sameOrigin(req, config.video.url)) { problem(res, new UploadError(403, 'upload.cross_site', 'Upload from openvibe.video itself.')); return false; }
        return true;
    };
    const own = async (req, res) => {
        const row = await up.byId(req.params.id);
        if (!row || row.owner !== who(req).requester || row.state === 'removed') { problem(res, new UploadError(404, 'upload.not_found', 'No such upload.')); return null; }
        return row;
    };

    // The duplicate answer Shared's OVUpload.preflight reads (object.date, object.address): the asker's own video only.
    const duplicateWire = (row) => {
        const url = row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${row.id}`;
        return { duplicate: true, object: { id: row.id, name: row.title, date: row.created_at, address: url, url, edit_url: studioEditUrl(row) || url } };
    };
    r.get('/duplicate', async (req, res) => {
        if (!guard(req, res)) return undefined;
        const hash = String(req.query.sha256 || '');
        if (!/^[0-9a-f]{64}$/i.test(hash)) return problem(res, new UploadError(422, 'upload.sha256', 'The file check did not look right. Choose the video again.'));
        const row = await up.duplicateOf(who(req).requester, hash);
        return res.json(row ? duplicateWire(row) : { duplicate: false });
    });

    r.post('/', express.json({ limit: '16kb' }), async (req, res) => {
        if (!guard(req, res)) return undefined;
        try {
            const b = req.body || {};
            const row = await up.start(who(req), { title: b.title, description: b.description, visibility: b.visibility, audience: b.audience, size: b.size, contentType: b.content_type, name: b.name, sha256: b.sha256, keepBoth: b.keep_both === true });
            return res.status(201).json({ upload: { id: row.id, part_size: row.part_size, parts_expected: row.parts_expected } });
        } catch (err) {
            if (err instanceof UploadError && err.code === 'upload.duplicate' && err.existing) {
                return res.status(409).type('application/problem+json').json({ type: 'about:blank', status: 409, code: err.code, detail: err.detail, ...duplicateWire(err.existing) });
            }
            return problem(res, err);
        }
    });

    r.get('/:id/status', async (req, res) => {
        if (!guard(req, res)) return undefined;
        const row = await own(req, res);
        if (!row) return undefined;
        return res.json({ upload: { id: row.id, status: row.status, part_size: row.part_size, parts_expected: row.parts_expected, parts_received: row.parts_received, size: Number(row.size_bytes), title: row.title, description: row.description, visibility: row.visibility } });
    });

    r.patch('/:id', express.json({ limit: '16kb' }), async (req, res) => {
        if (!guard(req, res)) return undefined;
        const row = await own(req, res);
        if (!row) return undefined;
        try {
            const b = req.body || {};
            const updated = await up.update(row, { title: b.title, description: b.description, visibility: b.visibility, audience: b.audience, audienceRev: b.aud_rev, actor: { subject: who(req).requester.slice(5) } });
            return res.json({ upload: { id: updated.id, title: updated.title, visibility: updated.visibility } });
        } catch (err) { return problem(res, err); }
    });

    r.delete('/:id', async (req, res) => {
        if (!guard(req, res)) return undefined;
        const row = await own(req, res);
        if (!row) return undefined;
        await up.remove(row);
        return res.status(204).end();
    });

    r.put('/:id/parts/:n', express.raw({ type: () => true, limit: `${Math.ceil(up.PART_SIZE / 1024) + 64}kb` }), async (req, res) => {
        if (!guard(req, res)) return undefined;
        const row = await own(req, res);
        if (!row) return undefined;
        try {
            const out = await up.part(row, Number(req.params.n), Buffer.isBuffer(req.body) ? req.body : null);
            return res.json({ parts_received: out.parts_received, parts_expected: out.parts_expected });
        } catch (err) { return problem(res, err); }
    });

    r.post('/recordings', express.json({ limit: '16kb' }), async (req, res) => {
        if (!guard(req, res)) return undefined;
        try {
            const b = req.body || {};
            const row = await up.startRecording(who(req), { title: b.title, description: b.description, visibility: b.visibility, audience: b.audience, contentType: b.content_type });
            return res.status(201).json({ upload: { id: row.id } });
        } catch (err) { return problem(res, err); }
    });

    r.put('/:id/chunks/:n', express.raw({ type: () => true, limit: '9mb' }), async (req, res) => {
        if (!guard(req, res)) return undefined;
        const row = await own(req, res);
        if (!row) return undefined;
        try {
            const out = await up.chunk(row, Number(req.params.n), Buffer.isBuffer(req.body) ? req.body : null);
            return res.json({ pieces: out.parts_received, size_bytes: Number(out.size_bytes) });
        } catch (err) { return problem(res, err); }
    });

    r.post('/:id/complete', async (req, res) => {
        if (!guard(req, res)) return undefined;
        const row = await own(req, res);
        if (!row) return undefined;
        try {
            const out = await up.complete(row);
            const editUrl = studioEditUrl(out);
            return res.status(202).json({ video: { id: out.id, status: out.status, url: out.watch_id ? `/watch?v=${out.watch_id}` : `/u/${out.id}`, ...(editUrl ? { edit_url: editUrl } : {}) } });
        } catch (err) { return problem(res, err); }
    });

    // The AI cut (server/video/cut.js): queue an edited copy, and read how the cuts of an upload are going.
    const cutWire = (c) => ({
        id: c.id, mode: c.mode, status: c.status, progress: Number(c.progress) || 0, error: c.error || null,
        source_seconds: c.source_seconds == null ? null : Number(c.source_seconds), kept_seconds: c.kept_seconds == null ? null : Number(c.kept_seconds),
        removed_count: c.removed_count == null ? null : Number(c.removed_count),
        result: c.result_upload_id && c.status === 'done' ? { id: c.result_upload_id, url: c.result_watch_id ? `/watch?v=${c.result_watch_id}` : `/u/${c.result_upload_id}` } : null,
        created_at: c.created_at, finished_at: c.finished_at || null,
    });
    r.post('/:id/cuts', express.json({ limit: '4kb' }), async (req, res) => {
        if (!guard(req, res)) return undefined;
        const row = await own(req, res);
        if (!row) return undefined;
        try {
            const cut = await ctx.videoCuts.request(row, who(req), String((req.body || {}).mode || 'pauses'));
            return res.status(202).json({ cut: cutWire(cut) });
        } catch (err) { return problem(res, err); }
    });
    r.get('/:id/cuts', async (req, res) => {
        if (!who(req)) return problem(res, new UploadError(401, 'auth.required', 'Sign in first.'));
        const row = await own(req, res);
        if (!row) return undefined;
        return res.json({ cuts: (await ctx.videoCuts.forUpload(row)).map(cutWire) });
    });

    return r;
}

/** The pages; `h` carries the video site's helpers (page, notFound, signedIn, ownerOf, mustSignIn, sameSite, isStaff, cards). */
function mountUploadPages(r, h) {
    const { ctx, live, page, notFound, signedIn, ownerOf, mustSignIn, sameSite, isStaff, visibilityOptions, visibilityLabel, durationLabel, dateLabel, httpsUrl, fileOf, hlsAttrs, grid, card, renderCaptionsVtt, renderChaptersVtt, vttTime, sendVtt, notFoundVtt, playlistForm, upNext, whatItIs, shareButton, renderVod, renderClip, parseClock,
        titleLine, watchFacts, watchAbout, watchMore, visibilityChoices, visibilityMenu, editButton, partyLink, likeButton, likesOf, videoLd, parseChaptersText, fmtChapterTime } = h;
    const up = ctx.videoUploads;
    /** The creator-saved chapters of an upload, re-checked against its current duration, or null. */
    async function storedUploadChapters(row) {
        if (!row || !row.id) return null;
        try {
            const saved = await ctx.s.db.maybe('SELECT chapters FROM video_upload_chapters WHERE upload_id = $1', [row.id]);
            return saved ? normaliseStoredChapters(saved.chapters, row.duration_seconds) : null;
        } catch { return null; }
    }
    /** An upload's chapters: the creator's saved list first, else the AI's highlights, like a recording (M38). */
    async function uploadChaptersFor(row, ai = undefined) {
        const own = row && row.status === 'ready' ? await storedUploadChapters(row) : null;
        if (own) return { chapters: own, own: true };
        if (ai === undefined) {
            ai = row && row.status === 'ready' && ctx.videoAi ? await ctx.videoAi.forUpload(row).catch(() => null) : null;
        }
        const aiDone = Boolean(ai && (ai.status === 'done' || (Array.isArray(ai.segments) && ai.segments.length)));
        return { chapters: aiDone ? effectiveUploadChapters({ ai: ai.chapters, aiDone: true, durationSeconds: row && row.duration_seconds }) : [], own: false };
    }
    const comments = createCommentsClient({ config: ctx.config, fetchImpl: ctx.fetchImpl || globalThis.fetch });
    const commentLimit = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: true, legacyHeaders: false });
    const commentSort = (req) => req.query.sort === 'new' ? 'new' : 'top';
    const commentAfter = (req) => typeof req.query.after === 'string' && /^(?:-?\d{1,12}:)?\d{1,15}$/.test(req.query.after) ? req.query.after : null;
    const cfg = ctx.config.videoUploads;
    const whoOf = (req) => ({ requester: signedIn(req) ? ownerOf(req) : null, staff: isStaff(req) });
    const GB = 1024 ** 3;
    const VIS = ['public', 'unlisted', 'private'];
    const audienceOptions = (current) => [['public', 'Everyone'], ['link', 'Anyone with the link'], ['people', 'Specific people'], ['private', 'Only me']]
        .map(([value, label]) => html`<option value="${value}"${value === current ? raw(' selected') : ''}>${label}</option>`);

    const statusText = (row) => (row.state === 'hidden' ? 'Hidden after reports, waiting for staff'
        : row.status === 'uploading' ? `Upload stopped at ${Math.round((row.parts_received / row.parts_expected) * 100)}%`
            : row.status === 'processing' ? 'Processing' : row.status === 'failed' ? 'Failed' : visibilityLabel(row.visibility));

    // Your videos: one card per upload with the same words the watch page uses, its picture when Media has made one,
    // and the shared progress meter when the upload stopped part-way (Resume opens /upload, which reads IndexedDB).
    const uploadState = (row) => (row.state === 'hidden' ? 'hidden'
        : row.status === 'uploading' ? 'uploading' : row.status === 'processing' ? 'processing' : row.status === 'failed' ? 'failed' : 'ready');
    /** Where "Edit in Studio" goes (the hand-off; see server/video/studio.js). */
    const studioUrl = String((ctx.config.video && ctx.config.video.studioUrl) || 'https://openvibe.studio').replace(/\/+$/, '');
    const studioVideoEdit = Boolean(ctx.config.video && ctx.config.video.studioVideoEdit);
    const studioEditUrl = (row) => (studioVideoEdit ? `${studioUrl}/edit?media=${encodeURIComponent(row.id)}&from=video` : null);

    function myVideoRow(row) {
        const state = uploadState(row);
        const watch = row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${row.id}`;
        const views = Number(row.views) || 0;
        const pct = row.parts_expected ? Math.round((Number(row.parts_received) / Number(row.parts_expected)) * 100) : 0;
        const meta = [visibilityLabel(row.visibility), row.duration_seconds ? durationLabel(row.duration_seconds) : null,
            `${views} view${views === 1 ? '' : 's'}`, dateLabel(row.created_at)].filter(Boolean).join(' · ');
        const done = Number(row.parts_received) * Number(row.part_size);
        const total = Number(row.size_bytes);
        return html`<li class="ovv-myrow" data-state="${state}">
<a class="ovv-mythumb" href="${watch}" tabindex="-1" aria-hidden="true">${row.thumbnail_url ? html`${iconUnder('film', '')}<img src="${row.thumbnail_url}" alt="" loading="lazy">` : html`<i class="ovg-fill" data-ov-icon="film"></i>`}</a>
<div class="ovv-mybody">
<div class="ovv-mytitleline"><a class="ovv-mytitle" href="${watch}">${row.title}</a><span class="ovv-mystate">${statusText(row)}</span></div>
<p class="ovv-mymeta">${meta}</p>
${state === 'uploading' ? html`<div class="ovv-myprogress" data-ov-upload-progress data-state="waiting" data-done="${done}" data-total="${total}">Upload stopped at ${pct}%</div>` : ''}
${state === 'processing' ? html`<p class="ovv-myprocess"><span class="ovv-pulse" aria-hidden="true"></span> Making it playable. You can close this page.</p>` : ''}
</div>
<div class="ovv-myactions">
${state === 'uploading' ? html`<a class="ovv-btn ovv-btn--small ovv-btn--primary" href="/upload">Resume upload</a>` : ''}
${state === 'ready' ? html`<a class="ovv-btn ovv-btn--small" href="${watch}">Watch</a> <a class="ovv-btn ovv-btn--small" href="${watch}#h-owner">Edit</a>${studioVideoEdit ? html` <a class="ovv-btn ovv-btn--small" href="${studioEditUrl(row)}">Edit in Studio</a>` : ''}` : ''}
${state === 'processing' || state === 'hidden' || state === 'failed' ? html`<a class="ovv-btn ovv-btn--small" href="${watch}">Open</a>` : ''}
<button class="ovv-btn ovv-btn--small ovv-btn--danger ovv-mydelete" type="button" data-delete-video="${row.id}" data-delete-title="${row.title}">Delete</button>
</div></li>`;
    }

    const CUT_STATUS = { queued: 'Waiting to start', measuring: 'Finding the pauses', rendering: 'Making the copy' };
    const CUT_LABEL = { pauses: 'Pauses cut', tight: 'Tight cut', highlights: 'Highlights reel', trim: 'Trimmed' };
    function cutLine(c) {
        const what = html`<b>${CUT_LABEL[c.mode] || c.mode}</b>`;
        if (c.status === 'done') {
            const shorter = c.source_seconds && c.kept_seconds ? html` · ${durationLabel(c.source_seconds)} cut to ${durationLabel(c.kept_seconds)}` : '';
            const count = c.removed_count ? html` · ${c.removed_count} pause${c.removed_count === 1 ? '' : 's'} out` : '';
            return html`<li>${what}${shorter}${count} · ${c.result_upload_id ? html`<a href="${c.result_watch_id ? `/watch?v=${c.result_watch_id}` : `/u/${c.result_upload_id}`}">open the copy</a>` : 'done'}</li>`;
        }
        if (c.status === 'failed') return html`<li>${what} · not made: ${c.error || 'something went wrong'}</li>`;
        const pct = c.status === 'rendering' ? html` ${Math.round(Number(c.progress || 0) * 100)}%` : '';
        return html`<li>${what} · <span role="status">${CUT_STATUS[c.status]}${pct}…</span></li>`;
    }
    function cutPanel(row, cuts, busy, reel) {
        const m = ctx.videoCuts.MODES;
        return html`<section class="ovv-panel ovv-cut" aria-labelledby="h-cut"><h2 id="h-cut">AI edit</h2>
<p class="ovv-fine">Make an edited copy. The original stays as it is; the copy is private until you publish it and gets its own captions and chapters.</p>
<form method="post" action="/u/${row.id}/cut">
<fieldset class="ovv-cut-modes"><legend>Make</legend>
<label class="ovv-radio"><input type="radio" name="mode" value="pauses" checked> Cut the pauses <span class="ovv-fine">pauses over ${m.pauses.minPause} s become half a second</span></label>
<label class="ovv-radio"><input type="radio" name="mode" value="tight"> Cut tight <span class="ovv-fine">pauses over ${m.tight.minPause} s become ${m.tight.keep * 2} s</span></label>
${reel ? html`<label class="ovv-radio"><input type="radio" name="mode" value="highlights"> Highlights reel <span class="ovv-fine">${reel.ranges.length} moments the AI picked, ${durationLabel(reel.kept_seconds)}</span></label>` : ''}
</fieldset>
<button class="ovv-btn" type="submit"${busy ? ' disabled' : ''}>Make the edited copy</button>${busy ? html` <span class="ovv-fine">One cut at a time.</span>` : ''}</form>
${cuts.length ? html`<ul class="ovv-cuts">${cuts.map(cutLine)}</ul>` : ''}
</section>`;
    }

    r.get('/upload', mustSignIn('/upload', 'Uploads belong to your OpenVibe account: sign in to upload a video.', { open: true }), async (req, res) => page(req, res, {
        title: 'Upload a video',
        crumbs: [{ label: 'Home', href: '/' }, { label: 'Upload' }],
        styles: ['ov-upload.css'],
        sharedScripts: ['ov-upload.js'],
        scripts: ['js/video-upload.js'],
        body: html`<h1>Upload a video</h1>
<form class="ovv-upload ovv-panel" data-video-upload method="post" action="/upload">
<div class="ovv-upload-pick"><div data-ov-upload-picker data-ov-guide="video.upload"></div>
<ov-progress data-ov-upload-progress hidden></ov-progress></div>
<div class="ovv-upload-details">
<label class="ovv-field"><span>Title</span><input name="title" type="text" maxlength="120" required></label>
<label class="ovv-field"><span>Description</span><textarea name="description" rows="4" maxlength="5000"></textarea></label>
<label class="ovv-field"><span>Who can see it?</span><select name="audience">${audienceOptions(await ctx.sharing.defaultAudience(ownerOf(req), 'video'))}</select></label>
<p class="ovv-fine">For Specific people, name viewers on the video's Share sheet after upload.</p>
<p class="ovv-fine">Upload only what you may share. <button type="button" class="ovv-link-button" data-upload-rules>Rules and limits</button></p>
<p class="ovv-upload-status" role="status" aria-live="polite">Choose a video: it starts uploading at once, and you can fill these in meanwhile.</p>
<button class="ovv-btn ovv-btn--primary" type="submit" disabled data-save-label="Save title and sharing">Choose a video first</button>
</div>
<noscript><p class="ovv-fine">Uploading needs JavaScript: a video goes up in parts so a big file and a dropped connection both work.</p></noscript>
</form>
<dialog class="ovv-rules" data-upload-rules-sheet aria-label="Upload rules"><h2>Before you upload</h2><p>MP4, MOV, WebM or MKV, up to ${Math.round(cfg.maxBytes / GB)} GB each and ${Math.round(cfg.quotaBytes / GB)} GB total. You may upload ${cfg.perDay} videos a day. Upload only what you made or have permission to share. Reported videos are hidden while staff review them.</p><form method="dialog"><button class="ovv-btn ovv-btn--primary">Got it</button></form></dialog>
<p class="ovv-upload-also"><a href="/record">Record from your camera or screen instead</a> · <a href="/me/videos">Your videos</a></p>`,
    }));

    r.get('/record', mustSignIn('/record', 'Recordings belong to your OpenVibe account: sign in to record a video.', { open: true }), async (req, res) => page(req, res, {
        title: 'Record a video',
        crumbs: [{ label: 'Home', href: '/' }, { label: 'Record' }],
        scripts: ['js/video-upload.js', 'js/video-record.js'],
        // 12-11 (the owner: "record a video featuring an interconnect with openvibe.cam and more better"): what to record
        // first, as two big choices; OpenVibe.Cam named as the recorder, with its look and settings and a way to them; who
        // can see it as chips (never a bare select); the fine print short.
        body: await (async () => {
            const audience = await ctx.sharing.defaultAudience(ownerOf(req), 'video');
            const AUDIENCES = [['public', 'Everyone'], ['link', 'Anyone with the link'], ['people', 'Specific people'], ['private', 'Only me']];
            return html`<h1>Record a video</h1>
<p class="ovv-lede">Record yourself or your screen, trim it, and it is on Video. Nothing uploads until you say it is good.</p>
<form class="ovv-record" data-video-upload data-video-record>
<div class="ovv-rec-pick" role="group" aria-label="What to record: pick one to start">
<button class="ovv-rec-tile is-primary" type="button" data-record-open="video"><i class="ovg-fill" data-ov-icon="video" aria-hidden="true"></i><b>Camera</b><span>You, with your Cam look: filters, frames and the camera you chose</span><em class="ovv-rec-go">Start recording</em></button>
<button class="ovv-rec-tile" type="button" data-record-open="screen"><i class="ovg-fill" data-ov-icon="window-restore" aria-hidden="true"></i><b>Screen</b><span>A tab, a window or your whole screen, with your voice</span><em class="ovv-rec-go">Start recording</em></button>
</div>
<p class="ovv-rec-cam"><i class="ovg-fill" data-ov-icon="wand" aria-hidden="true"></i><span><b>Recorded with OpenVibe.Cam.</b> Your camera, microphone, filters and frames come with you. <a href="https://openvibe.cam/app" rel="noopener">Change them on OpenVibe.Cam</a></span></p>
<fieldset class="ovv-rec-who"><legend>Who can see it</legend><div class="ovv-rec-chips">${AUDIENCES.map(([v, label]) => html`<label class="ovv-rec-chip"><input type="radio" name="audience" value="${v}"${v === audience ? ' checked' : ''}><span>${label}</span></label>`)}</div></fieldset>
<label class="ovv-field"><span>Title <small>(optional)</small></span><input name="title" type="text" maxlength="120" placeholder="Untitled recording"></label>
<input name="file" type="file" accept="video/webm,video/mp4" class="ovv-record-file" aria-label="Recorded file" tabindex="-1" required>
<textarea name="description" hidden></textarea>
<progress hidden value="0" max="1"></progress>
<p class="ovv-upload-status" role="status" aria-live="polite"></p>
<button type="submit" hidden>Save recording</button>
<p class="ovv-fine">Retake or trim before it uploads. Keep this tab open while it does; up to ${Math.round(cfg.maxBytes / GB)} GB a video.</p>
</form>
<p class="ovv-rec-also"><a href="/upload">Upload a file instead</a> · <a href="/me/videos">Your videos</a></p>`;
        })(),
    }));

    // Without JavaScript the form posts here: a video goes up in parts, which needs the page's script.
    r.post('/upload', (req, res) => page(req, res, {
        title: 'Upload a video',
        body: html`<h1>Uploading needs JavaScript</h1><p>A video goes up in 8 MB parts, so a big file and a dropped connection both work. Turn JavaScript on for openvibe.video and <a href="/upload">try again</a>.</p>`,
    }, 400));

    r.get('/me/videos', mustSignIn('/me/videos', 'Sign in to see the videos you uploaded.'), async (req, res) => {
        // A record-only recording arrives without its owner's channel name: it is filled in the first time they look.
        if (req.viewer && req.viewer.username) await up.fillUsername(ownerOf(req), req.viewer.username).catch(() => 0);
        const rows = await up.mine(ownerOf(req));
        await Promise.all(rows.filter((x) => x.status === 'processing').map((x) => up.refresh(x).catch(() => null)));
        const fresh = await up.mine(ownerOf(req));
        const defaultAudience = await ctx.sharing.defaultAudience(ownerOf(req), 'video');
        return page(req, res, {
            title: 'Your videos',
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Your videos' }],
            styles: ['ov-upload.css'],
            sharedScripts: ['ov-upload.js'],
            scripts: ['js/my-videos.js'],
            body: html`<h1>Your videos</h1>
<div class="ovv-my-head"><p class="ovv-lede">${fresh.length
        ? `${fresh.length} video${fresh.length === 1 ? '' : 's'}, newest first. A processing video finishes in the background, so you can close the page.`
        : 'Everything you upload to OpenVibe.Video appears here, with its state and who can see it.'}</p>
<a class="ovv-btn ovv-btn--primary" href="/upload"><i class="ovg-fill" data-ov-icon="upload" aria-hidden="true"></i> Upload a video</a></div>
${fresh.length ? html`<ul class="ovv-mylist">${fresh.map(myVideoRow)}</ul>` : html`<div class="ovv-my-empty"><i class="ovg-fill" data-ov-icon="film" aria-hidden="true"></i><h2>No videos yet</h2><p>Choose a video and the upload starts while you fill in the title.</p><a class="ovv-btn ovv-btn--primary" href="/upload">Upload your first video</a></div>`}
<!-- UI note #186 (12-08): upload and the videos first; the default for new ones after them, apply-to-existing only when there are any. -->
<section class="ovv-defaults" aria-labelledby="ovv-defaults-h"><h2 id="ovv-defaults-h">Sharing for new videos</h2>
<form class="ovv-panel" method="post" action="/me/videos/share-default"><label>New videos start as <select name="audience">${audienceOptions(defaultAudience)}</select></label>${fresh.length ? html` <label><input type="checkbox" name="apply" value="1"> Apply to all my existing videos</label>` : ''} <button class="ovv-btn" type="submit">Save default</button></form></section>
<dialog class="ovv-rules" data-delete-sheet aria-label="Delete this video">
<h2>Delete this video?</h2>
<p data-delete-message>Its file is removed from OpenVibe.Media too. This cannot be undone.</p>
<form method="post" data-delete-form><input type="hidden" name="confirm" value="1">
<p class="ovv-sheet-actions"><button class="ovv-btn ovv-btn--danger" type="submit">Delete for good</button> <button class="ovv-btn" type="button" data-delete-cancel>Keep it</button></p></form>
</dialog>`,
        });
    });

    r.post('/me/videos/share-default', mustSignIn('/me/videos', 'Sign in to change video sharing.'), async (req, res) => {
        if (!sameSite(req, res, '/me/videos')) return;
        const audience = String(req.body.audience || '');
        if (!ctx.sharing.AUDIENCES.includes(audience)) return res.status(422).type('text/plain').send('Choose a sharing audience.');
        const owner = ownerOf(req);
        await ctx.sharing.setDefaultAudience(owner, 'video', audience);
        if (req.body.apply === '1') await ctx.sharing.applyDefault(owner, 'video', audience);
        return res.redirect(303, '/me/videos');
    });

    // The numbered address answers 301 to the watch address, so an old link or card still lands on the video.
    r.get('/u/:id', async (req, res) => {
        let row = await visibleUpload(req, res, String(req.params.id || ''));
        if (!row) return undefined;
        if (row.status === 'processing') row = await up.refresh(row);
        const watchId = row.watch_id || await up.ensureWatchId(row);
        if (!watchId) return renderUpload(req, res, row);
        const tail = queryTail(req.query);
        return res.redirect(301, `/watch?v=${watchId}${tail}`);
    });

    async function maySeeUpload(req, row) {
        const who = whoOf(req);
        if (!row || row.state === 'removed') return false;
        // Specific people and Only me: the share row decides, beside the old column. A row written before the
        // sharing model (an import, a cut) does not exist yet: the column still decides, failing closed for private.
        const own = Boolean(who.requester && row.owner === who.requester);
        if (own || who.staff) return true;
        if (row.state !== 'active' || row.status !== 'ready') return false;
        if (ctx.sharing) {
            // A lookup FAILURE fails closed (Review 7): only a proven-absent share row may
            // fall back to the legacy column; an error must never read as "public".
            let share;
            try { share = await ctx.sharing.shareOf('video', row.id); } catch { return false; }
            if (share) return await ctx.sharing.canView(req.viewer, 'video', row.id).catch(() => false);
        }
        return up.canSee(row, who);
    }

    /** The upload a request may see (its owner, staff, a share's people, the public), or null (and 404). */
    async function visibleUpload(req, res, id) {
        const row = await up.byId(id);
        if (!await maySeeUpload(req, row)) { notFound(req, res); return null; }
        return row;
    }

    async function uploadThread(req, row, watchPath) {
        if (row.state !== 'active' || row.status !== 'ready') return '';
        const subject = signedIn(req) ? req.viewer.subject : null;
        const staff = signedIn(req) && (isStaff(req) || row.owner === ownerOf(req));
        try {
            const answer = await comments.read(row, { subject, staff, sort: commentSort(req), after: commentAfter(req), ip: req.ip });
            const expandedId = /^\d{1,15}$/.test(String(req.query.replies || '')) ? String(req.query.replies) : null;
            const belongs = expandedId && answer.comments.some((c) => String(c.id) === expandedId);
            let expandedReplies = null;
            if (belongs) {
                expandedReplies = [];
                let cursor = null;
                do {
                    const more = await comments.read(row, { subject, staff, parent: expandedId, after: cursor, limit: 100, ip: req.ip });
                    expandedReplies.push(...more.comments);
                    if (more.next_cursor === cursor) break;
                    cursor = more.next_cursor;
                } while (cursor);
            }
            const shown = row.visibility === 'private' ? { ...answer, thread: {} } : answer;
            // The Undo bar a delete left (?deleted=<id>), for a signed-in person; Community refuses anyone but its author.
            const undoId = req.viewer && req.viewer.subject && /^\d{1,15}$/.test(String(req.query.deleted || '')) ? String(req.query.deleted) : null;
            const undoBar = undoId ? `<form class="ovp-comment-undo" method="post" action="/u/${encodeURIComponent(row.id)}/comments/restore?sort=${commentSort(req)}" role="status"><input type="hidden" name="comment_id" value="${undoId}"><span>Comment deleted.</span><button type="submit" class="ovk-btn">Undo</button><small>You can bring it back for two minutes.</small></form>` : '';
            return raw(undoBar + skinFlat(renderThread({ answer: shown, base: watchPath, post: `/u/${row.id}/comments?sort=${commentSort(req)}`,
                remove: `/u/${row.id}/comments/delete?sort=${commentSort(req)}`, signedIn: Boolean(subject) && answer.viewer.can_comment !== false,
                sort: commentSort(req), replyId: req.query.reply, expandedId: belongs ? expandedId : null, expandedReplies })));
        } catch (err) {
            return raw(`<section class="ovc-thread" id="comments"><h2>Comments</h2><p>${err instanceof CommentError && err.status === 404 ? 'Comments are hidden here.' : 'Comments are unavailable right now.'}</p></section>`);
        }
    }

    /** A query as the tail of /watch?v=<id> (its own ?v= is never carried): ?t= a moment, ?list= a playlist. */
    function queryTail(query) {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(query || {})) {
            if (k === 'v') continue;
            for (const x of (Array.isArray(v) ? v : [v])) if (x != null) qs.append(k, String(x));
        }
        const s = qs.toString();
        return s ? `&${s}` : '';
    }

    /**
     * One watch root for recordings, clips and uploads: /watch?v=<watch id>. Media resolves an id to its VOD or clip
     * (one id space across the two); an upload of this tenant is its Media VOD, so it renders the upload page, and a
     * Live recording or clip renders as it did on /v/:id or /c/:id. A local row answers even when Media is unreachable.
     */
    r.get('/watch', async (req, res) => {
        const value = req.query.v;
        if (value === undefined || value === '') return res.redirect(301, '/');
        if (typeof value !== 'string') return notFound(req, res);
        // An old link with a second "?" (v=ID?t=20, Search Console 12-09: those answered 404) moves to its right form.
        const merged = /^([A-Za-z0-9_-]{11})\?([^#]*)$/.exec(value);
        if (merged) {
            const q = new URL(req.originalUrl, 'http://x').searchParams;
            q.set('v', merged[1]);
            for (const [k, val] of new URLSearchParams(merged[2])) if (!q.has(k)) q.set(k, val);
            return res.redirect(301, `/watch?${q.toString()}`);
        }
        const watchId = value;
        const opaque = /^[A-Za-z0-9_-]{11}$/.test(watchId);
        // The established 11-character watch-id namespace wins even for all-digit IDs:
        // an unresolved opaque ID must never turn into another numbered recording.
        if (!opaque && isId(watchId)) {
            // A legacy number is an address only for the same, currently public
            // recording. The owner view and a cached or unproved answer cannot establish that.
            const data = await live.currentVod(watchId).catch(() => null);
            const vod = data && data.vod;
            const same = vod && (typeof vod.id === 'number' || typeof vod.id === 'string') && isId(vod.id) && String(vod.id) === watchId;
            if (!same || vod.visibility !== 'public' || data._freshProof !== true) return notFound(req, res);
            res.set('Cache-Control', cache.htmlHeaders({ private: true }));
            const tail = queryTail(req.query);
            return res.redirect(301, `/v/${watchId}${tail ? '?' + tail.slice(1) : ''}`);
        }
        if (!opaque) return notFound(req, res);
        let row = await up.byWatchId(watchId);
        let ref = row ? { kind: 'vod', id: Number(row.media_vod_id) } : null;
        if (!ref) {
            const out = await ctx.media.watchResolve(watchId);
            if (out.ok && out.data && (out.data.kind === 'vod' || out.data.kind === 'clip') && Number.isSafeInteger(Number(out.data.id))) ref = out.data;
        }
        if (!ref) return notFound(req, res);
        if (ref.kind === 'clip') return h.renderClip(req, res, String(ref.id));
        row = row || await up.byMediaVod(Number(ref.id));
        if (row) {
            const visible = await visibleUpload(req, res, row.id);
            if (!visible) return undefined;
            return renderUpload(req, res, visible);
        }
        return h.renderVod(req, res, String(ref.id));
    });

    /** Effective Everyone-public right now: the sharing row decides when there is one (fail-closed
     *  on a failed lookup), else the legacy bit; without a sharing lookup nothing lists. */
    async function effectivePublic(row) {
        if (!ctx.sharing || !ctx.sharing.shareOf) return false;
        const share = await ctx.sharing.shareOf('video', row.id).catch(() => undefined);
        if (share === undefined) return false;
        return share ? share.audience === 'public' : row.visibility === 'public';
    }

    /** An upload's watch page, rendered (as /watch?v=<watch id>, or by its /u/<id> until it has an id). */
    async function renderUpload(req, res, row) {
        const who = whoOf(req);
        const own = Boolean(who.requester && row.owner === who.requester);
        const manage = own || who.staff;
        const share = manage && ctx.sharing ? await ctx.sharing.shareOf('video', row.id).catch(() => null) : null;
        const currentAudience = share ? share.audience : row.visibility === 'unlisted' ? 'link' : row.visibility;
        const ready = row.status === 'ready';
        const vod = ready ? await up.playback(row) : null;
        const ai = ready ? await ctx.videoAi.forUpload(row) : null;
        // Done, or asked again for a summary with its first run's captions and chapters kept (ai-edit.js).
        const aiDone = Boolean(ai && (ai.status === 'done' || (Array.isArray(ai.segments) && ai.segments.length)));
        const captionLangs = aiDone && ai.segments.length && ctx.videoAi && ctx.videoAi.captionLangs && ready
            ? await ctx.videoAi.captionLangs(row.id, ai).catch(() => [])
            : [];
        const langLabel = (l) => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(l) || l; } catch { return l; } };
        const chapterSet = ready ? await uploadChaptersFor(row, ai) : { chapters: [], own: false };
        const chapterList = chapterSet.chapters;
        const chaptersOwn = chapterSet.own;
        const chapterTrack = chapterList.length ? html`<track kind="chapters" src="/u/${row.id}/chapters.vtt">` : '';
        const tracks = aiDone ? html`${ai.segments.length ? html`<track kind="captions" label="Captions (AI)" src="/u/${row.id}/captions.vtt" default>` : ''}${captionLangs.filter((l) => cleanLang(l) && langBase(l) !== langBase(ai.language || 'en')).map((l) => html`<track kind="captions" srclang="${l}" label="Captions (${langLabel(l)})" src="/u/${row.id}/captions.vtt?lang=${encodeURIComponent(l)}">`)}${chapterTrack}` : chapterTrack;
        // The page's one address: /watch?v=<watch id> (its /u/<id> redirects here until an id exists).
        const watchPath = row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${row.id}`;
        // Relative ?t=-90s (plan-dvr §2.1, M54): an upload has no stream start, so only the relative
        // form maps -- to seconds before its own end -- before any view is counted or anything renders.
        // Plain seconds stay untouched (the player reads them itself); a wall-clock date stays on the
        // plain page, unmappable here exactly as on a clip with no window.
        const relT = /^-((?:\d+(?:\.\d+)?))s$/.exec(String((req.query || {}).t || '').trim());
        const relDur = Number(row.duration_seconds);
        if (relT && ready && Number.isFinite(relDur) && relDur > 0) {
            const q = new URLSearchParams(req.query);
            q.delete('v');   // the watch path already carries ?v=; the copied query must not repeat it
            q.set('t', String(Math.min(relDur, Math.max(0, Math.round((relDur - Number(relT[1])) * 1000) / 1000))));
            return res.redirect(302, `${watchPath}${watchPath.includes('?') ? '&' : '?'}${q.toString()}`);
        }
        if (ready && !own) await up.view(row);
        // Listed = ready and effectively Everyone-accessible right now (re-check): the sharing row
        // decides when there is one (fail-closed in the helper), else the legacy bit. This one
        // decision drives indexing, the page cache and the VideoObject structured data alike.
        // Resolved independently of the cuts helper (20:53) and fail-closed: without a sharing
        // lookup the legacy bit alone never lists an upload, helper or not.
        const effPublic = await effectivePublic(row);
        const listed = ready && row.state === 'active' && effPublic;
        const channel = row.owner_username;
        // What this video is (the market outcomes): an upload, the day it was uploaded, how long it is, how many people
        // watched it. The channel is in the byline under the title.
        const what = whatItIs({
            kind: 'upload',
            publishedAt: row.created_at,
            durationSeconds: row.duration_seconds,
            views: Number(row.views) || 0,
        });
        const thumb = httpsUrl(row.thumbnail_url);
        const commentsHtml = await uploadThread(req, row, watchPath);
        if (row.status === 'processing') res.set('Refresh', '15');   // the page reloads itself until Media is done
        // Playlists (kind upload, by seq): a ready video anyone else may watch can be saved, and ?list= plays the next one.
        const saveForm = ready && row.state === 'active' && row.visibility !== 'private' && playlistForm ? await playlistForm(req, 'upload', row.seq) : '';
        const inList = upNext ? await upNext(req, 'upload', row.seq) : { html: '', nextUrl: null };
        const nextAttr = inList.nextUrl ? html` data-ovv-next="${inList.nextUrl}"` : '';
        // The AI cut (server/video/cut.js): the owner's panel, and the original an edited copy came from.
        const cutsOn = Boolean(own && ctx.videoCuts && ctx.videoCuts.enabled && ready && row.state === 'active' && !row.edited_from);
        // A viewer's clip of a public upload (M39): the owner keeps Studio; anyone signed in may cut
        // up to the clip cap from a public original, credited to them as a private copy of their own.
        const clipCap = (ctx.config.videoCuts && ctx.config.videoCuts.clipMaxSeconds) || 60;
        const viewerClip = ready && row.state === 'active' && !row.edited_from && effPublic && !own && ctx.videoCuts && ctx.videoCuts.enabled;
        // Clip the best moment (M41): the top-scored AI highlight as a one-tap clip for the same
        // signed-in viewer the manual Clip form serves. The label rounds; the submitted seconds are
        // exact. When the best moment itself is longer than the endpoint accepts there is no button
        // (never a truncated or substituted pick).
        const fmtSpan = (s) => { const n = Math.max(0, Math.floor(Number(s) || 0)); const h = Math.floor(n / 3600); const m = Math.floor((n % 3600) / 60); return h ? `${h}:${String(m).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}` : `${m}:${String(n % 60).padStart(2, '0')}`; };
        const exactSec = (v) => String(Math.round(Math.max(0, Number(v) || 0) * 1000) / 1000);
        const bestHighlight = (() => {
            if (!viewerClip || !signedIn(req) || !aiDone || !Array.isArray(ai.highlights) || !row.duration_seconds) return null;
            if (ctx.videoCuts.sourceEligible && !ctx.videoCuts.sourceEligible(row)) return null;
            const dur = Number(row.duration_seconds);
            const top = ai.highlights
                .map((h) => ({ start: Math.max(0, finiteScalar(h.start) ?? NaN), end: Math.min(dur, finiteScalar(h.end) ?? NaN), score: Number(h.score) || 0 }))
                .filter((h) => Number.isFinite(h.start) && Number.isFinite(h.end) && h.end - h.start >= 3 && h.start < dur)
                .sort((a, b) => (b.score - a.score) || (a.start - b.start))[0];
            return top && top.end - top.start <= clipCap ? { start: top.start, end: top.end } : null;
        })();
        const bestClipForm = bestHighlight ? html`<form class="ovv-best-clip" method="post" action="/u/${row.id}/clip"><input type="hidden" name="start" value="${exactSec(bestHighlight.start)}"><input type="hidden" name="end" value="${exactSec(bestHighlight.end)}"><button class="ovv-btn" type="submit" title="Clip the best moment (${fmtSpan(bestHighlight.start)}–${fmtSpan(bestHighlight.end)}), ${clipCap} seconds at most"><i class="ovg-fill" data-ov-icon="scissors" aria-hidden="true"></i> Clip the best moment · ${fmtSpan(bestHighlight.start)}–${fmtSpan(bestHighlight.end)}</button></form>` : '';
        const clipForm = !viewerClip ? '' : signedIn(req)
            ? actionMenu({ icon: 'scissors', label: 'Clip', title: `Make a clip of up to ${clipCap} seconds`, cls: 'ovv-clipper', body: html`<p class="ovv-pop-title">Make a clip</p>
<form class="ovv-owner-form" method="post" action="/u/${row.id}/clip">
<div class="ovv-clip-times">
<label class="ovv-field"><span>Start</span><input name="start" type="text" inputmode="numeric" placeholder="0:00" pattern="[0-9:.]{1,12}" required></label>
<label class="ovv-field"><span>End</span><input name="end" type="text" inputmode="numeric" placeholder="0:30" pattern="[0-9:.]{1,12}" required></label>
</div>
<p class="ovv-fine">Up to ${clipCap} seconds${row.duration_seconds ? `, within ${durationLabel(row.duration_seconds)}` : ''}. Times are m:ss or h:mm:ss. The clip is yours, private until you publish it.</p>
<button class="ovv-btn ovv-btn--primary" type="submit"><i class="ovg-fill" data-ov-icon="scissors" aria-hidden="true"></i> Make clip</button>
</form>` })
            : html`<a class="ovv-btn" href="/auth/login?next=${encodeURIComponent(req.originalUrl)}" title="Sign in to make a clip of up to ${clipCap} seconds"><i class="ovg-fill" data-ov-icon="scissors" aria-hidden="true"></i> Clip</a>`;
        const cuts = cutsOn ? await ctx.videoCuts.forUpload(row) : [];
        const cutBusy = cuts.some((c) => ['queued', 'measuring', 'rendering'].includes(c.status));
        const reel = cutsOn ? await ctx.videoCuts.highlightsPlan(row) : null;
        const original = own && row.edited_from ? await up.byId(row.edited_from) : null;
        if (cutBusy) res.set('Refresh', '15');
        // The description search results and share cards show: the uploader's own words when they say enough. A short one
        // ("Wheeeee", SEO audit 11-03) is kept and followed by the AI's overview when there is one, or by who made the
        // video, when and how long it is, so the snippet says what the page is.
        const said = String(row.description || '').trim();
        const { lengthWords, dayLabel } = require('./watch-ui');
        const madeBy = `A video by @${channel || 'someone'} on OpenVibe.Video${dayLabel(row.created_at) ? `, uploaded ${dayLabel(row.created_at)}` : ''}${lengthWords(row.duration_seconds) ? `, ${lengthWords(row.duration_seconds)} long` : ''}.`;
        const about = said.length >= 50 ? said.slice(0, 300)
            : [said ? `${said.replace(/[\s.!?…]+$/u, '')}.` : '', aiDone && ai.overview && !isFactsOverview(ai.overview) ? String(ai.overview).trim() : madeBy].filter(Boolean).join(' ').slice(0, 300);
        // 4.x (the owner's phone, 11-18: "Unlisted or public?", "so much crap", "can't edit", "not sleek like YouTube",
        // "needs … more from this user … sections that help SEO and discovery", "transcripts and AI overview and chapters …
        // should apply to all videos"): the upload's page is the recording's page. The title with who can see it and Edit
        // under it for the owner; one row of actions (Save, Share, More: Watch together, Ask your agent); the description
        // box with the facts, the words and the AI summary; chapters and the transcript beside the player; More from the
        // channel and related videos down the side. Edit opens the panel under the player: title, description, who can see
        // it, the AI's edited copies and Studio.
        // Likes (11-18): an upload is liked like a recording, by its number.
        const likes = ready && likeButton && likesOf ? await likesOf(req, 'upload', row.seq).catch(() => null) : null;
        const aiSummary = aiDone && ai.overview && !isFactsOverview(ai.overview) ? String(ai.overview).trim() : '';
        const lines = aiDone ? transcriptLines(ai.segments) : [];
        // Offered only where /u/:id/download serves: a ready, active upload. One hidden after reports still plays for
        // its owner and staff, but its files are refused (404), so neither Download nor More's Download row leads there.
        const dlMenu = ready && row.state === 'active' ? downloadMenu({ kind: 'upload', id: row.id, item: { ...row, file_size: row.size_bytes, username: row.owner_username, thumbnail_url: null }, has: { transcript: lines.length, chapters: chapterList.length, chapterSource: chaptersOwn ? 'set by the creator' : 'made by AI' } }) : '';
        const side = ready ? companion({ kind: 'upload', id: row.id, watchId: row.watch_id || null, chat: null, chapters: chapterList,
            transcript: lines, long: Number(row.duration_seconds) >= 3600, downloads: false,
            lineClip: viewerClip && signedIn(req) && ctx.videoCuts.sourceEligible(row) && Number.isFinite(Number(row.duration_seconds)) && Number(row.duration_seconds) > 0 ? { action: `/u/${row.id}/clip`, cap: clipCap, duration: Number(row.duration_seconds) || null } : null,
            notes: { chapters: chaptersOwn ? 'From your chapters' : 'Made by AI from the video', transcript: 'Written by AI from the audio — it can be wrong' } }) : null;
        const channelRows = ready && channel ? await up.channel(channel, 49).catch(() => []) : [];
        const channelCount = channelRows.length + (channelRows.some((x) => x.id === row.id) || !listed ? 0 : 1);
        const moreRows = channelRows.filter((x) => x.id !== row.id).slice(0, 8);
        // What the box says when nobody wrote a description: the summary, else the video's first words, in quotes.
        const firstWords = lines.length ? lines.slice(0, 3).map((l) => l.text).join(' ').replace(/\s+/g, ' ').trim() : '';
        const opening = firstWords ? `“${firstWords.length > 170 ? `${firstWords.slice(0, 168).replace(/\s+\S*$/, '')}…` : firstWords}”` : '';
        const livePublic = String((ctx.config.video && ctx.config.video.livePublicUrl) || 'https://openvibe.live').replace(/\/+$/, '');
        const relatedRows = ready ? await relatedTo(row, moreRows, 8).catch(() => []) : [];
        const sideCards = (id, title, rows, link) => (rows.length ? html`<section class="ovv-panel ovv-also" aria-labelledby="${id}"><header class="ovv-panel-head"><h2 id="${id}">${title}</h2>${link || ''}</header><div class="ovv-grid ovv-grid--side ovv-rail">${rows.map(uploadCard)}</div></section>` : '');
        // Fresh row + audience right before the public metadata goes out (21:44): a revocation
        // that landed while this page rendered (thread, channel rows, related lookups above)
        // must not leave an indexable VideoObject, an og:image or a shared-cacheable page.
        // Fail closed: a row that cannot be re-read lists nothing.
        // One snapshot for the fresh row AND the share row (02:37): the radio's
        // visibility and the form's revision token must come from the same instant,
        // or a flip between the two reads pairs a stale Public radio with the
        // current Private token and the save undoes the privacy change.
        let freshRow = null;
        let shareNow = null;
        try {
            const snap = await ctx.s.db.tx(async (t) => {
                const fr = await t.maybe('SELECT * FROM video_uploads WHERE id = $1', [row.id]);
                const sh = fr && ctx.sharing ? await t.maybe('SELECT * FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3', [ctx.sharing.SERVICE || 'mediahub', 'video', String(fr.id)]) : null;
                return { fr, sh };
            }, { isolation: 'repeatable read' });
            freshRow = snap.fr;
            shareNow = snap.sh;
        } catch { freshRow = null; }
        // ONE final audience decision (01:55) drives access AND every piece of metadata:
        // the share row read once (legacy bit only when no row), fail-closed when the lookup
        // itself fails. Two reads could disagree mid-flip -- page allowed by the second
        // while the first's public verdict shipped indexable JSON-LD and public caching.
        let audienceNow = null;
        if (freshRow) {
            audienceNow = ctx.sharing ? (shareNow ? shareNow.audience : (freshRow.visibility === 'unlisted' ? 'link' : freshRow.visibility)) : (freshRow.visibility === 'unlisted' ? 'link' : freshRow.visibility);
        }
        // The audience revision this form was built from (02:29): the share row's own
        // revision (legacy rows: their visibility). The manage POST refuses an audience
        // change carrying an older token, so a stale form can never undo a concurrent
        // privacy change -- it saves the metadata only.
        const audRevNow = shareNow ? `${shareNow.audience}:${shareNow.revision}` : `legacy:${freshRow ? freshRow.visibility : ''}`;
        const listedNow = Boolean(freshRow && freshRow.state === 'active' && freshRow.status === 'ready' && audienceNow === 'public');
        // The badge and radio show the CURRENT audience, never the legacy column
        // (05:56): the column can diverge from the share row, and a Public radio on
        // an unlisted video would publish it on a title-only save.
        const visNow = audienceNow === 'link' ? 'unlisted' : audienceNow === 'public' ? 'public' : 'private';
        // A Specific-people video keeps the audience select for EVERY manager (owner
        // or staff, 06:06): the visibility radios have no people choice, so mapping
        // people to the Private radio made a staff title save submit Private and
        // revoke every invitee. The select preserves the existing audience by default.
        // The final authorization decides the response itself (22:03): a guest whose access
        // was revoked mid-render gets the plain 404, never this rendered page. Link
        // audiences still watch (unlisted, unindexed above); the owner/staff keep their page.
        // Access AND audience come from this one decision (02:06): an invited "Specific
        // people" viewer (audience 'people', not manage) still watches — canView re-checks
        // their membership now, failing closed — while the page stays noindex/no-store
        // because listedNow is false for every audience but 'public'.
        // Management is derived from the FRESH row too (02:17): the owner/staff
        // bits above were computed from the row as first read, so an ownership
        // change mid-render would otherwise carry the old owner's controls --
        // and page access -- into this response.
        const ownNow = Boolean(freshRow && who.requester && freshRow.owner === who.requester);
        const manageNow = ownNow || who.staff;
        const staffOnly = manageNow && !ownNow;
        let mayWatchNow = false;
        if (freshRow && freshRow.state !== 'removed') {
            if (manageNow) mayWatchNow = true;
            else if (freshRow.state === 'active' && freshRow.status === 'ready') {
                if (audienceNow === 'public' || audienceNow === 'link') mayWatchNow = true;
                else if (audienceNow === 'people' && ctx.sharing) mayWatchNow = await ctx.sharing.canView(req.viewer, 'video', freshRow.id).catch(() => false);
            }
        }
        if (!mayWatchNow) return notFound(req, res);
        // Downloads follow the same fresh read (PR #802): an upload hidden while this page rendered still plays for its
        // owner and staff, but /u/:id/download refuses its files, so neither Download nor More's Download row is offered.
        const dlNow = dlMenu && freshRow.status === 'ready' && freshRow.state === 'active' ? dlMenu : '';
        const ownerBar = manageNow ? html`<div class="ovv-ownerbar${staffOnly ? ' is-staff' : ''}" role="group" aria-label="${staffOnly ? 'Staff tools on this video' : 'Your video'}">${staffOnly
            ? html`<span class="ovv-ownerbar-who is-staff"><i class="ovg-fill" data-ov-icon="key" aria-hidden="true"></i> As staff${channel ? html` · <span${markAttr({ username: channel })}>@${channel}</span>'s video` : ''}</span>`
            : html`<span class="ovv-ownerbar-who"><i class="ovg-fill" data-ov-icon="user" aria-hidden="true"></i> Your video</span>`}${visibilityMenu(`/u/${row.id}`, visNow, { audRev: audRevNow, audience: audienceNow })}<span class="ovv-ownerbar-tools">${ownNow && ready && ctx.config.video.profilePin ? pinButton('upload', row.seq) : ''}${editButton('video')}${deleteAction({ action: `/u/${row.id}`, what: 'video' })}</span></div>` : '';
        const studio = ownNow && ready && row.state === 'active' && studioVideoEdit ? html`<a class="ovv-btn" href="${studioEditUrl(row)}"><i class="ovg-fill" data-ov-icon="scissors" aria-hidden="true"></i> Trim and cover in Studio</a>` : '';
        const ownerPanel = manageNow ? html`<details class="ovv-panel ovv-owner" id="manage" data-ovv-draft-scope="${draftScope(req, 'upload', row.id)}"${req.query.edit === '1' ? raw(' open') : ''}><summary><h2 id="h-owner"><i class="ovg-fill" data-ov-icon="pencil" aria-hidden="true"></i> Edit this video</h2><span class="ovv-fine">Title, description, who can see it</span></summary>
<form class="ovv-owner-form" method="post" action="/u/${row.id}/manage"><input type="hidden" name="aud_rev" value="${audRevNow}">
<label class="ovv-field"><span>Title</span><input name="title" type="text" maxlength="120" value="${row.title}" required></label>
<label class="ovv-field"><span>Description</span><textarea name="description" rows="4" maxlength="5000" placeholder="What is it about? Words people search for help them find it.">${row.description}</textarea></label>
${audienceNow === 'people' ? html`<label class="ovv-field"><span>Who can see it</span><select name="audience">${audienceOptions(audienceNow)}</select></label>` : visibilityChoices(visNow)}
<button class="ovv-btn ovv-btn--primary" type="submit">Save changes</button>
</form>
${aiSummary && aiSummary !== row.description ? html`<form class="ovv-owner-ai" method="post" action="/u/${row.id}/manage"><input type="hidden" name="description" value="${aiSummary}"><p class="ovv-fine"><span class="ovv-ai-chip">AI summary</span> ${aiSummary}</p><button class="ovv-btn ovv-btn--small" type="submit">Use it as the description</button></form>` : ''}
${aiDone && ai.segments && ai.segments.length ? html`<form class="ovv-owner-form" method="post" action="/u/${row.id}/captions/translate"><label class="ovv-field"><span>Translate the captions</span><input name="lang" type="text" size="10" maxlength="35" placeholder="es" required></label><p class="ovv-fine">Queue a translation of this video's captions (for example <code>es</code> or <code>pt-BR</code>). It runs in the background and the translated track joins the captions menu once it is ready.</p><button class="ovv-btn ovv-btn--small" type="submit">Queue translation</button></form>` : ''}
${manageNow && ready && row.state === 'active' ? html`<form class="ovv-owner-form" method="post" action="/u/${row.id}/chapters"><label class="ovv-field"><span>Chapters</span><textarea name="chapters_text" rows="6" maxlength="20000" placeholder="0:00 First chapter">${chapterList.map((c) => `${fmtChapterTime(c.offset_seconds)} ${c.description}`).join('\n')}</textarea></label><p class="ovv-fine">One chapter per line: the time, then the title (for example <code>12:30 Building the robot</code>). Saving replaces the automatic chapters on the watch page, the seek bar and the downloads. Leave it empty and save to remove yours and go back to automatic.</p><button class="ovv-btn ovv-btn--small" type="submit">Save chapters</button></form>` : ''}
${studio ? html`<p class="ovv-owner-studio">${studio}</p>` : ''}
${cutsOn && ownNow ? cutPanel(row, cuts, cutBusy, reel) : ''}
</details>` : '';
        const moment = listedNow ? momentAt(chapterList, req.query.t, lines) : null;
        return page(req, res, {
            // The uploader's AI training switch (server/ai-training.js): their row's owner, user:usr_….
            people: [ownerSubject(row.owner)],
            index: listedNow, noindex: !listedNow,
            ...(listedNow ? {} : { cache: cache.htmlHeaders({ private: true }) }),
            title: moment ? `${moment.title} — ${row.title}` : row.title,
            styles: ['kit.css', 'thread.css', 'thread-inline.css'],
            localStyles: [],
            description: moment ? (moment.excerpt ? `${moment.title}: ${moment.excerpt}` : moment.title) : about,
            canonical: moment ? `${ctx.config.video.url}${watchPath}${watchPath.includes('?') ? '&' : '?'}t=${moment.start}` : `${ctx.config.video.url}${watchPath}`,
            ...(listedNow && thumb ? { image: thumb, ogType: 'video.other' } : {}),
            ...(listedNow ? { jsonLd: [videoLd({ base: ctx.config.video.url, path: watchPath, item: { ...row, ...(vod || {}), username: row.owner_username, display_name: channel, view_count: row.views }, title: row.title, description: about, chapterList })] } : {}),
            sharedScripts: ready ? ['ov-thread.js'] : [],
            // The owner/staff Edit (and Delete) controls render before processing finishes, so their script must
            // load then too; comments only exist once the video is ready.
            scripts: ready ? ['js/video.js', 'js/comments.js'] : manageNow ? ['js/video.js'] : [],
            player: !!(ready && vod),
            body: html`<div class="ovv-watch ovv-watch--vod ovv-watch--upload">
<div class="ovv-col ovv-col--main">
<div class="ovv-stage">
${req.query.saved === '1' ? notice('Saved.', 'ok') : ''}${req.query.aud === 'stale' ? notice(`Who can see it was changed elsewhere, so that part was not saved.${req.query.saved === '1' ? ' Your title and description were.' : ''}`, 'warn') : ''}${req.query.reported === '1' ? notice('Thanks: the report reached OpenVibe staff.', 'ok') : ''}${req.query.chapters === 'saved' ? notice('Your chapters are saved.', 'ok') : ''}${req.query.chapters === 'cleared' ? notice('Your chapters were removed; the automatic chapters are back.', 'ok') : ''}
${row.state === 'hidden' ? notice('Hidden after reports: only you and OpenVibe staff can see it until staff decide.', 'warn') : ''}
${row.visibility === 'private' && ready ? notice('Private: only you (and OpenVibe staff) can see this video.', 'info') : ''}
${original && original.state !== 'removed' ? html`<p class="ovv-fine ovv-edited-from">An edited copy of <a href="${original.watch_id ? `/watch?v=${original.watch_id}` : `/u/${original.id}`}">${original.title}</a>, made by the AI cut.</p>` : ''}
${ready && vod ? html`<div class="ovv-player-wrap"><video class="ovv-player" data-ov-player controls preload="metadata" playsinline${thumb ? html` poster="${`${thumb}?w=1280&fmt=webp`}" data-ov-thumb="${`${thumb}?w=32&fmt=webp`}" data-ov-ambient` : ''} src="${fileOf(vod) || ''}" data-ovv-video${nextAttr}${hlsAttrs(vod)}>${tracks}</video></div>`
        : html`<div class="ovv-player-wrap ovv-processing" role="status">${row.status === 'processing' ? html`<p><span class="ov-mark" data-state="busy" data-size="18" data-tone="ink" aria-hidden="true"></span> Processing: OpenVibe.Media is making it playable. This page reloads by itself.</p>`
            : row.status === 'failed' ? html`<p>This upload could not be processed. ${row.error || ''}</p>`
                : html`<p>The upload stopped before the end (${row.parts_received} of ${row.parts_expected} parts). Upload the file again from <a href="/upload">Upload</a>.</p>`}</div>`}
<div class="ovv-head">
${titleLine('Upload', row.title, ownerBar)}
${momentStrip(moment)}
${what}
<div class="ovv-head-row">
${channel ? html`<div class="ovv-byline"><a class="ovv-avatar" href="/@${channel}" aria-hidden="true" tabindex="-1">${channel.slice(0, 1).toUpperCase()}${/^[A-Za-z0-9_]{1,32}$/.test(channel) ? html`<img src="${ctx.config.networkUrl}/avatar/${channel}" alt="" loading="lazy">` : ''}</a><div class="ovv-byline-text"><span class="ovv-channel-identity" title="@${channel}"><a class="ovv-channel-name" href="/@${channel}"${markAttr({ username: channel })}>@${channel}</a></span><span class="ovv-meta">${channelCount > 48 ? '48+ videos' : `${channelCount} ${channelCount === 1 ? 'video' : 'videos'}`}<span data-ovv-followers="${channel}" hidden></span></span></div>${own ? '' : html`<a class="ovv-btn ovv-follow" href="${livePublic}/@${channel}" data-ovv-follow="${channel}" title="Follow @${channel}"><i class="ovg-fill" data-ov-icon="plus" aria-hidden="true"></i> <span class="ovv-follow-w">Follow</span></a>`}</div>` : ''}
${ready ? html`<div class="ovv-actions-shell"><div class="ovv-actions">${likes ? likeButton(likes, 'upload', row.seq) : ''}${saveForm}${raw(shareButton({ cls: 'ovv-btn', url: `${ctx.config.video.url}${watchPath}`, title: row.title, text: about, image: thumb || '', timeFrom: vod ? '.ovv-player' : null, kind: 'video', id: row.id }))}${dlNow}${clipForm}${bestClipForm}${watchMore({ path: watchPath, kind: 'video', items: [], download: Boolean(dlNow), extras: html`${vod && freshRow ? partyLink(watchPath, row.title, vod, { ...freshRow, visibility: visNow }) : ''}${raw(askAgent({ text: `About the video “${row.title}” on OpenVibe.Video (${ctx.config.video.url}${watchPath}): ` }))}` })}</div></div>` : ''}
</div>
</div>
</div>
${ownerPanel}
${watchAbout({ related: [row.title, ...(aiDone && Array.isArray(ai.tags) ? ai.tags.filter((t) => typeof t === 'string' && t).slice(0, 4) : [])].filter(Boolean).join(' '), facts: watchFacts(row.views, row.created_at, row.duration_seconds, row.visibility), description: said || aiSummary || opening || (manageNow ? 'No description yet: add one with Edit.' : 'No description yet.'), ai: said ? aiSummary : '', path: watchPath, chapters: [], tags: aiDone && Array.isArray(ai.tags) ? ai.tags.filter((t) => typeof t === 'string' && t).slice(0, 12) : [],
        from: html`${!said && manageNow ? html`<p class="ovv-about-from"><a href="#manage" data-ovv-open="manage">Add a description</a>: the words people search for help them find it.</p>` : ''}${manageNow && ready && ai && (ai.status === 'queued' || ai.status === 'running') ? html`<p class="ovv-about-from">Captions, chapters and a summary are being made by OpenVibe.AI.</p>` : ''}` })}
<section class="ovv-panel ovv-comments">${commentsHtml}</section>
${!own && ready ? html`<details class="ovv-panel ovv-report"><summary>Report this video</summary>
<form method="post" action="/u/${row.id}/report">
<fieldset><legend>What is wrong?</legend>${Object.entries(REASON_TEXT).map(([k, t]) => html`<label class="ovv-radio"><input type="radio" name="reason" value="${k}" required> ${t}</label>`)}</fieldset>
<label class="ovv-field"><span>Anything staff should know (optional)</span><textarea name="note" rows="2" maxlength="1000"></textarea></label>
<button class="ovv-btn" type="submit">Send the report</button>
<p class="ovv-fine">A child-safety report hides the video at once; three reports hide it until staff decide.</p></form></details>` : ''}
</div>
<aside class="ovv-col ovv-col--side">
${side || ''}
${inList.html}
${sideCards('h-more', channel ? `More from @${channel}` : 'More from this channel', moreRows, channel ? html`<a class="ovv-panel-link" href="/@${channel}">All videos</a>` : '')}
${sideCards('h-related', 'Related videos', relatedRows, html`<a class="ovv-panel-link" href="/">More</a>`)}
</aside>
</div>`,
        });
    }

    /** Videos like this one for its side (anyone may see them): public ones whose titles share its words, most watched
     *  first, then the newest; never this one, nor those already under More from the channel. */
    async function relatedTo(row, already = [], limit = 8) {
        const skip = new Set([row.id, ...already.map((x) => x.id)]);
        const words = [...new Set((String(row.title || '').toLowerCase().match(/[a-z0-9]{4,}/g) || []).filter((w) => !RELATED_STOP.has(w)))].slice(0, 6);
        const out = [];
        if (words.length) {
            const hits = await ctx.s.db.many(`SELECT * FROM video_uploads WHERE visibility = 'public' AND status = 'ready' AND state = 'active' AND id <> $1
                AND (${words.map((_, i) => `lower(title) LIKE $${i + 2}`).join(' OR ')}) ORDER BY views DESC, id DESC LIMIT ${limit * 2}`, [row.id, ...words.map((w) => `%${w}%`)]);
            for (const x of hits) if (!skip.has(x.id) && out.length < limit) { out.push(x); skip.add(x.id); }
        }
        if (out.length < limit) for (const x of await up.latest(limit * 3)) if (!skip.has(x.id) && out.length < limit) { out.push(x); skip.add(x.id); }
        return out;
    }

    // The AI's transcript and chapters as WebVTT tracks, for whoever may see the video.
    async function aiOf(req) {
        const row = await up.byId(req.params.id);
        if (!await maySeeUpload(req, row) || row.status !== 'ready') return null;
        const ai = await ctx.videoAi.forUpload(row);
        return ai && (ai.status === 'done' || (Array.isArray(ai.segments) && ai.segments.length)) ? { row, ai } : null;
    }
    // Canonical capped tags via ai-edit (Review 6); the regex is the never-crashes fallback.
    const cleanLang = (v) => (ctx.videoAi && ctx.videoAi.canonicalLang ? ctx.videoAi.canonicalLang(v) : (/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(String(v || '')) ? String(v) : null));
    const langBase = (v) => String(v || '').split('-')[0].toLowerCase();
    /** ONE final authority read for an upload track (21:53, 22:21, 23:30): re-read AFTER
     *  the AI read/fetch, and the same fresh row + share read decides BOTH whether bytes
     *  serve and whether they may be shared-cached -- a revocation that lands while
     *  forUpload/translationsFor are in flight must not ship guest bytes on the entry-time
     *  allow, and the cache label must never come from a different (staler or later) read
     *  than the serve decision. Public serves anyone and is cacheable only anonymously;
     *  link serves anyone with the link but is never cacheable; people/private serves only
     *  a signed-in viewer canView admits; a failed lookup fails closed for everyone but
     *  the owner/staff. `mine` (owner or staff on the FRESH row) gates paid-work enqueue. */
    async function trackDecision(req, row) {
        const deny = { serve: false, cacheable: false, mine: false };
        const fresh = row && row.id ? await up.byId(row.id).catch(() => null) : null;
        if (!fresh || fresh.state === 'removed') return deny;
        const who = whoOf(req);
        const mine = Boolean(who.requester && fresh.owner === who.requester) || who.staff;
        if (mine) return { serve: true, cacheable: false, mine, people: peopleFor('upload', fresh) };
        if (fresh.state !== 'active' || fresh.status !== 'ready') return deny;
        if (ctx.sharing) {
            let share;
            try { share = await ctx.sharing.shareOf('video', fresh.id); } catch { return deny; }
            if (share) {
                if (share.audience === 'public') return { serve: true, cacheable: !signedIn(req), mine, people: peopleFor('upload', fresh) };
                if (share.audience === 'link') return { serve: true, cacheable: false, mine, people: peopleFor('upload', fresh) };
                const serve = Boolean(signedIn(req) && await ctx.sharing.canView(req.viewer, 'video', fresh.id).catch(() => false));
                return { serve, cacheable: false, mine, people: peopleFor('upload', fresh) };
            }
        }
        const serve = up.canSee(fresh, who);
        return { serve, cacheable: serve && !signedIn(req) && fresh.visibility === 'public', mine, people: peopleFor('upload', fresh) };
    }
    r.get('/u/:id/captions.vtt', async (req, res) => {
        const x = await aiOf(req);
        if (!x || !x.ai.segments.length) return notFoundVtt(req, res);
        const lang = cleanLang(req.query && req.query.lang);
        const sourceBase = langBase(x.ai.language || 'en');
        if (!lang || langBase(lang) === sourceBase) {
            const decided = await trackDecision(req, x.row);
            if (!decided.serve) return notFoundVtt(req, res);
            return sendVtt(res, renderCaptionsVtt(x.ai.segments), !decided.cacheable, keptFor(ctx.aiTraining, decided.people));
        }
        // A GET never queues generation (00:25): translation is paid work, so a cold
        // language answers 404 here however authorized the reader is -- generation is
        // queued only by the explicit owner/staff POST below, and the sweep rechecks
        // authority + revision before spending. Warm rows still serve as before.
        const pre = await trackDecision(req, x.row);
        if (!pre.serve) return notFoundVtt(req, res);
        const segs = ctx.videoAi && ctx.videoAi.translationsFor ? await ctx.videoAi.translationsFor(x.row, x.ai, lang, { mayQueue: false }).catch(() => null) : null;
        if (!segs || !segs.length) return notFoundVtt(req, res);
        const decided = await trackDecision(req, x.row);
        if (!decided.serve) return notFoundVtt(req, res);
        return sendVtt(res, renderCaptionsVtt(segs), !decided.cacheable, keptFor(ctx.aiTraining, decided.people));
    });
    // The explicit translation ask (00:25): only the upload's owner or staff may queue
    // generation, on the final decision's say-so; everyone else gets the plain 404.
    r.post('/u/:id/captions/translate', mustSignIn('here', 'Sign in to translate captions.'), async (req, res) => {
        const x = await aiOf(req);
        if (!x || !x.ai.segments.length) return notFoundVtt(req, res);
        const decided = await trackDecision(req, x.row);
        if (!decided.serve || !decided.mine || !signedIn(req)) return notFoundVtt(req, res);
        // Every session-authenticated write here takes the same-origin guard (01:31), not
        // just form bodies: a cross-site page riding this session must not spend AI budget
        // as the owner. The owner's panel form (urlencoded/multipart) additionally lands
        // back on the watch page; programmatic same-origin callers keep the JSON answers.
        if (!sameSite(req, res, `/u/${x.row.id}`)) return undefined;
        const formPost = Boolean(req.is && (req.is('application/x-www-form-urlencoded') || req.is('multipart/form-data')));
        const lang = cleanLang((req.query && req.query.lang) || (req.body && req.body.lang));
        if (!lang || langBase(lang) === langBase(x.ai.language || 'en')) {
            if (formPost) return page(req, res, { title: 'Not queued', body: html`<h1>Not queued</h1><p>A translation language is required, and it must differ from the captions language.</p><p><a href="/u/${x.row.id}">Back to the video</a></p>` }, 422);
            return res.status(400).json({ error: 'a translation language is required' });
        }
        const segs = ctx.videoAi && ctx.videoAi.translationsFor ? await ctx.videoAi.translationsFor(x.row, x.ai, lang, { mayQueue: true }).catch(() => null) : null;
        // null means no job was queued (AI off, or the queue refused the row): never call that queued.
        if (!segs) {
            if (formPost) return page(req, res, { title: 'Not queued', body: html`<h1>Not queued</h1><p>Translation is unavailable right now, so nothing was queued.</p><p><a href="/u/${x.row.id}">Back to the video</a></p>` }, 503);
            return res.status(503).json({ error: 'translation unavailable' });
        }
        if (formPost) return res.redirect(303, draftSavedPath(`/u/${x.row.id}`, req.body, ['lang']));
        return segs.length ? res.json({ ready: true, lang }) : res.status(202).json({ queued: true, lang });
    });
    r.get('/u/:id/chapters.vtt', async (req, res) => {
        const row = await up.byId(req.params.id);
        if (!row || row.state === 'removed' || row.status !== 'ready' || !await maySeeUpload(req, row)) return notFoundVtt(req, res);
        const set = await uploadChaptersFor(row);
        if (!set.chapters.length) return notFoundVtt(req, res);
        const decided = await trackDecision(req, row);
        if (!decided.serve) return notFoundVtt(req, res);
        return sendVtt(res, renderChaptersVtt(set.chapters, row.duration_seconds), !decided.cacheable, keptFor(ctx.aiTraining, decided.people));
    });
    // The creator's chapters (M38 for uploads): lines of "mm:ss Title"; empty clears back to the AI chapters.
    // Only the upload's owner or staff may save them, behind the same same-site form checks as Manage.
    r.post('/u/:id/chapters', mustSignIn('here', 'Sign in to edit chapters.'), async (req, res) => {
        const row = await up.byId(req.params.id);
        const who = whoOf(req);
        if (!row || row.state === 'removed' || !(row.owner === who.requester || who.staff)) return notFound(req, res);
        if (!sameSite(req, res, `/u/${row.id}`)) return undefined;
        if (row.status !== 'ready' || row.state !== 'active') return notFound(req, res);
        const text = String((req.body && req.body.chapters_text) || '');
        const clear = !text.trim();
        const parsed = clear ? null : parseChaptersText(text, row.duration_seconds);
        if (parsed && parsed.error) {
            return page(req, res, { title: 'Chapters not saved', body: html`<h1>Those chapters were not saved</h1>${notice(parsed.error, 'bad')}<p><a class="ovv-btn" href="/u/${row.id}">Go back</a></p>` }, 400);
        }
        try {
            await ctx.s.db.tx(async (db) => {
                if (clear) {
                    await db.exec('DELETE FROM video_upload_chapters WHERE upload_id = $1', [row.id]);
                } else {
                    await db.exec('INSERT INTO video_upload_chapters (upload_id, chapters, updated_by, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (upload_id) DO UPDATE SET chapters = EXCLUDED.chapters, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at',
                        [row.id, JSON.stringify(parsed.chapters), who.requester, ctx.s.iso()]);
                }
                if (ctx.videoAi && typeof ctx.videoAi.announceChapters === 'function') await ctx.videoAi.announceChapters(row.id, db);
            });
        } catch {
            return page(req, res, { title: 'Chapters not saved', body: html`<h1>Those chapters were not saved</h1>${notice('Unable to save your chapter changes. Please try again.', 'bad')}<p><a class="ovv-btn" href="/u/${row.id}">Go back</a></p>` }, 503);
        }
        return res.redirect(303, draftSavedPath(`/u/${row.id}?chapters=${clear ? 'cleared' : 'saved'}`, req.body, ['chapters_text']));
    });

    const commentFailure = (req, res, row, err) => page(req, res, { title: 'Comment not sent',
        body: html`<h1>Comment not sent</h1><p>${err.message}</p><p><a href="${row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${row.id}`}#comments">Go back</a></p>`,
    }, err.status && err.status >= 400 && err.status <= 599 ? err.status : 422);
    // Downloads for an upload (M42): the same treatments recordings and clips have had — the file as an
    // attachment (proxied from Media's signed URL, Range passed through), the AI transcript and chapters
    // in every format, the details, and everything but the video in one ZIP. Gated exactly like the watch
    // page; cache policy mirrors downloads.js (viewer-authorized or non-public = private no-store).
    const UPLOAD_EXT = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv' };
    r.get('/u/:id/download/:file', async (req, res) => {
        const row = await up.byId(req.params.id);
        if (!row || row.state === 'removed' || !(await maySeeUpload(req, row))) return notFound(req, res);
        const file = String(req.params.file || '');
        const share = ctx.sharing ? await ctx.sharing.shareOf('video', row.id).catch(() => undefined) : null;
        // The final read decides the bytes, not only the cache header (21:44): if the audience
        // dropped to people-only (or the lookup failed) after the entry gate allowed this
        // request, a guest gets no file, transcript or ZIP -- however `priv` labels the answer.
        {
            const who = whoOf(req);
            const mine = Boolean(who.requester && row.owner === who.requester) || who.staff;
            let allowed = mine;
            if (!allowed && share !== undefined) {
                allowed = share ? (share.audience === 'public' || share.audience === 'link'
                    || Boolean(req.viewer && await ctx.sharing.canView(req.viewer, 'video', row.id).catch(() => false)))
                    : up.canSee(row, who);
            }
            if (!allowed) return notFound(req, res);
        }
        // The last word at the moment of sending (09:46): each send point re-decides from
        // the FRESH upload row + share via trackDecision -- a removal during assembly, a
        // legacy upload switched private, or a public->link flip must refuse the bytes or
        // drop the public cache label, never ride the entry reads.
        const freshDecision = () => trackDecision(req, row);
        const ready = row.status === 'ready' && row.state === 'active';
        const name = fileBase({ ...row, username: row.owner_username }, 'upload');
        const watchPath = row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${row.id}`;
        const seconds = Number(row.duration_seconds) || 0;
        const meta = { ref: { upload_id: row.id }, title: row.title, channel: row.owner_username || null, date: /^\d{4}-\d{2}-\d{2}/.test(String(row.created_at || '')) ? String(row.created_at).slice(0, 10) : null, length: seconds ? durationLabel(seconds) : null, seconds: seconds || null, long: seconds >= 3600, url: `${ctx.config.video.url}${watchPath}`, recordingUrl: null };
        const missing = () => res.status(404).set({ 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex' }).send('Not found');
        const badLink = () => res.status(502).set('Content-Type', 'text/plain; charset=utf-8').send('OpenVibe.Media did not give a download link; try again in a minute.');
        if (file === 'video') {
            if (!ready || !row.media_vod_id) return missing();
            let upstream;
            try {
                const signed = await ctx.media.vodSignedUrl(row.media_vod_id, 3600);
                const rawUrl = signed && signed.ok && signed.data && signed.data.url;
                if (!rawUrl) return badLink();
                const u = new URL(rawUrl);
                const mediaBase = String((ctx.config.media && ctx.config.media.url) || '').replace(/\/+$/, '');
                const url = mediaBase ? `${mediaBase}${u.pathname}${u.search}` : rawUrl;
                upstream = await (ctx.fetchImpl || globalThis.fetch)(url, { headers: req.headers.range ? { Range: String(req.headers.range) } : {}, redirect: 'follow' });
            } catch { return badLink(); }
            if (!upstream.ok && upstream.status !== 206) { try { await upstream.body?.cancel(); } catch { /* gone */ } return badLink(); }
            const decided = await freshDecision();
            if (!decided.serve) { try { await upstream.body?.cancel(); } catch { /* gone */ } return notFound(req, res); }
            res.set({ 'Content-Disposition': disposition(`${name}.${UPLOAD_EXT[row.content_type] || 'mp4'}`), 'Content-Type': upstream.headers.get('content-type') || row.content_type || 'video/mp4', 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff' });
            for (const h of ['content-length', 'content-range', 'accept-ranges']) { const v = upstream.headers.get(h); if (v) res.set(h, v); }
            res.status(upstream.status === 206 ? 206 : 200);
            setTrainingHeader(res, keptFor(ctx.aiTraining, decided.people));
            if (upstream.body) { const { Readable } = require('stream'); return Readable.fromWeb(upstream.body).pipe(res); }
            return res.send(Buffer.from(await upstream.arrayBuffer()));
        }
        const ai = ready ? await ctx.videoAi.forUpload(row) : null;
        const aiDone = Boolean(ai && (ai.status === 'done' || (Array.isArray(ai.segments) && ai.segments.length)));
        const chapterSet = ready ? await uploadChaptersFor(row, ai) : { chapters: [], own: false };
        // Built lazily per file (20:53): a transcript-only read never pays for chapters, and back.
        const loadSegs = () => (aiDone ? transcriptLines(ai.segments) : []);
        const loadChs = () => chapterSet.chapters;
        const infoItem = { ...row, username: row.owner_username, ai_overview: aiDone ? ai.overview : null, view_count: row.views };
        const textFiles = () => {
            const out = [];
            const segs = loadSegs();
            const chs = loadChs();
            if (segs.length) for (const ext of ['txt', 'srt', 'vtt', 'json']) out.push({ name: `${name}.transcript.${ext}`, data: ext === 'vtt' ? renderCaptionsVtt(segs) : transcriptFormats[ext](meta, segs) });
            if (chs.length) out.push({ name: `${name}.chapters.txt`, data: chapterFormats.txt(meta, chs) }, { name: `${name}.chapters.vtt`, data: renderChaptersVtt(chs, seconds) }, { name: `${name}.chapters.json`, data: chapterFormats.json(meta, chs) });
            return out;
        };
        const tr = /^transcript\.(txt|srt|vtt|json)$/.exec(file);
        if (tr) {
            const segs = loadSegs();
            if (!segs.length) return missing();
            const ext = tr[1];
            const decided = await freshDecision();
            if (!decided.serve) return notFound(req, res);
            return sendText(res, !decided.cacheable, `${name}.transcript.${ext}`, ext, ext === 'vtt' ? renderCaptionsVtt(segs) : transcriptFormats[ext](meta, segs), keptFor(ctx.aiTraining, decided.people));
        }
        const ch = /^chapters\.(txt|vtt|json)$/.exec(file);
        if (ch) {
            const chs = loadChs();
            if (!chs.length) return missing();
            const ext = ch[1];
            const decided = await freshDecision();
            if (!decided.serve) return notFound(req, res);
            return sendText(res, !decided.cacheable, `${name}.chapters.${ext}`, ext, ext === 'vtt' ? renderChaptersVtt(chs, seconds) : chapterFormats[ext](meta, chs), keptFor(ctx.aiTraining, decided.people));
        }
        if (file === 'info.json' || file === 'all.zip') {
            if (!ready) return missing();
            const texts = textFiles();
            const listing = Object.fromEntries(texts.map((f) => [f.name.slice(name.length + 1), f.name]));
            const info = infoJson(meta, infoItem, 'upload', { video: `${meta.url}/download/video`, ...listing });
            const decided = await freshDecision();
            if (!decided.serve) return notFound(req, res);
            if (file === 'info.json') return sendText(res, !decided.cacheable, `${name}.info.json`, 'json', info, keptFor(ctx.aiTraining, decided.people));
            texts.push({ name: `${name}.info.json`, data: info });
            const zipMaxBytes = Number(ctx.config && ctx.config.uploadZipMaxBytes) || 8 * 1024 * 1024;
            if (texts.reduce((n, t) => n + Buffer.byteLength(t.data), 0) > zipMaxBytes) return res.status(413).set({ 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex' }).send('Too large');
            return sendText(res, !decided.cacheable, `${name}.zip`, 'zip', zip(texts.map((t) => ({ name: `${name}/${t.name}`, data: t.data }))), keptFor(ctx.aiTraining, decided.people));
        }
        return missing();
    });

    const commentReturn = (row, sort, deleted = null) => {
        const path = row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${row.id}`;
        return `${path}${path.includes('?') ? '&' : '?'}sort=${sort}${deleted ? `&deleted=${deleted}` : ''}#comments`;
    };
    r.post('/u/:id/comments', mustSignIn('here', 'Sign in to comment.'), commentLimit, commentMultipart, async (req, res) => {
        const row = await visibleUpload(req, res, req.params.id);
        if (!row) return undefined;
        if (!sameSite(req, res, commentReturn(row, commentSort(req)))) return undefined;
        if (row.state !== 'active' || row.status !== 'ready') return notFound(req, res);
        try {
            const form = await readCommentForm(req);
            const attachments = [];
            for (const file of form.files) {
                const out = await comments.upload(row, req.viewer.subject, file, req.ip);
                if (!out || !out.attachment) throw new CommentError(503, 'The attachment could not be saved');
                attachments.push(out.attachment);
            }
            await comments.add(row, req.viewer.subject, { message: form.message, parent_id: form.parent_id, attachments }, req.ip);
            return res.redirect(303, commentReturn(row, commentSort(req)));
        } catch (err) { return commentFailure(req, res, row, err); }
    });
    r.post('/u/:id/comments/delete', mustSignIn('here', 'Sign in to remove a comment.'), commentLimit, async (req, res) => {
        const row = await visibleUpload(req, res, req.params.id);
        if (!row) return undefined;
        if (!sameSite(req, res, commentReturn(row, commentSort(req)))) return undefined;
        const id = String(req.body.comment_id || '');
        if (!/^\d{1,15}$/.test(id)) return notFound(req, res);
        try {
            const out = await comments.remove(row, req.viewer.subject, isStaff(req) || row.owner === ownerOf(req), id, req.ip);
            // Its author's delete can be undone for two minutes (Community answers how): the page shows an Undo bar.
            return res.redirect(303, commentReturn(row, commentSort(req), out && out.undo ? id : null));
        } catch (err) { return commentFailure(req, res, row, err); }
    });

    // Undo a comment's delete (plan §U.2): its author, from the bar the delete left; Community checks it is theirs.
    r.post('/u/:id/comments/restore', mustSignIn('here', 'Sign in to bring a comment back.'), commentLimit, async (req, res) => {
        const row = await visibleUpload(req, res, req.params.id);
        if (!row) return undefined;
        if (!sameSite(req, res, commentReturn(row, commentSort(req)))) return undefined;
        const id = String(req.body.comment_id || '');
        if (!/^\d{1,15}$/.test(id)) return notFound(req, res);
        try {
            await comments.restore(req.viewer.subject, id, req.ip);
            return res.redirect(303, commentReturn(row, commentSort(req)));
        } catch (err) { return commentFailure(req, res, row, err); }
    });

    r.post('/u/:id/manage', mustSignIn('here'), async (req, res) => {
        const row = await up.byId(req.params.id);
        const who = whoOf(req);
        if (!row || row.state === 'removed' || !(row.owner === who.requester || who.staff)) return notFound(req, res);
        if (!sameSite(req, res, `/u/${row.id}`)) return undefined;
        const b = req.body || {};
        const saved = [];
        try {
            // Audience revision guard (02:29): a form built before a concurrent privacy
            // change must not undo it. Stale token -> metadata saves, audience does not.
            let audStale = false;
            let audienceUnchanged = false;
            if (b.visibility !== undefined || b.audience !== undefined) {
                if (b.aud_rev === undefined) audStale = true;   // no revision, no audience change (02:58)
                else {
                    const cur = ctx.sharing ? await ctx.sharing.shareOf('video', row.id).catch(() => null) : null;
                    const curToken = cur ? `${cur.audience}:${cur.revision}` : `legacy:${row.visibility}`;
                    audStale = String(b.aud_rev) !== curToken;
                    // Both the modern select and the legacy radios submit their selected audience
                    // on a metadata-only edit. An unchanged valid value does not need permission
                    // to change sharing; a different or invalid value still takes the normal path.
                    const validVisibility = b.visibility === undefined || VISIBILITY.includes(b.visibility);
                    const desired = b.audience !== undefined ? b.audience : validVisibility ? audienceOf(b.visibility) : null;
                    audienceUnchanged = !audStale && validVisibility && desired === (cur ? cur.audience : audienceOf(row.visibility));
                }
            }
            // Separate saves (02:37): metadata first, then the audience under its
            // revision -- a ShareError from the atomic audience write means the
            // audience moved since the form was built; the metadata already saved.
            await up.update(row, { title: b.title, description: b.description });
            if (b.title !== undefined) saved.push('title');
            if (b.description !== undefined) saved.push('description');
            if (!audStale && !audienceUnchanged && (b.visibility !== undefined || b.audience !== undefined)) {
                try {
                    await up.update(row, { visibility: b.visibility, audience: b.audience, audienceRev: b.aud_rev, actor: { subject: String(who.requester || '').replace(/^user:/, ''), staff: who.staff } });
                } catch (aerr) {
                    if (aerr instanceof ShareError && (aerr.code === 'share.audience_changed' || aerr.code === 'share.changed' || aerr.status === 412)) audStale = true;
                    else throw aerr;
                }
            }
            if (audStale) return res.redirect(303, draftSavedPath(`/u/${row.id}?${saved.length ? 'saved=1&' : ''}aud=stale`, b, saved));
            if (b.audience !== undefined) saved.push('audience');
            else if (b.visibility !== undefined) saved.push('visibility');
        } catch (err) {
            if (!(err instanceof UploadError || err instanceof ShareError)) throw err;
            const back = draftSavedPath(row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${row.id}`, b, saved);
            return page(req, res, { title: 'Not saved', body: html`<h1>Not saved</h1><p>${err.detail}</p><p><a href="${back}#manage">Back</a></p>` }, err.status);
        }
        if (ctx.videoSearch) ctx.videoSearch.kick();
        return res.redirect(303, draftSavedPath(`/u/${row.id}?saved=1`, b, saved));
    });

    r.post('/u/:id/cut', mustSignIn('here'), async (req, res) => {
        const row = await up.byId(req.params.id);
        const who = whoOf(req);
        if (!row || row.state === 'removed' || row.owner !== who.requester) return notFound(req, res);
        if (!sameSite(req, res, `/u/${row.id}`)) return undefined;
        try {
            await ctx.videoCuts.request(row, who, String((req.body || {}).mode || 'pauses'));
        } catch (err) {
            if (!(err instanceof UploadError)) throw err;
            return page(req, res, { title: 'Not started', body: html`<h1>The cut did not start</h1><p>${err.detail}</p><p><a href="${row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${row.id}`}">Back to the video</a></p>` }, err.status);
        }
        return res.redirect(303, `/u/${row.id}#h-cut`);
    });

    // A viewer's clip of a public upload (M39): signed-in, same-site, inside the page's own gate;
    // the cut itself is capped, private and credited to the clipper (cut.js viewerClip).
    r.post('/u/:id/clip', mustSignIn('here'), async (req, res) => {
        const row = await up.byId(req.params.id);
        const who = whoOf(req);
        if (!row || row.state === 'removed' || !await maySeeUpload(req, row)) return notFound(req, res);
        if (!sameSite(req, res, `/u/${row.id}`)) return undefined;
        const start = parseClock((req.body || {}).start);
        const end = parseClock((req.body || {}).end);
        try {
            await ctx.videoCuts.request(row, { ...who, username: req.viewer && req.viewer.username }, 'trim', { start, end, viewerClip: true });
        } catch (err) {
            if (!(err instanceof UploadError)) throw err;
            return page(req, res, { title: 'Not started', body: html`<h1>The clip did not start</h1><p>${err.detail}</p><p><a href="${row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${row.id}`}">Back to the video</a></p>` }, err.status);
        }
        return res.redirect(303, '/me/videos?clipped=1');
    });

    r.post('/u/:id/delete', mustSignIn('here'), async (req, res) => {
        const row = await up.byId(req.params.id);
        const who = whoOf(req);
        if (!row || row.state === 'removed' || !(row.owner === who.requester || who.staff)) return notFound(req, res);
        if (!sameSite(req, res, `/u/${row.id}`)) return undefined;
        if ((req.body || {}).confirm !== '1') return res.redirect(303, `/u/${row.id}`);
        await up.remove(row);
        if (ctx.videoSearch) ctx.videoSearch.kick();
        return res.redirect(303, '/me/videos');
    });

    r.post('/u/:id/report', async (req, res) => {
        const row = await up.byId(req.params.id);
        if (!await maySeeUpload(req, row)) return notFound(req, res);
        if (!sameSite(req, res, `/u/${row.id}`)) return undefined;
        try {
            const b = req.body || {};
            await up.report(row, { reporter: signedIn(req) ? ownerOf(req) : up.addressId(req.ip), reason: String(b.reason || ''), note: b.note });
        } catch (err) {
            if (!(err instanceof UploadError)) throw err;
            return page(req, res, { title: 'Not sent', body: html`<h1>Not sent</h1><p>${err.detail}</p><p><a href="${row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${row.id}`}">Back</a></p>` }, err.status);
        }
        if (ctx.videoSearch) ctx.videoSearch.kick();
        return res.redirect(303, `/u/${row.id}?reported=1`);
    });

    return uploadCard;

    /** A card for an upload (home, channel, the watch page's side). */
    function uploadCard(x) {
        return card({
            href: x.watch_id ? `/watch?v=${x.watch_id}` : `/u/${x.id}`, thumb: httpsUrl(x.thumbnail_url), title: x.title,
            channel: x.owner_username || null, channelHref: x.owner_username ? `/@${x.owner_username}` : null,
            duration: x.duration_seconds ? durationLabel(x.duration_seconds) : null,
            date: dateLabel(x.ready_at || x.created_at) || null, iso: x.ready_at || x.created_at || null,
        });
    }
}

module.exports = { createUploadApi, mountUploadPages, REASON_TEXT };
