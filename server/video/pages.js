'use strict';
const { peopleFor, keptFor, setTrainingHeader } = require('./training-metadata');

/**
 * The pages of openvibe.video: public, read-only watch pages for OpenVibe.Live's stream recordings
 * (VODs) and clips. Everything here is server-rendered and complete without JavaScript; the one
 * script (public/js/video.js) only adds seeking and keeps the URL's `?t=` in step.
 *
 *   /                         what OpenVibe.Video is: who is live now, the latest uploads, the month's most watched,
 *                             the latest recordings and clips, categories and channels, how it works, questions
 *   /category/:slug           a category's recordings (OpenVibe.Search's facets over Live's recordings)
 *   /watch?v=<id>             the watch page of a recording, clip or upload (YouTube's shape, one root for all three)
 *   /v/:id                    a VOD's old address: 301 to /watch?v=<watch id> (and /c/:id, /u/:id likewise)
 *   /c/:id                    a clip's old address: 301 to its watch page
 *   /@:username               a channel's recordings (and clips), newest first
 *   /v/:id/captions.vtt       the AI transcript as WebVTT captions, with what was heard ("[laughter]")
 *   /v/:id/chapters.vtt       the AI moments as WebVTT chapters
 *   /v/:id/download/:file     the recording, its transcript, chat replay, chapters, details or all of it as files
 *   /c/:id/download/:file     the clip, its transcript and details (server/video/downloads.js)
 *   /sitemap.xml /robots.txt /llms.txt   for the video host
 *
 * An unlisted item (visibility 'unlisted') is reachable by id but noindex and never in a list or
 * the sitemap. A private item is missing (Live already answers 404) and becomes a 404 here.
 */
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const path = require('path');
const cache = require('openvibe-shared/cache-policy');
const securityTxt = require('../http/security-txt');
const seo = require('openvibe-shared/seo');
const ovServe = require('openvibe-shared/serve');
// Save (plan 10.1): a replay or a clip goes to the person's Saved on every OpenVibe site (openvibe-shared ov-save.js).
function saveButton(kind, id, title, url) {
    let site = '';
    try { site = new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
    return String(html`<button class="ovv-btn" data-ov-save data-site="${site}" data-kind="${kind}" data-id="${String(id)}" data-title="${title}" data-url="${url}" hidden></button><script src="${ovServe.url('ov-save.js')}" defer></script>`);
}
const { asyncRouter } = require('../http/router');
const { sameOrigin } = require('../http/principal');
const { html, raw, notice, askAgent } = require('../render/html');
const { iconUnder } = require('./thumb-fallback');
const { markAttr, handleSpelling, SUBJECT_RE } = require('../render/name-mark');
const { draftScope, draftSavedPath } = require('./manage-draft');
const { createProfilePin, addressesOf, pinButton } = require('./profile-pin');

/**
 * The comments under a video or a clip are an OpenVibe.Community thread (plan AD.43 D, the owner 12-05: "interconnected
 * with the forum … the forum thread version … old school forum feel"). 12-15 (the owner, crossing out "Open as a forum
 * thread on OpenVibe.Community": "this should happen automatically"): they are that thread already, so the section
 * says it once, as the thread's own forum button in its head; the More menu keeps its own link.
 */
const kit = require('openvibe-shared/kit');
// A recording's or clip's AI overview comes from Live, which filters it; read through the same filter here too.
const frame = require('openvibe-shared/frame');
const { send, asset, assetVersion, SITE_NAME } = require('./layout');
const { createLiveClient, LiveRefusedError } = require('./live-client');
const { createChatClient } = require('./chat-client');
const { createSearchReads, CATEGORIES, isCategory } = require('./search-reads');
const { categoryChips } = require('./filter-chips');
const { createMenuCardHandler } = require('./menu-card');
const rules = require('../drive/rules');
const labelsUi = require('../render/labels-ui');
/** 2147483648 → "2 GB" (the drive's formatBytes, without a trailing ".0"). */
const formatBytes = (b) => rules.formatBytes(b).replace(/\.0 /, ' ');
const { createVideoApiRoutes } = require('./api');
const { createVideoFeedHandler } = require('./feed-source');
const { videoPeople, filterTrainingRows } = require('../ai-training');
const { createUploadApi, mountUploadPages } = require('./upload-routes');
const { effectiveUploadChapters } = require('./upload-chapters');
const { hasSessionCookie } = require('../auth/sso');
const { mountDownloads, downloadMenu, chapterSourceText, translationEntriesFor } = require('./downloads');
const { actionMenu, deleteAction, menuLinks, companion, momentAt, momentStrip, whatItIs, shareButton, lengthWords, dayLabel, streamDate } = require('./watch-ui');
const { moments, chapters, chapterTitle, resolveChapters, chapterSourceNote, chapterSourceCounts, mergeChapters, streamEventTitle, rundownChaptersOf, eventChaptersOf, clipChaptersOf, clipWindowOf, clipMomentRows, seekOffset, seekRedirect, joinedPartsOf, currentChapterSources } = require('./chapters');
const { renderThread } = require('openvibe-shared/thread');
// The composer under videos and pictures is the flat skin (Shared 4.364.0; the owner, 12-05: "I do like this style and
// theme of these comment section here under videos"): a tinted well without a border, kept apart from the forum's classic.
const skinFlat = (html) => `<div data-ovc-skin="flat">${html}</div>`;
const { multipart: commentMultipart, readCommentForm } = require('../comments/form');
const { PUBLIC_READS } = require('./openapi');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const HOME_LIMIT = 10;
const MIN_HOME_SECONDS = 15;   // a shelf's floor (a test or a dropped connection); the home's feed shows every recording
const HOME_PAGE = 24;   // cards a page of the home's feed (every recording, clip and upload, page after page)
const SITEMAP_LIMIT = 30;     // Live's feed page size (its MAX_LIMIT)
const SITEMAP_PAGES = 50;     // per kind: up to 1,500 recordings and 1,500 clips (785 and 156 public on 2026-10-20)
const SITEMAP_TTL_MS = 10 * 60 * 1000;
const THIN_SECONDS = 120;
const CHANNEL_CLIPS_LIMIT = 12;
const PER_PAGE = 24;

// ── Small display helpers ───────────────────────────────────
/**
 * Only an https URL from Live reaches an href or src: the template escapes every value, but a
 * javascript: or data: URL would still be live. Anything else becomes null (no thumbnail, no link).
 */
function httpsUrl(u) {
    if (!u) return null;
    try { const x = new URL(String(u)); return x.protocol === 'https:' ? x.href : null; } catch { return null; }
}

/**
 * A card's thumbnail: openvibe.media's thumbnails come in sizes (Media's /t/:id?w=&fmt=, Fabric F4), so a card asks for
 * a WebP near the width it shows (about 13 KB for 480 px instead of the 24 KB 640 px JPEG). Any other image is used
 * as it is. `sizes` is the card's rendered width in the grid (one column on a phone, five across a desktop).
 */
const THUMB_WIDTHS = [320, 480, 640];
function thumbImg(url, sizes) {
    if (!/^https:\/\/openvibe\.media\/t\/[^?#\s]+$/.test(url || '')) return html`<img src="${url}" alt="" loading="lazy">`;
    const srcset = THUMB_WIDTHS.map((w) => `${url}?w=${w}&fmt=webp ${w}w`).join(', ');
    return html`<img src="${`${url}?w=480&fmt=webp`}" srcset="${srcset}" sizes="${sizes}" alt="" loading="lazy">`;
}
const CARD_SIZES = '(max-width: 520px) calc(100vw - 32px), (max-width: 820px) 45vw, 240px';
/** A Media thumbnail as the sized WebP variant cards already use (Media's /t/:id?w=&fmt=): the sitemap's
 * video:thumbnail_loc and image:loc hand crawlers the full-size JPEG today; the 640 px WebP is the same
 * picture at card weight. Any other image is used as it is. */
function thumbVariant(url, w = 640) {
    const u = httpsUrl(url);
    if (!u || !/^https:\/\/openvibe\.media\/t\/[^?#\s]+$/.test(u)) return u;
    return `${u}?w=${w}&fmt=webp`;
}
// The player shows the item's picture until it plays: without a poster the page's largest paint waited for the first
// video frame (3.8 s on a phone-speed CPU, 2026-10-17). A Media thumbnail is asked for as a 1280 px WebP, as uploads are.
/**
 * The picture's shape from the first paint (owner, 2026-10-27: on a phone, a recording made upright on a phone opened in
 * a 16:9 box with wide bars, and turned only once it played). Live's stream history keeps each stream's shapes (at,
 * width, height); the one in force where this video starts is its first. Null when Live has none (streams before
 * 2026-10-25): video.js then takes the shape once it plays, as before. Clamped like video.js followShape.
 */
function startAspect(hist, vod) {
    if (!hist || !Array.isArray(hist.shapes)) return null;
    const own = Array.isArray(hist.parts) ? hist.parts.find((p) => p && String(p.vod_id) === String(vod.id)) : null;
    const from = own && Number.isFinite(Number(own.at)) ? Number(own.at) : 0;
    const shapes = hist.shapes.filter((s) => s && Number(s.width) > 0 && Number(s.height) > 0).sort((a, b) => Number(a.at) - Number(b.at));
    let pick = shapes[0] || null;
    for (const s of shapes) if (Number(s.at) <= from + 1) pick = s;
    if (!pick) return null;
    return Math.round(Math.min(3.2, Math.max(0.4, Number(pick.width) / Number(pick.height))) * 10000) / 10000;
}

function posterAttr(url) {
    // A Media thumbnail comes in sizes: the poster at 1280 px, and a 32 px preview the player shows blurred (and takes its
    // background colour from) before the poster arrives. data-ov-ambient: the picture's glow around the player.
    if (/^https:\/\/openvibe\.media\/t\/[^?#\s]+$/.test(url || '')) return html` poster="${`${url}?w=1280&fmt=webp`}" data-ov-thumb="${`${url}?w=32&fmt=webp`}" data-ov-ambient`;
    return url ? html` poster="${url}" data-ov-ambient` : '';
}

/**
 * The streamer's face for the player (openvibe-shared 4.90 player.js): a recording with no picture track (a browser
 * broadcast with no camera, plan R4) shows it in place of a black box. Network's /avatar/:username answers the image
 * (or a neutral placeholder), so no lookup is needed here.
 */
/**
 * A watch page's video may come along (openvibe-shared 4.192 mini.js): the player's picture-in-picture button takes the
 * person to the front page and the video goes on in the small player, on every page, from the same second.
 */
function miniAttr(title, by, page, file, pub = false) {
    // The file is named here: the page's script gives the element its streaming playlist once it runs, and the small
    // player on another page plays the plain file (11-10: it was handed the playlist and drew nothing).
    // data-ov-mini-public (plan 216): it may also go on to another OpenVibe site the person clicks through to.
    return html` data-ov-mini data-ov-mini-title="${String(title || 'Video')}" data-ov-mini-by="${String(by || '')}" data-ov-mini-page="${String(page || '')}"${file ? html` data-ov-mini-src="${String(file)}"` : ''}${pub ? raw(' data-ov-mini-public') : ''}`;
}

/**
 * May this watch page's video go on to another OpenVibe site (plan 216)? Only with the switch on (config
 * video.miniAcross), never the owner's own view of a hidden one, and only what a watch party may play
 * (partyPlayable: ready, not removed, no content labels in force, since the other site would show it without this
 * page's label cover), narrowed to public: an unlisted item stays on this site.
 */
function acrossOk(config, item, ownOnly) {
    return Boolean(config.video.miniAcross && config.video.miniAcross.length) && !ownOnly
        && partyPlayable(item) && item.visibility === 'public';
}

function avatarAttr(username, networkUrl) {
    const name = String(username || '');
    return /^[A-Za-z0-9_]{1,32}$/.test(name) && /^https?:\/\//.test(String(networkUrl || '')) ? html` data-ov-avatar="${String(networkUrl).replace(/\/+$/, '')}/avatar/${name}"` : '';
}

/**
 * An item's playable file. Live's `file_url` is always the file; its `playback_url` is the HLS playlist when Media has
 * one (Live T4 step 5), so it is only the fallback for answers from before `file_url` existed.
 */
function fileOf(item) {
    return httpsUrl(item.file_url) || httpsUrl(item.playback_url);
}

/**
 * May a watch party play this item (Watch together)? Only what anyone with the link may watch: public or unlisted,
 * ready, not removed, and with no content label in force, because a party shows it to everyone in it. The same rule
 * as the party resolver (/api/v1/video/watchable), so a page never offers a party that openvibe.party then refuses.
 */
function partyPlayable(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.visibility !== 'public' && item.visibility !== 'unlisted') return false;
    if (item.status && item.status !== 'ready') return false;
    if (item.state && item.state !== 'active') return false;
    return !labelsUi.inForce(item).length;
}

/** Player prefs + captions ride the shared scripts only when the pinned openvibe-shared carries them
 * (M25): ovServe.url throws for a file the pin lacks. They flip on by themselves at the pin bump. */
const PREFS_SHARED = (() => {
    const mine = [];
    for (const n of ['player-prefs.js', 'ov-captions.js']) { try { ovServe.url(n); mine.push(n); } catch { /* not in the pin yet */ } }
    return mine;
})();

/**
 * The watch player's hidden timeline data mount (served in the hidden fold after the player wrap):
 * video-timeline.js binds ov-timeline to the <video>, moves it into the Shared player's bar in place of
 * its scrubber, and, when the item carries its Media object id, asks Media's frames index for hover previews
 * (frames-json-format-1217). Without the id (or before that endpoint lands) the bar still draws from the
 * video's own metadata and previews show the time.
 */
/** ov-timeline.js joins the shared scripts only when the pinned openvibe-shared carries it (4.464.0):
 * ovServe.url throws for a file the pin lacks. It flips on by itself at the pin bump. */
const TIMELINE_SHARED = (() => { try { ovServe.url('ov-timeline.js'); return ['ov-timeline.js']; } catch { return []; } })();
/** The one shared player (openvibe-shared 4.565.0): video-timeline.js builds the watch and clip player with
 * OVPlayer.create, and the hover pictures come through OVSeekPreview. Without them the Shared scrubber stays. */
const ONE_PLAYER_SHARED = ['ov-seek-preview.js', 'ov-player-core.js'];

function timelineBarAttrs(item, mediaPublicUrl, chapterRows = []) {
    const oid = /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(item.object_id || '')) ? item.object_id : '';
    const framesUrl = oid && mediaPublicUrl ? `${String(mediaPublicUrl).replace(/\/+$/, '')}/v1/timelines/${oid}` : '';
    // The D17 chapter markers (M27): the moments this page already lists as chapters, handed to
    // the bar so its ticks and hover badges match the list beside the player.
    const chapters = (chapterRows || [])
        .filter((c) => c && Number.isFinite(Number(c.offset_seconds)) && c.description)
        .map((c) => ({ at_ms: Math.round(Number(c.offset_seconds) * 1000), title: String(c.description).slice(0, 120) }));
    const chaptersAttr = chapters.length ? html` data-ovv-chapters="${JSON.stringify(chapters)}"` : '';
    return framesUrl ? html` data-ovv-timeline data-ovv-frames-url="${framesUrl}"${chaptersAttr}` : html` data-ovv-timeline${chaptersAttr}`;
}

/**
 * The file as a crawler should fetch it. openvibe.media's /v/<id> and /c/<id> answer search engines' bots with a page
 * (link previews), Googlebot-Video included, so structured data and the video sitemap ask with ?raw=1: always the bytes.
 */
function crawlFile(url) {
    return /^https:\/\/openvibe\.media\/[vc]\/\d+$/.test(url || '') ? `${url}?raw=1` : url;
}

/**
 * A recording search engines should leave out: under two minutes with nothing written about it (no description, no AI
 * overview, under three transcript lines). On 2026-10-20, 118 of 785 public recordings were under a minute, mostly test
 * streams titled "<name>'s Channel": hundreds of near-empty pages that only dilute the site. The page still plays.
 */
function thinRecording(vod, transcriptLines = 0) {
    return !vod.description && !vod.ai_overview && transcriptLines < 3 && (Number(vod.duration_seconds) || 0) < THIN_SECONDS;
}

/** 31 → "31 seconds", 754 → "13 minutes", 7500 → "2 hours 5 minutes". */
const durationWords = lengthWords;

/**
 * A watch page's meta description when nobody wrote one, so no two pages share the site's tagline: what it is, whose,
 * how long, when, and (for a recording with a transcript) its first words, at most ~160 characters.
 */
function factualDescription(kind, item, firstWords = '') {
    const at = (u) => (/^[A-Za-z0-9_]{1,32}$/.test(String(u || '')) ? `@${u}` : null);
    const facts = [item.duration_seconds ? durationWords(item.duration_seconds) : null, dateLabel(item.created_at) || null, kind === 'vod' ? item.stream_category || null : null].filter(Boolean).join(', ');
    let lead;
    if (kind === 'vod') lead = `Stream recording${at(item.username) ? ` by ${at(item.username)}` : ''} on OpenVibe.Live`;
    else {
        const streamer = at(item.source_streamer_username);
        const maker = at(item.username);
        lead = `Clip${streamer ? ` of ${streamer}'s stream` : ''} on OpenVibe.Live${maker && maker !== streamer ? `, made by ${maker}` : ''}`;
    }
    const head = `${lead}${facts ? `: ${facts}` : ''}.`;
    const words = String(firstWords || '').replace(/\s+/g, ' ').trim();
    if (words && head.length < 120) {
        const room = 156 - head.length - 12;
        const quote = words.length > room ? `${words.slice(0, room).replace(/\s+\S*$/, '')}…` : words;
        if (quote.length > 12) return `${head} It opens: “${quote}”`;
    }
    return kind === 'vod' ? `${head} Watch with AI captions and chapters on OpenVibe.Video.` : `${head} Watch it on OpenVibe.Video.`;
}

/**
 * The player's HLS source, on the playback file's origin: Media's timeline playlist for a finished item that has one; for
 * an MP4 recording still being written, its DVR playlist over the growing file (Media /v/<id>/dvr.m3u8, Media#168), so
 * the page plays the recording without the seekable copy Media rewrote each pass. A private or WebM recording: the file.
 */
function hlsAttrs(item) {
    const file = fileOf(item);
    const hls = item.is_recording ? dvrPlaylist(item, file) : httpsUrl(item.hls_url);
    if (!hls || !file || new URL(hls).origin !== new URL(file).origin) return '';
    // data-ov-mini-hls: the small player (openvibe-shared mini.js) plays what this page plays, with the file as its fallback.
    return html` data-ovv-hls="${hls}" data-ovv-hls-lib="${asset('vendor/hls.light.min.js')}" data-ov-mini-hls="${hls}"`;
}

/**
 * The picture-in-pictures that were on screen during a recording (Live's `vod.pips`, OpenVibe.Live
 * streaming/pip-history.js), with what public/js/vod-pip.js needs to play each over the player: its `vod_id`, its own
 * VOD's file and playlist, its window in this recording (from, to, in seconds), that VOD's second at `from`, where it
 * starts (fractions of the player), whether it starts with sound, and a link to its own page. Each PIP's VOD comes
 * from Live's cached answer (`live`, the page's Live client). A VOD Live no longer answers stays in the list as
 * `missing` (file null), so the player can hide that span and say so once.
 */
async function pipsOf(vod, live) {
    const list = (Array.isArray(vod.pips) ? vod.pips : []).filter((p) => p && live.isId(String(p.vod_id))
        && Number.isFinite(Number(p.from)) && Number(p.to) > Number(p.from)).slice(0, 60);
    if (!list.length) return [];
    const got = new Map();
    const ids = [...new Set(list.map((p) => String(p.vod_id)))];
    // Six Live answers are enough for one page; a PIP beyond that is left out rather than guessed at.
    const attempted = new Set(ids.slice(0, 6));
    await Promise.all(ids.slice(0, 6).map(async (pid) => {
        try { const d = await live.vod(pid); if (d && d.vod) got.set(pid, d.vod); } catch { /* Live down: that PIP is missing */ }
    }));
    const unit = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
    const out = [];
    for (const p of list) {
        const pid = String(p.vod_id);
        const pv = got.get(pid);
        const file = pv && fileOf(pv);
        const title = String(p.title || (pv && pv.title) || 'Picture-in-picture').slice(0, 120);
        const href = `${pv && pv.watch_id ? `/watch?v=${pv.watch_id}` : `/v/${pid}`}${Number(p.offset) >= 1 ? `${pv && pv.watch_id ? '&' : '?'}t=${Math.floor(Number(p.offset))}` : ''}`;
        // A span whose VOD Live no longer answers stays in the list as `missing`: the player hides it and says so
        // once, quietly, at its moment (a robot camera deleted or made private after the stream, 2026-11-13).
        if (!file) {
            if (!attempted.has(pid)) continue;
            out.push({
                vod_id: Number(p.vod_id), missing: true, file: null, hls: null,
                from: Number(p.from), to: Number(p.to), offset: Math.max(0, Number(p.offset) || 0),
                x: unit(p.x, 0, 1, 0.72), y: unit(p.y, 0, 1, 0.7), w: unit(p.w, 0.08, 0.6, 0.25), muted: p.muted !== false,
                title, href,
            });
            continue;
        }
        const hls = httpsUrl(pv.hls_url);
        out.push({
            vod_id: Number(p.vod_id), file, hls: hls && new URL(hls).origin === new URL(file).origin ? hls : null,
            from: Number(p.from), to: Number(p.to), offset: Math.max(0, Number(p.offset) || 0),
            x: unit(p.x, 0, 1, 0.72), y: unit(p.y, 0, 1, 0.7), w: unit(p.w, 0.08, 0.6, 0.25), muted: p.muted !== false,
            title, href,
        });
    }
    return out;
}

/** The PIPs as data for the player (a JSON block: never run, so the page's CSP is untouched). */
function pipsTag(pips) {
    if (!pips.length) return '';
    return raw(`<script type="application/json" data-ovv-pips>${JSON.stringify(pips).replace(/</g, '\\u003c')}</script>`);
}

/**
 * A robot's stage game over the recording (Live's stage_tape: OpenVibe.Bot's tape player and the video's seconds in
 * live time), as data for public/js/vod-stage.js. Only Bot's own origin is framed, whatever the answer says.
 */
function stageTag(tape, botUrl) {
    if (!tape || typeof tape.url !== 'string' || !Array.isArray(tape.segments)) return '';
    let url;
    try { url = new URL(tape.url); } catch { return ''; }
    let bot;
    try { bot = new URL(botUrl).origin; } catch { return ''; }
    if (url.origin !== bot || !/^\/stage\/tape\/rob_[0-9A-Za-z_-]{6,64}$/.test(url.pathname) || url.search || url.hash) return '';
    const segments = tape.segments.slice(0, 200).map((s) => ({ from: Number(s && s.from), to: s && s.to != null ? Number(s.to) : null, at: Number(s && s.at) }))
        .filter((s) => Number.isFinite(s.from) && Number.isFinite(s.at) && (s.to === null || Number.isFinite(s.to)));
    if (!segments.length) return '';
    return raw(`<script type="application/json" data-ovv-stage>${JSON.stringify({ url: url.href, segments }).replace(/</g, '\\u003c')}</script>`);
}

function dvrPlaylist(item, file) {
    const open = (item.visibility || (item.is_public ? 'public' : 'private')) !== 'private';
    if (!file || !open || !/\.mp4$/i.test(String(item.file_path || '')) || !Number.isSafeInteger(Number(item.id))) return null;
    return `${new URL(file).origin}/v/${Number(item.id)}/dvr.m3u8`;
}

function durationLabel(s) {
    const n = Math.max(0, Math.floor(Number(s) || 0));
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    const sec = n % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

/** Seconds → an ISO 8601 duration (PT1H2M3S), or undefined. */
function isoDuration(seconds) {
    const n = Math.floor(Number(seconds));
    if (!Number.isFinite(n) || n <= 0) return undefined;
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    const s = n % 60;
    return `PT${h ? `${h}H` : ''}${m ? `${m}M` : ''}${s || (!h && !m) ? `${s}S` : ''}`;
}

/** "1:02:03", "2:03", "123" or "123.5" → seconds, or NaN. */
function parseClock(v) {
    const t = String(v == null ? '' : v).trim();
    if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
    const m = /^(?:(\d+):)?([0-5]?\d):([0-5]\d(?:\.\d+)?)$/.exec(t);
    if (!m) return NaN;
    return (Number(m[1] || 0) * 3600) + (Number(m[2]) * 60) + Number(m[3]);
}
/** Seconds → "m:ss" or "h:mm:ss". */
function clock(seconds) {
    const n = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    const s = String(n % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
const CLIP_MAX_SECONDS = 60;   // Live's default max_clip_duration; Live has the last word and says so

const isoTime = (v) => { const t = Date.parse(String(v || '')); return Number.isFinite(t) ? new Date(t).toISOString() : undefined; };

/**
 * schema.org VideoObject for a public watch page (Google's video results): the page, the thumbnail, the upload time,
 * the duration, the file, the view count, the channel and, for a recording, its chapters as Clip parts (key moments).
 */
function videoLd({ base, path, item, title, description, chapterList, partOf }) {
    const pageUrl = `${base}${path}`;
    // A watch page's path already carries ?v=<id>, so a moment is a further parameter, not a second '?'.
    const cut = pageUrl.includes('?') ? '&' : '?';
    const thumb = thumbVariant(item.thumbnail_url);
    const channel = item.display_name || item.username;
    const parts = (chapterList || []).map((m, i, all) => ({
        '@type': 'Clip',
        name: String(m.description || `Chapter ${i + 1}`).slice(0, 110),
        startOffset: m.offset_seconds,
        ...(all[i + 1] ? { endOffset: all[i + 1].offset_seconds } : (Number(item.duration_seconds) > m.offset_seconds ? { endOffset: Math.floor(Number(item.duration_seconds)) } : {})),
        url: `${pageUrl}${cut}t=${m.offset_seconds}`,
    }));
    const transcript = transcriptText(item);
    return {
        ...seo.jsonLd.video({
            name: title, url: pageUrl, description: String(description || title).slice(0, 500),
            thumbnailUrl: thumb ? [thumb] : undefined, uploadDate: isoTime(item.created_at),
            duration: isoDuration(item.duration_seconds), contentUrl: crawlFile(fileOf(item)) || undefined, embedUrl: pageUrl,
        }),
        ...(item.view_count != null ? { interactionStatistic: { '@type': 'InteractionCounter', interactionType: 'https://schema.org/WatchAction', userInteractionCount: Number(item.view_count) || 0 } } : {}),
        author: channel && item.username
            ? { '@type': 'Person', name: channel, url: `${base}/@${item.username}` }
            : { '@type': 'Organization', name: 'OpenVibe.Video', url: `${base}/` },
        creator: channel && item.username
            ? { '@type': 'Person', name: channel, url: `${base}/@${item.username}` }
            : { '@type': 'Organization', name: 'OpenVibe.Video', url: `${base}/` },
        publisher: { '@type': 'Organization', name: 'OpenVibe', url: 'https://openvibe.network' },
        ...(parts.length ? { hasPart: parts } : {}),
        ...(transcript ? { transcript } : {}),
        ...(partOf ? { isPartOf: { '@type': 'VideoObject', url: `${base}${partOf}` } } : {}),
    };
}

/** JSON-LD Clip for a clip page (media-brain item 8, M70): the clip as a segment of its source
 * recording -- exact window offsets from clipWindowOf (the one playback window; fractional ends
 * stay fractional) and partOfVideo to the source page. Null without a source or a mappable
 * window, so the VideoObject node stands alone there, as before. */
function clipLd({ base, path, item, title, description, partOf }) {
    const win = partOf ? clipWindowOf(item) : null;
    if (!win) return null;
    const thumb = httpsUrl(item.thumbnail_url);
    return {
        '@context': 'https://schema.org',
        '@type': 'Clip',
        name: String(title || item.title || 'Clip').slice(0, 110),
        url: `${base}${path}`,
        description: String(description || title || '').slice(0, 500) || undefined,
        startOffset: win.start,
        endOffset: win.stop,
        partOfVideo: { '@type': 'VideoObject', url: `${base}${partOf}` },
        ...(thumb ? { thumbnailUrl: [thumb] } : {}),
        ...(item.created_at ? { uploadDate: isoTime(item.created_at) } : {}),
    };
}

// A watch page's title: streamers reuse stream titles ("Fortnite!" titled twelve different recordings' pages on
// 2026-10-17), so the channel and the day make each page's title its own in search results and browser tabs.
function watchTitle(title, who, iso) {
    const parts = [/^[A-Za-z0-9_]{1,32}$/.test(String(who || '')) ? `@${who}` : null, dateLabel(iso) || null].filter(Boolean);
    return parts.length ? `${title} (${parts.join(', ')})` : title;
}

function dateLabel(iso) {
    if (!iso) return '';
    return dayLabel(iso) || String(iso);
}
/** A UTC timestamp: chat uses 'YYYY-MM-DD HH:MM:SS'; Live's stream times may be ISO. Returns seconds or NaN. */
function utcSeconds(v) {
    if (v == null) return NaN;
    const s = String(v).trim();
    if (!s) return NaN;
    const iso = /[TtZz]/.test(s) ? s : `${s.replace(' ', 'T')}Z`;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t / 1000 : NaN;
}

/** An offset into the stream as H:MM:SS (no leading zero on the hour). */

/** A short "2 hours ago" for a comment's created time. */
function relativeDate(iso) {
    if (!iso) return '';
    const t = Date.parse(iso);
    if (Number.isNaN(t)) return '';
    const s = Math.floor((Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} min ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
    const d = Math.floor(h / 24);
    if (d < 30) return `${d} day${d === 1 ? '' : 's'} ago`;
    const mo = Math.floor(d / 30);
    if (mo < 12) return `${mo} month${mo === 1 ? '' : 's'} ago`;
    const y = Math.floor(mo / 12);
    return `${y} year${y === 1 ? '' : 's'} ago`;
}

/**
 * The replay messages that belong to this recording, oldest first: at most `limit` (the panel shows 1,000; a download
 * takes them all), null when none. Times are seconds into the recording: a part of a stream recorded in parts (Live's
 * stream_offset_sec: its broadcaster reconnected) starts that much after the stream and lasts its own length.
 */
function chatMessageRows(vod, messages, limit = 1000) {
    const streamStart = utcSeconds(vod && vod.stream_started_at);
    if (!Number.isFinite(streamStart) || !Array.isArray(messages)) return null;
    // A whole recording (its parts joined, Live's recording.parts): each message at its moment in the video, the time
    // between parts left out. A known joined recording maps only through its verified parts (re-checks
    // 16:23/16:50, the same validated list chapters use): a part with unusable metadata -- or no parts
    // list at all -- is left out (zero verified parts), never approximated by single-part math.
    const whole = joinedPartsOf(vod);
    if (whole) {
        const rows = [];
        for (const m of messages) {
            if (!m || typeof m !== 'object' || m.is_deleted || m.is_filtered || m.message_type !== 'chat') continue;
            const at = utcSeconds(m.timestamp);
            if (!Number.isFinite(at)) continue;
            const s = at - streamStart;
            const p = whole.find((x) => s >= x.streamOffset && s < x.streamOffset + x.duration);   // the chapters bound (re-check 17:06): no second of grace into the gap
            if (!p) continue;
            // Fractional offset preserved (05:19): a message 0.3s into a part keeps
            // its true place -- only the display label rounds (watch-ui clockOf).
            rows.push({ offset: p.startSec + s - p.streamOffset, name: m.display_name || m.username || '', username: m.username || '', sentAt: new Date(at * 1000).toISOString(), text: m.message == null ? '' : String(m.message) });
        }
        rows.sort((a, b) => a.offset - b.offset);
        if (!rows.length) return null;
        return { rows: rows.slice(0, limit), leftOut: rows.length > limit ? rows.length - limit : 0 };
    }
    const partAt = Number(vod.stream_offset_sec);
    const inPart = vod.stream_offset_sec != null && String(vod.stream_offset_sec).trim() !== '' && Number.isFinite(partAt) && partAt >= 0;
    const start = streamStart + (inPart ? partAt : 0);
    const end = inPart && Number(vod.duration_seconds) > 0 ? start + Number(vod.duration_seconds) : utcSeconds(vod.stream_ended_at);
    const rows = [];
    for (const m of messages) {
        if (!m || typeof m !== 'object') continue;
        if (m.is_deleted || m.is_filtered) continue;
        if (m.message_type !== 'chat') continue;
        const at = utcSeconds(m.timestamp);
        if (!Number.isFinite(at)) continue;
        const offset = at - start;
        if (offset < 0) continue;
        if (Number.isFinite(end) && offset > end - start + 60) continue;
        rows.push({ offset, name: m.display_name || m.username || '', username: m.username || '', sentAt: new Date(at * 1000).toISOString(), text: m.message == null ? '' : String(m.message) });
    }
    rows.sort((a, b) => a.offset - b.offset);
    if (!rows.length) return null;
    const leftOut = rows.length > limit ? rows.length - limit : 0;
    return { rows: rows.slice(0, limit), leftOut };
}

function commentItem(c, depth = 0) {
    const name = c.display_name || c.username || '';
    const text = c.message == null ? '' : String(c.message);
    const replies = Number(c.reply_count) || 0;
    const files = (c.attachments || []).filter((a) => /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(a.id || ''))).slice(0, 4);
    const shownReplies = depth ? [] : (c.replies || []).slice(0, 2);
    return html`<article class="ovv-comment">
<header class="ovv-comment-header"><span class="ovv-comment-author"${markAttr({ username: c.username, subject: c.subject || c.subject_id })}>${name}</span>${c.created_at ? html`<time class="ovv-comment-date" datetime="${c.created_at}">${relativeDate(c.created_at)}</time>` : ''}</header>
<p class="ovv-comment-text">${text}</p>
${files.length ? html`<ul>${files.map((file) => html`<li><a href="https://openvibe.media/o/${file.id}" rel="noopener noreferrer">${file.name || 'Attached file'}</a></li>`)}</ul>` : ''}
${shownReplies.map((reply) => commentItem(reply, 1))}
${replies > 0 ? html`<p class="ovv-comment-replies"><i data-ov-icon="chat" aria-hidden="true"></i> ${replies} ${replies === 1 ? 'reply' : 'replies'}${replies > shownReplies.length ? html` · ${replies - shownReplies.length} more` : ''}</p>` : ''}
</article>`;
}

/** WebVTT timestamp: HH:MM:SS.mmm. */
function vttTime(s) {
    const totalMs = Math.max(0, Math.round((Number(s) || 0) * 1000));
    const ms = totalMs % 1000;
    const totalSec = Math.floor(totalMs / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const sec = totalSec % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/** VTT cue text: drop a literal --> first, escape markup, then collapse newlines/whitespace. */
function cueText(s) {
    return String(s == null ? '' : s)
        .replace(/-->/g, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\s+/g, ' ')
        .trim();
}

function seg(s) {
    if (!s || typeof s !== 'object') return null;
    const start = Number(s.start);
    const end = Number(s.end);
    const text = String(s.text == null ? '' : s.text);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    return { start, end, text };
}

/** Live stores ai_transcript_json as a JSON string; the public shape is an array. Take either. */
/** One chapter line's time: plain seconds, or [h:]mm:ss[.mmm] (M38's editor format). */
function chapterLineTime(tok) {
    const t = String(tok || '');
    if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t);
    const m = /^(?:(\d+):)?([0-5]?\d):([0-5]\d)(?:\.(\d{1,3}))?$/.exec(t);
    if (!m) return NaN;
    return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(m[4].padEnd(3, '0')) / 1000 : 0);
}

/** Parse the chapter editor's lines ("12:30 Building the robot") → { chapters } or { error } (M38). */
function parseChaptersText(text, durationSeconds) {
    const length = Math.max(0, Number(durationSeconds) || 0);
    const out = [];
    const seen = new Set();
    for (const rawLine of String(text || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const gap = line.search(/\s/);
        const sec = gap > 0 ? chapterLineTime(line.slice(0, gap)) : NaN;
        const title = gap > 0 ? line.slice(gap + 1).replace(/\s+/g, ' ').trim().slice(0, 120) : '';
        if (!Number.isFinite(sec) || sec < 0) return { error: `That line does not start with a time: "${line.slice(0, 60)}"` };
        if (!title) return { error: `That chapter has no title: "${line.slice(0, 60)}"` };
        const at = Math.round(sec);
        if (length > 0 && at >= length) return { error: `"${title}" starts after the recording ends.` };
        if (seen.has(at)) continue;
        seen.add(at);
        out.push({ offset_seconds: at, description: title });
        if (out.length > 100) return { error: 'At most 100 chapters.' };
    }
    out.sort((a, b) => a.offset_seconds - b.offset_seconds);
    return { chapters: out };
}

/** Seconds as the chapter editor writes them: m:ss, or h:mm:ss past an hour (M38). */
function fmtChapterTime(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), rest = s % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${p(m)}:${p(rest)}` : `${m}:${p(rest)}`;
}

/** The recording's own words, for a search engine's transcript (Google reads `transcript` on a VideoObject): at most 5,000 characters. */
function transcriptText(item) {
    const text = transcriptSegments(item).map((s) => String(s.text || '')).join(' ').replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, 5000) : '';
}

function transcriptSegments(vod) {
    const raw = vod && vod.ai_transcript_json;
    if (Array.isArray(raw)) return raw.map(seg).filter(Boolean);
    if (typeof raw === 'string') {
        try {
            const arr = JSON.parse(raw);
            return Array.isArray(arr) ? arr.map(seg).filter(Boolean) : [];
        } catch { return []; }
    }
    return [];
}

// Tags that name no language of their own (undetermined, no speech, many, other): never a track's language.
const NO_TRACK_LANG = new Set(['und', 'zxx', 'mul', 'mis']);

/**
 * The language of a recording's or clip's own captions track (plan card 67): Live keeps the language each line was
 * heard in (`lang`), and the track is in the one most of its shown lines carry, the first heard winning a tie. With no
 * line saying one, the language Live names for the whole track (`transcript_lang`). `clean` is the page's tag
 * validator; a junk or no-language tag is unknown, never a guess, and unknown (null) leaves the track as it was.
 */
function transcriptLang(item, clean) {
    const ok = (v) => {
        const tag = typeof v === 'string' ? clean(v) : null;
        return tag && !NO_TRACK_LANG.has(tag.split('-')[0].toLowerCase()) ? tag : null;
    };
    let raw = item && item.ai_transcript_json;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = null; } }
    const counts = new Map();
    for (const s of Array.isArray(raw) ? raw : []) {
        const shown = seg(s);   // only the lines the captions show (renderCaptionsVtt's own test)
        if (!shown || !(shown.end > shown.start) || !cueText(shown.text)) continue;
        const tag = ok(s.lang);
        if (tag) counts.set(tag, (counts.get(tag) || 0) + 1);
    }
    let best = null;
    for (const [tag, n] of counts) if (!best || n > counts.get(best)) best = tag;
    return best || ok(item && item.transcript_lang);
}

/**
 * Live's sound cues (GET /api/vods/:id/sounds, item 151 C15): only bracketed tags like "[laughter]" with finite times
 * are taken, so nothing but a sound's name can reach the captions from there.
 */
function soundCues(list) {
    if (!Array.isArray(list)) return [];
    return list.map((c) => {
        if (!c || typeof c !== 'object') return null;
        const start = Number(c.start), end = Number(c.end), text = String(c.text == null ? '' : c.text);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start < 0) return null;
        return /^\[[a-z][a-z ]{1,29}\]$/.test(text) ? { start, end, text } : null;
    }).filter(Boolean).slice(0, 5000);
}

/**
 * The sound cues for a VOD's captions, fitted between its spoken lines (`?fit=speech`): "[laughter]" waits for a
 * silence, as the audio description does, instead of covering what someone says. Live's answer says which it is:
 * - `fit: "speech"`: fitted; a sound with no silence near it is left out (the spoken line carries that moment).
 *   Live fits against its own speech timeline, which is not always the lines Video shows (after the full pass they
 *   are vod_ai_state's), so a fitted cue that still falls on one of `lines` is left out too.
 * - `fit: "unknown"` (or any other word): Live cannot place the speech yet (still recording, a read failed). Then the
 *   cues as heard, as before, never fitted as if nobody spoke.
 * - no `fit`: a Live without the option (or a VOD with no stream) answered the cues as heard; they are used as they are.
 * Live down or refusing: speech only, and it is not asked a second time.
 */
async function vodSoundCues(live, id, lines = []) {
    let out;
    try { out = await live.vodSounds(id, { fit: 'speech' }); } catch { return []; }
    if (out && typeof out === 'object' && out.fit !== undefined && out.fit !== 'speech') {
        try { out = await live.vodSounds(id); } catch { return []; }
    }
    const cues = soundCues(out && out.cues);
    return out && out.fit === 'speech' ? offShownLines(cues, lines) : cues;
}

/** The cues that cover none of the lines the captions show, compared in whole milliseconds as the track writes them;
 *  a cue that only touches a line's edge is in the silence beside it, and a line that rounds to an empty span covers nothing. */
function offShownLines(cues, lines) {
    const ms = (x) => Math.round(x * 1000);
    const spans = [];
    for (const l of (lines || []).map(shownCue).filter(Boolean).sort((a, b) => a.from - b.from)) {
        const from = ms(l.from), to = ms(l.to), last = spans[spans.length - 1];
        if (to <= from) continue;   // rounds to no milliseconds: the track's line occupies no time, so it covers no sound
        if (last && from <= last.to) last.to = Math.max(last.to, to); else spans.push({ from, to });
    }
    return cues.filter((c) => {
        const from = ms(c.start), to = ms(c.end);
        let lo = 0, hi = spans.length;   // the first span that ends after the cue starts
        while (lo < hi) { const mid = (lo + hi) >> 1; if (spans[mid].to <= from) lo = mid + 1; else hi = mid; }
        return !(lo < spans.length && spans[lo].from < to);
    });
}

/** The spoken lines and the sounds, in time order: a sound's cue shows beside the line it falls in. */
function withSounds(segs, sounds) {
    return [...segs, ...sounds].sort((a, b) => a.start - b.start || a.end - b.end);
}

/** A line as the captions track writes it ({ from, to, text }), or null when the track leaves it out. */
function shownCue(s) {
    if (!s) return null;
    const from = Number(s.start != null ? s.start : s.from);
    const to = Number(s.end != null ? s.end : s.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
    const text = cueText((typeof s.translation === 'string' && s.translation.trim()) ? s.translation : s.text);
    return text ? { from, to, text } : null;
}

function renderCaptionsVtt(segs) {
    const lines = ['WEBVTT', ''];
    for (const c of (segs || []).map(shownCue)) {
        if (!c) continue;
        lines.push(`${vttTime(c.from)} --> ${vttTime(c.to)}`);
        lines.push(c.text);
        lines.push('');
    }
    return lines.join('\n');
}

function renderChaptersVtt(mems, durationSeconds) {
    const lines = ['WEBVTT', ''];
    for (let i = 0; i < mems.length; i++) {
        const start = mems[i].offset_seconds;
        const end = i + 1 < mems.length ? mems[i + 1].offset_seconds : Math.max(start, Number(durationSeconds) || 0);
        lines.push(`${vttTime(start)} --> ${vttTime(end)}`);
        lines.push(cueText(mems[i].description));
        lines.push('');
    }
    return lines.join('\n');
}

function meta(parts) {
    const present = parts.filter(Boolean);
    if (!present.length) return '';
    return html`<p class="ovv-card-meta">${present.map((p, i) => (i === 0 ? p : [html` · `, p]))}</p>`;
}

/** "1 view", "1,204 views": a real count from Live, or nothing. */
function viewsLabel(n) {
    const v = Number(n);
    if (!Number.isSafeInteger(v) || v <= 0) return null;
    return `${v.toLocaleString('en-US')} ${v === 1 ? 'view' : 'views'}`;
}

/** Network's origin for faces (/avatar/:username answers the picture, or a neutral one): set by createVideoRoutes. */
let faceBase = null;

/**
 * No picture: the maker's face over a blur of it (as Shared's kit.card and Live's cards show), when the channel is a
 * username; else the kind's icon.
 */
function cardPlaceholder(o, icon) {
    const name = String(o.channel || '');
    if (faceBase && /^[A-Za-z0-9_]{1,32}$/.test(name)) {
        const face = `${faceBase}/avatar/${name}?s=160`;
        return html`<span class="ovv-card-placeholder ovv-card-who"><img class="ovv-who-bg" src="${face}" alt="" loading="lazy" decoding="async"><img class="ovv-who-face" src="${face}" alt="" loading="lazy" decoding="async"></span>`;
    }
    return html`<span class="ovv-card-placeholder"><i class="ovg-fill" data-ov-icon="${icon}"></i></span>`;
}

/**
 * The one moving preview every OpenVibe video card plays (openvibe-shared ov-card-preview.js, the owner's ask 57; loaded
 * by layout.js where a card has these): a recording's or clip's 6-second muted preview_url (MP4) and preview_webm_url,
 * or a live stream's DVR playlist (Live's preview_url, HLS) that plays by itself while the card is on screen. A
 * labelled card gets none: the viewer may have chosen to blur or hide its picture. Nothing to play, nothing here.
 */
function previewAttrs({ preview, previewWebm, live = false, labels = [] }) {
    const src = httpsUrl(preview);
    if (!src || labels.length) return '';
    if (live) return /\.m3u8([?#]|$)/i.test(src) ? html` data-ov-preview-hls="${src}" data-ov-preview-auto` : '';
    const webm = httpsUrl(previewWebm);
    return html` data-ov-preview="${src}"${webm ? html` data-ov-preview-webm="${webm}"` : ''}`;
}

function card(o) {
    const channel = o.channel ? html`<a href="${o.channelHref}"${markAttr({ username: o.channel })}>@${handleSpelling(o.channel, o.display_name)}</a>` : null;
    const icon = o.live ? 'live' : (o.kind === 'clip' ? 'scissors' : 'video');
    const labels = o.labels || [];
    const viewRef = o.viewRef ? html` data-ov-view="${o.viewRef}"` : '';
    const preview = previewAttrs({ ...o, labels });
    const media = html`<a class="ovv-card-media" href="${o.href}" tabindex="-1" aria-hidden="true"${preview ? raw(' data-ov-preview-box') : ''}>${o.thumb ? html`${iconUnder(icon)}${thumbImg(o.thumb, CARD_SIZES)}` : cardPlaceholder(o, icon)}${o.duration ? html`<span class="ovv-dur">${o.duration}</span>` : ''}${o.badge ? html`<span class="ovv-tag${o.live ? ' ovv-tag--live' : ''}">${o.badge}</span>` : ''}</a>`;
    return html`<article class="ovv-card"${viewRef}${preview}${labelsUi.attrs(labels, { owner: o.owner || o.channel })}>
${labels.length ? html`<div class="ovv-card-cover" data-ov-labels-media>${media}</div>` : media}
<div class="ovv-card-body">${o.channel && faceBase && /^[A-Za-z0-9_]{1,32}$/.test(o.channel) ? html`<a class="ovv-card-avatar" href="${o.channelHref}" tabindex="-1" aria-hidden="true"><img src="${faceBase}/avatar/${o.channel}?s=80" alt="" loading="lazy" width="36" height="36"></a>` : ''}<div class="ovv-card-copy">
<h3 class="ovv-card-title"><a href="${o.href}">${o.title}</a></h3>
${labelsUi.chips(labels)}
${meta([channel, o.extra || null, o.views ? viewsLabel(o.views) : null, o.date ? html`${o.datePrefix ? `${o.datePrefix} ` : ''}<time datetime="${o.iso}" data-ov-time="${o.dateKind === 'ago' ? 'ago' : 'date'}">${o.date}</time>` : null])}
</div></div>
</article>`;
}

function feedCard(item, { views = false } = {}) {
    const href = watchHref(item.kind, item.id, item.watch_id);
    return card({
        href,
        kind: item.kind,
        viewRef: item.kind === 'clip' ? `media:clip:${item.id}` : (item.kind === 'vod' ? `media:vod:${item.id}` : null),
        // An audio-only recording (Media #241, carried by Live's feed, Live #476) says so before it is opened.
        badge: item.ai ? 'AI clip' : (item.audio_only === true || item.audio_only === 1 ? 'Audio' : null),
        labels: labelsUi.inForce(item),
        thumb: httpsUrl(item.thumbnail_url),
        preview: item.preview_url, previewWebm: item.preview_webm_url,
        title: item.title || (item.kind === 'clip' ? 'Clip' : 'Stream recording'),
        channel: item.channel && item.channel.username ? item.channel.username : null,
        display_name: item.channel && item.channel.display_name,
        channelHref: item.channel && item.channel.username ? `/@${item.channel.username}` : null,
        duration: item.duration_seconds != null ? durationLabel(item.duration_seconds) : null,
        views: views ? item.views : null,
        date: dateLabel(item.created_at) || null,
        iso: item.created_at || null,
    });
}

function vodCard(v) {
    return card({
        href: v.watch_id ? `/watch?v=${v.watch_id}` : `/v/${v.id}`,
        kind: 'vod',
        viewRef: /^\d{1,15}$/.test(String(v.id || '')) ? `media:vod:${v.id}` : null,
        labels: labelsUi.inForce(v),
        owner: v.username || null,
        thumb: httpsUrl(v.thumbnail_url),
        preview: v.preview_url, previewWebm: v.preview_webm_url,
        title: v.title || 'Stream recording',
        duration: v.duration_seconds != null ? durationLabel(v.duration_seconds) : null,
        date: dateLabel(v.created_at) || null,
        iso: v.created_at || null,
    });
}

/** A watch page's address: /watch?v=<watch id> when the item has one, else the numbered page it redirects from. */
function watchHref(kind, id, watchId) {
    if (watchId) return `/watch?v=${watchId}`;
    if (kind === 'upload') return `/u/${id}`;
    return `/${kind === 'clip' ? 'c' : 'v'}/${id}`;
}

function clipCard(c) {
    const dur = c.duration_seconds != null ? c.duration_seconds : c.duration;
    return card({
        href: c.watch_id ? `/watch?v=${c.watch_id}` : `/c/${c.id}`,
        kind: 'clip',
        viewRef: /^\d{1,15}$/.test(String(c.id || '')) ? `media:clip:${c.id}` : null,
        badge: c.auto_generated ? 'AI clip' : null,
        labels: labelsUi.inForce(c),
        owner: c.username || null,
        thumb: httpsUrl(c.thumbnail_url),
        preview: c.preview_url, previewWebm: c.preview_webm_url,
        title: c.title || 'Clip',
        duration: dur != null ? durationLabel(dur) : null,
        date: dateLabel(c.created_at) || null,
        iso: c.created_at || null,
    });
}

/** The home's list: a page of cards and the link to the next page (kit-web.js pages: loaded in place as the list ends).
 * `notice` (a feedWarning) is the grid's first child, not beside it: the loader appends only #feed-grid's children, so
 * anything outside the grid is lost when the page arrives in place. */
const feedGrid = (cards, nextHref, empty, notice = '') => {
    // A page with a warning and no card (a next page whose recordings or clips failed, the rest shown already) is still a
    // #feed-grid holding that warning: without the grid the loader finds no list, stops, and nothing is said. The
    // warning is then the page's one word, so no empty state beside it; an answered empty list stays the plain empty.
    if ((!cards || !cards.length) && !nextHref && !notice) return grid(cards, empty);
    return html`<div class="ovv-grid" id="feed-grid">${notice}${cards || []}</div>${!cards?.length && !notice ? html`<div data-ovv-feed-empty>${grid(cards, empty)}</div>` : ''}${nextHref ? html`<p class="ovv-feed-next"><a class="ovv-btn" data-ovk-next="#feed-grid" href="${nextHref}" rel="next">Older videos</a></p>` : ''}`;
};

/** A word inside the feed grid that is not a card (it spans the row and is no <article class="ovv-card">). Its one link
 * has the same href on every page of a feed for the same source, so when several pages arrive in place the loader,
 * which skips a child whose link the list already shows, keeps only the first warning about that source. Each source
 * has its own href (see retryHref in the home route), or a second source's warning on a later page would be skipped. */
const feedWarning = (text, retryHref) => html`<p class="ovv-feed-warning muted" data-ovv-feed-warning>${text} <a href="${retryHref}">Reload the feed</a></p>`;

const grid = (cards, empty = null) => {
    if (cards && cards.length) return html`<div class="ovv-grid">${cards}</div>`;
    const e = empty == null ? { title: 'Nothing here yet', text: 'No video here yet.' } : (typeof empty === 'string' ? { title: empty, text: 'No video here yet.' } : empty);
    return raw(kit.empty({ icon: 'play', ...e }));
};

function createVideoRoutes(ctx) {
    const { config, log, playlists } = ctx;
    faceBase = /^https?:\/\//.test(String(config.networkUrl || '')) ? String(config.networkUrl).replace(/\/+$/, '') : null;

    // A channel page lists that person's public playlists, which are stored by subject: the username is resolved
    // through Network (identity.subject.resolve) and remembered for ten minutes (an unknown name for one), at most
    // 1,000, so a crawled channel page is not a Network call per visit.
    // `unknown` is true only when Network answered that nobody has the name (not when it could not be asked).
    const subjects = new Map();   // username (lowercase) → { at, ttl, subject, unknown }
    async function identityOf(username, { fresh = false } = {}) {
        const key = username.toLowerCase();
        const current = () => {
            const hit = subjects.get(key);
            return hit && Date.now() - hit.at < hit.ttl ? hit : null;
        };
        const hit = !fresh && current();
        if (hit) return hit;
        let r = { status: 'error' };
        try { if (ctx.identity && ctx.identity.lookup) r = await ctx.identity.lookup(username); } catch { /* a failed read isn't a refusal */ }
        const entry = { at: Date.now(), ttl: r.status === 'found' ? 600_000 : 60_000, subject: r.status === 'found' ? r.id : null, display_name: r.status === 'found' ? r.display_name : null, unknown: r.status === 'unknown' };
        // Do not replace or extend a good public lookup with a transient failure. Re-read the
        // cache after the await: a parallel lookup may have populated it. This is not the fresh
        // subject used to decide self-Follow for a signed-in visitor.
        if (r.status === 'error') {
            const keep = current();
            if (keep?.subject) return { ...entry, cachedPublicSubject: keep.subject };
        }
        subjects.delete(key);
        subjects.set(key, entry);
        if (subjects.size > 1000) subjects.delete(subjects.keys().next().value);
        return entry;
    }
    async function subjectOf(username, opts) { return (await identityOf(username, opts)).subject; }
    /** The subject kept for a name, without waiting on Network (a miss is looked up behind the page): null until known. */
    function keptSubjectOf(username) {
        const hit = subjects.get(username.toLowerCase());
        if (hit && Date.now() - hit.at < hit.ttl) return hit.subject;
        identityOf(username).catch(() => {});
        return null;
    }
    const live = createLiveClient({ config, fetchImpl: ctx.fetchImpl || globalThis.fetch, log });
    const chat = createChatClient({ config, fetchImpl: ctx.fetchImpl || globalThis.fetch, log });
    const shelves = createSearchReads({ config, db: ctx.s.db, fetchImpl: ctx.fetchImpl || globalThis.fetch, log });
    const r = asyncRouter();
    const commentSort = (req) => req.query.sort === 'new' ? 'new' : 'top';
    const commentAfter = (req) => typeof req.query.after === 'string' && /^(?:-?\d{1,12}:)?\d{1,15}$/.test(req.query.after) ? req.query.after : null;
    const commentLimit = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: true, legacyHeaders: false });
    // The menu's network card (frame.menu-card@1): the week's most viewed public recordings and clips. Public,
    // CORS *, cached two minutes; the rows are Live's Content feed (which reads Media) and never a private item.
    r.get('/.well-known/openvibe-menu.json', createMenuCardHandler({ feed: (opts) => live.feed(opts) }));
    const base = String(config.video.url).replace(/\/+$/, '');
    const livePublic = String(config.video.livePublicUrl).replace(/\/+$/, '');
    const videoHostname = (() => { try { return new URL(config.video.url).hostname; } catch { return 'openvibe.video'; } })();
    // Watch together (Party watch v1, plan R1): the same page as a watch party on openvibe.party, which plays OpenVibe
    // media in step for everyone there. The party plays the item's own file (on openvibe.media, a host the Contracts
    // manifests name); the watch page goes with it as the party's source, with the item's title. The button is only on
    // what /api/v1/video/watchable vouches for (partyPlayable): no file yet, private, not ready or labelled, no button.
    // `about` is what decides when the file comes from elsewhere (an upload's row beside Media's playback).
    const partyLink = (path, title, item, about = item) => {
        const file = item ? fileOf(item) : null;
        if (!file || !partyPlayable(about)) return '';
        return html`<a class="ovv-btn" href="https://openvibe.party/new?media=${encodeURIComponent(file)}&source_url=${encodeURIComponent(`${base}${path}`)}&title=${encodeURIComponent(String(title || 'Watch party'))}"><i class="ovg-fill" data-ov-icon="members" aria-hidden="true"></i> Watch together</a>`;
    };

    // `people`: the Network subjects a page is about (its owner; a clip's maker and the streamer). Their AI training
    // switch decides `train` (server/ai-training.js): from the answer kept here, never waiting on Network; off unless
    // MEDIAHUB_AI_TRAINING_SIGNALS is on. A page that names nobody is unchanged.
    const trainFor = (people) => (people === undefined || !ctx.aiTraining ? undefined : ctx.aiTraining.trainNow(people));
    const page = (req, res, { people, ...o }, status = 200) => send(res, status, {
        ...o,
        train: trainFor(people),
        viewer: req.viewer,
        private: o.private !== false && hasSessionCookie(req),
        baseUrl: base,
        miniAcross: config.video.miniAcross,
        path: req.originalUrl,
    });
    const notFound = (req, res) => page(req, res, {
        title: 'Not found',
        cache: cache.htmlHeaders({ private: true }),
        // The shared not-found card (12-13, the owner: "the button styles are lame, need icons, and the overall layout and
        // design for these kinda pages needs overhaul").
        body: html`${raw(kit.gone({
            status: 404, title: 'No page here', icon: 'play', text: 'This video page does not exist, or was taken down.',
            actions: [{ href: '/', label: 'Open OpenVibe.Video', icon: 'play' }, { href: '/search', label: 'Search videos', icon: 'search' }, { href: '/updates', label: 'Update log', icon: 'list' }],
            search: { action: '/search', name: 'q', placeholder: 'Search videos, clips and channels', label: 'Search OpenVibe.Video' },
            report: { href: 'https://openvibe.help/tickets/new?site=openvibe.video', label: 'Report a broken link' },
        }))}`,
        styles: ['kit.css'],
    }, 404);
    /**
     * Live said "busy, come back in N s" (429/503 + Retry-After, such as a private clip whose signing Media refused for
     * now): 503 with that Retry-After, never the not-found page. A page read loads itself again after the wait, at most
     * BUSY_TRIES times (?retry=1..3 counts them), then leaves it to the person's Try again.
     */
    const BUSY_TRIES = 3;
    function busyPage(req, res, wait) {
        const seconds = Math.min(60, Math.max(1, Math.ceil(Number(wait) || 5)));
        const reading = req.method === 'GET' || req.method === 'HEAD';
        const u = new URL(String(req.originalUrl || '/'), 'http://x');
        const tried = Math.min(BUSY_TRIES, Math.max(0, parseInt(u.searchParams.get('retry'), 10) || 0));
        u.searchParams.set('retry', String(tried + 1));
        const again = `/${u.pathname.replace(/^\/+/, '')}${u.search}`;
        const auto = reading && tried < BUSY_TRIES;
        res.set('Retry-After', String(seconds));
        return page(req, res, {
            title: 'Busy for a moment',
            cache: 'no-store',
            refresh: auto ? { seconds, url: again } : null,
            body: raw(kit.gone({
                status: 503, title: 'Busy for a moment', icon: 'retry',
                text: auto ? `OpenVibe.Live is busy right now. This page tries again in ${seconds} seconds.` : 'OpenVibe.Live is still busy. Try again in a minute.',
                actions: reading ? [{ href: again, label: 'Try again now', icon: 'retry' }] : [{ href: '/', label: 'Open OpenVibe.Video', icon: 'play' }],
            })),
            styles: ['kit.css'],
        }, 503);
    }
    const notFoundVtt = (_req, res) => res.status(404).set('Content-Type', 'text/plain; charset=utf-8').send('Not found');
    // Public tracks revalidate on every serve (re-check 11:24): max-age=0 with no stale window, so a
    // shared cache can never keep serving a track after its item went private. Restricted is no-store.
    const sendVtt = (res, body, priv = false, train = undefined) => {
        res.set('Content-Type', 'text/vtt; charset=utf-8').set('Cache-Control', priv ? cache.htmlHeaders({ private: true }) : cache.htmlHeaders({ maxAge: 0, swr: 0 }));
        return setTrainingHeader(res, train).send(body);
    };

    const cleanVodLang = (v) => (ctx.videoAi && ctx.videoAi.canonicalTag ? ctx.videoAi.canonicalTag(v) : (/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(String(v || '')) ? String(v) : null));
    const langNameOf = (tag) => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(tag); } catch { return String(tag).split('-')[0].toUpperCase(); } };
    /** The captions track of the item's own words (plan card 67): it says their language, as the translation tracks
     *  beside it do, when Live's lines name one (transcriptLang); otherwise it stays as it was, with no language.
     *  A translation track already in that language (AI's stored track, its source unknown or another) keeps it: the
     *  caption menu (OVCaptions) keys tracks by srclang, and two in one language would leave one unreachable. */
    const sourceTrack = (src, item, beside) => {
        const found = transcriptLang(item, cleanVodLang);
        const taken = (tag) => (beside || []).some((e) => String(cleanVodLang(e && e.lang) || '').toLowerCase() === tag.toLowerCase());
        const lang = found && !taken(found) ? found : null;
        return lang
            ? html`<track kind="captions" srclang="${lang}" label="Transcript (AI, ${langNameOf(lang)})" src="${src}" default>`
            : html`<track kind="captions" label="Transcript (AI)" src="${src}" default>`;
    };

    /** Stored caption languages for a VOD (M35) or a clip (M36): the Media object from the
     *  authorized payload, then AI's track inventory. Any failure = no translations (source only). */
    async function vodCaptionLangs(vod, token = null) {
        try {
            if (!ctx.videoAi || !ctx.videoAi.objectCaptionLangs) return { entries: [], sourceBase: null, sourceLang: null };
            // Object id from the authorized vod payload itself (never a cross-tenant lookup:
            // MediaHub's service credential cannot resolve Live-owned objects in Media's live tenant).
            const objectId = vod && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(vod.object_id || '')) ? String(vod.object_id) : null;
            if (!objectId) return { entries: [], sourceBase: null, sourceLang: null };
            const entries = await ctx.videoAi.objectCaptionLangs(objectId, token);
            // The verified source (06:26): an entry that is its own source in full
            // canonical form wins; an 'auto' declaration canonicalizes to nothing and
            // stays unknown, never promoted over a verified source entry.
            const selfSourced = entries.find((e) => { const sl = cleanVodLang(e && e.source_lang); return sl && sl === cleanVodLang(e && e.lang); });
            // The FULL canonical source tag (05:45): matching on the base language
            // alone returns the source for an unstored variant ask (en-GB when only
            // en is stored) and shadows a genuinely stored variant track.
            const sourceLang = selfSourced ? cleanVodLang(selfSourced.source_lang)
                : (entries.map((e) => cleanVodLang(e && e.source_lang)).find(Boolean) || null);
            return { entries: entries || [], sourceBase: sourceLang ? sourceLang.split('-')[0].toLowerCase() : null, sourceLang };
        } catch { return { entries: [], sourceBase: null, sourceLang: null }; }
    }

    /** The creator's saved chapters for a recording (M39, as M38), or null when none were saved. */
    async function storedChaptersOf(vodId) {
        try {
            const row = await ctx.s.db.maybe('SELECT chapters FROM video_chapters WHERE vod_id = $1', [Number(vodId)]);
            if (!row) return null;
            const rows = typeof row.chapters === 'string' ? JSON.parse(row.chapters) : row.chapters;
            return Array.isArray(rows) && rows.length ? rows : null;
        } catch { return null; }
    }

    /** Verified chapter ownership (M38 review fix): the recording's immutable creator subject id
     *  (Live's creator_subject_id) against the signed-in subject — never the mutable username, which a
     *  rename breaks for the true owner and a freed name hands to a stranger. Staff may edit any. */
    function chapterEditorOf(req, item) {
        if (!signedIn(req) || !item) return false;
        if (isStaff(req)) return true;
        const owner = String(item.creator_subject_id || '');
        return /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(owner) && owner === String(req.viewer.subject || '');
    }

    const signedIn = (req) => Boolean(req.viewer && req.viewer.kind === 'user' && req.viewer.subject);
    /** The signed-in viewer's own token for viewer-authorized downstream reads, or null. */
    async function viewerTokenFor(req, res) {
        if (!signedIn(req)) return null;
        try { return await asPerson(req, res, async (token) => token); } catch { return null; }
    }
    const ownerOf = (req) => `user:${req.viewer.subject}`;
    async function likesOf(req, kind, id) {
        const count = await ctx.s.db.one('SELECT COUNT(*)::int AS n FROM video_likes WHERE kind = $1 AND item_id = $2', [kind, Number(id)]);
        const liked = signedIn(req) ? await ctx.s.db.maybe('SELECT 1 AS yes FROM video_likes WHERE kind = $1 AND item_id = $2 AND owner = $3', [kind, Number(id), ownerOf(req)]) : null;
        return { count: Number(count.n) || 0, liked: Boolean(liked) };
    }
    const signInPrompt = (what, next) => html`<div class="notice signin-prompt"><p>${what}</p><p><a class="ovv-btn ovv-btn--primary" href="/auth/login?next=${encodeURIComponent(next)}">Sign in with OpenVibe</a></p></div>`;
    // `open`: a page the site's own menus link to (Upload, Record, Playlists) answers a signed-out GET with 200, noindex,
    // saying what it is for (the owner, 11-21: a sign-in page is a real page for a crawler, not a 401). Anything else 401.
    const mustSignIn = (back, why, { open = false } = {}) => (req, res, next) => (signedIn(req) ? next() : page(req, res, {
        title: 'Sign in', noindex: true,
        body: html`<h1>Sign in first</h1>${signInPrompt(why, back === 'here' ? req.originalUrl : back)}`,
    }, open && req.method === 'GET' ? 200 : 401));
    function sameSite(req, res, back) {
        if (sameOrigin(req, config.video.url)) return true;
        page(req, res, {
            title: 'Not from this site',
            body: html`<h1>That came from somewhere else</h1><p class="muted">A signed-in page that changes something has to come from openvibe.video itself. <a href="${back}">Go back</a> and try again.</p>`,
        }, 403);
        return false;
    }
    const visibilityLabel = (v) => (v === 'public' ? 'Public' : (v === 'unlisted' ? 'Unlisted' : 'Private'));

    // ── Owner tools ─────────────────────────────────────────
    // A recording's channel and a clip's maker or channel see a Manage panel. The panel only decides what to show:
    // every change is made on OpenVibe.Live AS the signed-in person (their Network token as a Bearer, through
    // sso.asViewer so an expired session is refreshed once), and Live decides whether they may make it.
    const VISIBILITIES = ['public', 'unlisted', 'private'];
    const sameName = (a, b) => Boolean(a && b && String(a).toLowerCase() === String(b).toLowerCase());
    const isStaff = (req) => ['admin', 'global_mod'].includes(String((req.viewer && req.viewer.role) || ''));
    /** The viewer's own (never staff's reach): a recording on their channel, a clip they made or cut from their stream. */
    function owns(req, kind, item) {
        if (!signedIn(req) || !item) return false;
        const me = req.viewer.username;
        if (kind === 'vod') return sameName(me, item.username);
        return sameName(me, item.username) || sameName(me, item.source_streamer_username) || sameName(me, item.channel_username);
    }
    function mayManage(req, kind, item) {
        if (!signedIn(req) || !item) return false;
        if (isStaff(req)) return true;
        const me = req.viewer.username;
        if (kind === 'vod') return sameName(me, item.username);
        return sameName(me, item.username) || sameName(me, item.source_streamer_username) || sameName(me, item.channel_username);
    }
    /**
     * Who Live lets change the visibility, so the chip offers a menu only to them (Live still decides on the write).
     * A recording: its owner or staff (Live vods.js PUT /:id). A clip (Live clips.js PUT /:id/visibility): the channel's
     * owner, staff who did not make it, or its maker only when it has no channel. A viewer who clipped someone else's
     * stream manages the title, not who can see it; they get the plain badge. Live finds a clip's channel through its
     * stream or its recording, so a clip with a recording has a channel even when the name is not on it: `sourceOwner`
     * is that recording's owner when the page could read it, and an unknown channel never makes the maker its owner.
     */
    function mayChangeVisibility(req, kind, item, sourceOwner = null) {
        if (!mayManage(req, kind, item)) return false;
        if (kind === 'vod') return true;
        const me = req.viewer.username;
        const channels = [item.source_streamer_username, item.channel_username, sourceOwner].filter(Boolean);
        if (channels.some((name) => sameName(me, name))) return true;
        if (!channels.length && item.vod_id == null) return sameName(me, item.username) || isStaff(req);
        return isStaff(req) && !sameName(me, item.username);
    }
    const asPerson = (req, res, fn) => ctx.sso.asViewer(req, res, fn);
    async function liveThread(req, res, kind, id) {
        const opts = { sort: commentSort(req), after: commentAfter(req) };
        return signedIn(req) ? asPerson(req, res, (token) => live.commentsAs(token, kind, id, opts)) : live.comments(kind, id, opts);
    }
    async function liveThreadHtml(req, res, kind, id, basePath, answer) {
        if (!answer) return raw('<section class="ovc-thread" id="comments"><h2>Comments</h2><p>Comments are unavailable right now.</p></section>');
        const expandedId = /^\d{1,15}$/.test(String(req.query.replies || '')) ? String(req.query.replies) : null;
        const belongs = expandedId && answer.comments && answer.comments.some((c) => String(c.id) === expandedId);
        let expandedReplies = null;
        if (belongs) {
            try {
                const out = signedIn(req) ? await asPerson(req, res, (token) => live.commentReplies(token, expandedId)) : await live.commentReplies(null, expandedId);
                expandedReplies = out && out.replies;
            } catch { /* the first two remain visible */ }
        }
        const endpoint = `/${kind === 'clip' ? 'c' : 'v'}/${id}/comments`;
        // The Undo bar a delete left (?deleted=<id>), for a signed-in person; Community refuses anyone but its author.
        const undoId = signedIn(req) && /^\d{1,15}$/.test(String(req.query.deleted || '')) ? String(req.query.deleted) : null;
        const undoBar = undoId ? `<form class="ovp-comment-undo" method="post" action="${endpoint}/restore?sort=${commentSort(req)}" role="status"><input type="hidden" name="comment_id" value="${undoId}"><span>Comment deleted.</span><button type="submit" class="ovk-btn">Undo</button><small>You can bring it back for two minutes.</small></form>` : '';
        return raw(undoBar + skinFlat(renderThread({ answer, base: basePath, post: `${endpoint}?sort=${commentSort(req)}`, remove: `${endpoint}/delete?sort=${commentSort(req)}`,
            signedIn: signedIn(req) && (!answer.viewer || answer.viewer.can_comment !== false), sort: commentSort(req),
            replyId: req.query.reply, expandedId: belongs ? expandedId : null, expandedReplies })));
    }

    /** A signed-in person's own view of an item Live hides from everyone else (private), or null. */
    async function ownView(req, res, kind, id, opts = {}) {
        if (!signedIn(req)) return null;
        try {
            const data = await asPerson(req, res, (token) => (kind === 'vod' ? live.vodAs(token, id) : live.clipAs(token, id)));
            const item = data && (kind === 'vod' ? data.vod : data.clip);
            // Chapter paths pass subjectEditor (round 3): the authenticated lookup stays, but the
            // gate is the immutable subject (chapterEditorOf), not the mutable username match.
            const allowed = opts.subjectEditor ? chapterEditorOf(req, item) : mayManage(req, kind, item);
            return item && allowed ? data : null;
        } catch (err) {
            if (err instanceof LiveRefusedError) return null;
            throw err;
        }
    }
    /**
     * One current-access read at serve time (re-check 10:57): as the signed-in viewer when there is one
     * (never cached), else a fresh public read — no stale-revalidate cache, so a warmed public answer
     * cannot serve bytes after the item went private. A private recording additionally passes the
     * immutable-subject editor gate (a private clip the manage gate); public/unlisted pass as Live
     * answers. Null = no access, gone, or Live unreachable (byte routes fail closed). A watch page passes
     * { busy: true }: Live being down or busy then throws (LiveUnavailableError, 502/503 page) instead of
     * reading as "not found" (plan 117: a private clip whose signing Media refused for now is 503 + Retry-After).
     */
    async function currentItem(req, res, kind, id, { busy = false } = {}) {
        try {
            const data = signedIn(req)
                ? await asPerson(req, res, (token) => (kind === 'vod' ? live.vodAs(token, id) : live.clipAs(token, id)))
                : await (kind === 'vod' ? live.currentVod(id) : live.currentClip(id));
            let item = data && (kind === 'vod' ? data.vod : data.clip);
            if (item && data && data._freshProof === true) {
                try { Object.defineProperty(item, '_freshProof', { value: true, enumerable: false }); } catch { /* proof rides the wrapper only */ }
            }
            if (!item && signedIn(req)) {
                // The subject-verified owner view (the watch page's own gate): a renamed owner
                // whose current name no longer matches the stored row still passes here.
                const own = await ownView(req, res, kind, id, kind === 'vod' ? { subjectEditor: true } : undefined).catch(() => null);
                item = own && (kind === 'vod' ? own.vod : own.clip);
            }
            if (!item) return null;
            if (item.visibility === 'private') {
                if (kind === 'vod' && !chapterEditorOf(req, item)) return null;
                if (kind === 'clip' && !mayManage(req, 'clip', item)) return null;
            }
            return item;
        } catch (err) {
            if (busy && err && err.liveUnavailable) throw err;
            return null;
        }
    }
    /** Bytes were authorized per viewer (or the item is not public): never shared-cached. */
    const restrictedBytes = (req, ...items) => signedIn(req) || items.some((i) => !i || i.visibility !== 'public');

    function ownerRefused(req, res, err, back) {
        const refused = err instanceof LiveRefusedError;
        if (!refused && !(err && err.liveUnavailable)) throw err;
        const status = refused ? (err.status === 401 ? 401 : err.status === 404 ? 404 : 403) : 502;
        return page(req, res, {
            title: 'Not saved',
            cache: cache.htmlHeaders({ private: true }),
            body: html`<h1>That was not saved</h1>${notice(refused ? `OpenVibe.Live said: ${err.message}` : err.message, 'bad')}<p><a class="ovv-btn" href="${back}">Go back</a></p>`,
        }, status);
    }
    const savedNotice = (req) => (req.query.saved === '1' ? notice('Saved on OpenVibe.Live.', 'ok') : '');
    const visibilityOptions = (current) => VISIBILITIES.map((v) => html`<option value="${v}"${v === current ? ' selected' : ''}>${visibilityLabel(v)}</option>`);
    // Who can see it, as three choices with what each means (owner, 2026-10-27: the page had no clear way to make a
    // recording private or unlisted). Radios, so the form works without JavaScript.
    const VISIBILITY_LOOK = {
        public: ['globe', 'Listed and searchable'],
        unlisted: ['link', 'Only people with the link'],
        private: ['lock', 'Only you (and staff)'],
    };
    const visibilityChoices = (current) => html`<fieldset class="ovv-vis"><legend>Who can see it</legend>${VISIBILITIES.map((v) => html`<label class="ovv-vis-opt"><input type="radio" name="visibility" value="${v}"${v === current ? ' checked' : ''}><span class="ovv-vis-card"><i class="ovg-fill" data-ov-icon="${VISIBILITY_LOOK[v][0]}" aria-hidden="true"></i><b>${visibilityLabel(v)}</b><small>${VISIBILITY_LOOK[v][1]}</small></span></label>`)}</fieldset>`;
    /** The owner's badge in the meta line: who can see it now. */
    const visibilityBadge = (v) => html`<span class="ovv-vis-badge ovv-vis-badge--${VISIBILITIES.includes(v) ? v : 'public'}"><i class="ovg-fill" data-ov-icon="${(VISIBILITY_LOOK[v] || VISIBILITY_LOOK.public)[0]}" aria-hidden="true"></i> ${visibilityLabel(v || 'public')}</span>`;
    /** The owner's Edit link in More opens the panel under the player. */
    const editButton = (what) => html`<a class="ovv-btn ovv-btn--edit" href="#manage" data-ovv-open="manage" title="Edit this ${what}: title, description, who can see it"><i class="ovg-fill" data-ov-icon="pencil" aria-hidden="true"></i> Edit</a>`;
    // The kind, the title and (for the owner or staff) the three owner controls on one row; a long title wraps
    // the controls under it, right-aligned, inside the same title row (never a separate boxed row: owner 12-20).
    const titleLine = (kind, title, controls = '') => html`<div class="ovv-title-line"><div class="ovv-title-main"><span class="ovv-kind">${kind}</span><h1 class="ovv-title">${title}</h1></div>${controls}</div>`;
    const likeButton = (state, kind, id) => html`<button class="ovv-btn ovv-like" type="button" data-ovv-like="${kind}:${id}" aria-pressed="${state.liked ? 'true' : 'false'}" title="Like this ${kind === 'clip' ? 'clip' : kind === 'upload' ? 'video' : 'recording'}"><i data-ov-icon="heart" aria-hidden="true"></i> <span class="ovv-like-word">Like <span class="ovv-like-count">${state.count}</span></span></button>`;
    // The Follow target is the account shown in the byline, not the edit owner. A clip can
    // belong to its maker while its byline follows the streamer. Names may lag after a rename.
    const knownSubject = (value) => typeof value === 'string' && SUBJECT_RE.test(value) ? value : null;
    // A clip byline's subject, from the clip copy it is drawn for: the source streamer's channel subject when the clip
    // names a streamer (the clipper's own when they are the same name), else the clipper's. Never a name looked up.
    const clipChannelSubjectOf = (c) => (!c.source_streamer_username ? knownSubject(c.creator_subject_id)
        : knownSubject(c.channel_subject_id) || (c.source_streamer_username === c.username ? knownSubject(c.creator_subject_id) : null));
    // An older record Live sent without creator_subject_id: whose AI training switch counts is found by name, as
    // before; only while MEDIAHUB_AI_TRAINING_SIGNALS is on, and only for that switch. A face or a player subject
    // never comes from a name; a failed or unknown lookup is null (no training).
    const trainSubjectByName = async (username) => {
        if (!(ctx.aiTraining && ctx.aiTraining.enabled) || !username || !live.isUsername(username)) return null;
        try { return knownSubject(await subjectOf(username)); } catch { return null; }
    };
    const isOwnChannel = (req, username, subject) => signedIn(req)
        && (knownSubject(subject) ? req.viewer.subject === subject : sameName(req.viewer.username, username));
    const channelRow = (req, username, name, followers, subject) => {
        if (!username) return '';
        const own = isOwnChannel(req, username, subject);
        const channel = `${livePublic}/@${username}`;
        const count = Number(followers);
        return html`<div class="ovv-byline"><a class="ovv-avatar" href="${channel}" aria-hidden="true" tabindex="-1">${String(name || username).slice(0, 1).toUpperCase()}${live.isUsername(String(username)) ? html`<img src="${config.networkUrl}/avatar/${username}" alt="" loading="lazy">` : ''}</a><div class="ovv-byline-text"><span class="ovv-channel-identity" title="@${username}"><a class="ovv-channel-name" href="${channel}"${markAttr({ username, subject })}>@${handleSpelling(username, name)}</a></span>${Number.isSafeInteger(count) && count >= 0 ? html`<span class="ovv-meta">${count.toLocaleString('en-US')} ${count === 1 ? 'follower' : 'followers'}</span>` : ''}</div>${own ? '' : html`<a class="ovv-btn ovv-follow" href="${channel}" data-ovv-follow="${username}" title="Follow ${name || username}"><i class="ovg-fill" data-ov-icon="plus" aria-hidden="true"></i> <span class="ovv-follow-w">Follow</span></a>`}</div>`;
    };
    // More: what the row has no room for (11-17, Maticus: "some weird horizontal scroll bar with a bunch of shit in it";
    // eight buttons scrolled sideways, cut off even at 1280 px). Download is a row of its own here on a phone, where the
    // row keeps five tiles; Watch together and Ask your agent live here at every width. The owner's Edit and Delete are
    // not here any more: they sit on the title row (ownerBar).
    const watchMore = ({ path, kind, items, extras = '', download = false, copyMap = null }) => actionMenu({ icon: 'more', label: 'More', cls: 'ovv-more-menu', body: html`<div class="ovv-more-actions">${download ? html`<a class="ovv-more-dl" href="#download" data-ovv-more-dl><i data-ov-icon="download" aria-hidden="true"></i> Download</a>` : ''}${extras}<button type="button" data-ovv-copy-time="${base}${path}"${copyMap ? html` data-ovv-copy-time-map="${copyMap}"` : ''}><i data-ov-icon="copy" aria-hidden="true"></i> Copy link at time</button><button type="button" data-ovv-pip hidden><i data-ov-icon="window-restore" aria-hidden="true"></i> Picture in picture</button><a href="mailto:report@openvibe.network?subject=${encodeURIComponent(`Report ${kind} ${base}${path}`)}"><i data-ov-icon="flag" aria-hidden="true"></i> Report</a>${menuLinks(items)}</div>` });
    /**
     * The owner's controls on the title row: the Public/Unlisted/Private chip, Edit and Delete in plain sight (11-17,
     * Maticus: "the 'edit' button is buried … and delete button below that": both were in More, the last of eight
     * buttons in a row that scrolled sideways). Three plain 44 px controls, no panel around them; the title line
     * places them at its right and wraps them under a long title (owner 12-20). Edit opens the panel under the player;
     * Delete asks once in its own small menu.
     */
    // 11-18 (the owner's phone: "this ain't my clip" on someone else's clip): staff manage anyone's, and then the bar says
    // so ("As staff · @name's clip") instead of calling it theirs.
    const ownerBar = (kind, id, item, staff = false, canSetVisibility = true) => {
        const what = kind === 'vod' ? 'recording' : 'clip';
        const whose = String(item.channel_username || item.source_streamer_username || item.username || '').slice(0, 40);
        const who = staff
            ? html`<span class="ovv-ownerbar-who is-staff"><i class="ovg-fill" data-ov-icon="key" aria-hidden="true"></i> As staff${whose ? html` · <span${markAttr({ username: whose })}>@${whose}</span>'s ${what}` : ''}</span>`
            : html`<span class="ovv-ownerbar-who"><i class="ovg-fill" data-ov-icon="user" aria-hidden="true"></i> Your ${what}</span>`;
        return html`<div class="ovv-ownerbar${staff ? ' is-staff' : ''}" role="group" aria-label="${staff ? `Staff tools on this ${what}` : `Your ${what}`}">${who}${canSetVisibility ? visibilityMenu(`/${kind === 'vod' ? 'v' : 'c'}/${id}`, item.visibility) : visibilityStatic(item.visibility)}<span class="ovv-ownerbar-tools">${!staff && config.video.profilePin ? pinButton(kind, id) : ''}${editButton(what)}${deleteAction({ action: `/${kind === 'vod' ? 'v' : 'c'}/${id}`, what })}</span></div>`;
    };
    // Ask 37 (owner 12-20): the chip changes who can see it right there, not only through Edit. Three 44 px choices in
    // one form (works without JavaScript); each saves on OpenVibe.Live as the person, and Live checks they may.
    const visibilityMenu = (action, visibility, { audRev, audience } = {}) => {
        // Uploads already have a revision-checked manage form. The chip is a second form to that same endpoint,
        // with only the audience and the same snapshot revision, never title/description or new privileges.
        const upload = typeof audRev === 'string';
        const people = upload && audience === 'people';
        const now = people ? 'people' : VISIBILITIES.includes(visibility) ? visibility : 'public';
        const choices = people ? ['public', 'unlisted', 'people', 'private'] : VISIBILITIES;
        const label = (v) => v === 'people' ? 'Specific people' : visibilityLabel(v);
        const look = (v) => v === 'people' ? ['group', 'People you choose'] : VISIBILITY_LOOK[v];
        const badge = people ? html`<span class="ovv-vis-badge ovv-vis-badge--private"><i class="ovg-fill" data-ov-icon="group" aria-hidden="true"></i> Specific people</span>` : visibilityBadge(now);
        const revision = upload ? html`<input type="hidden" name="aud_rev" value="${audRev}">` : '';
        return html`<details class="ovv-pop ovv-vis-menu" data-ovv-menu><summary class="ovv-vis-link" title="Change who can see it" aria-label="Who can see it: ${label(now)}. Change">${badge}</summary><div class="ovv-pop-panel" role="group" aria-label="Who can see it"><p class="ovv-pop-title">Who can see it</p><form class="ovv-vis-picks" method="post" action="${action}/${upload ? 'manage' : 'visibility'}">${revision}${choices.map((v) => html`<button class="ovv-vis-pick" type="submit" name="${people ? 'audience' : 'visibility'}" value="${people && v === 'unlisted' ? 'link' : v}" aria-pressed="${v === now ? 'true' : 'false'}"><i class="ovg-fill" data-ov-icon="${look(v)[0]}" aria-hidden="true"></i><span><b>${label(v)}</b><small>${look(v)[1]}</small></span></button>`)}</form></div></details>`;
    };
    // The clip's maker on someone else's channel: who can see it is the streamer's to choose, so a plain badge, no menu.
    const visibilityStatic = (visibility) => {
        const now = VISIBILITIES.includes(visibility) ? visibility : 'public';
        return html`<span class="ovv-vis-static" title="The streamer chooses who can see clips of their stream" aria-label="Who can see it: ${visibilityLabel(now)}">${visibilityBadge(now)}</span>`;
    };
    // A year-old item's day, written in the reader's own time zone by theme-loader.js (data-ov-time="date"); the
    // server's day stays as the text for crawlers and no-script. Live's 'YYYY-MM-DD HH:MM:SS' is UTC (streamDate).
    const oldDay = (date) => {
        const when = date instanceof Date ? date : streamDate(date);
        const day = dayLabel(when || date);
        return when && day ? html`<time datetime="${when.toISOString()}" data-ov-time="date">${day}</time>` : day;
    };
    const watchFacts = (views, date, duration, visibility, watched = null, resumed = null, real = null) => {
        const count = Math.max(0, Number(views) || 0);
        const watchedCount = watched == null ? null : Math.max(0, Number(watched) || 0);
        const stamp = date instanceof Date ? date.getTime() : Date.parse(String(date || ''));
        const days = Number.isFinite(stamp) ? Math.max(0, Math.floor((Date.now() - stamp) / 86400000)) : null;
        const weeks = days == null ? 0 : Math.round(days / 7);
        const months = days == null ? 0 : Math.round(days / 30);
        const age = days == null ? '' : days === 0 ? 'today' : days < 7 ? `${days} ${days === 1 ? 'day' : 'days'} ago` : days < 35 ? `${weeks} ${weeks === 1 ? 'week' : 'weeks'} ago` : days < 365 ? `${months} ${months === 1 ? 'month' : 'months'} ago` : oldDay(date);
        const seconds = Math.max(0, Math.floor(Number(duration) || 0));
        const length = seconds ? seconds < 60 ? `${seconds} s` : seconds < 3600 ? `${Math.round(seconds / 60)} min` : `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min` : '';
        return html`<span${real ? html` data-ov-view-count data-ov-views="${count}" data-ov-views-real='${JSON.stringify(real)}'` : ''}>${count.toLocaleString('en-US')} ${count === 1 ? 'view' : 'views'}</span>${watchedCount != null ? html`<span>· ${watchedCount.toLocaleString('en-US')} watched</span>` : ''}${age ? html`<span>· ${age}</span>` : ''}${visibilityBadge(visibility)}${length ? html`<span>· ${length}</span>` : ''}${resumed ? html`<span>· ${resumed}</span>` : ''}`;
    };
    /** A joined recording's own account of its parts (plan-continuity): null unless Live's parts
     * list verifies at least two parts (the same checks chapters map through: nonblank, finite,
     * nonnegative offsets and a finite positive duration -- a blank reads as 0 to Number(), so it
     * must be refused explicitly); the gap is the stream time between parts, left out of the video.
     * Wording stays neutral ("Recorded in N parts") unless the producer's own reason on every
     * later part confirms a restart: a part boundary alone also happens on reconnects and manual
     * joins, and proves nothing about why the recording split. Display only -- no seek from it. */
    function resumedFactOf(vod) {
        const rec = vod && vod.recording;
        if (!rec || !rec.joined || String(rec.vod_id) !== String(vod.id) || !Array.isArray(rec.parts)) return null;
        const num = (v) => (v != null && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
        const parts = rec.parts
            .map((p) => {
                if (!p) return null;
                const streamOffset = num(p.stream_offset_sec);
                const start = num(p.start_sec);
                const duration = num(p.duration_sec);
                if (streamOffset == null || streamOffset < 0 || start == null || start < 0 || duration == null || duration <= 0) return null;
                const why = String(p.why || p.reason || '').trim().toLowerCase();
                return { streamOffset, duration, restart: p.restart === true || why === 'restart' };
            })
            .filter(Boolean)
            .sort((a, b) => a.streamOffset - b.streamOffset);
        if (parts.length < 2) return null;
        let gap = 0;
        for (let i = 1; i < parts.length; i++) gap += Math.max(0, parts[i].streamOffset - (parts[i - 1].streamOffset + parts[i - 1].duration));
        const tail = gap > 0 ? ` · ${Math.round(gap)} s gap` : '';
        return parts.slice(1).every((p) => p.restart)
            ? `Resumed ${parts.length - 1}× after a restart${tail}`
            : `Recorded in ${parts.length} parts${tail}`;
    }
    /** A joined recording's verified parts (plan-continuity, M65): Live's parts list through the same
     * strict timings chapters map through -- nonblank, finite, nonnegative stream offset and video
     * start, finite positive duration (a blank reads as 0 to Number(), so refused explicitly) --
     * sorted by video time. Display only: links use the part's own start_sec, never a translation. */
    function verifiedPartsOf(vod) {
        const rec = vod && vod.recording;
        if (!rec || !rec.joined || String(rec.vod_id) !== String(vod.id) || !Array.isArray(rec.parts)) return [];
        const num = (v) => (v != null && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
        return rec.parts
            .map((p, index) => {
                if (!p) return null;
                const streamOffset = num(p.stream_offset_sec);
                const start = num(p.start_sec);
                const duration = num(p.duration_sec);
                // The producer's gap reason for this part (plan-continuity), whitelisted: a reason
                // outside the known words stays blank rather than being invented or echoed raw.
                const why = String(p.why || p.reason || '').trim().toLowerCase();
                const reason = why === 'restart' || why === 'network' || why === 'away' ? why : '';
                // The producer's own gap-before claim and this part's place in the original list
                // (20:53): a gap row may only be claimed when the two verified neighbours were
                // originally adjacent, or the producer verified the gap itself -- never across a
                // part verification dropped, whose playable time is not a gap.
                const gapBeforeRaw = num(p.gap_before_sec);
                const gapBefore = gapBeforeRaw != null && gapBeforeRaw >= 0 ? gapBeforeRaw : null;
                return streamOffset != null && streamOffset >= 0 && start != null && start >= 0 && duration != null && duration > 0 ? { start, duration, streamOffset, reason, index, gapBefore } : null;
            })
            .filter(Boolean)
            .sort((a, b) => a.start - b.start);
    }
    /** The verified parts of a JOINED recording, or null when it is not joined. An empty
     * array means joined with zero verified parts: no wall-clock mapping exists then, and
     * callers must fall back to elapsed seconds instead of inventing a flat conversion. */
    function joinedVerifiedParts(vod) {
        const rec = vod && vod.recording;
        if (!rec || !rec.joined || String(rec.vod_id) !== String(vod.id)) return null;
        return verifiedPartsOf(vod);
    }
    /** The segments a wall-clock time maps through for this presented VOD: a joined
     * recording's verified parts, or -- for an ordinary split recording's part page --
     * that part's one verified span within the stream (its stream_offset_sec), so a
     * copied wall-clock link reopens where it was copied instead of off by the offset.
     * Null when neither is verified (flat/elapsed handling applies upstream). */
    function seekPartsOf(vod) {
        const joined = joinedVerifiedParts(vod);
        if (joined) return joined;
        const offRaw = vod && vod.stream_offset_sec;
        const off = offRaw != null && String(offRaw).trim() !== '' ? Number(offRaw) : NaN;
        if (!Number.isFinite(off) || off < 0) return null;
        const dur = Number(vod.duration_seconds);
        return [{ start: 0, duration: Number.isFinite(dur) && dur > 0 ? dur : Infinity, streamOffset: off }];
    }
    /** Wall-clock segments for Copy link at time (M71/20:41, bounded 20:53): "mediaFromMs:mediaToMs:wallBaseMs"
     * triples in the page's media time (mediaToMs -1 = unbounded). Joined playback maps through BOUNDED
     * verified part ranges -- even one verified part keeps its known stream offset, and positions outside
     * every verified range fall back to elapsed-seconds links rather than extrapolating. Anything else is
     * one flat unbounded segment. Null when no stream start is known (plain-seconds links). */
    function copyTimeMap(sourceVod, offsetSec = 0, stopSec = Infinity) {
        const startSec = utcSeconds(sourceVod && sourceVod.stream_started_at);
        if (!Number.isFinite(startSec)) return null;
        const parts = seekPartsOf(sourceVod);
        if (Array.isArray(parts) && !parts.length) return null;
        if (Array.isArray(parts)) {
            const segs = [];
            for (const pt of parts) {
                const fromSrc = Math.max(pt.start, offsetSec);
                const toSrc = Math.min(pt.start + pt.duration, stopSec);
                if (!(toSrc > fromSrc)) continue;
                segs.push(`${Math.round((fromSrc - offsetSec) * 1000)}:${Math.round((toSrc - offsetSec) * 1000)}:${Math.round((startSec + pt.streamOffset + (fromSrc - pt.start)) * 1000)}`);
            }
            return segs.length ? segs.join(',') : null;
        }
        return `${Math.round(-offsetSec * 1000)}:-1:${Math.round(startSec * 1000)}`;
    }
    // The public count under the player: Media's public views (Live's read carries counts from Media when it has
    // them), with Live's old view_count only as the fallback. The owner's own "N watched" asks Media real=1 with the
    // person's own Network token; anyone else's page never asks.
    const publicViewsOf = (item) => (item && item.counts && item.counts.views != null && Number.isFinite(Number(item.counts.views))
        ? Number(item.counts.views) : (item && item.view_count));
    // Expanded analytics belong to the current immutable owner, not to the holder of an old handle.
    const analyticsOwnerOf = (req, item) => signedIn(req) && item
        && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(item.creator_subject_id || ''))
        && item.creator_subject_id === req.viewer.subject;
    const sameAnalyticsObject = (a, b) => a && b && Number(a.id) === Number(b.id)
        && String(a.object_id || '') === String(b.object_id || '');
    function ownerRealOf(req, res, kind, id, item) {
        if (!analyticsOwnerOf(req, item)) return Promise.resolve(null);
        return asPerson(req, res, async (token) => {
            const data = await (kind === 'vod' ? live.vodAs(token, id) : live.clipAs(token, id));
            const current = data && (kind === 'vod' ? data.vod : data.clip);
            if (!data || data._freshProof !== true || !analyticsOwnerOf(req, current) || !sameAnalyticsObject(item, current)) return null;
            return ctx.media.viewerRealCounts(kind, id, token);
        }).catch(() => null);
    }
    const watchedOf = (real) => real && real.watched != null ? real.watched : null;
    // 12-12 (plan 10r c): under the about block, the video's relatives on the other OpenVibe sites (Shared ov-related.js,
    // loaded by the navbar from 4.419.0; an empty place before that, which takes no room). Its words: the title and tags.
    const relatedPlace = (q) => (q ? html`<section class="ovv-related" data-ov-related data-q="${q}" data-site="openvibe.video" data-limit="6"></section>` : '');
    const watchAbout = ({ facts, description, source = '', madeBy = '', madeByUser = null, ai = '', parts = '', from = '', chapters: chapterRows = [], path = '', tags = [], related = '' }) => html`<details class="ovv-about" id="about">
<summary><div class="ovv-about-facts">${facts}</div>
<span class="ovv-about-preview">${description || 'More about this video'}</span>
${source ? html`<div class="ovv-about-source">${source}</div>` : ''}
<span class="ovv-about-more">…more</span><span class="ovv-about-toggle-less">Show less</span></summary>
<div class="ovv-about-rest">${description && description !== ai ? html`<p class="ovv-about-text">${description}</p>` : ''}
${madeBy ? html`<p class="ovv-about-from">Made by ${madeByUser ? html`<span${markAttr({ username: madeByUser })}>${madeBy}</span>` : madeBy}</p>` : ''}${parts}${from}
${chapterRows.length ? html`<div class="ovv-about-chapters"><h3>Chapters</h3>${chapterRows.map((m) => html`<a href="${path}${path.includes('?') ? '&' : '?'}t=${m.offset_seconds}">${clock(m.offset_seconds)} ${m.description}</a>`)}</div>` : ''}
${tags.length ? html`<p class="ovv-about-tags">${tags.map((tag) => html`<span>#${tag}</span>`)}</p>` : ''}
${ai ? html`<p class="ovv-about-text"><span class="ovv-ai-chip">AI summary</span> ${ai}</p>` : ''}
    </div></details>${relatedPlace(String(related || '').replace(/\s+/g, ' ').trim().slice(0, 200))}`;

    /**
     * "Clip" in the action row: a finished recording, any signed-in viewer who can see it (Live's rule, as on Live). A
     * small form under the button; signed out, the button signs in first and comes back.
     */
    function clipAction(req, id, vod) {
        if (vod.is_recording) return '';
        if (!signedIn(req)) {
            return html`<a class="ovv-btn" href="/auth/login?next=${encodeURIComponent(req.originalUrl)}" title="Sign in to make a clip of up to ${CLIP_MAX_SECONDS} seconds"><i class="ovg-fill" data-ov-icon="scissors" aria-hidden="true"></i> Clip</a>`;
        }
        const dur = Math.floor(Number(vod.duration_seconds) || 0);
        // The whole video of a stream recorded in parts: its times are the video's, and a clip may cross a join.
        const whole = !!(vod.recording && vod.recording.joined && String(vod.recording.vod_id) === String(id));
        return actionMenu({ icon: 'scissors', label: 'Clip', title: `Make a clip of up to ${CLIP_MAX_SECONDS} seconds`, cls: 'ovv-clipper', body: html`<p class="ovv-pop-title">Make a clip</p>
<form class="ovv-owner-form" method="post" action="/v/${id}/clip">
${whole ? html`<input type="hidden" name="recording_time" value="1">` : ''}
<div class="ovv-clip-times">
<label class="ovv-field"><span>Start</span><input name="start" type="text" placeholder="0:00" required aria-describedby="ovv-clip-times-note" data-ovv-clip-start${dur ? html` data-ovv-clip-duration="${dur}"` : ''}></label>
<label class="ovv-field"><span>End</span><input name="end" type="text" placeholder="0:30" required aria-describedby="ovv-clip-times-note" data-ovv-clip-end></label>
</div>
<p class="ovv-clip-now" hidden data-ovv-clip-now><button type="button" class="ovv-btn ovv-btn--small" data-ovv-clip-mark="start">Start here</button> <button type="button" class="ovv-btn ovv-btn--small" data-ovv-clip-mark="end">End here</button></p>
<label class="ovv-field"><span>Title <span class="ovv-fine">(optional)</span></span><input name="title" type="text" maxlength="100" placeholder="Leave empty: AI names it" aria-describedby="ovv-clip-title-note"></label>
<p class="ovv-fine" id="ovv-clip-title-note">With no title, AI names the clip from what happens and what is said in it, a minute or so after it is cut.</p>
<p class="ovv-fine" id="ovv-clip-times-note">Up to ${CLIP_MAX_SECONDS} seconds${dur ? `, within ${clock(dur)}` : ''}. Times are m:ss, h:mm:ss, or a date like 2026-10-26T21:05:28Z. It is cut on OpenVibe.Media and credited to you.</p>
<button class="ovv-btn ovv-btn--primary" type="submit">Make the clip</button>
</form>` });
    }

    // `canSetVisibility`: the same answer as the owner bar's chip (mayChangeVisibility). A clip's maker on someone else's
    // channel gets no visibility choices here either, only what it is: the form then leaves the visibility out, and
    // /c/:id/manage keeps it, so saving a title never ends in Live's "Only the streamer can change clip visibility".
    function ownerPanel(req, kind, id, item, chaptersText = '', showChapters = false, fullManage = true, canSetVisibility = true) {
        const what = kind === 'vod' ? 'recording' : 'clip';
        const action = `/${kind === 'vod' ? 'v' : 'c'}/${id}`;
        return html`<details class="ovv-panel ovv-owner" id="manage" data-ovv-draft-scope="${draftScope(req, kind, id)}"><summary><h2 id="h-owner"><i class="ovg-fill" data-ov-icon="pencil" aria-hidden="true"></i> Edit this ${what}</h2><span class="ovv-fine">${fullManage ? `Title, ${kind === 'vod' ? 'description, ' : ''}${canSetVisibility ? 'who can see it, ' : ''}labels` : 'Your chapters'}</span></summary>
${fullManage ? html`<form class="ovv-owner-form" method="post" action="${action}/manage">
<label class="ovv-field"><span>Title</span><input name="title" type="text" maxlength="200" value="${item.title || ''}" required></label>
${kind === 'vod' ? html`<label class="ovv-field"><span>Description</span><textarea name="description" rows="3" maxlength="2000">${item.description || ''}</textarea></label>` : ''}
${canSetVisibility ? visibilityChoices(item.visibility || 'public') : html`<p class="ovv-fine ovv-vis-fixed">Who can see it: ${visibilityLabel(VISIBILITIES.includes(item.visibility) ? item.visibility : 'public')}. The streamer chooses who can see clips of their stream.</p>`}
${labelsUi.picker(item, { what: `the ${what}`, id: `labels-${kind}` })}
<button class="ovv-btn ovv-btn--primary" type="submit">Save changes</button>
</form>` : ''}
${kind === 'vod' && showChapters ? html`<form class="ovv-owner-form" method="post" action="/v/${id}/chapters">
<label class="ovv-field"><span>Chapters</span><textarea name="chapters_text" rows="6" maxlength="20000" placeholder="0:00 First chapter">${chaptersText}</textarea></label>
<p class="ovv-fine">One chapter per line: the time, then the title (for example <code>12:30 Building the robot</code>). Saving replaces the automatic chapters on the watch page, the seek bar and the downloads. Leave it empty and save to remove yours and go back to automatic.</p>
<button class="ovv-btn ovv-btn--primary" type="submit">Save chapters</button>
</form>` : ''}
</details>`;
    }

    // The shell's navbar/footer scripts come from the site's own /shared copy, and the one
    // product stylesheet/script live in public/.
    r.use('/shared', ovServe.handler());
    { const { minifiedScripts, SCRIPT_PATH } = require('../http/scripts'); r.get(SCRIPT_PATH, minifiedScripts(PUBLIC_DIR, assetVersion)); }
    r.use(express.static(PUBLIC_DIR, {
        index: false, redirect: false,
        setHeaders(res, filePath) {
            const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
            const v = res.req && res.req.query && res.req.query.v;
            res.setHeader('Cache-Control', cache.assetHeaders(rel, { hashed: !!v && v === assetVersion(rel) }));
        },
    }));

    // ── Playlist API (openvibe.video only; the drive's /api/v1 is untouched) ──
    // ── Watch together (Party watch v1): what openvibe.party plays for a watch page, and what it offers to pick ──
    //   GET /api/v1/video/watchable?url=<a watch page>   { kind, title, page_url, file_url, thumbnail_url, duration_s, channel }
    //   GET /api/v1/video/watchable/latest?limit=1-12    { items: [the same, without file_url] }
    // Only what anyone with the link may watch: public or unlisted, ready, and with no content label in force (a party
    // is shown to everyone in it). A private item, one still processing, or a page on another site is a 404. Read-only,
    // no cookies, cached a minute: Chat calls it from the server when a person pastes a link or opens the party home.
    // Live not answering a recording's or clip's lookup is a 503, never kept (plan 204): Chat then says "didn't answer",
    // not "can't be watched", and the next try asks Live again.
    const WATCHABLE_LIVE = new URL(livePublic).host;
    const watchable = (o) => ({
        kind: o.kind, title: String(o.title || (o.kind === 'clip' ? 'Clip' : 'Video')).slice(0, 200),
        page_url: o.page_url, thumbnail_url: httpsUrl(o.thumbnail_url) || null,
        duration_s: Number(o.duration_seconds) > 0 ? Math.round(Number(o.duration_seconds)) : null,
        channel: o.channel || null,
    });
    async function liveItem(kind, id) {
        if (!live.isId(String(id))) return null;
        // An authority read (?fresh=1), never the display cache: that one serves a last good answer for up to 30 minutes
        // when Live fails, which would play (and keep for another minute) a link Live cannot vouch for now. Null is Live's
        // own 404; Live down, a 5xx or not JSON throws (LiveUnavailableError, Live's wait in retryAfter) and the route
        // answers 503. The minute's cache below is the only one in front of it.
        const data = await (kind === 'clip' ? live.currentClip(String(id)) : live.currentVod(String(id)));
        const item = data && (kind === 'clip' ? data.clip : data.vod);
        if (!partyPlayable(item)) return null;
        const file = fileOf(item);
        if (!file) return null;
        return { ...watchable({ kind, title: item.title, page_url: `${base}${watchHref(kind, item.id || id, item.watch_id)}`, thumbnail_url: item.thumbnail_url,
            duration_seconds: item.duration_seconds, channel: item.username || (item.channel && item.channel.username) || null }), file_url: file };
    }
    async function resolveWatchable(raw) {
        let u;
        try { u = new URL(String(raw || '')); } catch { return null; }
        if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
        const host = u.host.toLowerCase().replace(/^www\./, '');
        if (host === new URL(base).host) {
            const v = /^\/v\/(\d{1,12})$/.exec(u.pathname);
            if (v) return liveItem('vod', v[1]);
            const c = /^\/c\/(\d{1,12})$/.exec(u.pathname);
            if (c) return liveItem('clip', c[1]);
            if (u.pathname !== '/watch') return null;
            const watchId = String(u.searchParams.get('v') || '');
            if (!/^[A-Za-z0-9_-]{11}$/.test(watchId)) return null;
            const row = await ctx.videoUploads.byWatchId(watchId);
            if (row) {
                if (row.status !== 'ready' || !partyPlayable(row)) return null;
                const v2 = await ctx.videoUploads.playback(row).catch(() => null);
                const file = v2 && fileOf(v2);
                if (!file) return null;
                return { ...watchable({ kind: 'upload', title: row.title, page_url: `${base}/watch?v=${row.watch_id}`, thumbnail_url: row.thumbnail_url,
                    duration_seconds: row.duration_seconds, channel: row.owner_username || null }), file_url: file };
            }
            const out = await ctx.media.watchResolve(watchId).catch(() => null);
            const ref = out && out.ok && out.data;
            if (!ref || (ref.kind !== 'vod' && ref.kind !== 'clip')) return null;
            return liveItem(ref.kind, ref.id);
        }
        // A recording's or a clip's old address on OpenVibe.Live (it redirects here).
        if (host === WATCHABLE_LIVE) {
            const m = /^\/(vod|v|clip|c)\/(\d{1,12})$/.exec(u.pathname);
            if (m) return liveItem(m[1] === 'clip' || m[1] === 'c' ? 'clip' : 'vod', m[2]);
        }
        return null;
    }
    const watchableCache = new Map();   // key → { at, value }
    // One lookup per key at a time (the authority read has no shared in-flight read of its own); a failed one is not kept.
    const watchableInFlight = new Map();
    const cached = async (key, fn) => {
        const hit = watchableCache.get(key);
        if (hit && Date.now() - hit.at < 60_000) return hit.value;
        const running = watchableInFlight.get(key);
        if (running) return running;
        const request = (async () => {
            const value = await fn();
            if (watchableCache.size > 500) watchableCache.clear();
            watchableCache.set(key, { at: Date.now(), value });
            return value;
        })().finally(() => { if (watchableInFlight.get(key) === request) watchableInFlight.delete(key); });
        watchableInFlight.set(key, request);
        return request;
    };
    const watchableProblem = (res, status, detail, { code = 'video.not_watchable', title = 'Not watchable' } = {}) => res.status(status).type('application/problem+json')
        .json({ type: `https://openvibe.network/problems/${code}`, title, status, code, detail });
    r.get('/api/v1/video/watchable/latest', async (req, res) => {
        const limit = Math.max(1, Math.min(12, Number(req.query.limit) || 8));
        const items = await cached(`latest:${limit}`, async () => {
            const [vods, clips, uploads] = await Promise.all([
                settle(live.feed({ type: 'vods', limit: 12 })), settle(live.feed({ type: 'clips', limit: 8 })),
                ctx.videoUploads.latest(8).catch(() => []),
            ]);
            const fromFeed = (answer, kind) => itemsOf(answer)
                .filter((x) => !labelsUi.inForce(x).length && !(kind === 'vod' && Number(x.duration_seconds) > 0 && Number(x.duration_seconds) < MIN_HOME_SECONDS))
                .map((x) => ({ at: x.created_at, ...watchable({ kind, title: x.title, page_url: `${base}${watchHref(kind, x.id, x.watch_id)}`, thumbnail_url: x.thumbnail_url,
                    duration_seconds: x.duration_seconds, channel: x.channel && x.channel.username ? x.channel.username : null }) }));
            const fromUploads = (uploads || []).filter((x) => !labelsUi.inForce(x).length).map((x) => ({ at: x.ready_at || x.created_at, ...watchable({ kind: 'upload', title: x.title,
                page_url: `${base}${x.watch_id ? `/watch?v=${x.watch_id}` : `/u/${x.id}`}`, thumbnail_url: x.thumbnail_url, duration_seconds: x.duration_seconds, channel: x.owner_username || null }) }));
            return [...fromFeed(vods, 'vod'), ...fromFeed(clips, 'clip'), ...fromUploads]
                .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
                .slice(0, limit)
                .map(({ at, ...x }) => x);
        });
        res.set('Cache-Control', 'public, max-age=60');
        res.json({ items });
    });
    r.get('/api/v1/video/watchable', async (req, res) => {
        const url = String(req.query.url || '').slice(0, 2048);
        if (!url) return watchableProblem(res, 400, 'Name the watch page: ?url=https://openvibe.video/watch?v=…');
        let item;
        try {
            item = await cached(`one:${url}`, () => resolveWatchable(url));
        } catch (err) {
            // Not knowing is not "no": a failed lookup is never the 404 Chat shows as "can't be watched", and never kept.
            if (!(err && err.liveUnavailable)) log.warn('[OpenVibe.Video] watchable lookup failed:', (err && err.message) || '');
            const wait = err && Number(err.retryAfter) > 0 ? Math.min(60, Math.ceil(Number(err.retryAfter))) : 30;
            res.set('Cache-Control', 'no-store').set('Retry-After', String(wait));
            const detail = err && err.liveUnavailable ? 'OpenVibe.Live did not answer; try again in a minute.' : 'That could not be looked up just now; try again in a minute.';
            return watchableProblem(res, 503, detail, { code: 'video.source_unavailable', title: 'Did not answer' });
        }
        if (!item) return watchableProblem(res, 404, 'That is not a video anyone with the link may watch together.');
        res.set('Cache-Control', 'public, max-age=60');
        res.json(item);
    });

    r.use('/api/v1/video', createVideoApiRoutes({ ...ctx, live }));
    r.get('/api/v1/share-defaults/video', ctx.principal.middleware, async (req, res) => {
        if (req.principal.kind !== 'user') return res.status(401).json({ code: 'auth.required', detail: 'Sign in to see your video default.' });
        res.set('Cache-Control', 'no-store').json({ kind: 'video', audience: await ctx.sharing.defaultAudience(req.principal.requester, 'video') });
    });
    r.put('/api/v1/share-defaults/video', ctx.principal.middleware, express.json({ limit: '8kb' }), async (req, res) => {
        if (req.principal.kind !== 'user') return res.status(401).json({ code: 'auth.required', detail: 'Sign in to change your video default.' });
        if (req.principal.viaSession && !sameOrigin(req, config.video.url)) return res.status(403).json({ code: 'request.cross_site' });
        const audience = String((req.body || {}).audience || '');
        if (!ctx.sharing.AUDIENCES.includes(audience)) return res.status(422).json({ code: 'share.default_invalid' });
        const owner = req.principal.requester;
        await ctx.sharing.setDefaultAudience(owner, 'video', audience);
        const changed = req.body.apply === true ? await ctx.sharing.applyDefault(owner, 'video', audience) : 0;
        return res.set('Cache-Control', 'no-store').json({ kind: 'video', audience, changed });
    });
    // Uploads' part API (server/video/upload-routes.js): raw parts and its own JSON, before the forms' parser.
    r.use('/api/v1/videos', createUploadApi({ ctx, config }));
    // The playlist forms are web forms (no JavaScript): urlencoded text. The API router above has its own JSON
    // parser, so the two never read each other's bodies.
    r.use(express.urlencoded({ extended: false, limit: '64kb' }));
    r.post('/:kind(v|c)/:id/comments', mustSignIn('here', 'Sign in to comment.'), commentLimit, commentMultipart, async (req, res) => {
        const kind = req.params.kind === 'c' ? 'clip' : 'vod';
        const id = String(req.params.id || '');
        const back = `/watch?v=${encodeURIComponent(String(req.query.v || ''))}`;
        if (!live.isId(id)) return notFound(req, res);
        if (!sameSite(req, res, back)) return undefined;
        let form;
        try { form = await readCommentForm(req); }
        catch (err) { return page(req, res, { title: 'Comment not sent', body: html`<h1>Comment not sent</h1><p>${err.message}</p><p><a href="/${req.params.kind}/${id}#comments">Go back</a></p>` }, 422); }
        try {
            await asPerson(req, res, async (token) => {
                const attachments = [];
                for (const file of form.files) {
                    const out = await live.uploadCommentFile(token, kind, id, file, req.ip);
                    if (!out || !out.attachment) throw new Error('The file could not be attached');
                    attachments.push(out.attachment);
                }
                return live.postComment(token, kind, id, { message: form.message, parent_id: form.parent_id, attachments }, req.ip);
            });
            return res.redirect(303, `/${req.params.kind}/${id}?sort=${commentSort(req)}#comments`);
        } catch (err) { return ownerRefused(req, res, err, `/${req.params.kind}/${id}#comments`); }
    });
    r.post('/:kind(v|c)/:id/comments/delete', mustSignIn('here', 'Sign in to remove a comment.'), commentLimit, async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFound(req, res);
        if (!sameSite(req, res, `/${req.params.kind}/${id}`)) return undefined;
        const commentId = String(req.body.comment_id || '');
        if (!/^\d{1,15}$/.test(commentId)) return notFound(req, res);
        try {
            const out = await asPerson(req, res, (token) => live.deleteComment(token, commentId, req.ip));
            // Its author's delete can be undone for two minutes (Community answers how, through Live): an Undo bar.
            const undoable = out && out.undo ? `&deleted=${commentId}` : '';
            return res.redirect(303, `/${req.params.kind}/${id}?sort=${commentSort(req)}${undoable}#comments`);
        } catch (err) { return ownerRefused(req, res, err, `/${req.params.kind}/${id}#comments`); }
    });
    // Undo a comment's delete (plan §U.2): its author, from the bar the delete left; Community checks it is theirs.
    r.post('/:kind(v|c)/:id/comments/restore', mustSignIn('here', 'Sign in to bring a comment back.'), commentLimit, async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFound(req, res);
        if (!sameSite(req, res, `/${req.params.kind}/${id}`)) return undefined;
        const commentId = String(req.body.comment_id || '');
        if (!/^\d{1,15}$/.test(commentId)) return notFound(req, res);
        try {
            await asPerson(req, res, (token) => live.restoreComment(token, commentId, req.ip));
            return res.redirect(303, `/${req.params.kind}/${id}?sort=${commentSort(req)}#comments`);
        } catch (err) { return ownerRefused(req, res, err, `/${req.params.kind}/${id}#comments`); }
    });
    // ── Follow a channel from openvibe.video (11-18: the owner asked for a real Follow on the watch page) ──
    //   GET  /watch/follow?channel=<name>            { followers, following } (following only when signed in)
    //   POST /watch/follow  channel, follow=1|0      follows or unfollows as the viewer → the same
    // Network owns the follow graph (server/identity/follows.js there: channel by username); the page stays cacheable and
    // its script asks for the viewer's state.
    const CHANNEL_RE = /^[A-Za-z0-9_]{1,64}$/;
    const followUrl = (name, mine) => `${String(config.networkInternalUrl || 'http://127.0.0.1:4000').replace(/\/+$/, '')}/api/v1/${mine ? 'me/' : ''}follows/channel/${encodeURIComponent(name)}`;
    const netFetch = ctx.fetchImpl || globalThis.fetch;
    async function followRead(token, name) {
        const res = await netFetch(followUrl(name, false), { headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(4000) });
        if (!res.ok) throw Object.assign(new Error(`Network answered ${res.status}`), { status: res.status });
        const j = await res.json();
        return { followers: Math.max(0, Number(j.followers) || 0), following: j.following === true };
    }
    r.get('/watch/follow', async (req, res) => {
        const name = String(req.query.channel || '');
        if (!CHANNEL_RE.test(name)) return res.status(400).json({ error: 'Invalid channel.' });
        res.set('Cache-Control', 'private, no-store');
        try { return res.json(signedIn(req) ? await asPerson(req, res, (token) => followRead(token, name)) : await followRead(null, name)); }
        catch { return res.status(502).json({ error: 'Follows are unavailable right now.' }); }
    });
    r.post('/watch/follow', async (req, res) => {
        if (!signedIn(req)) return res.status(401).json({ error: 'Sign in to follow.' });
        if (!sameSite(req, res, '/')) return undefined;
        const name = String((req.body && req.body.channel) || '');
        if (!CHANNEL_RE.test(name)) return res.status(400).json({ error: 'Invalid channel.' });
        const on = String((req.body && req.body.follow) || '1') !== '0';
        res.set('Cache-Control', 'private, no-store');
        try {
            return res.json(await asPerson(req, res, async (token) => {
                const w = await netFetch(followUrl(name, true), { method: on ? 'PUT' : 'DELETE', headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...(on ? { 'Content-Type': 'application/json' } : {}) },
                    ...(on ? { body: '{}' } : {}), signal: AbortSignal.timeout(4000) });
                if (!w.ok) throw Object.assign(new Error(`Network answered ${w.status}`), { status: w.status });
                return await followRead(token, name);
            }));
        } catch (err) {
            return res.status(err && err.status === 400 ? 400 : 502).json({ error: err && err.status === 400 ? 'You cannot follow your own channel.' : 'The follow was not saved. Try again.' });
        }
    });

    r.post('/watch/like', async (req, res) => {
        if (!signedIn(req)) return res.status(401).json({ error: 'Sign in to like this video.' });
        if (!sameSite(req, res, '/')) return undefined;
        const kind = String(req.body.kind || '');
        const id = String(req.body.id || '');
        if (!['vod', 'clip', 'upload'].includes(kind) || !live.isId(id)) return res.status(400).json({ error: 'Invalid video.' });
        if (kind === 'upload') {
            // An upload, by its number: liked by whoever may watch it (public or unlisted, ready; private only its owner's).
            const row = await ctx.videoUploads.bySeq(id);
            const mine = row && row.owner === ownerOf(req);
            if (!row || row.status !== 'ready' || row.state !== 'active' || (row.visibility === 'private' && !mine)) return res.status(404).json({ error: 'Video not found.' });
        } else {
            const data = await (kind === 'vod' ? live.vod(id) : live.clip(id)) || await ownView(req, res, kind, id);
            if (!data || !data[kind]) return res.status(404).json({ error: 'Video not found.' });
        }
        const owner = ownerOf(req);
        const existing = await ctx.s.db.maybe('SELECT 1 AS yes FROM video_likes WHERE kind = $1 AND item_id = $2 AND owner = $3', [kind, Number(id), owner]);
        if (existing) await ctx.s.db.exec('DELETE FROM video_likes WHERE kind = $1 AND item_id = $2 AND owner = $3', [kind, Number(id), owner]);
        else await ctx.s.db.exec('INSERT INTO video_likes (kind, item_id, owner, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [kind, Number(id), owner, ctx.s.iso()]);
        res.set('Cache-Control', 'no-store').json(await likesOf(req, kind, id));
    });

    // ── Pin to profile (plan 196, server/video/profile-pin.js): the owner pins this item on their openvibe.network page ──
    //   GET  /watch/pin?kind=vod|clip|upload&id=N    { on, pinned[, unpin: false] } (on: false = no button; unpin: false =
    //                                                 pinned, but Network has no compare-and-clear, so no unpin here)
    //   POST /watch/pin  kind, id, pin=1|0            pins or unpins through Network's setting → the same
    // The owner's own item only (an upload by its owner, a recording or clip by owns()); Network checks it again.
    // Public now, by this server's own answer: Network's choices come from its feed, read on a timer, so they can still
    // list an item made link-only or private a moment ago. A lookup that fails throws (502), never "not yours".
    const profilePin = createProfilePin({ config, fetchImpl: ctx.fetchImpl || globalThis.fetch });
    async function pinAddresses(req, kind, id) {
        if (kind === 'upload') {
            const row = await ctx.videoUploads.bySeq(id);
            if (!row || row.owner !== ownerOf(req) || row.state !== 'active' || row.status !== 'ready') return null;
            // The Shares row decides the audience; the legacy column only when there is none (the feed's own rule).
            const share = ctx.sharing ? await ctx.s.db.maybe('SELECT audience FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3', [ctx.sharing.SERVICE || 'mediahub', 'video', String(row.id)]) : null;
            if ((share ? share.audience : row.visibility) !== 'public') return null;
            return addressesOf(base, { kind, id, watchId: row.watch_id, uploadId: row.id });
        }
        // Live's fresh read, not its cache: an item made link-only or private a moment ago is not offered.
        const data = await (kind === 'vod' ? live.currentVod(id) : live.currentClip(id));
        const item = data && data[kind];
        if (!item || item.visibility !== 'public' || !owns(req, kind, item)) return null;
        return addressesOf(base, { kind, id, watchId: item.watch_id });
    }
    const pinTarget = (q) => {
        const kind = String((q && q.kind) || '');
        const id = String((q && q.id) || '');
        return ['vod', 'clip', 'upload'].includes(kind) && live.isId(id) ? { kind, id } : null;
    };
    r.get('/watch/pin', async (req, res) => {
        if (!config.video.profilePin) return res.status(404).json({ error: 'Not found.' });
        res.set('Cache-Control', 'private, no-store');
        if (!signedIn(req)) return res.json({ on: false, pinned: false });
        const target = pinTarget(req.query);
        if (!target) return res.status(400).json({ error: 'Invalid video.' });
        let addresses;
        try { addresses = await pinAddresses(req, target.kind, target.id); } catch { return res.status(502).json({ error: 'This video can not be checked right now.' }); }
        if (!addresses) return res.json({ on: false, pinned: false });
        try {
            const s = await asPerson(req, res, (token) => profilePin.state(token, addresses));
            // Pinned, but Network can not clear it only-if-still-this-one: no unpin here (the account hub can).
            return res.json(s.pinned && !s.conditionalClear ? { on: s.on, pinned: true, unpin: false } : { on: s.on, pinned: s.pinned });
        } catch { return res.status(502).json({ error: 'Your profile can not be reached right now.' }); }
    });
    r.post('/watch/pin', async (req, res) => {
        if (!config.video.profilePin) return res.status(404).json({ error: 'Not found.' });
        if (!signedIn(req)) return res.status(401).json({ error: 'Sign in to pin it.' });
        if (!sameSite(req, res, '/')) return undefined;
        res.set('Cache-Control', 'private, no-store');
        const target = pinTarget(req.body);
        if (!target) return res.status(400).json({ error: 'Invalid video.' });
        let addresses;
        try { addresses = await pinAddresses(req, target.kind, target.id); } catch { return res.status(502).json({ error: 'Not saved. Try again.' }); }
        if (!addresses) return res.status(404).json({ error: 'Video not found.' });
        const on = String((req.body && req.body.pin) || '1') !== '0';
        try {
            return res.json(await asPerson(req, res, (token) => profilePin.set(token, addresses, on, ownerOf(req))));
        } catch (err) {
            if (err && err.status === 428) return res.status(409).json({ error: 'Unpin it in your account hub on OpenVibe.Network: this page can not unpin it yet.', on: true, pinned: true, unpin: false });
            if (err && (err.status === 409 || err.status === 400)) return res.status(409).json({ error: 'Only your own public videos and clips can be pinned.' });
            return res.status(502).json({ error: 'Not saved. Try again.' });
        }
    });

    // ── Uploads: /upload, /u/:id, /me/videos (server/video/upload-routes.js) ──
    const uploadCard = mountUploadPages(r, { ctx, live, page, notFound, signedIn, ownerOf, mustSignIn, sameSite, isStaff, visibilityOptions, visibilityLabel, durationLabel, dateLabel, httpsUrl, fileOf, hlsAttrs, grid, card, renderCaptionsVtt, renderChaptersVtt, vttTime, sendVtt, notFoundVtt, playlistForm, upNext, whatItIs, shareButton, renderVod, renderClip,
        titleLine, watchFacts, watchAbout, watchMore, visibilityChoices, visibilityMenu, editButton, partyLink, likeButton, likesOf, parseClock, videoLd, parseChaptersText, fmtChapterTime });

    // ── Downloads: /v/:id/download/:file and /c/:id/download/:file (server/video/downloads.js) ──
    mountDownloads(r, { live, chat, ownView, currentItem, asPerson, notFound, base, httpsUrl, log, storedChapters: storedChaptersOf, media: ctx.media, videoAi: ctx.videoAi, fetchImpl: ctx.fetchImpl || globalThis.fetch,
        transcriptSegments, chatMessageRows, renderCaptionsVtt, renderChaptersVtt, aiTraining: ctx.aiTraining });

    // ── Playlist page pieces ───────────────────────────────
    // The playlist button says Playlist (12-09: beside the network's Save, two buttons read Save on the watch page).
    async function playlistForm(req, kind, id) {
        if (!signedIn(req)) {
            return html`<a class="ovv-btn" href="/auth/login?next=${encodeURIComponent(req.originalUrl)}" title="Sign in to add it to a playlist"><i class="ovg-fill" data-ov-icon="plus" aria-hidden="true"></i> Playlist</a>`;
        }
        const lists = await playlists.list(ownerOf(req));
        return html`<details class="ovv-save ovv-pop" data-ovv-menu><summary class="ovv-btn" title="Add to a playlist"><i class="ovg-fill" data-ov-icon="plus" aria-hidden="true"></i> Playlist</summary>
<form class="ovv-save-form ovv-pop-panel" method="post" action="/playlists/add">
<input type="hidden" name="kind" value="${kind}">
<input type="hidden" name="id" value="${id}">
<span class="ovv-save-label">Add to playlist</span>
<select name="playlist" aria-label="Choose a playlist or make a new one"><option value="">New playlist…</option>${lists.map((p) => html`<option value="${p.id}">${p.title}</option>`)}</select>
<input name="title" type="text" maxlength="${playlists.TITLE_MAX}" placeholder="New playlist title" aria-label="New playlist title">
<button class="ovv-btn ovv-btn--primary" type="submit">Save</button>
</form></details>`;
    }

    /**
     * What a playlist item shows and where it plays: a Live recording or clip through the cached Live client, an upload
     * from video_uploads (by its seq). Null when it is gone or nobody but its owner may watch it any more.
     */
    async function itemInfo(kind, itemId) {
        if (kind === 'upload') {
            const row = await ctx.videoUploads.bySeq(itemId);
            if (!row || row.status !== 'ready' || row.state !== 'active' || row.visibility === 'private') return null;
            return { href: watchHref('upload', row.id, row.watch_id), title: row.title, thumb: httpsUrl(row.thumbnail_url), channel: row.owner_username || null, duration: row.duration_seconds, icon: 'film' };
        }
        let info = null;
        try {
            const data = kind === 'vod' ? await live.vod(itemId) : await live.clip(itemId);
            info = data && (kind === 'vod' ? data.vod : data.clip);
        } catch { info = null; }
        if (!info) return null;
        return {
            href: watchHref(kind, itemId, info.watch_id),
            title: info.title || (kind === 'clip' ? 'Clip' : 'Stream recording'),
            thumb: httpsUrl(info.thumbnail_url),
            channel: info.username || null,
            display_name: info.display_name || info.username || null,
            duration: info.duration_seconds != null ? info.duration_seconds : info.duration,
            icon: kind === 'clip' ? 'scissors' : 'video',
            preview: previewAttrs({ preview: info.preview_url, previewWebm: info.preview_webm_url, labels: labelsUi.inForce(info) }),
        };
    }

    /** Where an item plays, without asking anyone (the up-next link and "Play all"). */
    async function itemHref(kind, itemId) {
        if (kind === 'upload') {
            const row = await ctx.videoUploads.bySeq(itemId);
            return row ? watchHref('upload', row.id, row.watch_id) : null;
        }
        try {
            const data = kind === 'vod' ? await live.vod(itemId) : await live.clip(itemId);
            const info = data && (kind === 'vod' ? data.vod : data.clip);
            if (info) return watchHref(kind, itemId, info.watch_id);
        } catch { /* a numbered page still redirects */ }
        return `/${kind === 'vod' ? 'v' : 'c'}/${itemId}`;
    }

    /**
     * More from the channel, beside the player (11-09: the watch page's right side stood empty on a computer): its other
     * public recordings and clips, newest first, never the one playing. Live not answering leaves the section out.
     * Its class is .ovv-also: .ovv-more is the home page's link list, whose boxes went round every thumbnail here.
     */
    async function moreFromChannel(username, name, kind, id) {
        if (!username) return '';
        const pub = (x) => x && x.visibility !== 'private' && x.visibility !== 'unlisted';
        const [v, c] = await Promise.all([
            Promise.resolve().then(() => live.vodsByUser(username, { limit: 7 })).catch(() => null),
            Promise.resolve().then(() => live.clipsByUser(username, { limit: 7 })).catch(() => null),
        ]);
        const raw = Array.isArray(v && v.vods) ? v.vods : [];
        const vods = raw.filter(pub).filter((x) => !(kind === 'vod' && Number(x.id) === Number(id))).slice(0, 4);
        // 12-15 (the owner: "add lazy infinite scroll"): the next recordings come as the reader nears the end of the list,
        // from where these stopped (the channel's list, newest first, GET /@:username/more).
        const used = vods.length ? raw.indexOf(vods[vods.length - 1]) + 1 : raw.length;
        const nextAt = v && (v.hasMore || raw.length > used) ? used : null;
        // On a recording, its own clips are in "Clips from this stream" already: only the channel's other clips here.
        const clipsOf = (Array.isArray(c && c.clips) ? c.clips : []).filter(pub).filter((x) => !(kind === 'clip' && Number(x.id) === Number(id)) && !(kind === 'vod' && Number(x.vod_id) === Number(id))).slice(0, 4);
        if (!vods.length && !clipsOf.length) return '';
        return html`<section class="ovv-panel ovv-also" aria-labelledby="h-more"><header class="ovv-panel-head"><h2 id="h-more">More from <span${markAttr({ username })}>${name || username}</span></h2><a class="ovv-panel-link" href="/@${username}">All videos</a></header><div class="ovv-grid ovv-grid--side"${nextAt != null ? html` data-ov-more="/@${username}/more?offset=${nextAt}${kind === 'vod' ? `&not=${id}` : ''}"` : ''}>${vods.map(vodCard)}${clipsOf.map(clipCard)}</div></section>`;
    }

    async function upNext(req, kind, id) {
        const listId = String(req.query.list || '');
        if (!playlists.isPlaylistId(listId)) return { html: '', nextUrl: null };
        const pl = await playlists.get(listId);
        if (!pl) return { html: '', nextUrl: null };
        const items = await playlists.items(pl.id);
        const idx = items.findIndex((x) => x.kind === kind && Number(x.item_id) === Number(id));
        const next = idx >= 0 ? items[idx + 1] : items[0];
        if (!next) return { html: '', nextUrl: null };
        const nextId = Number(next.item_id);
        const nextHref = await itemHref(next.kind, nextId);
        if (!nextHref) return { html: '', nextUrl: null };
        const nextUrl = `${nextHref}${nextHref.includes('?') ? '&' : '?'}list=${encodeURIComponent(pl.id)}`;
        const info = await itemInfo(next.kind, nextId);
        const label = (info && info.title) || `${next.kind === 'vod' ? 'VOD' : next.kind === 'clip' ? 'Clip' : 'Video'} ${nextId}`;
        return {
            html: html`<section class="ovv-panel ovv-upnext" aria-label="Up next"><p class="ovv-upnext-in">Up next in <a href="/playlists/${pl.id}">${pl.title}</a></p><a class="ovv-upnext-link" href="${nextUrl}"><i class="ovg-fill" data-ov-icon="play" aria-hidden="true"></i> <span>${label}</span></a><p class="ovv-fine">Plays on its own when this one ends.</p></section>`,
            nextUrl,
        };
    }

    const itemControls = (plId, it) => html`<div class="ovv-item-controls">
<form class="ovv-inline" method="post" action="/playlists/${plId}/items/${it.kind}/${Number(it.item_id)}/up"><button class="ovv-btn" type="submit" aria-label="Move up"><i data-ov-icon="arrow-up" aria-hidden="true"></i></button></form>
<form class="ovv-inline" method="post" action="/playlists/${plId}/items/${it.kind}/${Number(it.item_id)}/down"><button class="ovv-btn" type="submit" aria-label="Move down"><i data-ov-icon="arrow-down" aria-hidden="true"></i></button></form>
<form class="ovv-inline" method="post" action="/playlists/${plId}/items/${it.kind}/${Number(it.item_id)}/remove"><button class="ovv-btn" type="submit">Remove</button></form>
</div>`;

    function playlistRow(p) {
        const n = Number(p.item_count) || 0;
        return html`<li class="ovv-playlist-row">
<div class="ovv-playlist-main"><a class="ovv-playlist-title" href="/playlists/${p.id}">${p.title}</a>
<span class="ovv-meta">${visibilityLabel(p.visibility)} · ${n} item${n === 1 ? '' : 's'} · updated ${dateLabel(p.updated_at)}</span></div>
<details class="ovv-pl-edit"><summary class="ovv-btn"><i class="ovg-fill" data-ov-icon="pencil" aria-hidden="true"></i> Edit</summary>
<div class="ovv-playlist-actions">
<form class="ovv-inline" method="post" action="/playlists/${p.id}/rename"><input name="title" type="text" maxlength="${playlists.TITLE_MAX}" value="${p.title}" aria-label="New title" required> <button class="ovv-btn" type="submit">Rename</button></form>
<form class="ovv-inline" method="post" action="/playlists/${p.id}/visibility"><select name="visibility" aria-label="Visibility">${playlists.VISIBILITIES.map((v) => html`<option value="${v}"${v === p.visibility ? ' selected' : ''}>${visibilityLabel(v)}</option>`)}</select> <button class="ovv-btn" type="submit">Change</button></form>
<form class="ovv-inline" method="post" action="/playlists/${p.id}/delete"><label class="ovv-confirm"><input type="checkbox" name="confirm" value="1" required> I want to delete it</label> <button class="ovv-btn ovv-btn--danger" type="submit">Delete</button></form>
</div></details>
</li>`;
    }

    /** A public playlist on a channel page: its title and size, no owner controls. */
    function publicPlaylistRow(p) {
        const n = Number(p.item_count) || 0;
        return html`<li class="ovv-playlist-row"><div class="ovv-playlist-main"><a class="ovv-playlist-title" href="/playlists/${p.id}">${p.title}</a>
<span class="ovv-meta">${n} item${n === 1 ? '' : 's'} · updated ${dateLabel(p.updated_at)}</span></div></li>`;
    }

    function playlistError(req, res, out) {
        const code = out && out.code;
        const status = code === 'playlist.not_found' || code === 'playlist.item_not_found' ? 404 : (code === 'playlist.item_duplicate' ? 409 : 422);
        return page(req, res, {
            title: 'Playlist',
            body: html`<h1>That did not go through</h1>${notice((out && out.detail) || 'Something went wrong.', 'warn')}<p><a class="ovv-btn" href="/playlists">Back to your playlists</a></p>`,
        }, status);
    }

    async function handleMove(req, res, dir) {
        if (!sameSite(req, res, `/playlists/${req.params.id}`)) return undefined;
        const owner = ownerOf(req);
        const pl = await playlists.own(owner, String(req.params.id || ''));
        if (!pl) return playlistError(req, res, { code: 'playlist.not_found', detail: 'No such playlist.' });
        const kind = String(req.params.kind || '');
        const itemId = req.params.itemId;
        const items = await playlists.items(pl.id);
        const idx = items.findIndex((x) => x.kind === kind && Number(x.item_id) === Number(itemId));
        if (idx < 0) return playlistError(req, res, { code: 'playlist.item_not_found', detail: 'No such item.' });
        const other = dir === 'up' ? idx - 1 : idx + 1;
        if (other < 0 || other >= items.length) return res.redirect(303, `/playlists/${pl.id}`);
        const list = items.map((x) => ({ kind: x.kind, id: Number(x.item_id) }));
        const tmp = list[idx]; list[idx] = list[other]; list[other] = tmp;
        const out = await playlists.reorder(owner, pl.id, list);
        if (!out.ok) return playlistError(req, res, out);
        return res.redirect(303, `/playlists/${pl.id}`);
    }

    // ── Home ────────────────────────────────────────────────
    // Every section is real data and hides itself when it has none: who is live on OpenVibe.Live now, the latest
    // uploads, the month's most watched, the latest recordings and clips (Live's public feed), the categories and
    // channels with their counts (OpenVibe.Search's facets over Live's recordings), then how it works and questions.
    const settle = (p) => Promise.resolve().then(() => p).catch(() => null);
    const itemsOf = (x) => ((x && Array.isArray(x.items)) ? x.items : []);
    const LIVE_THUMB = /^\/api\/thumbnails\/[A-Za-z0-9._-]{1,200}$/;
    /** Live's own streams list → cards for the ones that may be shown to everyone (not marked adult). */
    function liveCards(answer) {
        const streams = (answer && Array.isArray(answer.streams)) ? answer.streams : [];
        return streams.filter((s) => s && !s.is_nsfw && /^[A-Za-z0-9_]{1,32}$/.test(String(s.username || '')))
            .sort((a, b) => (Number(b.total_viewer_count ?? b.viewer_count) || 0) - (Number(a.total_viewer_count ?? a.viewer_count) || 0))
            .slice(0, 8)
            .map((s) => {
                const watching = Number(s.total_viewer_count ?? s.viewer_count) || 0;
                const cat = CATEGORIES[String(s.category || s.chosen_category || '')];
                const started = s.started_at ? new Date(`${String(s.started_at).replace(' ', 'T')}${/[zZ]|[+-]\d\d:?\d\d$/.test(String(s.started_at)) ? '' : 'Z'}`) : null;
                return card({
                    href: `${livePublic}/@${s.username}`, live: true, badge: 'Live',
                    labels: labelsUi.inForce(s),
                    thumb: LIVE_THUMB.test(String(s.thumbnail_url || '')) ? httpsUrl(`${livePublic}${s.thumbnail_url}`) : `https://openvibe.media/live/@${s.username}/frame.jpg?w=640`,
                    preview: s.preview_url,
                    title: s.title || `${s.display_name || s.username} is live`,
                    channel: s.username, display_name: s.display_name, channelHref: `${livePublic}/@${s.username}`,
                    extra: [cat ? cat.label : null, watching > 0 ? `${watching.toLocaleString('en-US')} watching` : null].filter(Boolean).join(' · ') || null,
                    // How long it has been on, not a day: theme-loader.js rewrites an "ago" in the reader's words and
                    // leaves "started" standing (a "date" would put a bare day in place of "started 3 hours ago").
                    date: started && !Number.isNaN(started.getTime()) ? relativeDate(started.toISOString()) : null,
                    datePrefix: 'started', dateKind: 'ago',
                    iso: started && !Number.isNaN(started.getTime()) ? started.toISOString() : null,
                });
            });
    }
    // The same streams' names in the same order, for the "live now" tile's link.
    function liveNames(answer) {
        const streams = (answer && Array.isArray(answer.streams)) ? answer.streams : [];
        return streams.filter((s) => s && !s.is_nsfw && /^[A-Za-z0-9_]{1,32}$/.test(String(s.username || '')))
            .sort((a, b) => (Number(b.total_viewer_count ?? b.viewer_count) || 0) - (Number(a.total_viewer_count ?? a.viewer_count) || 0))
            .slice(0, 8).map((s) => s.username);
    }
    const n = (v) => Number(v).toLocaleString('en-US');
    const HOME_FAQ = (vu) => [
        { q: 'Is OpenVibe.Video free?', a: `Yes. Watching needs no account, and uploading needs a free OpenVibe account. Each person can upload ${vu.perDay} videos a day and keep up to ${formatBytes(vu.quotaBytes)}.` },
        { q: 'Which files can I upload?', a: `MP4 (MOV and M4V too), WebM and MKV, up to ${formatBytes(vu.maxBytes)} each. You can also record your camera or screen right in the browser.` },
        { q: 'How do streams from OpenVibe.Live get here?', a: 'When a stream on OpenVibe.Live is recorded, the recording appears here after the stream ends, on the streamer\'s channel at openvibe.video/@name, together with the clips people cut from it.' },
        { q: 'Where do the captions and chapters come from?', a: 'OpenVibe.AI turns the speech into captions, splits the video into chapters and writes a short summary. On your own uploads you can use the summary as the description.' },
        { q: 'Who can see my video?', a: 'You choose for each video: public videos show on your channel and in search, unlisted ones only to people who have the link, and private ones only to you.' },
        { q: 'Can I make a clip?', a: `Yes. Sign in, open a recording and cut a clip of up to ${CLIP_MAX_SECONDS} seconds. It gets its own watch page and shows on the channel.` },
    ];
    const categoryHref = (slug, after = null) => `/?${new URLSearchParams({ category: slug, ...(after ? { after } : {}) })}`;
    const filterOf = (query) => {
        const requested = typeof query.category === 'string' && query.category;
        const category = requested && isCategory(requested) ? requested : null;
        const feedKind = category || requested ? 'all' : ['streams', 'clips', 'uploads', 'following', 'live'].includes(query.feed) ? query.feed : 'all';
        return { category, feedKind, selected: category ? `category:${category}` : feedKind };
    };
    let railReading = null;
    function readRail() {
        if (railReading) return railReading;
        const info = { shelf: null, live: null, pending: true };
        info.liveRead = settle(live.liveNow({ fresh: true })).then((v) => { info.live = v; return v; });
        // Seed the rail independently of both upstream reads. A late stored read must not replace fresh counts.
        const stored = shelves.knownShelf().then(v => { if (!info.shelf && v) info.shelf = v; });
        const fresh = settle(shelves.shelves()).then(v => { if (v) info.shelf = v; });
        // A usable saved shelf plus a settled Live read can paint without waiting even 100 ms for Search.
        const usable = Promise.race([stored.then(() => info.shelf || fresh), fresh.then(() => info.shelf || stored)]);
        info.initial = Promise.all([usable, info.liveRead]);
        info.localOrFresh = Promise.race([stored, fresh.then(() => info.shelf || stored)]);
        info.done = Promise.all([fresh, info.liveRead, info.localOrFresh]).then(() => {
            info.pending = false; return info;
        }).finally(() => { if (railReading === info) railReading = null; });
        railReading = info;
        return info;
    }
    function homeRail(info, filter) {
        let categories = (info.shelf && info.shelf.categories) || [];
        // A shared/reloaded valid category can still be named while its count is unavailable; don't invent a count.
        if (filter.category && !info.shelf && !categories.some(c => c.slug === filter.category)) categories = [...categories, { slug: filter.category, ...CATEGORIES[filter.category], count: null }];
        const extras = [...(liveNames(info.live).length ? [{ key: 'live', label: 'Live now', icon: 'live', href: '/?feed=live' }] : []),
            { key: 'streams', label: 'New', title: 'New recordings', icon: 'clock', href: '/?feed=streams' },
            { key: 'clips', label: 'Clips', icon: 'film', href: '/?feed=clips' },
            // Keep the existing Uploads selector and its address. No complete following/watched feed exists yet.
            { key: 'uploads', label: 'Uploads', icon: 'upload', href: '/?feed=uploads' }];
        return categoryChips({ categories, categoryHref, selected: filter.selected, extras, home: true, pending: info.pending });
    }
    async function readyRail(info) {
        if (!info.pending) return info;
        let timer;
        try {
            await Promise.race([info.initial, new Promise(resolve => { timer = setTimeout(resolve, 100); })]);
            // Wait only for the local lookup if necessary, not for the remote refresh on a cold process.
            if (!info.shelf) await info.localOrFresh;
            return info;
        } finally { clearTimeout(timer); }
    }
    r.get('/home/filter-bar', async (req, res) => {
        const info = await readRail().done;
        res.set('Cache-Control', 'no-store');
        return res.type('html').send(String(homeRail(info, filterOf(req.query))));
    });
    async function categoryItems(pageOf) {
        const known = await catalogIndex();
        // A recording of a few seconds (a test, a dropped connection) is left off the shelf, as on the home page.
        return Promise.all(pageOf.items.filter((x) => !(Number(x.duration_seconds) > 0 && Number(x.duration_seconds) < MIN_HOME_SECONDS)).map(async (x) => {
            let it = known.get(`vod:${x.id}`);
            if (!it) {
                const d = await settle(live.vod(String(x.id)));
                const v = d && d.vod;
                if (v && v.visibility === 'public') it = { id: x.id, kind: 'vod', title: v.title, thumbnail_url: v.thumbnail_url, preview_url: v.preview_url, preview_webm_url: v.preview_webm_url, duration_seconds: v.duration_seconds, created_at: v.created_at, channel: { username: v.username, display_name: v.display_name } };
            }
            return it || { id: x.id, kind: 'vod', title: x.title, thumbnail_url: null, duration_seconds: x.duration_seconds, created_at: x.published_at, channel: { username: x.channel } };
        }));
    }
    r.get('/', async (req, res) => {
        // Every recording, clip and upload, newest first, a page at a time (the owner's shots, 12-12: the Uploads filter
        // showed nothing, its entries said 'upload' and the filter 'uploads'; "not all VODs and clips visible": ten of
        // each and no more, short streams left out). A page is HOME_PAGE cards from the three sources merged by time;
        // ?o=<recordings>.<clips>.<uploads> says how far each source has been shown, and the next link carries it on
        // (kit-web.js loads it in place as the list ends; without JavaScript it is a link).
        const filter = filterOf(req.query), { category, feedKind } = filter;
        const info = readRail();
        const categoryRead = category ? settle(shelves.category(category, typeof req.query.after === 'string' ? req.query.after : null)) : null;
        const offs = String(typeof req.query.category === 'string' && req.query.category && !category ? '' : req.query.o || '').split('.').map((x) => Math.max(0, Math.min(100000, parseInt(x, 10) || 0)));
        const [ov, oc, ou] = [offs[0] || 0, offs[1] || 0, offs[2] || 0];
        const wants = (k) => !category && (feedKind === 'all' || feedKind === k);
        const take = HOME_PAGE + 1;
        const [vods, clips, uploaded] = (category || ['following', 'live'].includes(feedKind)) ? [null, null, []] : await Promise.all([
            wants('streams') ? live.list('vods', { limit: take, offset: ov }).catch(() => null) : null,
            wants('clips') ? live.list('clips', { limit: take, offset: oc }).catch(() => null) : null,
            wants('uploads') ? ctx.videoUploads.latest(take, ou).catch(() => []) : [],
        ]);
        // A recordings or clips list Live did not answer is not an empty shelf, and must not read as one: the catch
        // above turned the failure into null, the same shape as a list that was never asked for, so judge the answer
        // itself (an answered empty list is an array and says nothing). The shelf keeps showing what did load.
        const recordingsDown = wants('streams') && !Array.isArray(vods?.vods);
        const clipsDown = wants('clips') && !Array.isArray(clips?.clips);
        const liveDidNotAnswer = 'OpenVibe.Live did not answer. Try again in a minute.';
        // Both reload the feed being read, but each source's warning needs its own href: the loader skips a child whose
        // link the list already shows, so on All a Clips warning on one page would hide a Recordings warning on the next
        // if both said '/'. /?feed=all is the same All feed (filterOf), just a different link.
        const retryHref = (source) => feedKind === 'all' ? (source === 'clips' ? '/?feed=all' : '/') : `/?feed=${feedKind}`;
        const feedNotice = (recordingsDown || clipsDown) ? html`${recordingsDown ? feedWarning(`Recordings cannot be read right now because ${liveDidNotAnswer}`, retryHref('streams')) : ''}${clipsDown ? feedWarning(`Clips cannot be read right now because ${liveDidNotAnswer}`, retryHref('clips')) : ''}` : '';
        const asItem = (kind) => (x) => ({
            ...x, kind, views: x.view_count,
            channel: { username: (kind === 'clip' && (x.streamer_username || x.source_streamer_username)) || x.username, display_name: (kind === 'clip' && (x.streamer_display_name || x.source_streamer_display_name)) || x.display_name,
                avatar_url: (kind === 'clip' && x.streamer_avatar_url) || x.avatar_url, profile_color: x.profile_color },
            ai: kind === 'clip' ? !!x.auto_generated : false,
        });
        const sources = [
            { key: 'streams', rows: ((vods && vods.vods) || []).map(asItem('vod')), at: ov },
            { key: 'clips', rows: ((clips && clips.clips) || []).map(asItem('clip')), at: oc },
            { key: 'uploads', rows: uploaded || [], at: ou },
        ];
        const merged = [];
        for (const src of sources) for (const item of src.rows) merged.push({ kind: src.key === 'uploads' ? 'uploads' : src.key, src: src.key, item });
        merged.sort((a, b) => String(b.item.created_at || '').localeCompare(String(a.item.created_at || '')));
        const feedEntries = merged.slice(0, HOME_PAGE);
        const shown = (key) => feedEntries.filter((e) => e.src === key).length;
        const more = merged.length > HOME_PAGE || sources.some((src) => src.rows.length === take);
        const nextHref = more ? `/?${new URLSearchParams({ ...(feedKind === 'all' ? {} : { feed: feedKind }), o: `${ov + shown('streams')}.${oc + shown('clips')}.${ou + shown('uploads')}` }).toString()}` : null;
        const categoryPage = categoryRead ? await categoryRead : null;
        const categoryRows = categoryPage ? await categoryItems(categoryPage) : [];
        if (feedKind === 'live') await info.liveRead;
        const rail = await readyRail(info);
        const vodItems = category ? categoryRows : sources[0].rows;
        const filteredCards = category ? categoryRows.map(it => feedCard(it, { views: true })) : feedKind === 'live' ? liveCards(info.live) : feedEntries.map(entry => entry.src === 'uploads' ? uploadCard(entry.item) : feedCard(entry.item, { views: true }));
        const filteredNext = category ? categoryPage?.next ? categoryHref(category, categoryPage.next) : null : feedKind === 'live' ? null : nextHref;
        const feedTitle = category ? CATEGORIES[category].label : { all: 'For you', streams: 'New recordings', clips: 'Clips', uploads: 'Uploads', following: 'Following', live: 'Live now' }[feedKind];
        const liveKnown = Array.isArray(info.live?.streams);
        const empty = category ? { title: categoryPage ? 'Nothing in this category yet' : 'This category cannot be read right now', text: categoryPage ? 'Recordings of this kind appear here when a streamer goes live.' : 'Try again in a minute.', action: { href: '/', label: 'See the latest recordings', icon: 'play' } } : feedKind === 'live' ? { title: liveKnown ? 'Nobody is live right now' : 'Live streams cannot be read right now', text: liveKnown ? 'Watch the latest recordings while you wait.' : 'Try again in a minute.', action: { href: '/', label: 'See videos', icon: 'play' } } : { title: 'No videos here yet', text: 'New recordings, clips and uploads land here as they happen.', action: { href: '/upload', label: 'Upload a video', icon: 'plus' } };
        const description = 'Free video hosting on OpenVibe.Video: watch stream recordings, clips and uploads, or upload a video or record in your browser, with AI captions and chapters.';
        const listed = vodItems.slice(0, HOME_LIMIT).map((it) => ({ name: it.title || 'Stream recording', url: `${base}${it.watch_id ? `/watch?v=${it.watch_id}` : `/v/${it.id}`}` }));
        return page(req, res, {
            index: !category && feedKind === 'all', noindex: Boolean(category || feedKind !== 'all'),
            styles: ['kit.css'],
            scripts: ['js/video-home.js'],
            title: 'OpenVibe.Video: Free Video Hosting, Watch & Upload',
            description,
            jsonLd: [
                seo.jsonLd.website({ name: 'OpenVibe.Video', url: base, description, searchUrl: `${base}/search?q={q}` }),
                {
                    ...seo.jsonLd.softwareApp({
                        name: 'OpenVibe.Video', url: base, description, category: 'MultimediaApplication',
                        keywords: 'free video hosting, upload video free, watch recordings online, stream recordings, clips, AI captions, openvibe',
                    }),
                    featureList: [
                        'Free video hosting: upload MP4, MOV, M4V, WebM or MKV, or record your camera or screen in the browser',
                        'Watch OpenVibe.Live stream recordings and clips after the stream ends, with AI captions, chapters and chat replay',
                        'Cut a clip from any recording and share it on your channel',
                        'Playlists and a channel page for every person at openvibe.video/@you',
                        'One free OpenVibe account across every site',
                    ],
                },
                seo.jsonLd.organization(),
                seo.jsonLd.webPage({ name: 'OpenVibe.Video', url: `${base}/`, description, siteUrl: base }),
                ...(listed.length ? [seo.jsonLd.itemList(feedTitle, listed, { url: `${base}/` })] : []),
            ],
            body: html`<div class="ovv-app-home" data-ovv-home>
${homeRail(rail, filter)}${!rail.shelf && rail.pending ? html`<noscript><a href="/search#categories">Browse categories</a></noscript>` : ''}
<header class="ovv-app-head"><h1>${signedIn(req) ? 'Your video feed' : 'Watch OpenVibe recordings, catch up on streams, or upload a video to share.'}</h1>${signedIn(req) ? '' : html`<p class="ovv-meta">${description}</p><a class="ovv-feed-signin" href="/auth/login?next=%2F">Sign in</a>`}</header>
<section class="ovv-continue" id="continue-watching" aria-label="Continue watching" hidden></section>
<section class="ovv-app-feed" data-ovv-home-feed aria-labelledby="feed-title" aria-live="polite" data-ovv-selected="${filter.selected}"><h2 id="feed-title">${feedTitle}</h2>
${feedKind === 'following' ? html`<p class="muted">No videos from the channels you follow yet. <a href="${livePublic}/channels">Browse channels</a> on OpenVibe.Live.</p>` : feedGrid(filteredCards, filteredNext, empty, feedNotice)}
</section></div>`,
        });
    });

    // ── Categories: Live's recordings of one kind, from OpenVibe.Search, newest first ──
    // Every category is listed on the empty search page (the home page has no category shelf), so links to "all
    // categories" go there and not to a /#categories that nothing on the home page answers.
    const CATEGORIES_HREF = '/search#categories';
    r.get('/category/:slug', async (req, res) => {
        const slug = String(req.params.slug || '');
        if (!isCategory(slug)) return notFound(req, res);
        const cat = CATEGORIES[slug];
        const cursor = typeof req.query.after === 'string' ? req.query.after : null;
        const [pageOf, shelf] = await Promise.all([shelves.category(slug, cursor), settle(shelves.shelves())]);
        if (!pageOf) {
            return page(req, res, {
                title: `${cat.label} videos`, noindex: true, cache: cache.htmlHeaders({ private: true }),
                crumbs: [{ label: 'Home', href: '/' }, { label: cat.label }],
                body: html`<h1>${cat.label}</h1><p class="muted">This list cannot be read right now. Try again in a minute, or see the <a href="/">latest recordings</a>.</p>`,
            }, 503);
        }
        if (!pageOf.items.length && cursor) return notFound(req, res);
        const items = await categoryItems(pageOf);
        const count = ((shelf && shelf.categories) || []).find((c) => c.slug === slug);
        const categories = (shelf && shelf.categories) || [{ slug, ...cat, count: null }];
        const title = `${cat.label} stream recordings`;
        const description = `${cat.label} stream recordings from OpenVibe.Live, newest first${count ? ` (${n(count.count)} so far)` : ''}. ${cat.blurb}`.slice(0, 160);
        return page(req, res, {
            index: !cursor && items.length >= 4, noindex: Boolean(cursor) || items.length < 4,
            title, description,
            styles: ['kit.css'], scripts: ['js/video-home.js'],
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Categories', href: CATEGORIES_HREF }, { label: cat.label }],
            jsonLd: [
                seo.jsonLd.breadcrumbs([{ name: 'OpenVibe.Video', url: `${base}/` }, { name: cat.label, url: `${base}/category/${slug}` }]),
                seo.jsonLd.itemList(title, items.map((it) => ({ name: it.title || 'Stream recording', url: `${base}${it.watch_id ? `/watch?v=${it.watch_id}` : `/v/${it.id}`}` })), { url: `${base}/category/${slug}` }),
            ],
            body: html`<header class="ovv-channel-head"><span class="ovv-avatar ovv-avatar--big" aria-hidden="true"><i class="ovg-fill" data-ov-icon="${cat.icon}"></i></span><div><h1>${cat.label}</h1><p class="ovv-meta">${cat.blurb}${count ? ` ${n(count.count)} ${count.count === 1 ? 'recording' : 'recordings'}.` : ''}</p></div></header>
${categoryChips({ categories, selected: `category:${slug}`, categoryHref: c => `/category/${c}` })}
<section class="ovv-section ovv-app-feed" aria-label="${title}">${feedGrid(items.map(it => feedCard(it, { views: true })), pageOf.next ? `/category/${slug}?after=${encodeURIComponent(pageOf.next)}` : null, { title: 'Nothing in this category yet', text: 'Recordings of this kind appear here when a streamer goes live.', action: { href: '/', label: 'See the latest recordings', icon: 'play' } })}</section>`,
        });
    });

    // ── Search: words across Live's recordings and clips and Video's uploads (OpenVibe.Search), best match first ──
    // Without ?type the three kinds show their best eight each; ?type=vod|clip|video pages one kind (24 at a time, Search's
    // cursor), and recordings filter by category. Results are noindex; the empty search page is not.
    // The same card renderer used by the home feed, using Live's public weekly Top projection. Feed rows do
    // not carry visibility in the normal producer contract; reject an explicit contradictory audience/status.
    async function searchPopular() {
        const limit = 12;
        async function rows(sort) {
            const answers = await Promise.all(['vods', 'clips'].map(type => settle(live.feed({
                type, limit, ...(sort === 'top' ? { sort, window: 'week' } : {}), fresh: true,
            }))));
            const seen = new Set();
            return answers.flatMap(itemsOf).filter(x =>
                x && ['vod', 'clip'].includes(x.kind) && /^[1-9]\d{0,15}$/.test(String(x.id)) &&
                Number.isSafeInteger(Number(x.id)) && (x.visibility == null || x.visibility === 'public') &&
                (x.audience == null || x.audience === 'public') && (x.is_public == null || x.is_public === true || x.is_public === 1) &&
                (x.status == null || x.status === 'ready') && !x.nsfw && !x.is_nsfw &&
                !(x.kind === 'vod' && Number(x.duration_seconds) > 0 && Number(x.duration_seconds) < MIN_HOME_SECONDS))
                .sort(sort === 'top' ? (a, b) => (Number(b.views) || 0) - (Number(a.views) || 0)
                    : (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
                .filter(x => { const key = `${x.kind}:${Number(x.id)}`; if (seen.has(key)) return false; seen.add(key); return true; })
                .slice(0, limit).map(x => ({ ...x, id: Number(x.id), watch_id: /^[A-Za-z0-9_-]{11}$/.test(String(x.watch_id || '')) ? x.watch_id : null }));
        }
        let items = await rows('top');
        let title = 'Popular this week';
        if (!items.length) {
            // A quiet week should not mean an empty page if there are older public videos; don't call those "popular this week".
            items = await rows('new'); title = 'Latest public videos';
        }
        return html`<section class="ovv-section ovv-app-feed ovv-search-popular" aria-labelledby="h-search-popular"><h2 id="h-search-popular">${title}</h2>${grid(items.map(it => feedCard(it, { views: true })), {
            title: 'No videos to show right now', text: 'Try another search or browse a category.',
        })}</section>`;
    }
    function recentSearchChips(words) {
        return words.length ? html`<nav class="ovv-recent-searches" aria-label="Recent public searches"><h2>Recent public searches</h2><div class="ovv-chips">${words.map(q =>
            html`<a href="/search?${new URLSearchParams({ q })}">${q}</a>`)}</div></nav>` : '';
    }
    const SEARCH_KINDS = [['vod', 'Stream recordings'], ['clip', 'Clips'], ['video', 'Uploads']];
    const searchForm = (q = '', kind = null, category = null) => html`<form class="ovv-search" method="get" action="/search" role="search">${kind ? html`<input type="hidden" name="type" value="${kind}">` : ''}${category ? html`<input type="hidden" name="category" value="${category}">` : ''}<label class="sr-only" for="ovv-q">Search videos</label><input id="ovv-q" name="q" type="search" value="${q}" maxlength="200" placeholder="Search recordings, clips and uploads" data-ov-trending="off" required><button class="ovv-btn ovv-btn--primary" type="submit"><i class="ovg-fill" data-ov-icon="search" aria-hidden="true"></i> Search</button></form>`;
    async function searchCards(kind, items) {
        if (kind === 'video') {
            const rows = await Promise.all(items.map((x) => settle(ctx.videoUploads.byId(x.id))));
            return rows.filter((x) => x && x.visibility === 'public' && x.status === 'ready' && x.state === 'active').map((x) => uploadCard(x));
        }
        const known = await catalogIndex();
        return items.map((x) => feedCard(known.get(`${kind}:${x.id}`) || { id: x.id, kind, title: x.title, thumbnail_url: null, duration_seconds: x.duration_seconds, created_at: x.published_at, channel: { username: x.channel } }));
    }
    r.get('/search', async (req, res) => {
        const q = typeof req.query.q === 'string' ? req.query.q.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
        const kind = typeof req.query.type === 'string' && shelves.KINDS[req.query.type] ? req.query.type : null;
        const category = kind === 'vod' && isCategory(req.query.category) ? String(req.query.category) : null;
        const cursor = kind && typeof req.query.after === 'string' ? req.query.after : null;
        const link = (o) => `/search?${new URLSearchParams(Object.entries({ q, ...o }).filter(([, v]) => v))}`;
        if (!q) {
            const [shelf, popular, recent] = await Promise.all([settle(shelves.shelves()), searchPopular(), shelves.recentPublicWords()]);
            // The "Categories" links land here (#categories): when Search gives no counts (unreadable, or none yet), the
            // list is still every category this site knows, without counts.
            const counted = (shelf && shelf.categories) || [];
            const categories = shelf ? counted : Object.entries(CATEGORIES).map(([slug, c]) => ({ slug, ...c, count: null }));
            return page(req, res, {
                index: true, title: 'Search OpenVibe.Video', description: 'Search stream recordings and clips from OpenVibe.Live and videos people uploaded to OpenVibe.Video.', scripts: ['js/video-home.js'],
                crumbs: [{ label: 'Home', href: '/' }, { label: 'Search' }],
                body: html`<h1>Search videos</h1>${searchForm()}${recentSearchChips(recent)}
<section class="ovv-section" id="categories" aria-labelledby="h-cats"><h2 id="h-cats" class="sr-only">Browse by category</h2>${categoryChips({ categories, categoryHref: c => `/category/${c}` })}</section>${popular}`,
            });
        }
        const kinds = kind ? [kind] : SEARCH_KINDS.map(([k]) => k);
        const answers = await Promise.all(kinds.map((k) => settle(shelves.search(q, { kind: k, category: k === 'vod' ? category : null, cursor, limit: kind ? 24 : 8 }))));
        if (answers.every((a) => !a)) {
            return page(req, res, {
                title: `Search: ${q}`, noindex: true, cache: cache.htmlHeaders({ private: true }), crumbs: [{ label: 'Home', href: '/' }, { label: 'Search' }],
                body: html`<h1>Search videos</h1>${searchForm(q, kind, category)}<p class="muted">Search cannot be read right now. Try again in a minute, or <a href="${CATEGORIES_HREF}">browse by category</a>.</p>${await searchPopular()}`,
            }, 503);
        }
        const sections = await Promise.all(kinds.map(async (k, i) => {
            const a = answers[i];
            const label = SEARCH_KINDS.find(([x]) => x === k)[1];
            const cards = a ? await searchCards(k, a.items) : [];
            return { kind: k, label, cards, next: a && a.next, categories: (a && a.categories) || [] };
        }));
        const found = sections.some((x) => x.cards.length);
        const popular = found ? '' : await searchPopular();
        const vod = sections.find((x) => x.kind === 'vod');
        const chips = vod && (vod.categories.length || category) ? categoryChips({ categories: vod.categories, selected: category ? `category:${category}` : 'all', allHref: link({ type: 'vod' }), categoryHref: c => link({ type: 'vod', category: c }), currentValue: 'true' }) : '';
        const tabs = html`<nav class="ovv-chips" aria-label="What to search"><a href="${link({})}"${!kind ? raw(' aria-current="true"') : ''}>Everything</a>${SEARCH_KINDS.map(([k, label]) => html`<a href="${link({ type: k })}"${k === kind ? raw(' aria-current="true"') : ''}>${label}</a>`)}</nav>`;
        return page(req, res, {
            title: `Search: ${q}`, noindex: true, styles: ['kit.css'], scripts: ['js/video-home.js'], crumbs: [{ label: 'Home', href: '/' }, { label: 'Search', href: '/search' }, { label: q }],
            body: html`<h1>${found ? `Results for “${q}”` : answers.every(Boolean) ? `Nothing for “${q}”` : `Search results unavailable for “${q}”`}</h1>${searchForm(q, kind, category)}${tabs}${chips}
${found ? sections.map((x) => (x.cards.length || kind ? html`<section class="ovv-section" aria-labelledby="h-${x.kind}"><div class="ovv-section-head"><h2 id="h-${x.kind}">${x.label}</h2>${!kind && x.next ? html`<a href="${link({ type: x.kind })}">More ${x.label.toLowerCase()}</a>` : ''}</div>${grid(x.cards, { title: 'Nothing matched', text: 'No recording, clip or upload matches these words.', action: { href: '/', label: 'Browse the latest recordings', icon: 'play' } })}${kind && x.next ? html`<p class="ovv-pagination"><a class="ovv-btn" href="${link({ type: kind, category, after: x.next })}" rel="next">More results</a></p>` : ''}</section>` : ''))
        : html`<p class="muted">${answers.every(Boolean) ? `Nothing matched “${q}”${category ? ' in that category' : ''}.` : 'Some search results could not be read.'} Try fewer or other words, or <a href="${CATEGORIES_HREF}">browse by category</a>.</p>${popular}`}`,
        });
    });

    // The docs list is generated from Video's own OpenAPI read-only operation table.
    r.get('/docs', (req, res) => {
        return page(req, res, {
            index: true,
            title: 'OpenVibe.Video API documentation',
            description: 'Find watchable videos and a person’s public playlists, without signing in.',
            body: html`<h1>Public Video API</h1>
<p>Find videos anyone with the link can watch, discover recent videos, and view public playlists. These reads do not require sign-in.</p>
<p><a href="/openapi.json">OpenAPI 3.1 description (JSON)</a></p>
<ul>${Object.entries(PUBLIC_READS).map(([route, read]) => html`<li><code>GET ${route}</code><br>${read.summary}. ${read.description}</li>`)}</ul>
<p>Use the returned watch-page link to open a video. This API does not edit videos or playlists and does not return private videos.</p>`,
        });
    });

    // ── What shipped: the shared update log, as on every OpenVibe site (MediaHub's log: Video and Download ship together) ──
    r.get('/updates', (req, res) => page(req, res, {
        index: true,
        title: 'What shipped on OpenVibe.Video',
        description: 'Every change deployed to OpenVibe.Video, newest first.',
        body: raw(frame.updatesBody({ service: 'media-hub', siteName: 'OpenVibe.Video' }) + `<script src="${ovServe.url('shipped.js')}" defer></script>`),
    }));

    // ── WebVTT tracks ───────────────────────────────────────
    /** Recording-track authority re-read at send time (21:52): the translation/sound fetches
     *  take long enough for a revocation to land, and bytes in hand must not ship on the
     *  entry-time decision. Public right now serves (revalidating for anonymous reads);
     *  otherwise only the viewer's own authorized view of the recording serves, private. */
    async function vodTrackDecision(req, res, id) {
        // As the viewer first (22:03): an anonymous read 404s a private recording, which must
        // not stop the authorized owner here -- ownView is the check that can say yes.
        if (signedIn(req)) {
            let own = await ownView(req, res, 'vod', id).catch(() => null);
            if (!own || !own.vod) own = await ownView(req, res, 'vod', id, { subjectEditor: true }).catch(() => null);
            // The owner check is the authenticated fresh read above (vodAs ?fresh=1) and
            // must carry ITS proof on that exact response (01:09): until corrected Live
            // #1509 is deployed the answer may still come from the warm shared cache.
            if (own && own.vod) return { serve: own._freshProof === true, cacheable: false, people: peopleFor('vod', own.vod) };
        }
        const again = await live.currentVod(id).catch(() => null);
        const vod = again && again.vod;
        if (!vod || again._freshProof !== true) return { serve: false, cacheable: false };
        // Unlisted serves anyone with the link, like public -- but only public is ever
        // shared-cacheable (main's restrictedBytes rule); private refuses here.
        if (vod.visibility === 'public') return { serve: true, cacheable: !signedIn(req), people: peopleFor('vod', vod) };
        if (vod.visibility === 'unlisted') return { serve: true, cacheable: false, people: peopleFor('vod', vod) };
        return { serve: false, cacheable: false };
    }

    r.get('/v/:id/captions.vtt', async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFoundVtt(req, res);
        // The entry gate is the page's own access policy (currentItem): public and unlisted
        // serve signed-out, a private recording serves only its verified owner -- an
        // ownership-only gate here would refuse the advertised unlisted access.
        const entryVod = await currentItem(req, res, 'vod', id);
        if (!entryVod) return notFoundVtt(req, res);
        const data = { vod: entryVod };
        // A translation language proxies Media's stored track (M35); the source language
        // (or no ask) serves Live's transcript below. Unknown languages 404 — a track is
        // never relabelled, and an invalid tag is rejected, not answered with source text (20:53).
        const langAsk = req.query && req.query.lang != null && String(req.query.lang) !== '';
        const reqLang = langAsk ? cleanVodLang(req.query.lang) : null;
        if (langAsk && !reqLang) return notFoundVtt(req, res);
        if (reqLang) {
            const { entries, sourceLang } = await vodCaptionLangs(data.vod, await viewerTokenFor(req, res));
            // Full canonical tag first (05:45): only an exact source-tag ask falls
            // through to the source transcript; a stored variant (en-GB) proxies its
            // own track, and an unstored variant 404s instead of returning English.
            const isSource = sourceLang && reqLang === sourceLang;
            if (!isSource) {
                if (!entries.some((e) => cleanVodLang(e.lang) === reqLang) || !ctx.media || !ctx.media.vodCaptionsText) return notFoundVtt(req, res);
                const text = await ctx.media.vodCaptionsText(id, reqLang, await viewerTokenFor(req, res));
                if (!text) return notFoundVtt(req, res);
                const decided = await vodTrackDecision(req, res, id);
                return decided.serve ? sendVtt(res, text, !decided.cacheable, keptFor(ctx.aiTraining, decided.people)) : notFoundVtt(req, res);
            }
        }
        const segs = transcriptSegments(data.vod);
        if (!segs.length) return notFoundVtt(req, res);
        // What was heard rides along, in the silences between the lines: "[laughter]", "[applause]", "[music]".
        const sounds = await vodSoundCues(live, id, segs);
        const decided = await vodTrackDecision(req, res, id);
        return decided.serve ? sendVtt(res, renderCaptionsVtt(withSounds(segs, sounds)), !decided.cacheable, keptFor(ctx.aiTraining, decided.people)) : notFoundVtt(req, res);
    });

    /** Clip-track authority re-read AFTER the bytes were fetched (21:52): downstream reads
     *  (the translation inventory and track) take long enough for a revocation to land, and
     *  the entry-time decision must not be the one that ships. Both objects are rechecked
     *  fresh; borrowed-source authority binds the owner view too -- the maker keeps a track
     *  from a non-public source only while they may still read that source themselves.
     *  Cacheable (revalidating, never fresh) only for an anonymous read of a clip and source
     *  that are both public right now; every other served track is private, no-store. */
    /** The revision a track fetch is bound to: the clip's source, its playback window and
     *  the CLIP's own stamp -- Live's clip detail source_revision (Live #1544), bound to
     *  the clip id, its exact window, the verified clip object and the source recording's
     *  verified revision. It is never the source recording's (VOD) stamp: a VOD stamp says
     *  nothing about which clip window produced a track. The final decision must approve
     *  THIS revision -- a clip re-pointed, trimmed or replaced during the fetch, or a track
     *  generated against an older clip revision, must not ship. */
    const clipRevisionOf = (clip) => (clip && typeof clip.source_revision === 'string' && /^[0-9a-f]{64}$/.test(clip.source_revision) ? clip.source_revision : null);
    const clipExpectOf = (clip) => {
        const w = clipWindowOf(clip);
        return { vodId: clip && clip.vod_id, updatedAt: (clip && clip.updated_at) || null, start: w ? w.start : null, stop: w ? w.stop : null, clipRevision: clipRevisionOf(clip) };
    };
    const clipBound = (clip, expect) => {
        if (!expect || !clip) return false;
        // The fresh clip read must present the very clip stamp the entry read did: an
        // unstamped answer, or any other stamp, approves nothing.
        if (!expect.clipRevision || clipRevisionOf(clip) !== expect.clipRevision) return false;
        if (Number(clip.vod_id) !== Number(expect.vodId)) return false;
        if (expect.updatedAt != null && String(clip.updated_at || '') !== String(expect.updatedAt)) return false;
        if (expect.start == null) return true;
        const w = clipWindowOf(clip);
        return Boolean(w && w.start === expect.start && w.stop === expect.stop);
    };
    async function clipTrackDecision(req, res, id, expect) {
        // Viewer-aware first (22:03): an anonymous 404 (a private clip, a private source)
        // must not deny the signed-in owner -- ownView answers for them. Both objects are
        // rechecked: the clip in the viewer's view AND its source (public, or the viewer's
        // own authorized view of it). Borrowed-source authority binds every viewer.
        const srcVodOf = async (vodId) => {
            if (!vodId || !live.isId(String(vodId))) return null;
            const d = await live.currentVod(Number(vodId)).catch(() => null);
            return d && d.vod && d.vod.visibility === 'public' ? { vod: d.vod, proof: d._freshProof === true } : null;
        };
        // Revision binding is the clip stamp's job (clipBound): it already carries the
        // source recording's verified revision, so a source edit mid-fetch moves it. The
        // source reads below are current-ACCESS checks only (public now, or the viewer's
        // own fresh view), each on its own fresh-proven response.
        if (signedIn(req)) {
            const ownClip = await ownView(req, res, 'clip', id).catch(() => null);
            // Proof on the exact responses (01:09): the owner read and the source read must
            // each carry their own freshness proof -- a client-wide marker proves neither.
            if (ownClip && ownClip.clip && clipBound(ownClip.clip, expect) && ownClip._freshProof === true) {
                const srcPublic = await srcVodOf(ownClip.clip.vod_id);
                let srcOk = Boolean(srcPublic && srcPublic.proof);
                let source = srcPublic && srcPublic.vod;
                if (!srcOk && ownClip.clip.vod_id) {
                    const srcOwn = await ownView(req, res, 'vod', String(ownClip.clip.vod_id)).catch(() => null);
                    srcOk = Boolean(srcOwn && srcOwn.vod && srcOwn._freshProof === true);
                    if (srcOk) source = srcOwn.vod;
                }
                return { serve: srcOk, cacheable: false, people: peopleFor('clip', ownClip.clip, source) };
            }
        }
        const again = await live.currentClip(id).catch(() => null);
        const clip = again && again.clip;
        if (!clip || clip.visibility !== 'public' || !live.isId(String(clip.vod_id)) || !clipBound(clip, expect) || again._freshProof !== true) return { serve: false, cacheable: false };
        const srcPublic = await srcVodOf(clip.vod_id);
        if (srcPublic && srcPublic.proof) return { serve: true, cacheable: !signedIn(req), people: peopleFor('clip', clip, srcPublic.vod) };
        if (signedIn(req)) {
            const srcOwn = await ownView(req, res, 'vod', String(clip.vod_id)).catch(() => null);
            if (srcOwn && srcOwn.vod && srcOwn._freshProof === true) return { serve: true, cacheable: false, people: peopleFor('clip', clip, srcOwn.vod) };
        }
        return { serve: false, cacheable: false };
    }

    r.get('/c/:id/captions.vtt', async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFoundVtt(req, res);
        let data = await live.currentClip(id);
        let ownerRead = false;
        if (!data || !data.clip || data.clip.visibility !== 'public') {
            data = await ownView(req, res, 'clip', id);
            ownerRead = Boolean(data && data.clip);
        }
        if (!data || !data.clip) return notFoundVtt(req, res);
        // The recording fresh too (20:53): a public clip whose source went private serves no tracks;
        // the maker's own read (ownerRead) is the only exception, and it is never shared-cached.
        const sourceData = data.clip.vod_id && live.isId(String(data.clip.vod_id)) ? await live.currentVod(Number(data.clip.vod_id)).catch(() => null) : null;
        const sourcePublic = Boolean(sourceData && sourceData.vod && sourceData.vod.visibility === 'public');
        // The source owner passes the entry gate too (22:03): their own authorized view of
        // the recording counts as source authority, never shared-cached.
        let sourceRead = sourcePublic;
        if (!sourceRead && signedIn(req) && data.clip.vod_id) {
            const srcOwn0 = await ownView(req, res, 'vod', String(data.clip.vod_id)).catch(() => null);
            sourceRead = Boolean(srcOwn0 && srcOwn0.vod);
        }
        if (!ownerRead && !(data.clip.visibility === 'public' && sourceRead)) return notFoundVtt(req, res);
        // The revision this request's bytes are bound to: the clip's own stamp from this
        // fresh clip read (Live #1544). Unstamped (Live's proof timed out, or a Live without
        // #1544) serves no track at all -- missing stays off.
        const expect = clipExpectOf(data.clip);
        if (!expect.clipRevision) return notFoundVtt(req, res);
        // A translation language proxies Media's stored clip track (M36); the source language
        // (or no ask) serves Live's clip transcript below. Unknown languages 404 — a track is
        // never relabelled, and an invalid tag is rejected, not answered with source text.
        const langAsk = req.query && req.query.lang != null && String(req.query.lang) !== '';
        const reqLang = langAsk ? cleanVodLang(req.query.lang) : null;
        if (langAsk && !reqLang) return notFoundVtt(req, res);
        if (reqLang) {
            // The VOD sibling's source rule (05:45), from the same inventory reader: only an
            // exact canonical source-tag ask falls through to the clip transcript. A stored
            // same-base variant (en-GB beside an en source, zh-Hant-TW beside zh-Hans)
            // proxies its own track; an unstored variant 404s instead of relabelling.
            const { entries, sourceLang } = await vodCaptionLangs(data.clip, await viewerTokenFor(req, res));
            const isSource = sourceLang && reqLang === sourceLang;
            if (!isSource) {
                if (!entries.some((e) => cleanVodLang(e.lang) === reqLang) || !ctx.media || !ctx.media.clipCaptionsTrack) return notFoundVtt(req, res);
                const track = await ctx.media.clipCaptionsTrack(id, reqLang, await viewerTokenFor(req, res));
                if (!track || !track.text) return notFoundVtt(req, res);
                // The delivered track must carry the CLIP stamp it was generated against
                // (Live #1546 captures it; AI stores it; Media sends it as x-ov-caption-rev):
                // the source recording's stamp, a missing stamp, or an older clip stamp
                // (another window, object or source revision) refuses delivery.
                if (track.revision == null || String(track.revision) !== expect.clipRevision) return notFoundVtt(req, res);
                const text = track.text;
                const decided = await clipTrackDecision(req, res, id, expect);
                return decided.serve ? sendVtt(res, text, !decided.cacheable, keptFor(ctx.aiTraining, decided.people)) : notFoundVtt(req, res);
            }
        }
        const segs = transcriptSegments(data.clip);
        if (!segs.length) return notFoundVtt(req, res);
        const decided = await clipTrackDecision(req, res, id, expect);
        return decided.serve ? sendVtt(res, renderCaptionsVtt(segs), !decided.cacheable, keptFor(ctx.aiTraining, decided.people)) : notFoundVtt(req, res);
    });

    r.get('/c/:id/chapters.vtt', async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFoundVtt(req, res);
        // Current access for BOTH objects at serve time (re-check 10:57): the clip and its source
        // recording are re-read now (as the viewer when signed in, fresh when not), never from the
        // stale-revalidate cache — a source that just went private yields no track, however warm
        // the cache was while it was public.
        const clip = await currentItem(req, res, 'clip', id);
        if (!clip || !clip.vod_id || !live.isId(String(clip.vod_id))) return notFoundVtt(req, res);
        const sourceVod = await currentItem(req, res, 'vod', String(clip.vod_id));
        if (!sourceVod) return notFoundVtt(req, res);
        // The same authorized context the access check used (re-check 11:24): a private source's
        // automatic chapters are read as the viewer, exactly as downloads read them.
        const resolved = await resolveChapters({ id: String(clip.vod_id), vod: sourceVod, ...currentChapterSources(live, chat), own: signedIn(req), asPerson: signedIn(req) ? (fn) => asPerson(req, res, fn) : null, stored: await storedChaptersOf(clip.vod_id) }).catch(() => null);
        const rows = clipChaptersOf(resolved && resolved.chapters, clip);
        if (!rows.length) return notFoundVtt(req, res);
        // One playback window bounds selection and rendering alike; viewer-authorized bytes are
        // private, no-store.
        const win = clipWindowOf(clip);
        return sendVtt(res, renderChaptersVtt(rows, win ? win.stop - win.start : 0), restrictedBytes(req, clip, sourceVod), keptFor(ctx.aiTraining, peopleFor('clip', clip, sourceVod)));
    });

    r.get('/v/:id/chapters.vtt', async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFoundVtt(req, res);
        // One current-access read (re-check 10:57): the same gate as the watch page and downloads —
        // fresh/as the viewer, subject-verified for a private recording — and automatic chapters are
        // read with the viewer's credentials, so after Clear the owner gets the automatic list the
        // page shows, not an empty track. Viewer-authorized bytes are private, no-store.
        const vod = await currentItem(req, res, 'vod', id);
        if (!vod) return notFoundVtt(req, res);
        const viewer = signedIn(req);
        const resolved = await resolveChapters({ id, vod, ...currentChapterSources(live, chat), own: viewer, asPerson: viewer ? (fn) => asPerson(req, res, fn) : null, stored: await storedChaptersOf(id) });
        if (!resolved.chapters.length) return notFoundVtt(req, res);
        const decided = await vodTrackDecision(req, res, id);
        return decided.serve ? sendVtt(res, renderChaptersVtt(resolved.chapters, vod.duration_seconds), !decided.cacheable, keptFor(ctx.aiTraining, decided.people)) : notFoundVtt(req, res);
    });

    /** The recording a numbered address names: public, or the signed-in owner's own view. Null (and 404) when neither. */
    async function vodForRedirect(req, res, id) {
        if (!live.isId(id)) { notFound(req, res); return null; }
        let data = await live.vod(id);
        if (!data || !data.vod) data = await ownView(req, res, 'vod', id, { subjectEditor: true });
        if (!data || !data.vod) { notFound(req, res); return null; }
        return data;
    }
    /**
     * 301 to /watch?v=<watch id>, carrying the query over as it was (?t= a moment, ?list= a playlist, ?saved=1 a
     * notice), so an old address answers the same page and the same moment the new one does.
     */
    function watchRedirect(res, watchId, query) {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(query || {})) {
            if (k === 'v' || v == null) continue;
            for (const x of (Array.isArray(v) ? v : [v])) qs.append(k, String(x));
        }
        const tail = qs.toString();
        return res.redirect(301, `/watch?v=${watchId}${tail ? `&${tail}` : ''}`);
    }

    // ── VOD watch page ──────────────────────────────────────
    // A numbered address answers 301 to the watch address, so an old link, sitemap or share still lands on the page.
    r.get('/v/:id', async (req, res) => {
        const id = String(req.params.id || '');
        const data = await vodForRedirect(req, res, id);
        if (!data) return undefined;
        if (!data.vod.watch_id) return renderVod(req, res, id);
        return watchRedirect(res, data.vod.watch_id, req.query);
    });

    /** A recording's watch page, rendered (as /watch?v=<watch id>, or by its number until it has an id). */
    async function renderVod(req, res, id) {
        id = String(id || '');
        if (!live.isId(id)) return notFound(req, res);

        let data = await live.vod(id);
        let ownOnly = false;
        if (!data || !data.vod) {
            data = await ownView(req, res, 'vod', id, { subjectEditor: true });
            ownOnly = true;
        }
        if (!data || !data.vod) return notFound(req, res);
        const vod = data.vod;
        // The page's one address: /watch?v=<watch id> (the numbered page redirects here until an id exists).
        const watchPath = vod.watch_id ? `/watch?v=${vod.watch_id}` : `/v/${id}`;
        // A part of a stream recorded in parts, once the parts play as one video (Media's recording): its page is the whole
        // video's, at the second this part starts (owner, 2026-10-27: "a single vod … that seeks just fine").
        const rec = vod.recording;
        if (rec && rec.joined && live.isId(rec.vod_id) && String(rec.vod_id) !== id) {
            // The moment survives the redirect in every seek form (M57): plain seconds into this part as
            // before; a wall-clock date mapped through this part's stream offset and clamped to the part
            // (never guessed across the gaps before/after it); a relative -Ns counted from the whole
            // video's end, the destination item.
            const startSec = Math.max(0, Number(rec.start_sec) || 0);
            const rawT = String(req.query.t || '').trim();
            let t = startSec;
            if (/^\d+(?:\.\d+)?$/.test(rawT)) t = startSec + Math.max(0, Number(rawT));
            else {
                const rel = /^-((?:\d+(?:\.\d+)?))s$/.exec(rawT);
                const wholeDur = Number(rec.duration_seconds);
                const when = utcSeconds(rawT);
                if (rel && Number.isFinite(wholeDur) && wholeDur > 0) t = Math.max(0, wholeDur - Number(rel[1]));
                else if (Number.isFinite(when)) {
                    // A part row need not carry the stream's start or its own offset: both are on the
                    // whole recording (its row, and this part's entry in recording.parts). The seek is
                    // translated only when this part's timing is verified -- stream start, part offset
                    // and part duration all known (re-check 17:06); otherwise it lands at the part's
                    // known start, never at a guessed translation (missing offset as 0, unknown
                    // duration as unbounded).
                    const selfPart = Array.isArray(rec.parts) ? rec.parts.find((x) => x && String(x.vod_id) === id) : null;
                    const offRaw = vod.stream_offset_sec != null ? vod.stream_offset_sec : (selfPart && selfPart.stream_offset_sec);
                    const durRaw = vod.duration_seconds != null ? vod.duration_seconds : (selfPart && selfPart.duration_sec);
                    const partOff = offRaw == null || String(offRaw).trim() === '' ? NaN : Number(offRaw);
                    const partDur = durRaw == null ? NaN : Number(durRaw);
                    let streamStart = utcSeconds(vod.stream_started_at);
                    if (!Number.isFinite(streamStart)) {
                        const wholeVod = await live.vod(rec.vod_id).catch(() => null);
                        streamStart = utcSeconds(wholeVod && wholeVod.vod && wholeVod.vod.stream_started_at);
                    }
                    if (Number.isFinite(streamStart) && Number.isFinite(partOff) && partOff >= 0 && Number.isFinite(partDur) && partDur > 0) {
                        const inPart = when - streamStart - partOff;
                        t = startSec + Math.min(Math.max(inPart, 0), partDur);
                    }
                }
            }
            t = Math.max(0, Math.floor(t));
            const q = new URLSearchParams();
            if (t) q.set('t', String(t));
            if (req.query.list) q.set('list', String(req.query.list));
            return res.redirect(301, `/v/${rec.vod_id}${q.toString() ? `?${q}` : ''}`);
        }
        if (vod && vod.ai_overview) vod.ai_overview = String(vod.ai_overview).trim() || null;
        const manageable = mayManage(req, 'vod', vod);
        const chapterEditor = chapterEditorOf(req, vod);
        const clips = Array.isArray(data.clips) ? data.clips.filter((c) => c && c.visibility !== 'private') : [];

        const segs = transcriptSegments(vod);
        const translations = segs.length ? await translationEntriesFor({ media: ctx.media, videoAi: ctx.videoAi }, 'vod', vod, await viewerTokenFor(req, res)) : [];
        const captionLangs = segs.length ? await vodCaptionLangs(vod, await viewerTokenFor(req, res)) : { entries: [], sourceBase: null, sourceLang: null };
        const translationTracks = captionLangs.entries.filter((e) => !captionLangs.sourceLang || cleanVodLang(e.lang) !== captionLangs.sourceLang);
        // Chapters, comments, chat replay, the playlist form and up next do not depend on each other: asked together
        // (one after another, five services' answers in turn, the page's p95 was 581 ms on 2026-10-17).
        const fail = Symbol('failed');
        const storedChapters = await storedChaptersOf(id);
        const chapterAnswer = resolveChapters({ id, vod, ...currentChapterSources(live, chat), own: ownOnly, asPerson: ownOnly ? (fn) => asPerson(req, res, fn) : null, stored: storedChapters })
            .catch(() => ({ chapters: [], counts: { ai: 0, rundown: 0, events: 0, own: 0 } }));
        const [chapterRes, cm, replay, saveForm, up, hist, more, agent, ownerReal] = await Promise.all([
            chapterAnswer,
            Promise.resolve().then(() => liveThread(req, res, 'vod', id)).catch(() => fail),
            Promise.resolve().then(() => chat.chatReplay(vod.stream_id)).catch(() => fail),
            playlistForm(req, 'vod', id),
            upNext(req, 'vod', id),
            // The stream's history: the picture's shape where this video starts, and for one part of a stream recorded in
            // parts (its broadcaster reconnected) the other parts, to move between.
            Promise.resolve().then(() => (live.isId(vod.stream_id) ? live.streamHistory(vod.stream_id) : null)).catch(() => fail),
            moreFromChannel(vod.username, vod.display_name, 'vod', id).catch(() => ''),
            Promise.resolve().then(() => (ownOnly ? asPerson(req, res, (token) => live.agentStepsAs(token, id)) : live.agentSteps(id))).catch(() => fail),
            ownerRealOf(req, res, 'vod', id, vod),
        ]);
        const mems = chapterRes.chapters || [];
        // Live answers every recording, with an empty list when no agent worked in it: the box is for the ones with steps.
        const agentSteps = agent !== fail && agent && Array.isArray(agent.steps) && agent.steps.length ? agent.steps : null;
        const chapterNote = chapterRes.counts.own || chapterRes.counts.rundown || chapterRes.counts.events
            ? chapterSourceNote(chapterRes.counts) : '';
        const ownChaptersText = (storedChapters && storedChapters.length ? storedChapters : mems)
            .map((c) => `${fmtChapterTime(c.offset_seconds)} ${c.description}`).join('\n');
        let threadUrl = null;
        if (cm !== fail) threadUrl = httpsUrl(cm && cm.thread && cm.thread.url);
        const commentsHtml = await liveThreadHtml(req, res, 'vod', id, watchPath, cm === fail ? null : cm);

        let chatRows = null;
        if (replay !== fail) {
            try { chatRows = chatMessageRows(vod, replay && Array.isArray(replay.messages) ? replay.messages : []); } catch { chatRows = null; }
        }

        const unlisted = vod.visibility === 'unlisted';
        const channelName = vod.display_name || vod.username || null;
        const liveChannel = `${livePublic}/@${vod.username}`;
        const facts = watchFacts(publicViewsOf(vod), streamDate(vod.stream_started_at) || vod.created_at, vod.duration_seconds, vod.visibility, watchedOf(ownerReal), resumedFactOf(vod), ownerReal);
        const joinedParts = verifiedPartsOf(vod);
        // Between verified parts, a positive stream gap gets a quiet row of its own (M72, plan-continuity):
        // how long the broadcast was away, and why when the producer said. Display only, never a link.
        const partsList = joinedParts.length >= 2 ? html`<div class="ovv-about-parts"><h3>Parts</h3>${joinedParts.map((p, i) => {
            const prev = joinedParts[i - 1];
            const gapSec = !prev ? 0 : p.gapBefore != null ? p.gapBefore : p.index === prev.index + 1 ? Math.max(0, p.streamOffset - (prev.streamOffset + prev.duration)) : 0;
            const gapRow = prev && Number.isFinite(gapSec) && gapSec > 0 ? html`<span class="ovv-about-part-gap">Gap · ${durationWords(gapSec)}${p.reason ? html` · ${p.reason}` : ''}</span>` : '';
            return html`${gapRow}<a href="${watchPath}${watchPath.includes('?') ? '&' : '?'}t=${Math.round(p.start * 1000) / 1000}">Part ${i + 1} · ${clock(p.start)} · ${durationWords(p.duration)}</a>`;
        })}</div>` : '';

        const nextAttr = up.nextUrl ? html` data-ovv-next="${up.nextUrl}"` : '';
        const viewAttr = html` data-ovv-view="${livePublic}/api/views/vod/${id}"`;
        // Views (Task 14, 12-16): the VOD player calls OpenVibeViews.player on the element itself; the creator's
        // canonical subject rides along when Network knows it, so the item's real numbers belong to its creator.
        // The views subject, the player's face and the byline are the record's own immutable subject, never a name's.
        const playerSubject = knownSubject(vod.creator_subject_id);
        // Whose AI training switch counts (#836): the record's subject, else (an older record) the name's, only while the switch is on.
        const creatorSubject = knownSubject(vod.creator_subject_id) || await trainSubjectByName(vod.username);
        const viewsRefAttr = html` data-ovv-kind="vod" data-ovv-id="${id}"${playerSubject ? html` data-ovv-subject="${playerSubject}"` : ''}`;
        const hlsAttr = hlsAttrs(vod);
        const pips = await pipsOf(vod, live);

        const thin = thinRecording(vod, segs.length);
        const about = vod.description || vod.ai_overview || factualDescription('vod', vod, segs.slice(0, 6).map((s) => s.text).join(' '));

        // The other parts of a stream recorded in parts, in order: Part 1 · Part 2 (this one).
        // Numbered by their place in the list, each recording once: the stored part numbers repeat after a restart
        // ("Part 1 (this one) · Part 2 · Part 1", 2026-10-27).
        const seenParts = new Set();
        const parts = vod.part && hist && hist !== fail && Array.isArray(hist.parts) ? hist.parts.filter((p) => p && live.isId(p.vod_id) && !seenParts.has(String(p.vod_id)) && seenParts.add(String(p.vod_id))) : [];
        // Under the title, not folded into the description (11-17, Maticus: "the way it splits up shit is weird"): which
        // part this is and how long each runs, one tap to the next. A joined recording plays every part, so it has none.
        const partLen = (p) => (Number(p.end) > Number(p.at) ? Number(p.end) - Number(p.at) : 0);
        const partNav = parts.length > 1 && !(rec && rec.joined) ? html`<nav class="ovv-parts" aria-label="The stream was recorded in ${parts.length} parts"><span class="ovv-parts-label"><i class="ovg-fill" data-ov-icon="layers" aria-hidden="true"></i> Recorded in ${parts.length} parts</span>${parts.map((p, i) => (String(p.vod_id) === id
            ? html`<span class="ovv-part is-here" aria-current="page">Part ${i + 1}${partLen(p) ? html` <small>${clock(partLen(p))}</small>` : ''}</span>`
            : html`<a class="ovv-part" href="/v/${p.vod_id}">Part ${i + 1}${partLen(p) ? html` <small>${clock(partLen(p))}</small>` : ''}</a>`))}</nav>` : '';
        const ar = hist && hist !== fail ? startAspect(hist, vod) : null;
        const shapeAttr = ar ? html` style="--ovv-ar: ${String(ar)}" data-ovv-ar="${String(ar)}"` : '';
        // The More menu: where else this lives, and the owner's tools.
        const moreItems = [];
        if (channelName) moreItems.push({ href: liveChannel, icon: 'live', label: 'Channel on OpenVibe.Live', hint: 'Live streams and chat' });
        if (threadUrl) moreItems.push({ href: threadUrl, icon: 'chat', label: 'Discuss on OpenVibe.Community' });
        // Chat replay, chapters and the transcript, beside the player.
        const side = companion({ kind: 'vod', id, watchId: vod.watch_id || null, chat: chatRows, chapters: mems, transcript: segs, long: Number(vod.duration_seconds) >= 3600,
            ...(chapterNote ? { notes: { chapters: chapterNote } } : {}) });
        const likes = await likesOf(req, 'vod', id);
        if (seekRedirect(req, res, watchPath, seekOffset(req.query.t, vod.stream_started_at, vod.duration_seconds, 0, seekPartsOf(vod)))) return;
        const vodCopyMap = copyTimeMap(vod);
        // A chapter moment (M45): ?t= on a chapter makes this page the moment's own (title, description,
        // canonical, strip), exactly where the VideoObject and its Clip parts are emitted.
        // Only a listed, currently-public recording has moment pages (re-check): the same conditions that
        // index the page, plus the fresh read's own visibility. Fail closed: anything else is the plain page.
        let moment = !unlisted && !ownOnly && !thin && !vod.is_recording && vod.visibility === 'public' ? momentAt(mems, req.query.t, segs) : null;
        // The page's own read above is the cached public one (a minute fresh, then served while it refreshes, and the
        // last answer while Live does not answer): one fresh read, made only when a public-only choice needs it.
        let freshRead = null;
        const freshVod = () => (freshRead = freshRead || currentItem(req, res, 'vod', id).catch(() => null));
        if (moment) {
            // Only a fresh read's public verdict makes this a moment page right now (fail closed on any doubt).
            const fresh = await freshVod();
            if (!fresh || fresh.visibility !== 'public') moment = null;
        }
        // The video may go on to another site (plan 216) only on a fresh read's verdict too: made unlisted, private or
        // labelled on Live a moment ago, or a fresh read that failed, and it stays on this site.
        const across = acrossOk(config, vod, ownOnly) && acrossOk(config, await freshVod(), ownOnly);
        const pageTitle = watchTitle(vod.title || 'Stream recording', vod.username, vod.created_at);
        return page(req, res, {
            people: [knownSubject(vod.creator_subject_id) || creatorSubject],
            index: !unlisted && !ownOnly && !thin,
            noindex: unlisted || ownOnly || thin,
            ...(ownOnly ? { cache: cache.htmlHeaders({ private: true }) } : {}),
            title: moment ? `${moment.title} — ${pageTitle}` : pageTitle,
            styles: ['kit.css', 'thread.css', 'thread-inline.css'],
            description: moment ? (moment.excerpt ? `${moment.title}: ${moment.excerpt}` : moment.title) : about,
            canonical: moment ? `${base}${watchPath}${watchPath.includes('?') ? '&' : '?'}t=${moment.start}` : `${base}${watchPath}`,
            crumbs: [{ label: 'Home', href: '/' }, ...(vod.username ? [{ label: `@${vod.username}`, href: `/@${vod.username}` }] : []), { label: moment ? moment.title : (vod.title || 'Stream recording') }],
            ...(ownOnly || vod.is_recording ? {} : {
                jsonLd: videoLd({ base, path: watchPath, item: vod, title: vod.title || 'Stream recording', description: about, chapterList: mems }),
                image: thumbVariant(vod.thumbnail_url) || undefined, ogType: 'video.other',
            }),
            // ov-thread.js joins the comment box with the shared composer (GIFs, emoji, the + sheet, voice; the owner, 12-05:
            // "use unified"), keeping the look of the comments under videos.
            // The float engine and its chrome only where vod-pip.js floats a PIP; mini.js loads them itself when it needs them.
            sharedScripts: ['ov-views.js', ...(pips.length ? ['ov-float.js', 'ov-float-ui.js'] : []), 'ov-thread.js', ...PREFS_SHARED, ...TIMELINE_SHARED, ...ONE_PLAYER_SHARED],
            scripts: ['js/vod-pip.js', 'js/vod-stage.js', 'js/video.js', 'js/video-prefs.js', 'js/video-timeline.js', 'js/comments.js'],
            localStyles: [...(manageable ? ['css/labels.css'] : [])],
            player: true,
            body: html`<div class="ovv-watch ovv-watch--vod">
<div class="ovv-col ovv-col--main">
<div class="ovv-stage">
${savedNotice(req)}${req.query.chapters === 'saved' ? notice('Your chapters are saved.', 'ok') : ''}${req.query.chapters === 'cleared' ? notice('Your chapters were removed; the automatic chapters are back.', 'ok') : ''}${ownOnly ? notice('Private: only you (and OpenVibe staff) can see this recording.', 'info') : ''}
<div class="ovv-player-wrap"${labelsUi.attrs(labelsUi.inForce(vod), { owner: vod.username, opened: true })}><video class="ovv-player" data-ov-player${miniAttr(vod.title || 'Stream recording', channelName || vod.username, watchPath, fileOf(vod), across)} controls preload="metadata" playsinline${posterAttr(httpsUrl(vod.thumbnail_url))}${avatarAttr(vod.username, config.networkUrl)}${shapeAttr} src="${fileOf(vod) || ''}" data-ovv-video${viewsRefAttr}${nextAttr}${viewAttr}${hlsAttr}>${segs.length ? sourceTrack(`/v/${id}/captions.vtt`, vod, translationTracks) : ''}${raw(translationTracks.map((e) => html`<track kind="captions" srclang="${e.lang}" label="Captions (${langNameOf(e.lang)})" src="/v/${id}/captions.vtt?lang=${encodeURIComponent(e.lang)}">`).join(''))}${mems.length && !ownOnly ? html`<track kind="chapters" src="/v/${id}/chapters.vtt">` : ''}</video>${pipsTag(pips)}${stageTag(vod.stage_tape, config.video.botUrl)}${agentSteps ? html`<div class="ovv-agent-overlay" hidden data-ovv-agent="${JSON.stringify(agentSteps.map((s) => ({ at: Number(s.offset_seconds), title: s.title, status: s.status, tests: s.tests, cost: s.cost_usd })))}"><strong>AI agent</strong><span class="ovv-agent-task">${agent.task || vod.title}</span><span class="ovv-agent-current" aria-live="polite">Waiting for the first step</span><span class="ovv-agent-ticks" aria-label="Step timeline"></span><span class="ovv-agent-meta"></span></div>` : ''}</div><div class="ovv-timeline-fold is-folded" hidden><button type="button" class="ovv-timeline-toggle" data-ovv-timeline-toggle aria-expanded="false" aria-label="Seek controls"><span class="ovv-timeline-toggle-t" aria-hidden="true">Seek</span></button><div class="ovv-timelinebar" hidden${timelineBarAttrs(vod, config.media.publicUrl, mems)}></div></div>
<div class="ovv-head">
${titleLine('Stream recording', vod.title || 'Stream recording', manageable ? ownerBar('vod', id, vod, !owns(req, 'vod', vod)) : '')}
${momentStrip(moment)}
${labelsUi.chips(labelsUi.inForce(vod))}
${partNav}
<div class="ovv-head-row">
${channelRow(req, vod.username, channelName, vod.follower_count, playerSubject)}
<div class="ovv-actions-shell"><div class="ovv-actions">${likeButton(likes, 'vod', id)}${raw(saveButton('vod', id, vod.title || 'Stream replay', `${base}${watchPath}`))}${raw(shareButton({ cls: 'ovv-btn', url: `${base}${watchPath}`, title: vod.title || 'Stream recording', text: about, image: thumbVariant(vod.thumbnail_url) || '', timeFrom: '.ovv-player' }))}${saveForm}${downloadMenu({ kind: 'vod', id, item: vod, has: { transcript: segs.length, chat: chatRows ? chatRows.rows.length + chatRows.leftOut : 0, chapters: mems.length, chapterSource: chapterSourceText(chapterSourceCounts(mems)), translations } })}${ownOnly ? '' : clipAction(req, id, vod)}${watchMore({ path: watchPath, kind: 'vod', items: moreItems, copyMap: vodCopyMap, download: true, extras: html`${ownOnly ? '' : partyLink(watchPath, vod.title || 'Stream recording', vod)}${raw(askAgent({ text: `About the video “${vod.title || 'Stream recording'}” on OpenVibe.Video (${base}${watchPath}): ` }))}` })}</div></div>
</div>
${vod.is_recording ? html`<p class="ovv-recording" role="status"><i class="ovg-fill" data-ov-icon="circle" aria-hidden="true"></i> This recording is still in progress. <a href="${liveChannel}">Watch the live channel</a>.</p>` : ''}
</div>
</div>
${manageable || chapterEditor ? ownerPanel(req, 'vod', id, vod, ownChaptersText, chapterEditor, manageable) : ''}
${watchAbout({ related: vod.title, facts, description: vod.description || about, ai: vod.ai_overview, parts: partsList, chapters: side && mems && mems.length ? [] : mems, path: watchPath, tags: Array.isArray(vod.tags) ? vod.tags : [], from: channelName ? html`<p class="ovv-about-from">Streamed live on <a href="${liveChannel}"><span${markAttr({ username: vod.username })}>${channelName}</span>'s OpenVibe.Live channel</a>${vod.stream_category ? html`, in ${String(vod.stream_category).charAt(0).toUpperCase()}${String(vod.stream_category).slice(1)}` : ''}.</p>` : '' })}
<section class="ovv-panel ovv-comments">${commentsHtml}</section>
</div>
<aside class="ovv-col ovv-col--side">
${side || ''}
${up.html}
${clips.length ? html`<section class="ovv-panel ovv-clips" aria-labelledby="h-clips"><h2 id="h-clips">Clips from this stream</h2><div class="ovv-grid ovv-grid--side">${clips.map(clipCard)}</div></section>` : ''}
${more || ''}
</aside>
</div>`,
        });
    }

    // ── Clip watch page ─────────────────────────────────────
    r.get('/c/:id', async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFound(req, res);
        const clip = await currentItem(req, res, 'clip', id, { busy: true });
        if (!clip) return notFound(req, res);
        if (!clip.watch_id) return renderClip(req, res, id, clip);
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        return watchRedirect(res, clip.watch_id, req.query);
    });

    /** A clip's watch page, rendered (as /watch?v=<watch id>, or by its number until it has an id). */
    async function renderClip(req, res, id, authorizedClip = null) {
        id = String(id || '');
        if (!live.isId(id)) return notFound(req, res);

        // Playback, the transcript companion, and the menu must refer to one authorized
        // object. Never use a warmed catalog clip if the current item is gone or unreadable.
        let clip = authorizedClip || await currentItem(req, res, 'clip', id, { busy: true });
        if (!clip) return notFound(req, res);
        const ownOnly = clip.visibility === 'private';
        let watchPath = clip.watch_id ? `/watch?v=${clip.watch_id}` : `/c/${id}`;
        if (clip.ai_overview) clip.ai_overview = String(clip.ai_overview).trim() || null;
        const manageable = mayManage(req, 'clip', clip);
        const currentSource = clip.vod_id && live.isId(String(clip.vod_id))
            ? await currentItem(req, res, 'vod', String(clip.vod_id)) : null;
        // A clip whose linked source is now unreadable still has its own player, but no
        // source link or download offers. A standalone clip is judged on the clip alone.
        let downloadsOk = !clip.vod_id || !!currentSource;
        // The freshness-proven reads (23:20): both exact responses must carry the proof
        // header -- against a Live that ignores ?fresh=1 they can still answer from its
        // warm shared cache, and no shared marker or generic no-store counts as proof.
        const freshClipData = live.currentClip ? await live.currentClip(id).catch(() => null) : null;
        const freshClip = freshClipData && freshClipData.clip;
        const sameSource = Boolean(freshClip && clip.vod_id && Number(freshClip.vod_id) === Number(clip.vod_id));
        const freshSourceData = sameSource && live.isId(String(freshClip.vod_id))
            ? await live.currentVod(Number(freshClip.vod_id)).catch(() => null)
            : null;
        const freshSourceVod = freshSourceData && freshSourceData.vod;
        const freshSupported = Boolean(freshClipData && freshClipData._freshProof === true && freshSourceData && freshSourceData._freshProof === true);
        // Source parts use the freshness-proven pair and keep its public gates;
        // the credit and recording links use the final authorized source below.
        const pairClip = freshSupported && freshClip ? freshClip : clip;
        const pairSource = freshSupported && freshSourceVod ? freshSourceVod : currentSource;

        const [cm, saveForm, up, more, ownerReal] = await Promise.all([
            Promise.resolve().then(() => liveThread(req, res, 'clip', id)).catch(() => null),
            playlistForm(req, 'clip', id),
            upNext(req, 'clip', id),
            moreFromChannel(clip.username, clip.display_name, 'clip', id).catch(() => ''),
            ownerRealOf(req, res, 'clip', id, clip),
        ]);
        let threadUrl = null;
        try { threadUrl = httpsUrl(cm && cm.thread && cm.thread.url); } catch { threadUrl = null; }
        const commentsHtml = await liveThreadHtml(req, res, 'clip', id, watchPath, cm);

        const unlisted = clip.visibility === 'unlisted';
        // AI clips stay out of search, as on Live: noindex and no structured data.
        const aiClip = Boolean(clip.auto_generated);
        // A clip Media is still cutting (or failed to cut) has no file to play yet.
        const cutting = Boolean(clip.status) && clip.status !== 'ready';
        if (cutting) live.forgetItem('clip', id);
        const recordingPath = (vod) => vod.watch_id ? `/watch?v=${vod.watch_id}` : `/v/${vod.id}`;
        const initialSourceHref = pairSource ? recordingPath(pairSource) : null;
        const sourceName = clip.source_streamer_display_name || clip.source_streamer_username || 'the streamer';
        const madeBy = clip.display_name || clip.username || 'an OpenVibe member';
        const attribution = clip.auto_generated ? `AI clip from ${sourceName}'s stream` : `Made by ${madeBy}`;

        // The source parts this clip spans (M69): a clip cut across a join of a joined recording names
        // the verified parts its window overlaps, linked to the source at each part's start. The source
        // is read FRESH and must be public right now (20:14): the catalog copy above can outlive a
        // revocation and would keep exposing part timings. The window is clipWindowOf's, the one
        // playback window: end_time and duration disagreeing takes the earlier stop, and an
        // unmappable window lists nothing.
        // One fresh resolution for window, source and links (23:20): the clip is re-read
        // fresh, and only a clip still pointing at the SAME recording this page's links name
        // lists parts -- a re-pointed clip omits the list rather than mixing the new clip's
        // window with the old source's parts. The clip's own visibility is part of the same
        // fresh read: unlisted since the catalog copy was warmed lists nothing.
        const partsWin = pairClip ? clipWindowOf(pairClip) : null;
        const spannedParts = freshSupported && pairClip && pairClip.visibility === 'public' && pairSource && pairSource.visibility === 'public' && partsWin
            ? verifiedPartsOf(pairSource).map((p, i) => ({ p, n: Number.isSafeInteger(p.index) ? p.index + 1 : i + 1 })).filter(({ p }) => p.start + p.duration > partsWin.start && p.start < partsWin.stop)
            : [];
        let sourcePartsList = spannedParts.length && initialSourceHref ? html`<div class="ovv-about-parts"><h3>Source parts</h3>${spannedParts.map(({ p, n }) => html`<a href="${initialSourceHref}${initialSourceHref.includes('?') ? '&' : '?'}t=${Math.round(p.start * 1000) / 1000}">Part ${n} · ${clock(p.start)} · ${durationWords(p.duration)}</a>`)}</div>` : '';

        const nextAttr = up.nextUrl ? html` data-ovv-next="${up.nextUrl}"` : '';
        const viewAttr = html` data-ovv-view="${livePublic}/api/views/clip/${id}"`;
        // The clip player's views ref (Task 14, 12-16), as on the VOD player.
        // The views subject is the record's own immutable subject, never a name's, read from the clip copy the player
        // is drawn for (the final one, below), as the maker is.
        const viewsRefOf = (c) => {
            const playerSubject = knownSubject(c.creator_subject_id);
            return html` data-ovv-kind="clip" data-ovv-id="${id}"${playerSubject ? html` data-ovv-subject="${playerSubject}"` : ''}`;
        };
        // Whose AI training switch counts (#836): the record's subject, else (an older record) the name's, only while the switch is on.
        const creatorSubject = knownSubject(clip.creator_subject_id) || await trainSubjectByName(clip.username);
        const creatorSubjectName = clip.username;
        let hlsAttr = hlsAttrs(clip);
        let segs = transcriptSegments(clip);
        let translations = downloadsOk && segs.length ? await translationEntriesFor({ media: ctx.media, videoAi: ctx.videoAi }, 'clip', clip, await viewerTokenFor(req, res)) : [];
        // The player's translation tracks follow the captions route's own source rule
        // (vodCaptionLangs, exact canonical tag), as on the recording page: a same-base
        // variant is its own track, and the track the route treats as the source is not
        // offered twice.
        const clipCaptionLangs = downloadsOk && segs.length ? await vodCaptionLangs(clip, await viewerTokenFor(req, res)) : { entries: [], sourceLang: null };
        let translationTracks = clipCaptionLangs.entries.filter((e) => !clipCaptionLangs.sourceLang || cleanVodLang(e.lang) !== clipCaptionLangs.sourceLang);
        const moreItems = [];
        if (clip.source_streamer_username) moreItems.push({ href: `${livePublic}/@${clip.source_streamer_username}`, icon: 'live', label: 'Channel on OpenVibe.Live', hint: 'Live streams and chat' });
        if (threadUrl) moreItems.push({ href: threadUrl, icon: 'chat', label: 'Discuss on OpenVibe.Community' });
        // A clip's transcript, when it has one, beside the player as on a recording.
        // Chapters on the page follow current source access too (re-check 10:57): a fresh/as-viewer
        // read decides; when it fails the page simply carries no chapters (fail-soft, as when Live is down).
        // A readable clip's chapters come from its current source and playback window.
        let clipChapterRows = [];
        if (currentSource) {
            clipChapterRows = await resolveChapters({ id: String(clip.vod_id), vod: currentSource, ...currentChapterSources(live, chat), own: signedIn(req), asPerson: signedIn(req) ? (fn) => asPerson(req, res, fn) : null, stored: await storedChaptersOf(clip.vod_id) }).then((r) => r.chapters).catch(() => []);
        }
        const chapterSourcePublic = !clip.vod_id || Boolean(currentSource && currentSource.visibility === 'public');
        let clipChapters = clipChaptersOf(clipChapterRows, clip);
        const likes = await likesOf(req, 'clip', id);
        // Listed and currently public, clip and borrowed source alike (re-check): chapters borrowed from
        // a source that is no longer public speak for no moment, however the viewer may see the clip.
        let moment = !unlisted && !ownOnly && !aiClip && clip.visibility === 'public' && chapterSourcePublic ? momentAt(clipChapters, req.query.t, segs) : null;
        if (moment) {
            const fresh = await currentItem(req, res, 'clip', id).catch(() => null);
            if (!fresh || fresh.visibility !== 'public') moment = null;
        }

        // The Clip node's partOfVideo and the VideoObject's isPartOf name the source only
        // through the final authority below (sourceHref: the freshly read, currently public
        // bound source) -- never a catalog copy or a bare vod_id guess, and the whole
        // structured-data block is suppressed when the final clip is not (or no longer)
        // public, so an unlisted clip carries neither relationship however it was warmed.
        const clipWin = clipWindowOf(clip);
        // No mappable window (re-check 16:50): both seek forms stay on the plain page -- a wall-clock
        // link would fall back to source offset 0 (a plausible but wrong seek), and a relative seek
        // has no verified end to count back from.
        // Final authority (21:39, 10:06): re-read the current clip and its bound source right
        // before emission -- the final clip must still be public (the moment/index decision),
        // still bound to the same source, and still the same window the borrowed chapters
        // were resolved against. A source that went private, a clip made unlisted, a
        // re-point, or a window edit during rendering must not ship on the entry-time reads.
        const finalClip = await currentItem(req, res, 'clip', id).catch(() => null);
        const finalWindow = clipWindowOf(finalClip);
        const sameWindow = (a, b) => (!a && !b) || !!(a && b && a.start === b.start && a.stop === b.stop);
        const repointed = Boolean(clip.vod_id) && (!finalClip || String(finalClip.vod_id || '') !== String(clip.vod_id));
        const windowChanged = !sameWindow(clipWin, finalWindow);
        const finalSource = clip.vod_id && finalClip && !repointed ? await currentItem(req, res, 'vod', String(clip.vod_id)).catch(() => null) : null;
        // One final decision for the chapter track, the moment metadata (title,
        // description, canonical, strip), the index/cache labels and structured data
        // (10:16): if the final clip is not public, or re-pointed, or re-windowed, or its
        // bound source is no longer public, the moment built from the entry-time reads
        // dies with the borrowed chapters -- no public metadata or cache survives a
        // revocation that landed during rendering.
        const finalSourcePublicNow = !clip.vod_id || (!repointed && Boolean(finalSource && finalSource.visibility === 'public'));
        if (!finalClip || repointed || windowChanged || !finalSourcePublicNow) {
            clipChapterRows = [];
            moment = null;
        }
        if (!finalClip || finalClip.visibility !== 'public' || !finalSourcePublicNow) moment = null;
        const finalUnlisted = unlisted || !finalClip || finalClip.visibility !== 'public' || !finalSourcePublicNow;
        // The final read decides the WHOLE response (10:40), not only its metadata: a clip
        // removed or made private during rendering must not ship the entry-time player,
        // transcript or body. Gone (or private to a viewer who may not manage it) answers
        // 404; the owner keeps their page. Everything below renders from the final clip,
        // and a revoked/rebound source loses its link, credit, parts and structured link.
        if (!finalClip) { notFound(req, res); return undefined; }
        if (finalClip.visibility === 'private' && !mayManage(req, 'clip', finalClip)) { notFound(req, res); return undefined; }
        // Capture the ENTRY binding before reassignment (10:49): detaching clears vod_id on
        // the final clip, so cleanup keyed on the final clip would leave the prior
        // recording's title, link and parts standing. Borrowed fields clear whenever the
        // entry binding is denied or changed -- detach and re-point alike.
        const entryVodId = clip.vod_id;
        const entryObjectId = String(clip.object_id || '');
        const entryFile = fileOf(clip);
        const entryHls = String(clip.hls_url || '');
        const entrySegsJson = JSON.stringify(segs);
        const finalReal = analyticsOwnerOf(req, finalClip) && sameAnalyticsObject(clip, finalClip) ? ownerReal : null;
        clip = finalClip;
        // Wall-clock seek and the copy-time map bind to the FINAL pair (re-check): the
        // entry-time source map must not redirect or render timing after a trim,
        // re-point or access loss landed during rendering. An unverifiable pair falls
        // back to elapsed/plain time only.
        // Freshness proof is part of the pair (re-check): if Live ignored the fresh
        // request, matching fields on a cached read prove nothing about the present.
        const pairVerified = Boolean(finalClip && finalSourcePublicNow && !repointed && sameWindow(clipWin, finalWindow)
            && finalClip._freshProof === true && (!finalSource || finalSource._freshProof === true));
        const finalWin = pairVerified ? finalWindow : null;
        // Relative/plain seeks resolve from the final clip window alone -- an authorized
        // clip with an unlisted source still seeks; only wall-clock conversion and the
        // copy map need the verified pair.
        const relWin = finalClip ? clipWindowOf(clip) : null;
        if (relWin && seekRedirect(req, res, watchPath, finalWin && finalSource
            ? seekOffset(req.query.t, finalSource.stream_started_at, finalWin.stop - finalWin.start, finalWin.start, seekPartsOf(finalSource))
            : seekOffset(req.query.t, null, relWin.stop - relWin.start, relWin.start, null))) return;
        const clipCopyMap = finalWin && finalSource ? copyTimeMap(finalSource, finalWin.start, finalWin.stop) : null;
        watchPath = clip.watch_id ? `/watch?v=${clip.watch_id}` : `/c/${id}`;
        const facts = watchFacts(publicViewsOf(clip), clip.created_at, clip.duration_seconds != null ? clip.duration_seconds : clip.duration, clip.visibility, watchedOf(finalReal), null, finalReal);
        if (!finalSourcePublicNow && entryVodId) downloadsOk = false;
        // Caption tracks are offered only when /c/:id/captions.vtt would serve them to this
        // viewer (clipTrackDecision): the final clip carries Live's clip stamp, is still
        // bound to its source, both reads are freshness-proven, the clip is public or the
        // viewer's to manage, and the source is public or the viewer's to manage. An
        // unstamped clip, a standalone or detached clip, or a source the viewer can no
        // longer read gets no track rather than one that 404s.
        const clipTracksOk = Boolean(clipRevisionOf(finalClip) && !repointed && finalClip.vod_id && live.isId(String(finalClip.vod_id))
            && finalClip._freshProof === true && (finalClip.visibility === 'public' || mayManage(req, 'clip', finalClip))
            && finalSource && finalSource._freshProof === true && (finalSource.visibility === 'public' || mayManage(req, 'vod', finalSource)));
        if (!clipTracksOk) translationTracks = [];
        // Identity, not only the MP4 (10:56): a stable file can hide a changed HLS URL,
        // transcript or caption inventory. Any identity change rebuilds the derived
        // pieces from the final row and discards the prior version's translations
        // (fetched for the entry object) rather than misparing them.
        const finalSegs = transcriptSegments(clip);
        const identityChanged = String(clip.object_id || '') !== entryObjectId || fileOf(clip) !== entryFile
            || String(clip.hls_url || '') !== entryHls || JSON.stringify(finalSegs) !== entrySegsJson;
        if (identityChanged) {
            hlsAttr = hlsAttrs(clip);
            segs = finalSegs;
            translations = [];
            translationTracks = [];
        }
        // Both recording actions and the About credit share the final source URL and start.
        // Never reuse the entry-time credit if the source was detached, rebound or denied.
        const sourceHref = finalSourcePublicNow && finalSource ? recordingPath(finalSource) : null;
        const fullRecording = sourceHref && finalWindow ? `${sourceHref}${sourceHref.includes('?') ? '&' : '?'}t=${finalWindow.start}` : sourceHref;
        const sourceWho = sourceHref && (finalSource.display_name || finalSource.username);
        const clipCredit = !clip.vod_id ? ''
            : !sourceHref
                ? html`<p class="ovv-source"><i class="ovg-fill" data-ov-icon="film" aria-hidden="true"></i> Cut from a stream recording that is not public any more.</p>`
                : html`<p class="ovv-source">Cut from <a href="${fullRecording}">${finalSource.title || 'the recording it came from'}</a>${finalWindow ? html` at ${clock(finalWindow.start)}` : ''}${sourceWho ? html` · <span${markAttr({ username: finalSource.username })}>${sourceWho}</span>'s stream` : ''}</p>`;
        // Parts were spanned on the verified entry window and path; don't ship old offsets or links.
        if (!sourceHref || sourceHref !== initialSourceHref || !sameWindow(partsWin, finalWindow)) sourcePartsList = '';
        clipChapters = clipChaptersOf(clipChapterRows, clip);
        // The moment excerpt is transcript text: rebuild it from the final transcript
        // when the identity changed (10:56), so withdrawn text cannot ride the title,
        // description or strip from the entry-time copy.
        if (moment && identityChanged) moment = momentAt(clipChapters, req.query.t, segs);
        const side = companion({ kind: 'clip', id, watchId: clip.watch_id || null, chat: null, chapters: clipChapters, transcript: segs, long: false, downloads: !cutting && downloadsOk });
        // Whose AI training switch counts: the clip's maker and, for a clip of someone's stream, that streamer. Read from
        // the final clip; a name looked up for an earlier copy counts only while it is still the clip's name. The streamer
        // counts whenever the clip names a channel or a source recording, by its channel subject and the recording's
        // owner, each on its own, never only by the streamer's name. A streamer who cannot be found is null: no training.
        const maker = knownSubject(clip.creator_subject_id) || (sameName(creatorSubjectName, clip.username) ? creatorSubject : null);
        const hasStreamer = Boolean(clip.source_streamer_username || clip.channel_subject_id || clip.vod_id);
        const sourceOwner = finalSource ? knownSubject(finalSource.creator_subject_id) : null;
        const streamerName = clip.source_streamer_username || (finalSource && finalSource.username) || null;
        const streamers = [...new Set([knownSubject(clip.channel_subject_id), sourceOwner].filter(Boolean))];
        if (hasStreamer && !streamers.length) streamers.push(streamerName && sameName(streamerName, clip.username) ? maker : null);
        return page(req, res, {
            people: hasStreamer ? [maker, ...streamers] : [maker],
            index: !finalUnlisted && !ownOnly && !aiClip,
            noindex: finalUnlisted || ownOnly || aiClip,
            ...(ownOnly || finalUnlisted ? { cache: cache.htmlHeaders({ private: true }) } : {}),
            title: moment ? `${moment.title} — ${watchTitle(clip.title || 'Clip', clip.source_streamer_username, clip.created_at)}` : watchTitle(clip.title || 'Clip', clip.source_streamer_username, clip.created_at),
            styles: ['kit.css', 'thread.css', 'thread-inline.css'],
            description: moment ? (moment.excerpt ? `${moment.title}: ${moment.excerpt}` : moment.title) : (clip.ai_overview || factualDescription('clip', clip)),
            canonical: moment ? `${base}${watchPath}${watchPath.includes('?') ? '&' : '?'}t=${moment.start}` : `${base}${watchPath}`,
            crumbs: [{ label: 'Home', href: '/' }, ...(clip.source_streamer_username ? [{ label: `@${clip.source_streamer_username}`, href: `/@${clip.source_streamer_username}` }] : []), { label: moment ? moment.title : (clip.title || 'Clip') }],
            ...(ownOnly || aiClip || finalUnlisted ? {} : {
                // Clip parts (M47) are held: a clip's chapters are borrowed from its source, so
                // publishing them as parts needs ONE revision proving clip and source visibility
                // together. Separate fresh reads are not that proof, and Live's clip
                // source_revision stamp binds content only (visibility stays out of it by design),
                // so no clip VideoObject carries parts until Live issues such a revision. The
                // page's chapters, track and downloads keep their own gates above, unchanged.
                // Beside it, the Clip node names the window in its source (M70).
                jsonLd: [videoLd({ base, path: watchPath, item: clip, title: clip.title || 'Clip', description: clip.ai_overview || factualDescription('clip', clip) || attribution, chapterList: [], partOf: sourceHref }), clipLd({ base, path: watchPath, item: clip, title: clip.title || 'Clip', description: clip.ai_overview || factualDescription('clip', clip) || attribution, partOf: sourceHref })].filter(Boolean),
                image: thumbVariant(clip.thumbnail_url) || undefined, ogType: 'video.other',
            }),
            sharedScripts: ['ov-views.js', 'ov-thread.js', ...PREFS_SHARED, ...TIMELINE_SHARED, ...ONE_PLAYER_SHARED],
            scripts: ['js/video.js', 'js/video-prefs.js', 'js/video-timeline.js', 'js/comments.js'],
            localStyles: [...(manageable ? ['css/labels.css'] : [])],
            player: true,
            body: html`<div class="ovv-watch ovv-watch--clip">
<div class="ovv-col ovv-col--main">
<div class="ovv-stage">
${savedNotice(req)}${req.query.made === '1' ? notice('Your clip was made. It is credited to you on OpenVibe.Live and here.', 'ok') : ''}${ownOnly ? notice('Private: only you (and OpenVibe staff) can see this clip.', 'info') : ''}
${cutting ? html`<div class="ovv-player-wrap ovv-cutting" role="status" data-ovv-reload="8"><p><i class="ovg-fill" data-ov-icon="scissors" aria-hidden="true"></i> This clip is being cut. It plays here in a moment; the page checks again by itself.</p></div>`
        : html`<div class="ovv-player-wrap"${labelsUi.attrs(labelsUi.inForce(clip), { owner: clip.username, opened: true })}><video class="ovv-player" data-ov-player${miniAttr(clip.title || 'Clip', clip.source_streamer_display_name || clip.display_name || clip.username, watchPath, fileOf(clip), acrossOk(config, clip, ownOnly))} controls preload="metadata" playsinline${avatarAttr(clip.username, config.networkUrl)}${posterAttr(httpsUrl(clip.thumbnail_url))} src="${fileOf(clip) || ''}" data-ovv-video${viewsRefOf(clip)}${nextAttr}${viewAttr}${hlsAttr}>${segs.length && clipTracksOk ? sourceTrack(`/c/${id}/captions.vtt`, clip, translationTracks) : ''}${raw(translationTracks.map((e) => html`<track kind="captions" srclang="${e.lang}" label="Captions (${langNameOf(e.lang)})" src="/c/${id}/captions.vtt?lang=${encodeURIComponent(e.lang)}">`).join(''))}${clipChapters.length && !ownOnly ? html`<track kind="chapters" src="/c/${id}/chapters.vtt">` : ''}</video></div><div class="ovv-timeline-fold is-folded" hidden><button type="button" class="ovv-timeline-toggle" data-ovv-timeline-toggle aria-expanded="false" aria-label="Seek controls"><span class="ovv-timeline-toggle-t" aria-hidden="true">Seek</span></button><div class="ovv-timelinebar" hidden${timelineBarAttrs(clip, config.media.publicUrl)}></div></div>`}
<div class="ovv-head">
${titleLine(aiClip ? 'AI clip' : 'Clip', clip.title || 'Clip', manageable ? ownerBar('clip', id, clip, !owns(req, 'clip', clip), mayChangeVisibility(req, 'clip', clip, currentSource && currentSource.username)) : '')}
${momentStrip(moment)}
${labelsUi.chips(labelsUi.inForce(clip))}
<div class="ovv-head-row">
${channelRow(req, clip.source_streamer_username || clip.username, clip.source_streamer_display_name || clip.display_name || clip.username, clip.follower_count, clipChannelSubjectOf(clip))}
<div class="ovv-actions-shell"><div class="ovv-actions">${likeButton(likes, 'clip', id)}${raw(saveButton('clip', id, clip.title || 'Clip', `${base}${watchPath}`))}${raw(shareButton({ cls: 'ovv-btn', url: `${base}${watchPath}`, title: clip.title || 'Clip', text: clip.ai_overview || attribution, image: thumbVariant(clip.thumbnail_url) || '', timeFrom: '.ovv-player' }))}${saveForm}${cutting || !downloadsOk ? '' : downloadMenu({ kind: 'clip', id, item: clip, has: { transcript: segs.length, chapters: clipChapters.length, chapterSource: chapterSourceText(chapterSourceCounts(clipChapters)), translations } })}${fullRecording ? html`<a class="ovv-btn ovv-full-rec" href="${fullRecording}" title="Watch the recording it was cut from, from this moment"><i class="ovg-fill" data-ov-icon="film" aria-hidden="true"></i> Full recording</a>` : ''}${watchMore({ path: watchPath, kind: 'clip', items: moreItems, copyMap: clipCopyMap, download: !cutting && downloadsOk, extras: html`${fullRecording ? html`<a class="ovv-btn ovv-more-full" href="${fullRecording}" title="Watch the recording it was cut from, from this moment"><i class="ovg-fill" data-ov-icon="film" aria-hidden="true"></i> Full recording</a>` : ''}${cutting ? '' : partyLink(watchPath, clip.title || 'Clip', clip)}${raw(askAgent({ text: `About the clip “${clip.title || 'Clip'}” on OpenVibe.Video (${base}${watchPath}): ` }))}` })}</div></div>
</div>
</div>
</div>
${manageable ? ownerPanel(req, 'clip', id, clip, '', false, true, mayChangeVisibility(req, 'clip', clip, currentSource && currentSource.username)) : ''}
${watchAbout({ related: clip.title, facts, description: clip.description || clip.ai_overview || attribution, source: clipCredit, madeBy, madeByUser: clip.username, ai: clip.ai_overview, parts: sourcePartsList, tags: Array.isArray(clip.tags) ? clip.tags : [] })}
<section class="ovv-panel ovv-comments">${commentsHtml}</section>
</div>
<aside class="ovv-col ovv-col--side">
${side || ''}
${up.html}
${more || ''}
</aside>
</div>`,
        });
    }

    // ── Channel page ────────────────────────────────────────
    // ── Owner changes (web forms, same-origin, as the person on Live) ──
    function ownerFields(b, kind) {
        const title = String(b.title || '').trim();
        const description = String(b.description || '').trim();
        // A clip's form without the field is one whose person may not choose it (ownerPanel): null, kept as it is.
        const visibility = kind === 'clip' && b.visibility === undefined ? null : String(b.visibility || '');
        if (!title || title.length > 200) return { error: 'A title is 1 to 200 characters.' };
        if (kind === 'vod' && description.length > 2000) return { error: 'A description is at most 2,000 characters.' };
        if (visibility !== null && !VISIBILITIES.includes(visibility)) return { error: 'Choose public, unlisted or private.' };
        // L1: the creator labels the recording. Repeated form fields arrive as an array; a form without the picker keeps
        // what it has, and the picker with nothing ticked clears them (labels_form).
        const labels = labelsUi.fromForm(b);
        if (labels === null) return { error: 'Choose the labels from the list.' };
        return { title, description, visibility, labels };
    }
    const fieldError = (req, res, text, back) => page(req, res, {
        title: 'Not saved', cache: cache.htmlHeaders({ private: true }),
        body: html`<h1>That was not saved</h1>${notice(text, 'bad')}<p><a class="ovv-btn" href="${back}">Go back</a></p>`,
    }, 422);

    // The creator's chapters (M38): lines of "mm:ss Title"; empty clears back to automatic.
    // The recording's owner (or staff) only, behind the same same-site form checks as Manage.
    r.post('/v/:id/chapters', mustSignIn('here', 'Sign in to edit chapters.'), async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFound(req, res);
        const back = `/v/${id}`;
        if (!sameSite(req, res, back)) return undefined;
        let data = await live.vod(id);
        if (!data || !data.vod) data = await ownView(req, res, 'vod', id, { subjectEditor: true });
        if (!data || !data.vod) return notFound(req, res);
        if (!chapterEditorOf(req, data.vod)) {
            return page(req, res, { title: 'Not your recording', body: html`<h1>Not your recording</h1>${notice('Only the recording’s owner (or OpenVibe staff) can edit its chapters.', 'bad')}<p><a class="ovv-btn" href="${back}">Go back</a></p>` }, 403);
        }
        const text = String((req.body && req.body.chapters_text) || '');
        if (!text.trim()) {
            await ctx.s.db.exec('DELETE FROM video_chapters WHERE vod_id = $1', [Number(id)]);
            return res.redirect(draftSavedPath(`${back}?chapters=cleared`, req.body, ['chapters_text']));
        }
        const parsed = parseChaptersText(text, data.vod.duration_seconds);
        if (parsed.error) {
            return page(req, res, { title: 'Chapters not saved', body: html`<h1>Those chapters were not saved</h1>${notice(parsed.error, 'bad')}<p><a class="ovv-btn" href="${back}">Go back</a></p>` }, 400);
        }
        await ctx.s.db.exec('INSERT INTO video_chapters (vod_id, chapters, updated_by, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (vod_id) DO UPDATE SET chapters = EXCLUDED.chapters, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at',
            [Number(id), JSON.stringify(parsed.chapters), ownerOf(req), ctx.s.iso()]);
        return res.redirect(draftSavedPath(`${back}?chapters=saved`, req.body, ['chapters_text']));
    });

    r.post('/v/:id/clip', mustSignIn('here', 'Sign in to make a clip.'), async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFound(req, res);
        const back = `/v/${id}`;
        if (!sameSite(req, res, back)) return undefined;
        const b = req.body || {};
        let start = parseClock(b.start);
        let end = parseClock(b.end);
        // Wall-clock dates (plan-dvr §2.1, M58): both fields as ISO dates convert through the stream's
        // start, then the same bounds apply. Mixed forms are refused rather than guessed between; on a
        // joined recording with recording_time the conversion would guess across gaps, so it is refused.
        const startIso = /^\d{4}-\d{2}-\d{2}/.test(String(b.start || '').trim());
        const endIso = /^\d{4}-\d{2}-\d{2}/.test(String(b.end || '').trim());
        if (startIso || endIso) {
            if (!startIso || !endIso) return fieldError(req, res, 'Write both times as dates, or both as m:ss.', back);
            const found = await vodForRedirect(req, res, id);
            if (!found) return undefined;
            const vod = found.vod;
            const streamStart = utcSeconds(vod && vod.stream_started_at);
            if (!Number.isFinite(streamStart)) return fieldError(req, res, 'This recording has no stream start to convert dates from; write m:ss instead.', back);
            const startWhen = utcSeconds(b.start);
            const endWhen = utcSeconds(b.end);
            if (!Number.isFinite(startWhen) || !Number.isFinite(endWhen)) return fieldError(req, res, 'Those dates could not be read; write m:ss (for example 1:05) instead.', back);
            start = startWhen - streamStart;
            end = endWhen - streamStart;
            if (b.recording_time === '1') {
                if (vod.recording && vod.recording.joined) return fieldError(req, res, 'Wall-clock dates cannot be used with recording time on a recording made in parts; write m:ss in the video’s own time.', back);
                const off = Number(vod.stream_offset_sec) || 0;
                start -= off;
                end -= off;
            }
            if (start < 0) return fieldError(req, res, 'That date is before the stream started.', back);
        }
        if (!Number.isFinite(start) || !Number.isFinite(end)) return fieldError(req, res, 'Write the start and end as m:ss (for example 1:05), h:mm:ss, or as dates.', back);
        if (end - start < 1) return fieldError(req, res, 'The end has to come at least a second after the start.', back);
        if (end - start > CLIP_MAX_SECONDS) return fieldError(req, res, `A clip is at most ${CLIP_MAX_SECONDS} seconds.`, back);
        const title = String(b.title || '').trim().slice(0, 100);
        let out;
        try {
            out = await asPerson(req, res, (token) => live.createClip(token, { vod_id: Number(id), start_time: start, end_time: end, ...(title ? { title } : {}),
                ...(b.recording_time === '1' ? { recording_time: 1 } : {}) }, req.ip));
        } catch (err) { return ownerRefused(req, res, err, back); }
        const clipId = out && out.clip && out.clip.id;
        live.forget('vod', id);
        return res.redirect(303, live.isId(clipId) ? `/c/${clipId}?made=1` : `${back}?saved=1`);
    });

    r.post('/v/:id/manage', mustSignIn('here', 'Sign in to manage your recording.'), async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFound(req, res);
        const back = `/v/${id}`;
        if (!sameSite(req, res, back)) return undefined;
        const f = ownerFields(req.body || {}, 'vod');
        if (f.error) return fieldError(req, res, f.error, back);
        try {
            await asPerson(req, res, (token) => live.updateVod(token, id, { title: f.title, description: f.description, visibility: f.visibility, ...(f.labels !== undefined ? { labels: f.labels } : {}) }));
        } catch (err) { return ownerRefused(req, res, err, back); }
        live.forget('vod', id);
        return res.redirect(303, draftSavedPath(`${back}?saved=1`, req.body,
            ['title', 'description', 'visibility', ...(f.labels !== undefined ? ['labels'] : [])]));
    });

    r.post('/v/:id/delete', mustSignIn('here', 'Sign in to manage your recording.'), async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFound(req, res);
        const back = `/v/${id}`;
        if (!sameSite(req, res, back)) return undefined;
        if ((req.body || {}).confirm !== '1') return fieldError(req, res, 'Confirm with Delete for good.', back);
        try {
            await asPerson(req, res, (token) => live.deleteVod(token, id));
        } catch (err) { return ownerRefused(req, res, err, back); }
        live.forget('vod', id);
        return res.redirect(303, req.viewer.username && live.isUsername(req.viewer.username) ? `/@${req.viewer.username}?deleted=1` : '/?deleted=1');
    });

    // The owner bar's visibility chip (Ask 37): only the visibility, on the same Live routes as the Edit panel (PUT
    // /api/vods/:id, PUT /api/clips/:id/visibility), which check owner or staff themselves. A refusal or a Live that did
    // not answer is "not saved", never a quiet success; the cached read is dropped either way, so the page shows the truth.
    for (const [letter, kind] of [['v', 'vod'], ['c', 'clip']]) {
        r.post(`/${letter}/:id/visibility`, mustSignIn('here', `Sign in to manage your ${kind === 'vod' ? 'recording' : 'clip'}.`), async (req, res) => {
            const id = String(req.params.id || '');
            if (!live.isId(id)) return notFound(req, res);
            const back = `/${letter}/${id}`;
            if (!sameSite(req, res, back)) return undefined;
            const visibility = String((req.body || {}).visibility || '');
            if (!VISIBILITIES.includes(visibility)) return fieldError(req, res, 'Choose public, unlisted or private.', back);
            try {
                await asPerson(req, res, (token) => (kind === 'vod' ? live.updateVod(token, id, { visibility }) : live.setClipVisibility(token, id, visibility)));
            } catch (err) {
                live.forget(kind, id);
                return ownerRefused(req, res, err, back);
            }
            live.forget(kind, id);
            return res.redirect(303, `${back}?saved=1`);
        });
    }

    r.post('/c/:id/manage', mustSignIn('here', 'Sign in to manage your clip.'), async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFound(req, res);
        const back = `/c/${id}`;
        if (!sameSite(req, res, back)) return undefined;
        const f = ownerFields(req.body || {}, 'clip');
        if (f.error) return fieldError(req, res, f.error, back);
        // Two Live calls: the title (the clip's maker, the channel or staff) and the visibility (the channel or staff).
        // Only what changed is sent, so a maker who keeps the visibility is never refused for it.
        let current = null;
        try {
            const d = await asPerson(req, res, (token) => live.clipAs(token, id));
            current = d && d.clip;
        } catch (err) { return ownerRefused(req, res, err, back); }
        if (!current) return notFound(req, res);
        const saved = [];
        try {
            if (f.title !== String(current.title || '')) await asPerson(req, res, (token) => live.setClipTitle(token, id, f.title));
            saved.push('title');
            if (f.visibility !== null && f.visibility !== String(current.visibility || '')) await asPerson(req, res, (token) => live.setClipVisibility(token, id, f.visibility));
            saved.push('visibility');
            const sameLabels = (x, y) => x.length === y.length && x.every((l) => y.includes(l));
            if (f.labels !== undefined && !sameLabels(f.labels, labelsUi.inForce(current))) await asPerson(req, res, (token) => live.setClipLabels(token, id, f.labels));
            if (f.labels !== undefined) saved.push('labels');
        } catch (err) {
            live.forget('clip', id);
            return ownerRefused(req, res, err, draftSavedPath(back, req.body, saved));
        }
        live.forget('clip', id);
        return res.redirect(303, draftSavedPath(`${back}?saved=1`, req.body, saved));
    });

    r.post('/c/:id/delete', mustSignIn('here', 'Sign in to manage your clip.'), async (req, res) => {
        const id = String(req.params.id || '');
        if (!live.isId(id)) return notFound(req, res);
        const back = `/c/${id}`;
        if (!sameSite(req, res, back)) return undefined;
        if ((req.body || {}).confirm !== '1') return fieldError(req, res, 'Confirm with Delete for good.', back);
        try {
            await asPerson(req, res, (token) => live.deleteClip(token, id));
        } catch (err) { return ownerRefused(req, res, err, back); }
        live.forget('clip', id);
        return res.redirect(303, req.viewer.username && live.isUsername(req.viewer.username) ? `/@${req.viewer.username}?deleted=1` : '/?deleted=1');
    });

    // The next recordings of a channel for a watch page's "More from" (12-15, lazy infinite scroll): { html, next }, the
    // cards as the page draws them and the offset of the page after (null at the end). Public recordings only.
    const MORE_PAGE = 6;
    r.get('/@:username/more', async (req, res) => {
        const username = String(req.params.username || '');
        if (!live.isUsername(username)) return res.status(404).json({ error: 'Not found' });
        const offset = Math.max(0, Math.min(5000, parseInt(req.query.offset, 10) || 0));
        const not = /^\d{1,12}$/.test(String(req.query.not || '')) ? Number(req.query.not) : null;
        let out = null;
        try { out = await live.vodsByUser(username, { limit: MORE_PAGE, offset }); } catch { out = null; }
        const raw = Array.isArray(out && out.vods) ? out.vods : [];
        const vods = raw.filter((x) => x && x.visibility !== 'private' && x.visibility !== 'unlisted' && Number(x.id) !== not);
        res.set('Cache-Control', 'public, max-age=60');
        return res.json({ html: String(html`${vods.map(vodCard)}`), next: out && out.hasMore && raw.length ? offset + raw.length : null });
    });

    r.get('/@:username', async (req, res) => {
        const username = String(req.params.username || '');
        if (!live.isUsername(username)) return notFound(req, res);

        const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
        const offset = (pageNum - 1) * PER_PAGE;
        const personal = signedIn(req);
        // A cached channel miss can survive a rename. Verify the displayed account for signed-in
        // ownership independently of cached anonymous pages, in parallel with the Live reads.
        const channelIdentity = personal || pageNum === 1
            ? identityOf(username, { fresh: personal })
            : null;

        const out = await live.vodsByUser(username, { limit: PER_PAGE, offset });
        const vods = Array.isArray(out && out.vods)
            ? out.vods.filter((v) => v && v.visibility !== 'private' && v.visibility !== 'unlisted')
            : [];
        vods.sort((a, b) => (Date.parse(String(b.created_at || '')) || 0) - (Date.parse(String(a.created_at || '')) || 0));
        const hasMore = !!(out && out.hasMore);

        let clips = [];
        try {
            const c = await live.clipsByUser(username, { limit: CHANNEL_CLIPS_LIMIT });
            clips = Array.isArray(c && c.clips)
                ? c.clips.filter((x) => x && x.visibility !== 'private' && x.visibility !== 'unlisted')
                : [];
        } catch { clips = []; }

        const identity = await channelIdentity;
        const subject = identity?.subject;
        // The first spelling that is this handle in other capitals; Live's free-text display names never stand in.
        const displayName = handleSpelling(username, [identity?.display_name,
            ...vods.filter(v => sameName(v.username, username)).map(v => v.display_name),
            ...clips.filter(c => sameName(c.source_streamer_username, username)).map(c => c.source_streamer_display_name)]
            .find(d => d && handleSpelling(username, d) === d));
        const playlistOwner = subject || identity?.cachedPublicSubject;
        let lists = [];
        if (pageNum === 1 && playlistOwner) {
            try { lists = (await playlists.publicByOwner(`user:${playlistOwner}`, { limit: 12 })).playlists; }
            catch (err) { log.warn('[OpenVibe.Video] channel playlists:', (err && err.message) || ''); }
        }

        const prevLink = pageNum > 1 ? `?page=${pageNum - 1}` : null;
        const nextLink = hasMore ? `?page=${pageNum + 1}` : null;
        const uploaded = pageNum === 1 ? await ctx.videoUploads.channel(username) : [];
        // A name nobody has, with nothing to show, is a 404 (it was a 200 "No recordings yet" page linking to a Live
        // channel that does not exist, 2026-10-17). Only when Network says so: if it cannot be asked, the page stays.
        if (!vods.length && !clips.length && !uploaded.length && !lists.length && (await identityOf(username).catch(() => ({}))).unknown) {
            return notFound(req, res);
        }

        // What the page lists, in the order its cards draw: the public uploads, recordings and clips, each at the card's
        // own address. Read from the cards' rows, so a channel with only clips (or only uploads) still says what it lists
        // and a mixed one names every card, not only the recordings (review of #912, 12-28).
        const listed = [
            ...uploaded.map((x) => ({ name: x.title || 'Video', url: `${base}${watchHref('upload', x.id, x.watch_id)}` })),
            ...vods.map((v) => ({ name: v.title || 'Stream recording', url: `${base}${watchHref('vod', v.id, v.watch_id)}` })),
            ...clips.map((c) => ({ name: c.title || 'Clip', url: `${base}${watchHref('clip', c.id, c.watch_id)}` })),
        ];

        return page(req, res, {
            // The person's own page: their switch, by the subject read above (page 1) or the one kept from it (later pages).
            // Only while the switch is on: keptSubjectOf looks a cold name up, which a later page did not do before.
            people: ctx.aiTraining && ctx.aiTraining.enabled
                ? [identity ? identity.subject || identity.cachedPublicSubject || null : keptSubjectOf(username)] : undefined,
            index: true,
            title: `@${displayName}`,
            styles: ['kit.css'],
            description: `Videos, recordings and clips from @${displayName} on OpenVibe.Video.`,
            crumbs: [{ label: 'Home', href: '/' }, { label: `@${displayName}` }],
            // The page says whose it is, where it sits and what it lists (the owner, 12-27: pages say what they belong to).
            jsonLd: [
                { '@context': 'https://schema.org', '@type': 'ProfilePage', name: `@${displayName}`, url: `${base}/@${username}`,
                    mainEntity: { '@type': 'Person', name: `@${displayName}`, url: `${livePublic}/@${username}` } },
                ...(listed.length ? [seo.jsonLd.itemList(`@${displayName}`, listed, { url: `${base}/@${username}` })] : []),
            ],
            body: html`${req.query.deleted === '1' ? notice('Deleted on OpenVibe.Live.', 'ok') : ''}<header class="ovv-channel-head"><span class="ovv-avatar ovv-avatar--big" aria-hidden="true">${username.slice(0, 1).toUpperCase()}<img src="${config.networkUrl}/avatar/${username}" alt="" loading="lazy"></span><div><h1><span class="ovv-channel-identity" title="@${username}"><span class="ovv-channel-name"${markAttr({ username, subject })}>@${displayName}</span></span></h1><p class="ovv-meta">Recordings and clips from this channel's streams on OpenVibe.Live.<span data-ovv-followers="${username}" hidden></span></p><div class="ovv-channel-acts">${isOwnChannel(req, username, subject) ? '' : html`<a class="ovv-btn ovv-follow" href="${livePublic}/@${username}" data-ovv-follow="${username}" title="Follow @${displayName}"><i class="ovg-fill" data-ov-icon="plus" aria-hidden="true"></i> <span class="ovv-follow-w">Follow</span></a>`}${raw(shareButton({ url: `${base}/@${username}`, title: `@${displayName}`, text: `Videos, recordings and clips from @${displayName} on OpenVibe.Video.`, image: `${config.networkUrl}/avatar/${username}` }))}</div></div><a class="ovv-btn" href="${livePublic}/@${username}"><i class="ovg-fill" data-ov-icon="live" aria-hidden="true"></i> Channel on OpenVibe.Live</a></header>
${uploaded.length ? html`<section class="ovv-section" aria-labelledby="h-uploads"><h2 id="h-uploads">Videos</h2>${grid(uploaded.map(uploadCard))}</section>` : ''}
<section class="ovv-section" aria-labelledby="h-vods"><h2 id="h-vods">Recordings</h2>${grid(vods.map(vodCard), { title: 'No recordings yet', text: 'Recordings of this channel’s streams appear here.' })}${prevLink || nextLink ? html`<nav class="ovv-pagination" aria-label="Pages">${prevLink ? html`<a href="${prevLink}"><i data-ov-icon="arrow-left" aria-hidden="true"></i> Newer</a>` : ''}${nextLink ? html`<a href="${nextLink}">Older <i data-ov-icon="arrow-right" aria-hidden="true"></i></a>` : ''}</nav>` : ''}</section>
${clips.length ? html`<section class="ovv-section" aria-labelledby="h-clips"><h2 id="h-clips">Clips</h2>${grid(clips.map(clipCard), { title: 'No clips yet', text: 'Clips cut from this channel appear here.' })}</section>` : ''}
${lists.length ? html`<section class="ovv-section" aria-labelledby="h-lists"><h2 id="h-lists">Playlists</h2><ul class="ovv-playlist-list">${lists.map(publicPlaylistRow)}</ul></section>` : ''}`,
        });
    });

    // ── Playlists ──────────────────────────────────────────
    r.get('/playlists', mustSignIn('/playlists', 'A playlist belongs to your OpenVibe account, so you can keep and share your saved recordings and clips.', { open: true }), async (req, res) => {
        const rows = await playlists.list(ownerOf(req));
        if (req.viewer && req.viewer.username) await playlists.refreshOwnerUsername(ownerOf(req), req.viewer.username);
        return page(req, res, {
            title: 'Your playlists',
            styles: ['kit.css'],
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Playlists' }],
            body: html`<h1>Your playlists</h1>
<section class="ovv-section" aria-labelledby="h-create"><h2 id="h-create">New playlist</h2>
<form class="ovv-save-form ovv-panel" method="post" action="/playlists"><label for="new-title">Title</label> <input id="new-title" name="title" type="text" maxlength="${playlists.TITLE_MAX}" required placeholder="Watch later"> <label for="new-vis">Who can see it</label> <select id="new-vis" name="visibility">${playlists.VISIBILITIES.map((v) => html`<option value="${v}"${v === 'private' ? ' selected' : ''}>${visibilityLabel(v)}</option>`)}</select> <button class="ovv-btn ovv-btn--primary" type="submit"><i class="ovg-fill" data-ov-icon="plus" aria-hidden="true"></i> Create</button></form></section>
<section class="ovv-section" aria-labelledby="h-lists"><h2 id="h-lists">Playlists</h2>
${rows.length ? html`<ul class="ovv-playlist-list">${rows.map(playlistRow)}</ul>` : raw(kit.empty({ icon: 'list', title: 'No playlists yet', text: 'Save a recording or clip from its watch page.', action: { href: '/', label: 'Find something to watch', icon: 'play' } }))}</section>`,
        });
    });

    r.post('/playlists', mustSignIn('/playlists'), async (req, res) => {
        if (!sameSite(req, res, '/playlists')) return undefined;
        const out = await playlists.create(ownerOf(req), { title: (req.body || {}).title, visibility: (req.body || {}).visibility || 'private', ownerUsername: req.viewer && req.viewer.username });
        if (!out.ok) return playlistError(req, res, out);
        return res.redirect(303, `/playlists/${out.playlist.id}`);
    });

    r.post('/playlists/:id/rename', mustSignIn('/playlists'), async (req, res) => {
        if (!sameSite(req, res, '/playlists')) return undefined;
        const out = await playlists.update(ownerOf(req), String(req.params.id || ''), { title: (req.body || {}).title });
        if (!out.ok) return playlistError(req, res, out);
        return res.redirect(303, '/playlists');
    });

    r.post('/playlists/:id/visibility', mustSignIn('/playlists'), async (req, res) => {
        if (!sameSite(req, res, '/playlists')) return undefined;
        const out = await playlists.update(ownerOf(req), String(req.params.id || ''), { visibility: (req.body || {}).visibility });
        if (!out.ok) return playlistError(req, res, out);
        return res.redirect(303, '/playlists');
    });

    r.post('/playlists/:id/delete', mustSignIn('/playlists'), async (req, res) => {
        if (!sameSite(req, res, '/playlists')) return undefined;
        if (String((req.body || {}).confirm || '') !== '1') {
            return page(req, res, {
                title: 'Delete playlist',
                body: html`<h1>Confirm the delete</h1>${notice('Tick the delete box to confirm.', 'warn')}<p><a class="ovv-btn" href="/playlists">Back to your playlists</a></p>`,
            }, 422);
        }
        const out = await playlists.remove(ownerOf(req), String(req.params.id || ''));
        if (!out.ok) return playlistError(req, res, out);
        return res.redirect(303, '/playlists');
    });

    r.post('/playlists/add', mustSignIn('/playlists'), async (req, res) => {
        if (!sameSite(req, res, '/playlists')) return undefined;
        const b = req.body || {};
        const kind = String(b.kind || '');
        const id = String(b.id || '');
        const title = String(b.title || '').trim();
        const owner = ownerOf(req);
        let target = String(b.playlist || '');
        if (title) {
            const created = await playlists.create(owner, { title, ownerUsername: req.viewer && req.viewer.username });
            if (!created.ok) return playlistError(req, res, created);
            target = created.playlist.id;
        }
        const out = await playlists.addItem(owner, target, { kind, id });
        if (!out.ok) return playlistError(req, res, out);
        return res.redirect(303, `/playlists/${target}`);
    });

    r.get('/playlists/:id', async (req, res) => {
        const id = String(req.params.id || '');
        const pl = await playlists.get(id);
        if (!pl) return notFound(req, res);
        const isOwner = signedIn(req) && ownerOf(req) === pl.owner;
        if (pl.visibility === 'private' && !isOwner) return notFound(req, res);

        const ownerIsPerson = String(pl.owner || '').startsWith('user:');
        const ownerUsername = ownerIsPerson && pl.owner_username && live.isUsername(pl.owner_username) ? pl.owner_username : null;
        const ownerIdentity = ownerUsername ? await identityOf(ownerUsername) : null;
        const ownerDisplayName = ownerIdentity && ownerIdentity.subject === String(pl.owner).slice(5) ? ownerIdentity.display_name : null;
        const ownerBy = ownerIsPerson
            ? (ownerUsername ? html`<a class="ovv-channel-name" href="/@${ownerUsername}"${markAttr({ username: ownerUsername })}>@${handleSpelling(ownerUsername, ownerDisplayName)}</a>` : 'an OpenVibe member')
            : 'an app';

        const items = await playlists.items(pl.id);
        const rows = [];
        const listLd = [];
        for (const it of items) {
            const itemId = Number(it.item_id);
            const info = await itemInfo(it.kind, itemId);
            if (!info) {
                if (isOwner) rows.push(html`<li class="ovv-item-row ovv-item-row--gone"><div class="ovv-playlist-main"><span class="ovv-item-title">No longer available</span><span class="ovv-meta">${it.kind} ${itemId}</span></div>${itemControls(pl.id, it)}</li>`);
                continue;
            }
            const { href, thumb, title, channel, display_name: displayName, duration: dur, preview = '' } = info;
            listLd.push({ '@type': 'ListItem', position: listLd.length + 1, url: `${base}${href}`, name: String(title).slice(0, 110) });
            rows.push(html`<li class="ovv-item-row"${preview}>
<a class="ovv-item-media" href="${href}" tabindex="-1" aria-hidden="true"${preview ? raw(' data-ov-preview-box') : ''}>${thumb ? html`${iconUnder(info.icon)}${thumbImg(thumb, '132px')}` : html`<span class="ovv-card-placeholder"><i class="ovg-fill" data-ov-icon="${info.icon}"></i></span>`}${dur != null ? html`<span class="ovv-dur">${durationLabel(dur)}</span>` : ''}</a>
<div class="ovv-playlist-main"><a class="ovv-item-title" href="${href}">${title}</a>${channel ? html`<span class="ovv-meta"${markAttr({ username: channel })}>@${handleSpelling(channel, displayName)}</span>` : ''}</div>
${isOwner ? itemControls(pl.id, it) : ''}
</li>`);
        }

        const first = items[0];
        const firstHref = first ? await itemHref(first.kind, Number(first.item_id)) : null;
        const playAllHref = firstHref ? `${firstHref}${firstHref.includes('?') ? '&' : '?'}list=${encodeURIComponent(pl.id)}` : null;

        return page(req, res, {
            index: pl.visibility === 'public',
            noindex: pl.visibility === 'unlisted',
            ...(pl.visibility === 'public' && listLd.length ? { jsonLd: { '@context': 'https://schema.org', '@type': 'ItemList', name: pl.title, numberOfItems: listLd.length, itemListElement: listLd } } : {}),
            title: pl.title,
            description: pl.description || undefined,
            crumbs: [{ label: 'Home', href: '/' }, { label: 'Playlists', href: '/playlists' }, { label: pl.title }],
            body: html`<header class="ovv-playlist-head"><h1>${pl.title}</h1>
${pl.description ? html`<p class="ovv-lede">${pl.description}</p>` : ''}
<p class="ovv-meta">${visibilityLabel(pl.visibility)} · ${items.length} item${items.length === 1 ? '' : 's'} · updated ${dateLabel(pl.updated_at)}</p>
<p class="ovv-meta">Curated by ${ownerBy}</p>
${playAllHref ? html`<p><a class="ovv-btn ovv-btn--primary" href="${playAllHref}"><i class="ovg-fill" data-ov-icon="play" aria-hidden="true"></i> Play all</a></p>` : ''}</header>
${items.length ? html`<ol class="ovv-item-list">${rows}</ol>` : html`<p class="muted">This playlist is empty.</p>`}
${isOwner ? html`<p class="ovv-fine">You can reorder items with the up and down buttons, or remove them. <a href="/playlists">Back to your playlists</a>.</p>` : ''}`,
        });
    });

    r.post('/playlists/:id/items/:kind/:itemId/up', mustSignIn('/playlists'), (req, res) => handleMove(req, res, 'up'));
    r.post('/playlists/:id/items/:kind/:itemId/down', mustSignIn('/playlists'), (req, res) => handleMove(req, res, 'down'));

    r.post('/playlists/:id/items/:kind/:itemId/remove', mustSignIn('/playlists'), async (req, res) => {
        if (!sameSite(req, res, `/playlists/${req.params.id}`)) return undefined;
        const out = await playlists.removeItem(ownerOf(req), String(req.params.id || ''), String(req.params.kind || ''), req.params.itemId);
        if (!out.ok) return playlistError(req, res, out);
        return res.redirect(303, `/playlists/${req.params.id}`);
    });

    // ── Discovery: robots.txt, sitemap.xml, llms.txt ────────
    /** Up to SITEMAP_PAGES pages of one feed, following Live's cursor; a page that fails ends the walk. */
    async function feedItems(type) {
        const items = [];
        let cursor = null;
        for (let i = 0; i < SITEMAP_PAGES; i++) {
            let page;
            try { page = await live.feed({ type, limit: SITEMAP_LIMIT, cursor }); } catch (err) { if (!items.length) throw err; break; }
            items.push(...((page && Array.isArray(page.items)) ? page.items : []));
            cursor = page && page.next;
            if (!cursor) break;
        }
        return items;
    }

    /**
     * A feed item's <video:video> (openvibe-shared seo.sitemapXml): the thumbnail, title, a description (the item's own
     * text or the facts), the file (Media's bytes) and who made it. Without a thumbnail there is none.
     */
    function sitemapVideo(it) {
        const thumb = thumbVariant(it.thumbnail_url);
        if (!thumb) return null;
        const kind = it.kind === 'clip' ? 'clip' : 'vod';
        const who = it.channel && it.channel.username;
        const item = { duration_seconds: it.duration_seconds, created_at: it.created_at, username: kind === 'vod' ? who : (it.by && it.by.username) || who, source_streamer_username: who };
        const file = kind === 'clip' ? httpsUrl(it.preview_url) : `https://openvibe.media/v/${Number(it.id)}`;
        return {
            thumbnail_loc: thumb, title: it.title || (kind === 'clip' ? 'Clip' : 'Stream recording'),
            description: it.excerpt || factualDescription(kind, item),
            content_loc: crawlFile(file) || undefined, duration: it.duration_seconds, view_count: it.views,
            publication_date: isoTime(it.created_at),
            ...(who && /^[A-Za-z0-9_]{1,32}$/.test(who) ? { uploader: who, uploader_info: `${base}/@${who}` } : {}),
        };
    }

    // Live's whole public feed, walked page by page and kept ten minutes: the sitemap's list, and the thumbnails and
    // durations of the recordings a category page lists (Search's documents carry neither).
    let catalogCache = null;      // { at, vods, clips, index: Map('vod:<id>' | 'clip:<id>' → feed item) }
    let catalogRunning = null;
    function refreshCatalog() {
        if (!catalogRunning) {
            catalogRunning = Promise.all([feedItems('vods'), feedItems('clips')])
                .then(([vods, clips]) => {
                    const index = new Map();
                    for (const it of [...vods, ...clips]) {
                        if (it && Number.isSafeInteger(Number(it.id))) index.set(`${it.kind === 'clip' ? 'clip' : 'vod'}:${Number(it.id)}`, it);
                    }
                    catalogCache = { at: Date.now(), vods, clips, index };
                    return catalogCache;
                })
                .finally(() => { catalogRunning = null; });
        }
        return catalogRunning;
    }
    /** The whole catalog, waiting for a walk when there is none yet or it is old (the sitemap). */
    function catalog() {
        if (catalogCache && catalogCache.at - Date.now() <= 60_000 && Date.now() - catalogCache.at < SITEMAP_TTL_MS) return Promise.resolve(catalogCache);
        return refreshCatalog();
    }
    /** What is known now, never waiting: a stale or missing catalog starts a walk in the background. */
    async function catalogIndex() {
        if (!catalogCache || catalogCache.at - Date.now() > 60_000 || Date.now() - catalogCache.at >= SITEMAP_TTL_MS) refreshCatalog().catch(() => {});
        return catalogCache ? catalogCache.index : new Map();
    }

    // Live's feed is walked page by page (about 5 s for 1,400 items), so the answer is kept ten minutes, and an old one is
    // served at once while the next is built behind it (11-20: crawlers come every ~15 minutes, so nearly every one
    // waited for the walk: p95 8.4 s). Only the first ask after a restart waits.
    /** The current-audience verdicts for upload rows, fail closed, in bounded batches of local reads. */
    async function publicVerdicts(rows) {
        const out = [];
        for (let off = 0; off < rows.length; off += 16) {
            out.push(...await Promise.all(rows.slice(off, off + 16).map(async (x) => Boolean(ctx.videoCuts && await ctx.videoCuts.effectivePublic(x).catch(() => false)))));
        }
        return out;
    }
    let sitemapCache = null;     // { at, xml, uploads: the published upload rows }
    let sitemapBuilding = null;
    function rebuildSitemap() {
        if (!sitemapBuilding) {
            sitemapBuilding = buildSitemap();
            sitemapBuilding.catch(() => {}).finally(() => { sitemapBuilding = null; });
        }
        return sitemapBuilding;
    }
    // One chapter-time validation for upload moments at build and serve (11:20 follow-up): the
    // watch page's rule -- finite, non-negative offsets only -- over the stored rows, with
    // duplicate links dropped. Callers pass their lastmod policy (build: the upload's day;
    // serve: the cached entry's day).
    // The one effective upload-chapter query used by both the cold build and warm serve revalidation (saved chapters
    // from video_upload_chapters win; AI chapters from a finished analysis fill in). Rows without either are omitted.
    const UPLOAD_MOMENT_ROWS = `SELECT u.id, u.watch_id, u.visibility, u.updated_at, u.duration_seconds,
            c.chapters AS saved_chapters, a.chapters AS ai_chapters, a.status AS ai_status, s.audience AS share_audience
        FROM video_uploads u
        LEFT JOIN video_upload_chapters c ON c.upload_id = u.id
        LEFT JOIN video_upload_ai a ON a.upload_id = u.id
        LEFT JOIN shares s ON s.service = 'mediahub' AND s.kind = 'video' AND s.resource_id = u.id
        WHERE u.status = 'ready' AND u.state = 'active'
          AND (c.upload_id IS NOT NULL OR (a.status = 'done' AND a.chapters IS NOT NULL))
        ORDER BY u.updated_at DESC LIMIT 500`;
    function uploadMomentEntries(row, lastmodOf) {
        const chapters = effectiveUploadChapters({
            saved: row.saved_chapters, ai: row.ai_chapters, aiDone: row.ai_status === 'done', durationSeconds: row.duration_seconds,
        });
        const at = row.watch_id ? `/watch?v=${row.watch_id}` : `/u/${row.id}`;
        const cut = at.includes('?') ? '&' : '?';
        const seen = new Set();
        const out = [];
        for (const c of chapters.slice(0, 200)) {
            const off = Number(c && c.offset_seconds);
            if (!Number.isFinite(off) || off < 0) continue;
            const loc = `${base}${at}${cut}t=${off}`;
            if (seen.has(loc)) continue;
            seen.add(loc);
            out.push({ loc, lastmod: lastmodOf(loc), upload: String(row.id) });
        }
        return out;
    }
    // The serve-time sitemap answer (20:53, re-checks 21:34, 11:20, 11:31): ONE current snapshot --
    // ready uploads and their shares re-read here, over the published watch rows and the
    // chapter-moment rows together -- decides every upload-backed entry in the
    // answer: watch entries, upload-only channels and chapter moments. A turn-private between
    // two reads therefore cannot drop the moments while keeping the cached watch URL, title,
    // thumbnail and file. A published upload failing the snapshot returns null and the caller
    // rebuilds (fail-closing if the rebuild still cannot verify); every other unverified
    // upload-backed entry is simply omitted. Moments are re-derived from the snapshot's rows,
    // so a revocation leaves at the very next serve and a restore returns likewise; a failed
    // read verdicts everything false (fail closed). The cache stays untouched.
    async function serveableSitemapUrls(entry, urls) {
        let rows = [];
        let readFailed = false;
        try {
            rows = await ctx.s.db.many(UPLOAD_MOMENT_ROWS) || [];
        } catch { readFailed = true; }
        // The verdicts come from ONE CURRENT snapshot (11:31), never the cached rows: removal
        // flips an upload's state without touching its share, so a cached row still reads
        // public while the upload is gone. Rows are re-read with their shares here; a missing
        // or no-longer-ready/active row verdicts false and every entry it backs is omitted.
        const ids = new Set();
        for (const u of entry.uploads || []) ids.add(String(u.id));
        if (entry.momentUploadByLoc) for (const id of entry.momentUploadByLoc.values()) ids.add(String(id));
        for (const r of rows) ids.add(String(r.id));
        const verdicts = new Map();
        if (!readFailed && ids.size) {
            try {
                // Readiness and share audience in ONE read (12:12), for the exact candidate
                // ids (11:40): split reads let a removal between them pair a stale active
                // row with its unchanged public share. One row image decides -- ready+active
                // and effectively public, or the upload (and every entry it backs) is out.
                const current = await ctx.s.db.many(`SELECT u.id, u.status, u.state, u.visibility, s.audience AS share_audience
                    FROM video_uploads u
                    LEFT JOIN shares s ON s.service = 'mediahub' AND s.kind = 'video' AND s.resource_id = u.id
                    WHERE u.id = ANY($1)`, [[...ids]]) || [];
                const byId = new Map(current.map((r) => [String(r.id), r]));
                for (const id of ids) {
                    const r = byId.get(id);
                    verdicts.set(id, Boolean(r && r.status === 'ready' && r.state === 'active'
                        && (r.share_audience != null ? r.share_audience === 'public' : r.visibility === 'public')));
                }
            } catch { readFailed = true; }
        }
        if (readFailed) for (const id of ids) verdicts.set(id, false);
        if ((entry.uploads || []).some((u) => verdicts.get(String(u.id)) !== true)) return null;
        const cachedMoments = entry.momentUploadByLoc;
        const userLive = new Set();
        for (const u of entry.uploads || []) if (verdicts.get(String(u.id)) === true && u.owner_username) userLive.add(u.owner_username);
        const kept = [];
        const keptLocs = new Set();
        for (const u of urls) {
            if (cachedMoments && cachedMoments.has(u.loc)) continue;                    // moments re-derived below
            if (u.upload != null && verdicts.get(String(u.upload)) !== true) continue;  // watch entries
            if (u.uploadOnly && !userLive.has(u.uploadOnly)) continue;                  // upload-only channels
            kept.push(u); keptLocs.add(u.loc);
        }
        const cachedDays = new Map(entry.urls.filter((u) => u.lastmod).map((u) => [u.loc, u.lastmod]));
        const derived = [];
        for (const row of rows) {
            if (verdicts.get(String(row.id)) !== true) continue;
            for (const e of uploadMomentEntries(row, (loc) => cachedDays.get(loc))) {
                if (keptLocs.has(e.loc)) continue;   // deduplicate links
                keptLocs.add(e.loc);
                derived.push(e);
            }
        }
        return [...kept, ...derived];
    }
    r.get('/sitemap.xml', async (req, res) => {
        // A warmed sitemap revalidates its uploads against the current Sharing audience before it is
        // served (re-check 16:50): a Sharing-only revocation must not leave a title, thumbnail or file
        // URL in the cached answer. The answer revalidates at every cache (max-age=0) so no edge can
        // hold the revoked metadata either. Age alone still serves stale behind a rebuild, as before.
        // Only a snapshot this request verified is served (re-checks 17:06/17:19): the snapshot is pinned
        // before the first access check and that same snapshot is sent when it passes, so a rebuild
        // publishing meanwhile never swaps the answer. The rebuild a revoked request joins may have
        // started before the revocation, so a still-revoked joined snapshot is rebuilt fresh past it,
        // and uploads (with any /@name entry only they support) that still cannot be verified are omitted from this answer.
        const sendXml = (xml) => res.type('application/xml').set('Cache-Control', cache.htmlHeaders({ maxAge: 0, swr: 0 })).send(xml);
        // Chapter moments rechecked at serve time (20:53): the warmed snapshot keeps moments whose
        // recording/clip/source went private since the build; fresh reads decide this serve, fail
        // closed, cache untouched (re-publication serves them again). No clock advance needed.
        const momentsStillPublic = async (snapshot, urls, deadlineAt) => {
            const checks = snapshot.momentChecks || new Map();
            const probes = snapshot.momentProbes;
            if (!checks.size && (!probes || !probes.size)) return urls;
            // Even an expired snapshot is checked (21:44): past its TTL it would otherwise
            // republish a revoked moment until the rebuild behind it lands. Probes (01:55)
            // cover items that were eligible at build but had no chapters then -- chapters
            // saved since are picked up at serve time instead of waiting out the TTL.
            const byItem = new Map();
            if (probes) for (const [key, c] of probes) byItem.set(key, c);
            for (const u of urls) {
                const c = checks.get(u.loc);
                if (c) {
                    const key = `${c.kind}:${c.id}`;
                    if (!byItem.has(key)) byItem.set(key, c);
                }
            }
            if (!byItem.size) return urls;
            if (performance.now() >= deadlineAt) return urls.filter((u) => !checks.has(u.loc));
            // Every chapter source fresh on this path too (01:55): memories, agent steps and
            // the Rundown episode all bypass this client's cache -- a warmed snapshot must
            // not emit cached agent offsets after the source moved.
            const liveNow = { ...live,
                ...(live.vodMemoriesFresh ? { vodMemories: (vid) => live.vodMemoriesFresh(vid) } : {}),
                ...(live.agentStepsFresh ? { agentSteps: (vid) => live.agentStepsFresh(vid) } : {}),
                ...(live.rundownEpisodeFresh ? { rundownEpisode: (sid) => live.rundownEpisodeFresh(sid) } : {}) };
            const freshThumbs = new Map();
            const rebuiltMoments = new Map();   // clip key -> current moment locs (00:23)
            const items = [...byItem.values()];
            const runChecks = (async () => {
            for (let i = 0; i < items.length; i += 8) {
                if (performance.now() >= deadlineAt) break;
                await Promise.all(items.slice(i, i + 8).map(async (c) => {
                    if (performance.now() >= deadlineAt) return;
                    try {
                        if (c.kind === 'vod') {
                            const d = await live.currentVod(c.id);
                            const vod = d && d.vod;
                            if (vod && vod.visibility === 'public' && !vod.is_recording) {
                                if (performance.now() >= deadlineAt) return;
                                // Rebuild the recording's moment links from its CURRENT chapter
                                // source too (00:45: automatic or creator-saved, whichever the
                                // resolver returns now), under its current watch address.
                                const stored = await storedChaptersOf(c.id);
                                if (performance.now() >= deadlineAt) return;
                                const resolved = await resolveChapters({ id: String(c.id), vod, live: liveNow, chat, own: false, asPerson: null, stored }).catch(() => null);
                                if (performance.now() >= deadlineAt) return;
                                // Access re-verified after the chapter reads (02:05): a revocation
                                // landing during resolveChapters must not emit on this serve either.
                                const recheckData = await live.currentVod(c.id).catch(() => null);
                                const reVod = recheckData && recheckData.vod;
                                if (performance.now() >= deadlineAt || !reVod || reVod.visibility !== 'public' || reVod.is_recording
                                    || String(reVod.watch_id || '') !== String(vod.watch_id || '')) return;
                                freshThumbs.set(`vod:${c.id}`, reVod.thumbnail_url || null);
                                const at = reVod.watch_id ? `/watch?v=${reVod.watch_id}` : `/v/${c.id}`;
                                const cut = at.includes('?') ? '&' : '?';
                                rebuiltMoments.set(`vod:${c.id}`, { at, locs: ((resolved && resolved.chapters) || []).slice(0, 200).map((row) => `${base}${at}${cut}t=${row.offset_seconds}`) });
                            }
                        } else {
                            const cd = await live.currentClip(c.id).catch(() => null);
                            const clip = cd && cd.clip;
                            if (!clip || clip.visibility !== 'public') return;
                            // Bound to the source the moment was built from (21:44): the clip must
                            // still point at that recording, and that recording must still be public.
                            const srcId = Number(c.sourceId);
                            if (!Number.isSafeInteger(srcId) || srcId <= 0 || Number(clip.vod_id) !== srcId) return;
                            // AI clips stay out of search: a clip that became auto-generated drops.
                            if (clip.auto_generated) return;
                            if (performance.now() >= deadlineAt) return;
                            const sd = await live.currentVod(srcId).catch(() => null);
                            const sourceVod = sd && sd.vod;
                            if (!sourceVod || sourceVod.visibility !== 'public') return;
                            if (performance.now() >= deadlineAt) return;
                            // Rebuild the links from CURRENT source chapters and the clip's
                            // CURRENT watch address (00:23): editing the source chapters moves
                            // every rebased offset (a same-source trim likewise), and the warmed
                            // locs would point at the wrong moments. Not finished by the deadline
                            // -> no rebuilt entries this serve (fail closed, as before).
                            const stored = await storedChaptersOf(srcId);
                            if (performance.now() >= deadlineAt) return;
                            const resolved = await resolveChapters({ id: String(srcId), vod: sourceVod, live: liveNow, chat: { streamEvents: async () => [] }, own: false, asPerson: null, stored }).catch(() => null);
                            if (performance.now() >= deadlineAt) return;
                            const reSourceData = await live.currentVod(srcId).catch(() => null);
                            const reSource = reSourceData && reSourceData.vod;
                            if (performance.now() >= deadlineAt || !reSource || reSource.visibility !== 'public') return;
                            // Finish with the clip itself: its access can change during the chapter
                            // or source reads without changing its window. Use only this row's art.
                            const reClipData = await live.currentClip(c.id).catch(() => null);
                            const reClip = reClipData && reClipData.clip;
                            if (performance.now() >= deadlineAt || !reClip || reClip.visibility !== 'public' || reClip.auto_generated
                                || Number(reClip.vod_id) !== srcId || String(reClip.watch_id || '') !== String(clip.watch_id || '')
                                || JSON.stringify(clipWindowOf(reClip)) !== JSON.stringify(clipWindowOf(clip))) return;
                            freshThumbs.set(`clip:${c.id}`, reClip.thumbnail_url || null);
                            const rowsNow = clipChaptersOf(resolved && resolved.chapters, reClip).slice(0, 200);
                            const at = reClip.watch_id ? `/watch?v=${reClip.watch_id}` : `/c/${c.id}`;
                            const cut = at.includes('?') ? '&' : '?';
                            rebuiltMoments.set(`clip:${c.id}`, { at, locs: rowsNow.map((row) => `${base}${at}${cut}t=${row.offset_seconds}`) });
                        }
                    } catch { /* fail closed: unconfirmed moments drop */ }
                }));
            }
            })();
            // The checks answer within a small deadline (21:44): a stalled read must not hold the
            // sitemap, and a row it could not verify by then drops from this serve (fail closed).
            let timer;
            await Promise.race([runChecks, new Promise((r) => { timer = setTimeout(r, Math.max(0, deadlineAt - performance.now())); })]);
            clearTimeout(timer);
            // Moment links and artwork are rebuilt from the final authority rows; never
            // serve a warmed moment whose recheck did not finish by the deadline.
            const priorOf = new Map();
            for (const u of urls) {
                const c = checks.get(u.loc);
                if (c && !priorOf.has(`${c.kind}:${c.id}`)) priorOf.set(`${c.kind}:${c.id}`, u);
            }
            const rebuiltEntries = [];
            for (const [key, rebuilt] of rebuiltMoments) {
                // A probed item with no warmed moment entry takes its lastmod from its own
                // base entry in this serve (01:55).
                const prior = priorOf.get(key) || urls.find((u) => u.loc === `${base}${rebuilt.at}`);
                const fresh = freshThumbs.get(key);
                for (const loc of rebuilt.locs) rebuiltEntries.push({ loc, ...(prior && prior.lastmod ? { lastmod: prior.lastmod } : {}), ...(fresh ? { images: [thumbVariant(fresh)] } : {}) });
            }
            return [...urls.filter((u) => !checks.has(u.loc)), ...rebuiltEntries];
        };
        if (!sitemapCache) await rebuildSitemap();
        const served = sitemapCache;
        const deadlineAt = performance.now() + 1500; // one Live authority budget across upload retries
        // Live reads are bounded but may be slow. Check upload readiness and Sharing after
        // those reads, from one snapshot, so no Live await can stale the whole upload verdict.
        const serveable = async (snapshot) => serveableSitemapUrls(snapshot, await momentsStillPublic(snapshot, snapshot.urls, deadlineAt));
        let urls = await serveable(served);
        if (urls === null) {
            await rebuildSitemap();
            let fresh = sitemapCache;
            urls = await serveable(fresh);
            for (let attempt = 0; attempt < 2 && urls === null; attempt++) {
                await rebuildSitemap();
                fresh = sitemapCache;
                urls = await serveable(fresh);
            }
            if (urls === null) {
                // Fail-closed fallback (re-check 18:11): uploads and upload-only channels go, and a
                // mixed channel's lastmod is rebuilt from Live items only -- this snapshot may carry
                // a revoked upload's newer day, which no verified read has confirmed.
                const kept = fresh.urls.filter((u) => !u.upload && !u.uploadOnly).map((u) => {
                    if (u.who) return fresh.itemDays && fresh.itemDays.has(u.who) ? { ...u, lastmod: fresh.itemDays.get(u.who) } : u;
                    // Entries built before the channel rode on the entry: never read a
                    // person back out of the loc URL -- drop the unverifiable lastmod.
                    return /\/@[^/]+$/.test(String(u.loc || '')) ? { ...u, lastmod: undefined } : u;
                });
                return sendXml(seo.sitemapXml(await momentsStillPublic(fresh, kept, deadlineAt)));
            }
            return sendXml(seo.sitemapXml(urls));
        }
        // Expired -- or stamped far in the future by a clock step: start a new build
        // without swapping the pinned snapshot this request just verified.
        if (served.at - Date.now() > 60_000 || Date.now() - served.at >= SITEMAP_TTL_MS) rebuildSitemap();
        return sendXml(seo.sitemapXml(urls));
    });
    async function buildSitemap() {
        const [{ vods, clips }, uploaded, shelf] = await Promise.all([catalog(), ctx.videoUploads.latest(500), shelves.shelves()]);
        const day = (iso) => { const d = new Date(String(iso || '')); return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10); };
        const newest = (list) => list.map(day).filter(Boolean).sort().pop() || null;
        // A short recording with nothing written about it is noindex on its page (thinRecording), so it is left out here.
        const listed = vods.filter((it) => it && (it.excerpt || (Number(it.duration_seconds) || 0) >= THIN_SECONDS));
        const items = [...listed, ...clips].filter((it) => it && Number.isSafeInteger(Number(it.id)));
        // An upload enters the sitemap only while it is effectively public (re-check 16:23): the
        // current Sharing audience decides beside the legacy column latest() filtered on
        // (videoCuts.effectivePublic, the same check the clip form uses), and a failed lookup
        // publishes nothing (fail closed) — a revoked upload must not leave its title, thumbnail
        // or Media file URL here. The verdicts are taken once, before any channel entry is built
        // (re-check 17:49): a revoked upload must not add its uploader's /@name entry or advance
        // its lastmod either, so channels and their days come from this same verified list.
        const verdictAll = await publicVerdicts(uploaded);
        const published = uploaded.filter((x, i) => verdictAll[i]);
        const channels = new Map();   // username → its newest verified item's day
        const fromItems = new Set();
        for (const it of items) {
            const u = it.channel && it.channel.username;
            if (!u || !/^[A-Za-z0-9_]{1,32}$/.test(u)) continue;
            fromItems.add(u);
            const d = day(it.created_at);
            if (!channels.has(u) || (d && d > channels.get(u))) channels.set(u, d);
        }
        const itemDays = new Map(channels);   // the Live-items-only days, before uploads advance any channel (re-check 18:11)
        const uploadChannels = new Set();
        for (const x of published) {
            const u = x.owner_username;
            if (!u || !/^[A-Za-z0-9_]{1,32}$/.test(u)) continue;
            uploadChannels.add(u);
            const d = day(x.ready_at || x.created_at);
            if (!channels.has(u) || (d && d > channels.get(u))) channels.set(u, d);
        }
        const urls = [
            { loc: `${base}/`, lastmod: newest(items.map((it) => it.created_at)) },
            { loc: `${base}/updates` },
            // A category page is indexable from four recordings (as the page itself decides).
            ...((shelf && shelf.categories) || []).filter((c) => c.count >= 4).map((c) => ({ loc: `${base}/category/${c.slug}` })),
            ...items.map((it) => {
                const video = sitemapVideo(it);
                // The same thumbnail as an <image:image> on the video's own entry (SEO-17): an image entry needs a URL
                // this site really serves, and sitemapVideo only builds one from a thumbnail that exists and is https.
                // The address is the watch page (?v=<watch id>); a feed item without an id yet keeps its numbered page.
                const at = it.watch_id ? `/watch?v=${it.watch_id}` : `${it.kind === 'clip' ? '/c/' : '/v/'}${Number(it.id)}`;
                return { loc: `${base}${at}`, lastmod: day(it.created_at), ...(video ? { videos: [video], images: [video.thumbnail_loc] } : {}) };
            }),
            // uploadOnly marks a channel only uploads support (internal): a serve that cannot
            // re-verify its uploads drops the entry with them, never leaving the /@name behind.
            ...[...channels].map(([u, d]) => ({ loc: `${base}/@${u}`, who: u, lastmod: d, ...(uploadChannels.has(u) && !fromItems.has(u) ? { uploadOnly: u } : {}) })),
        ].map((u) => (u.lastmod ? u : { ...u, lastmod: undefined }));
        published.forEach((x) => {
                const thumb = httpsUrl(x.thumbnail_url);
                const mediaId = Number(x.media_vod_id);
                const file = Number.isSafeInteger(mediaId) && mediaId > 0 ? crawlFile(`https://openvibe.media/v/${mediaId}`) : null;
                const behind = /^[A-Za-z0-9_]{1,32}$/.test(String(x.owner_username || '')) ? { uploader: x.owner_username, uploader_info: `${base}/@${x.owner_username}` } : {};
                const seeker = thumb && file ? { thumbnail_loc: thumb, title: x.title || 'Video', description: x.description || factualDescription('vod', { duration_seconds: x.duration_seconds, created_at: x.created_at, username: x.owner_username }), content_loc: file, duration: x.duration_seconds, publication_date: isoTime(x.ready_at || x.created_at), ...behind } : null;
                const entry = { loc: `${base}${x.watch_id ? `/watch?v=${x.watch_id}` : `/u/${x.id}`}`, lastmod: day(x.updated_at) };
                if (seeker) { entry.videos = [seeker]; entry.images = [seeker.thumbnail_loc]; }
                entry.upload = x.id;   // internal only: lets a serve omit unverifiable uploads (sitemapXml ignores it)
                urls.push(entry);
        });
        // Chapter moments of listed uploads (M49): the same addresses their Clip parts and moment pages
        // carry, so a moment published while the process was down still reaches crawlers through here.
        // The current effective audience decides per upload (share row over the legacy bit), fail closed.
        const momentUploadByLoc = new Map();
        try {
            const rows = await ctx.s.db.many(UPLOAD_MOMENT_ROWS);
            for (const row of rows) {
                const pub = row.share_audience != null ? row.share_audience === 'public' : row.visibility === 'public';
                if (!pub) continue;
                for (const e of uploadMomentEntries(row, () => day(row.updated_at))) {
                    urls.push(e);
                    momentUploadByLoc.set(e.loc, String(row.id));
                }
            }
        } catch { /* moments are best-effort discovery; the watch pages above stand */ }
        // Chapter moments of the newest recordings and clips (M50): fresh reads decide (listed-public
        // right now, not thin), with the shared resolver rows the pages show. The cold build must not
        // wait on up to 200 sequential lookups (re-check): enrichment runs at bounded concurrency under
        // a small explicit deadline — whatever is not reached this build is announced by the sweep at
        // publish time instead. Best-effort: the watch pages above stand regardless.
        const momentChecks = new Map();   // loc -> { kind, id, sourceId }: what a serve must recheck
        const momentProbes = new Map();   // kind:id -> check: every eligible job, chapters or not (01:55)
        try {
            const jobs = [];
            for (const it of vods.slice(0, 100)) { const id = Number(it && it.id); if (Number.isSafeInteger(id) && id > 0) jobs.push({ kind: 'vod', id, it }); }
            for (const it of clips.slice(0, 100)) { const id = Number(it && it.id); if (Number.isSafeInteger(id) && id > 0) jobs.push({ kind: 'clip', id, it }); }
            const momentRows = async (job) => {
                if (job.kind === 'vod') {
                    const data = await live.currentVod(job.id).catch(() => null);
                    const vod = data && data.vod;
                    if (Date.now() >= deadline || !vod || vod.visibility !== 'public' || vod.is_recording || thinRecording(vod, transcriptSegments(vod).length)) return [];
                    momentProbes.set(`vod:${job.id}`, { kind: 'vod', id: job.id });
                    const stored = await storedChaptersOf(job.id);
                    if (Date.now() >= deadline) return [];
                    const resolved = await resolveChapters({ id: String(job.id), vod, live, chat, own: false, asPerson: null, stored }).catch(() => null);
                    if (Date.now() >= deadline) return [];
                    const at = vod.watch_id ? `/watch?v=${vod.watch_id}` : `/v/${job.id}`;
                    const cut = at.includes('?') ? '&' : '?';
                    // A moment entry carries no <video:video> of its own (20:14): pairing a chapter's
                    // segment duration with the whole recording file misdescribes both. The one accurate
                    // video entry stays on the item's own URL (sitemapVideo above); chapters ride as
                    // Clip hasPart metadata in the watch page's JSON-LD. The moment carries the fresh
                    // thumbnail as its image, like M64.
                    const rows = ((resolved && resolved.chapters) || []).slice(0, 200);
                    const thumb = thumbVariant(vod.thumbnail_url);
                    return rows.map((row) => {
                        const loc = `${base}${at}${cut}t=${row.offset_seconds}`;
                        momentChecks.set(loc, { kind: 'vod', id: job.id });
                        return { loc, lastmod: day(vod.updated_at || vod.created_at), ...(thumb ? { images: [thumb] } : {}) };
                    });
                }
                const { rows: foundRows, thumbnail_url, vod_id: sourceVodId, window: clipWin } = await clipMomentRows(live, job.id, deadline, storedChaptersOf);
                if (Date.now() >= deadline) return [];
                if (sourceVodId != null) momentProbes.set(`clip:${job.id}`, { kind: 'clip', id: job.id, sourceId: Number(sourceVodId), winStart: clipWin ? clipWin.start : undefined, winStop: clipWin ? clipWin.stop : undefined });
                const rows = foundRows.slice(0, 200);
                const at = job.it.watch_id ? `/watch?v=${job.it.watch_id}` : `/c/${job.id}`;
                const cut = at.includes('?') ? '&' : '?';
                const thumb = thumbVariant(thumbnail_url);
                // As for recordings above: no per-moment video entry pairing a chapter segment with
                // the whole clip file, and no duration from the cached catalog row -- the clip's own
                // entry keeps the one accurate video entry; the moment carries the fresh thumbnail.
                return rows.map((row) => {
                    const loc = `${base}${at}${cut}t=${row.offset_seconds}`;
                    momentChecks.set(loc, { kind: 'clip', id: job.id, sourceId: Number(sourceVodId), winStart: clipWin ? clipWin.start : undefined, winStop: clipWin ? clipWin.stop : undefined });
                    return { loc, lastmod: day(job.it.updated_at || job.it.created_at), ...(thumb ? { images: [thumb] } : {}) };
                });
            };
            const deadline = Date.now() + 1500;
            const found = new Array(jobs.length);
            let next = 0;
            const workers = Promise.all(Array.from({ length: Math.min(8, jobs.length) }, async () => {
                while (next < jobs.length) {
                    const i = next++;
                    if (Date.now() >= deadline) return;
                    found[i] = await momentRows(jobs[i]).catch(() => []);
                }
            }));
            // The deadline binds the response (re-check 16:22): whatever finished by then is
            // published; a lookup still in flight is ignored — its late write lands in `found`,
            // which has already been read, never in this build.
            let timer;
            await Promise.race([workers, new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); })]);
            clearTimeout(timer);
            for (const rows of found) if (rows) urls.push(...rows);
        } catch { /* moments are best-effort discovery; the watch pages above stand */ }
        sitemapCache = { at: Date.now(), uploads: published, urls, itemDays, momentUploadByLoc, momentChecks, momentProbes };
        return sitemapCache;
    }

    r.get('/robots.txt', (_req, res) => {
        return res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }))
            .send(`# openvibe.video: the public watch pages are for search and AI crawlers.\n${seo.robotsTxt({ sitemaps: [`${base}/sitemap.xml`] })}\n# Agent manifest: ${base}/.well-known/agent.json\n`);
    });
    // RFC 9116, canonical to this host (openvibe.video), not the drive's.
    r.get('/.well-known/security.txt', securityTxt.handler(base));

    // Newest public videos (recordings, clips and uploads), for RSS and Atom through openvibe-shared/seo.feedXml.
    const sendFeed = (req, res, type, xml) => {
        const etag = `"${crypto.createHash('sha256').update(xml).digest('hex').slice(0, 32)}"`;
        res.type(type).set('Cache-Control', ctx.aiTraining?.enabled ? 'public, no-cache' : 'public, max-age=300').set('ETag', etag);
        const inm = req.headers && req.headers['if-none-match'];
        if (inm && String(inm).split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) return res.status(304).end();
        return res.send(xml);
    };
    const feedTime = (v) => { const n = typeof v === 'number' ? v : Date.parse(String(v || '')); return Number.isFinite(n) ? n : 0; };
    async function newestPublicForFeed(limit = 50) {
        const take = limit + 1;
        const [vods, clips, uploaded] = await Promise.all([
            live.list('vods', { limit: take, offset: 0 }).catch(() => null),
            live.list('clips', { limit: take, offset: 0 }).catch(() => null),
            ctx.videoUploads ? ctx.videoUploads.latest(take, 0).catch(() => []) : [],
        ]);
        const rows = [];
        const add = (kind, item) => {
            if (!item || item.id == null) return;
            if (item.visibility && item.visibility !== 'public') return;
            if (item.deleted || item.is_deleted) return;
            if (kind === 'upload' && (item.status !== 'ready' || item.state !== 'active')) return;
            rows.push({ kind, item, at: item.created_at || item.ready_at || item.published_at });
        };
        for (const x of (vods && Array.isArray(vods.vods)) ? vods.vods : []) add('vod', x);
        for (const x of (clips && Array.isArray(clips.clips)) ? clips.clips : []) add('clip', x);
        for (const x of Array.isArray(uploaded) ? uploaded : []) add('upload', x);
        const shown = await filterTrainingRows(ctx.aiTraining, rows, ({ item, kind }) => videoPeople(item, kind));
        shown.sort((a, b) => feedTime(b.at) - feedTime(a.at));
        return shown.slice(0, limit).map(({ kind, item }) => {
            const title = String(item.title || (kind === 'clip' ? 'Clip' : kind === 'upload' ? 'Video' : 'Stream recording'));
            const href = watchHref(kind, item.id, item.watch_id);
            const summaryRaw = kind === 'upload' ? (item.description || item.title) : (item.description || item.ai_summary || item.excerpt || item.summary || '');
            const summary = String(summaryRaw || '').replace(/\s+/g, ' ').trim().slice(0, 500) || `${title} on OpenVibe.Video.`;
            const author = kind === 'upload' ? (item.owner_username || item.owner_name) : (item.username || (item.channel && item.channel.username));
            const created = item.created_at || item.ready_at || item.published_at;
            return {
                title, link: `${base}${href}`, guid: `urn:openvibe.video:${kind}:${item.id}`,
                description: summary, published: created, updated: item.updated_at || created,
                ...(author ? { author: String(author) } : {}),
            };
        });
    }
    async function sendVideoFeed(req, res, format) {
        const items = await newestPublicForFeed(50);
        const self = `${base}/feed.${format === 'rss' ? 'xml' : 'atom'}`;
        const xml = seo.feedXml({
            title: 'OpenVibe.Video: newest videos',
            link: `${base}/`,
            description: 'The newest public recordings, clips and uploads on OpenVibe.Video.',
            language: 'en',
            selfUrl: self,
            items,
        }, { format });
        return sendFeed(req, res, format === 'rss' ? 'application/rss+xml' : 'application/atom+xml', xml);
    }
    r.get('/feed.xml', (req, res, next) => sendVideoFeed(req, res, 'rss').catch(next));
    r.get('/feed.atom', (req, res, next) => sendVideoFeed(req, res, 'atom').catch(next));
    r.get('/api/v1/feed/public', createVideoFeedHandler({ s: ctx.s, config, log }));

    // The curl + jq recipes and agent links for /llms.txt and /llms-full.txt.
    function commandLineBlock() {
        return [
            '## Command line', '',
            'Public JSON and Markdown with curl and jq:', '',
            '```sh',
            `curl -fsS "${base}/api/v1/video/watchable/latest?limit=1" | jq ".items | length"`,
            `curl -fsS -H "Accept: text/markdown" "${base}/docs" | head -20`,
            `curl -fsS "${base}/llms.txt" | head -20`,
            '```', '',
            `Agent descriptor: ${base}/.well-known/agent.json`,
            `MCP servers: ${base}/.well-known/mcp.json`,
            `OpenAPI: ${base}/openapi.json`,
            'The whole network for agents: https://openvibe.network/agents',
            '',
        ].join('\n');
    }
    // The site as llms.txt describes it, with the latest recordings and clips (shared by /llms-full.txt, SEO-33).
    async function llmsSite() {
        const [vods, clips] = await Promise.all([
            live.feed({ type: 'vods', limit: SITEMAP_LIMIT }),
            live.feed({ type: 'clips', limit: SITEMAP_LIMIT }),
        ]);
        const rows = [...((vods && vods.items) || []).map(item => ({ kind: 'vod', item })),
            ...((clips && clips.items) || []).map(item => ({ kind: 'clip', item }))];
        // Both text feeds use the same fresh batch; the site-level links below do not describe a person.
        const shown = await filterTrainingRows(ctx.aiTraining, rows, ({ item, kind }) => videoPeople(item, kind));
        const links = (kind) => shown.filter(r => r.kind === kind).map(({ item: it }) => ({ title: it.title || (kind === 'vod' ? 'Recording' : 'Clip'), url: `${base}${it.watch_id ? `/watch?v=${it.watch_id}` : `/${kind === 'vod' ? 'v' : 'c'}/${it.id}`}`, note: String(it.description || it.ai_summary || it.summary || '').replace(/\s+/g, ' ').trim().slice(0, 600) }));
        return {
            name: SITE_NAME,
            // AGT-5: each of Video's own pages is linked at its Markdown twin (openvibe-shared 4.108.0 leaves files and
            // other sites' links as they are). Both /llms.txt and /llms-full.txt read this object.
            markdown: true,
            base,
            summary: 'Videos people upload or record in the browser, and stream recordings and clips from OpenVibe.Live, each with a watch page.',
            details: 'AI captions, chapters and a summary are made for uploads (OpenVibe.AI, on OpenVibe\'s own servers) and rendered on the watch pages, as are the AI chapters and captions of stream recordings. The AI cut makes an edited copy of an upload: the pauses cut out, or a highlights reel. Uploading needs a signed-in OpenVibe account; /upload and /record.',
            sections: [
                { title: 'Start here', links: [{ title: SITE_NAME, url: `${base}/` }] },
                { title: 'Latest recordings', links: links('vod') },
                { title: 'Latest clips', links: links('clip') },
                { title: 'Elsewhere on OpenVibe', links: [
                    { title: 'Go live free from your browser on OpenVibe.Live', url: 'https://openvibe.live/', note: 'free live streaming with or without OBS: browser and phone streaming, free RTMP for OBS; every stream is recorded and lands here as a VOD or clip' },
                    { title: 'Free chat rooms and group chat on OpenVibe.Chat', url: 'https://openvibe.chat/', note: 'the global chat room, servers with voice channels, group chats and calls under the same OpenVibe account' },
                    { title: 'Public media library on OpenVibe.Media', url: 'https://openvibe.media/', note: 'where the bytes behind these watch pages are stored and served, with transcripts and timelines' },
                    { title: 'Your files, shared on your terms', url: config.baseUrl, note: 'the private drive on the same account: upload files, share links you can revoke, back up a folder' },
                ] },
            ],
            // llmstxt.org's "## Optional": what an agent may skip when it needs a shorter context.
            optional: [
                { title: 'Public Video API documentation', url: `${base}/docs`, note: 'signed-out reads for watchable videos and public playlists' },
                { title: 'OpenAPI 3.1', url: `${base}/openapi.json`, note: 'machine-readable description of those same public reads' },
                { title: 'Sitemap', url: `${base}/sitemap.xml`, note: 'the watch pages Video is the canonical home of' },
                { title: 'Feeds', url: `${base}/feed.xml`, note: `RSS and Atom (${base}/feed.atom) for the newest public videos` },
                { title: 'Full text for language models', url: `${base}/llms-full.txt` },
            ],
        };
    }
    r.get('/llms.txt', async (req, res) => {
        const d = await llmsSite();
        // llms.txt stays a list of links: the notes are for /llms-full.txt.
        const brief = { ...d, sections: d.sections.map((x) => ({ ...x, links: x.links.map(({ note, ...l }) => l) })) };
        const txt = seo.llmsTxt(brief);
        const block = commandLineBlock();
        const optionalAt = txt.indexOf('\n## Optional\n');
        return res.type('text/plain').set('Cache-Control', ctx.aiTraining?.enabled ? 'public, no-cache' : cache.htmlHeaders({ maxAge: 3600 }))
            .send(optionalAt >= 0 ? txt.slice(0, optionalAt + 1) + block + txt.slice(optionalAt + 1) : txt + '\n' + block);
    });
    // The same, in full (SEO-33): what the site is, then every recording and clip with what it holds.
    r.get('/llms-full.txt', async (req, res) => {
        const d = await llmsSite();
        const block = commandLineBlock();
        const full = seo.llmsFull({
            site: d.name, summary: d.summary, base: `${base}/`,
            sections: [
                { title: 'About', pages: [{ title: d.name, url: `${base}/`, text: [d.summary, d.details].filter(Boolean).join('\n\n') }] },
                ...d.sections.map((x) => ({ title: x.title, pages: x.links.map((l) => ({ title: l.title, url: l.url, text: l.note || '' })) })),
            ],
            maxBytes: 200000 - Buffer.byteLength(block),
        });
        const first = full.indexOf('\n## ');
        return res.type('text/plain').set('Cache-Control', ctx.aiTraining?.enabled ? 'public, no-cache' : cache.htmlHeaders({ maxAge: 3600 }))
            .send(first >= 0 ? full.slice(0, first + 1) + block + full.slice(first + 1) : block + full);
    });

    // ── Legal pages name this host (openvibe.video), not the drive's host ──
    const legal = require('openvibe-shared/legal');
    r.get(legal.PATHS, legal.handler({ id: 'media-hub', service: 'media-hub', host: videoHostname, name: 'OpenVibe.Video', profile: 'ugc' }));

    // ── Video host 404 and errors ───────────────────────────
    // An unknown /api path is a JSON problem like on every other OpenVibe host (it was this page's HTML 404).
    r.use('/api', (req, res) => require('openvibe-contracts').http.sendProblem(res, 404, 'route.not_found', { detail: 'No such API route', ctx: req.ov }));
    r.use((req, res) => notFound(req, res));

    // eslint-disable-next-line no-unused-vars
    r.use((err, req, res, _next) => {
        log.error('[OpenVibe.Video]', err && err.message ? err.message.slice(0, 300) : err);
        if (res.headersSent) return undefined;
        if (err && err.liveUnavailable && err.retryAfter) return busyPage(req, res, err.retryAfter);
        if (err && err.liveUnavailable) {
            return page(req, res, {
                title: 'OpenVibe.Live did not answer',
                cache: cache.htmlHeaders({ private: true }),
                body: html`<h1>OpenVibe.Live did not answer</h1><p class="muted">Try again in a minute. The recordings and clips are still on OpenVibe.Live.</p>`,
            }, 502);
        }
        return page(req, res, {
            title: 'Something went wrong',
            cache: cache.htmlHeaders({ private: true }),
            body: html`<h1>Something went wrong on our side</h1><p class="muted">Try again in a moment.</p>`,
        }, 500);
    });

    return r;
}

module.exports = { createVideoRoutes, partyPlayable, chapters, chapterTitle, mergeChapters, streamEventTitle, rundownChaptersOf, eventChaptersOf, clipChaptersOf, clipWindowOf, parseChaptersText, fmtChapterTime, chatMessageRows, renderChaptersVtt };
