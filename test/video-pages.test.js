'use strict';
/**
 * OpenVibe.Video step A: public watch pages served on Host: openvibe.video, reading OpenVibe.Live's
 * public JSON API through a stub. Covers the home grids, both watch pages (player, tracks, chapters,
 * transcript), the channel page, the two VTT files (exact bytes, escaping included), the sitemap
 * leaving the unlisted VOD out, the video host 404ing the drive's routes, Live being down → 502, and
 * openvibe.download's home being unchanged.
 */
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');
let liveFeedSlowMs = 0;   // the fake Live's content feed answers this late while set (the sitemap's stale answer)
let feedExtra = false;    // add non-public items to the list answers for the feed exclusion check
let agentFeed = false;    // add the agent recording (104) to the list answers for the sitemap agent-offset check (02:05)

const S1 = 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RM';
const S2 = 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RN';

function graphOf(html) {
    const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.strictEqual(scripts.length, 1, 'one JSON-LD script');
    const graph = JSON.parse(scripts[0][1]);
    assert.strictEqual(graph['@context'], 'https://schema.org');
    return graph['@graph'];
}

function graphOfAny(html) {
    const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    return scripts.length ? graphOf(html) : [];
}

function startLive() {
    const vodFeedItem = {
        key: 'vod:101', kind: 'vod', id: 101, title: 'A public recording',
        created_at: '2026-10-12T10:00:00.000Z', views: 100, duration_seconds: 45,
        thumbnail_url: 'https://openvibe.media/t/101.jpg', excerpt: 'A public stream', ai: false,
        channel: { username: 'streamer', display_name: 'Streamer', avatar_url: null, profile_color: null, subject_id: S1 },
    };
    const clipFeedItem = {
        key: 'clip:201', kind: 'clip', id: 201, title: 'A clip',
        created_at: '2026-10-12T11:00:00.000Z', views: 20, duration_seconds: 10,
        thumbnail_url: null, excerpt: 'A clip overview', ai: false,
        channel: { username: 'clipper', display_name: 'Clipper', avatar_url: null, profile_color: null, subject_id: S2 },
    };
    // object_id arrives via Live #1482's authorized detail projection.
    const publicVod = { object_id: 'med_01M35V0D101ABJECT000000001',
        id: 101, title: 'A public recording', description: 'A public stream', duration_seconds: 45,
        created_at: '2026-10-12T10:00:00.000Z', thumbnail_url: 'https://openvibe.media/t/101.jpg',
        playback_url: 'https://openvibe.media/v/101', hls_url: 'https://openvibe.media/o/med_101/master.m3u8', visibility: 'public',
        username: 'streamer', display_name: 'Streamer', avatar_url: null, profile_color: null, creator_subject_id: S1,
        ai_overview: 'A public overview.',
        ai_transcript_json: [
            { start: 0, end: 2, text: 'Hi & bye <tag> --> here' },
            { start: 2, end: 4, text: 'Second\nline --> done' },
        ],
        transcript_status: 'done', stream_category: 'Just Chatting', stream_id: 1001, stream_started_at: '2026-10-12 09:30:00', stream_ended_at: '2026-10-12 09:30:45',
        stream_peak_viewers: 12, comment_count: 3, view_count: 100, is_recording: false,
    };
    // An MP4 recording still being written (RTMP): its player plays Media's DVR playlist over the growing file.
    const recordingVod = {
        id: 107, title: 'Still live', description: '', duration_seconds: 600, created_at: '2026-10-24T16:00:00.000Z',
        thumbnail_url: null, playback_url: 'https://openvibe.media/v/107', hls_url: null, visibility: 'public',
        file_path: '/data/vods/vod-live-107.mp4', username: 'streamer', display_name: 'Streamer', view_count: 1,
        is_recording: true, ai_overview: '', ai_transcript_json: null,
    };
    const unlistedVod = {
        id: 102, title: 'An unlisted recording', description: '', duration_seconds: 20,
        created_at: '2026-10-11T10:00:00.000Z', thumbnail_url: null,
        playback_url: 'https://openvibe.media/v/102', hls_url: 'https://evil.example/o/med_102/master.m3u8', visibility: 'unlisted',
        username: 'streamer', display_name: 'Streamer', view_count: 5, is_recording: false,
        ai_overview: '', ai_transcript_json: null,
    };
    const privateClip = {
        id: 203, vod_id: 101, title: 'A private clip', start_time: 5, end_time: 15, duration_seconds: 10,
        created_at: '2026-10-26T11:00:00.000Z', view_count: 0,
        playback_url: 'https://openvibe.media/c/203', thumbnail_url: null, visibility: 'private',
        auto_generated: false, username: 'streamer', display_name: 'Streamer',
        source_streamer_username: 'streamer', source_streamer_display_name: 'Streamer',
        ai_overview: '', comment_count: 0,
    };
    // object_id arrives via Live #1482's authorized detail projection.
    const publicClip = { object_id: 'med_01M36C11P201ABJECT00000001',
        id: 201, vod_id: 101, title: 'A clip', start_time: 5, end_time: 15, duration_seconds: 10,
        created_at: '2026-10-26T11:00:00.000Z', view_count: 49,
        playback_url: 'https://openvibe.media/c/201', thumbnail_url: null, preview_url: 'https://openvibe.media/c/201.mp4', visibility: 'public',
        auto_generated: false, username: 'clipper', display_name: 'Clipper',
        ai_transcript_json: [{ start: 5, end: 7, text: 'Clip words here' }],
        source_streamer_username: 'streamer', source_streamer_display_name: 'Streamer',
        creator_subject_id: S2, channel_subject_id: S1,
        ai_overview: 'A clip overview', comment_count: 2,
    };
    const windowClip = { ...publicClip, id: 204, title: 'A clip with no duration', duration_seconds: undefined };
    const disagreeClip = { ...publicClip, id: 205, title: 'A clip whose fields disagree', end_time: 999, duration_seconds: 10 };
    const vodListItem = {
        id: 101, title: 'A public recording', description: 'A public stream', duration_seconds: 45,
        created_at: '2026-10-12T10:00:00.000Z', thumbnail_url: 'https://openvibe.media/t/101.jpg',
        playback_url: 'https://openvibe.media/v/101', hls_url: 'https://openvibe.media/o/med_101/master.m3u8', visibility: 'public',
        username: 'streamer', display_name: 'Streamer', view_count: 100, creator_subject_id: S1,
    };
    const clipListItem = {
        id: 201, title: 'A clip', duration_seconds: 10, created_at: '2026-10-12T11:00:00.000Z',
        thumbnail_url: null, playback_url: 'https://openvibe.media/c/201', visibility: 'public',
        username: 'clipper', display_name: 'Clipper', creator_subject_id: S2,
        source_streamer_username: 'streamer', source_streamer_display_name: 'Streamer', channel_subject_id: S1, view_count: 20,
    };

    const comments101 = [
        { id: 1, message: 'Nice <b>stream</b>!', display_name: 'Commenter', username: 'commenter', created_at: '2026-10-12T10:00:00.000Z', reply_count: 3, is_deleted: 0, deleted: false,
            attachments: [{ id: 'med_01JAB2C3D4E5F6G7H8J9K0MNPQ', name: 'look.png', media_type: 'image/png' }],
            replies: [{ id: 4, message: 'First reply', display_name: 'Alice', username: 'alice', created_at: '2026-10-12T10:01:00.000Z', reply_to_id: 1, reply_to: { display_name: 'Commenter' } },
                { id: 5, message: 'Second reply', display_name: 'Bob', username: 'bob', created_at: '2026-10-12T10:02:00.000Z', reply_to_id: 4, reply_to: { display_name: 'Alice' } }] },
        { id: 2, message: 'Agreed', display_name: null, username: 'other_user', created_at: '2026-10-12T10:05:00.000Z', reply_count: 0, is_deleted: 0, deleted: false },
        { id: 3, message: '', display_name: null, username: null, created_at: '2026-10-12T10:10:00.000Z', reply_count: 0, is_deleted: 1, deleted: true },
    ];
    const chatMessages101 = [
        { id: 'm1', timestamp: '2026-10-12 09:29:59', username: 'early', display_name: 'Early', message: 'EARLY_MSG_XYZ', message_type: 'chat', user_id: 900001, anon_id: 'anon-PRIVATE-1', metadata: { note: 'meta-PRIVATE-1' }, profile_color: '#PRIVATE-COLOR', role: 'PRIVATE-ROLE' },
        { id: 'm2', timestamp: '2026-10-12 09:30:05', username: 'viewer', display_name: 'Viewer', message: 'Hello <b>world</b>', message_type: 'chat', user_id: 900002, anon_id: 'anon-PRIVATE-2', metadata: { note: 'meta-PRIVATE-2' }, profile_color: '#PRIVATE-COLOR', role: 'PRIVATE-ROLE' },
        { id: 'm3', timestamp: '2026-10-12 09:30:10', username: 'deleted_user', display_name: 'Deleted', message: 'DELETED_MSG_XYZ', message_type: 'chat', is_deleted: true, user_id: 900003, anon_id: 'anon-PRIVATE-3', metadata: { note: 'meta-PRIVATE-3' }, profile_color: '#PRIVATE-COLOR', role: 'PRIVATE-ROLE' },
        { id: 'm4', timestamp: '2026-10-12 09:30:15', username: 'filtered_user', display_name: 'Filtered', message: 'FILTERED_MSG_XYZ', message_type: 'chat', is_filtered: true, user_id: 900004, anon_id: 'anon-PRIVATE-4', metadata: { note: 'meta-PRIVATE-4' }, profile_color: '#PRIVATE-COLOR', role: 'PRIVATE-ROLE' },
        { id: 'm5', timestamp: '2026-10-12 09:30:20', username: 'system', display_name: 'System', message: 'SYSTEM_MSG_XYZ', message_type: 'system', user_id: 900005, anon_id: 'anon-PRIVATE-5', metadata: { note: 'meta-PRIVATE-5' }, profile_color: '#PRIVATE-COLOR', role: 'PRIVATE-ROLE' },
        { id: 'm6', timestamp: '2026-10-12 09:30:25', username: 'viewer2', display_name: 'Viewer Two', message: 'Second message', message_type: 'chat', user_id: 900006, anon_id: 'anon-PRIVATE-6', metadata: { note: 'meta-PRIVATE-6' }, profile_color: '#PRIVATE-COLOR', role: 'PRIVATE-ROLE' },
        { id: 'm7', timestamp: '2026-10-12 09:32:00', username: 'late', display_name: 'Late', message: 'LATE_MSG_XYZ', message_type: 'chat', user_id: 900007, anon_id: 'anon-PRIVATE-7', metadata: { note: 'meta-PRIVATE-7' }, profile_color: '#PRIVATE-COLOR', role: 'PRIVATE-ROLE' },
    ];
    const manyChatMessages = Array.from({ length: 1005 }, function (_, i) {
        return { id: 'many_' + i, timestamp: '2026-10-12 09:30:01', username: 'viewer', display_name: 'Viewer', message: 'Many message ' + i, message_type: 'chat' };
    });
    const secondVod = {
        id: 104, title: 'A long recording', description: '', duration_seconds: 300,
        created_at: '2026-10-12T09:30:00.000Z', thumbnail_url: null,
        playback_url: 'https://openvibe.media/v/104', visibility: 'public',
        username: 'streamer', display_name: 'Streamer', view_count: 50, is_recording: false,
        ai_overview: '', ai_transcript_json: null,
        stream_id: 1002, stream_started_at: '2026-10-12 09:30:00', stream_ended_at: '2026-10-12 09:35:00',
    };
    // Twenty seconds with nothing written about it: a test stream, left out of search.
    const thinVod = { ...secondVod, id: 106, title: "Streamer's Channel", duration_seconds: 20, stream_category: null };
    // Live's answer since T4 step 5: playback_url is the playlist, file_url the file.
    const hlsFirstVod = { ...secondVod, id: 105, title: 'Playlist first', playback_url: 'https://openvibe.media/o/med_105/master.m3u8',
        hls_url: 'https://openvibe.media/o/med_105/master.m3u8', file_url: 'https://openvibe.media/v/105' };
    const state = {
        langVods: {},
        down: false, chatDown: false, commentPosts: [], detailSlowMs: 0, clip201Thumb: null, clipFeedThumb: null, clip201VodId: 0,
        agent104FirstAt: 2, vod101Private: false, vod101Unlisted: false, vod101Visibility: null, vod101UpdatedAt: null, vod101Revision: null,
        vod101PrivateAfterFresh: -1, vod101UnlistedAfterFresh: -1, vod101FreshReads: 0,
        clip201Unlisted: false, clip210Unlisted: false, clip210VodId: 0, clip210VodIdAfterFresh: -1, clip210FreshReads: 0, clip210FreshVodId: 0,
        clip201Visibility: null, clip201Window: null, clip201Gone: false, clip201Title: null, clip201Detached: false, clip201AltVersion: false,
        clip201AltHls: false, clip201AltTranscript: false, clip201Start: null, clip201StartAfterFresh: -1, clip201FreshReads: 0, clip201StartFresh: 0, clip201Revision: null, freshUnsupported: false, warmCache: false, warm: new Map(),
    };
    // Clip 201's detail as Live presents it now. Its source_revision is the CLIP stamp
    // (Live #1544): bound to the clip id, its source, its exact window and the source's
    // own stamp, so it differs from the VOD's stamp and moves with any of them, as Live's
    // does. setClip201Revision overrides it ('' = Live answered unstamped).
    // trimmed: the fresh read that setClip201StartAfterFresh moves the start on.
    const clip201Now = (trimmed = false) => {
        const clip = {
            ...publicClip,
            ...(state.clip201Visibility ? { visibility: state.clip201Visibility } : {}),
            ...(state.clip201Unlisted ? { visibility: 'unlisted' } : {}),
            ...(state.clip201Window ? { start_time: state.clip201Window[0], end_time: state.clip201Window[1] } : trimmed ? { start_time: state.clip201StartFresh } : state.clip201Start ? { start_time: state.clip201Start } : {}),
            ...(state.clip201Title ? { title: state.clip201Title } : {}),
            ...(state.clip201VodId ? { vod_id: state.clip201VodId } : {}),
            ...(state.clip201Thumb ? { thumbnail_url: state.clip201Thumb } : {}),
            ...(state.clip201Auto ? { auto_generated: true } : {}),
            ...(state.clip201WatchId ? { watch_id: state.clip201WatchId } : {}),
            ...(state.clip201Detached ? { vod_id: null } : {}),
            ...(state.clip201AltVersion ? { playback_url: 'https://openvibe.media/c/201-alt', file_url: 'https://openvibe.media/c/201-alt.mp4', hls_url: 'https://openvibe.media/o/med_201alt/master.m3u8' } : {}),
            ...(state.clip201AltHls ? { hls_url: 'https://openvibe.media/o/med_201new/master.m3u8' } : {}),
            ...(state.clip201ObjectId ? { object_id: state.clip201ObjectId } : {}),
            ...(state.clip201AltTranscript ? { ai_transcript_json: [{ start: 4, end: 8, text: 'CURRENT-TEXT' }] } : {}),
            ...(state.clip201Subjects || {}),
            ...(state.clip201Extra || {}),
        };
        if (state.clip201Revision === '') return clip;
        clip.source_revision = state.clip201Revision != null ? state.clip201Revision
            : crypto.createHash('sha256').update(JSON.stringify(['clip', clip.id, clip.vod_id, clip.start_time, clip.end_time,
                state.vod101Revision != null ? state.vod101Revision : 'a'.repeat(64)])).digest('hex');
        return clip;
    };
    const feedClip = () => (state.clipFeedThumb ? { ...clipListItem, thumbnail_url: state.clipFeedThumb } : clipListItem);
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://x');
        let captureKey = null;
        let authorityReq = false;   // ?fresh=1 against a Live that honours it (00:46)
        const json = (status, body) => {
            const text = JSON.stringify(body);
            res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...(authorityReq ? { 'Cache-Control': 'no-store', 'x-ov-fresh-read': '1' } : {}) });
            res.end(text);
            if (captureKey && status >= 200 && status < 300) state.warm.set(captureKey, { status, text });
        };
        if (state.down) return json(503, { error: 'Live is down' });

        const p = url.pathname;
        authorityReq = req.method === 'GET' && String(url.searchParams.get('fresh') || '') === '1' && !state.freshUnsupported;
        // Live's shared-read cache (23:30, 00:23): detail answers are kept ten seconds and
        // shared by path; only an authority read (?fresh=1) bypasses it -- a separate plain
        // lookup can warm it just before any other revalidation. Authority reads do not
        // populate the shared cache either.
        if (state.warmCache && req.method === 'GET' && /^\/api\/(vods|clips)\/\d+$/.test(p)) {
            const authority = authorityReq;
            captureKey = authority ? null : p;
            if (state.warm.has(p) && !authority) {
                const hit = state.warm.get(p);
                res.writeHead(hit.status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(hit.text) });
                res.end(hit.text);
                return;
            }
        }
        if (state.detailSlowMs && /^\/api\/(vods|clips)\/\d+/.test(p)) await new Promise((r) => setTimeout(r, state.detailSlowMs));
        // Who is live (Live's /api/streams): one stream to show, one marked adult (left out), one with a foreign thumbnail.
        if (p === '/api/streams') {
            return json(200, { streams: [
                { id: 1, username: 'onair', display_name: 'On Air', title: 'Building a robot live', category: 'robot', is_nsfw: 0, viewer_count: 3, total_viewer_count: 7, started_at: '2026-10-22 13:00:00', thumbnail_url: '/api/thumbnails/stream-1-123.jpg' },
                { id: 2, username: 'adult', display_name: 'Adult', title: 'ADULT_STREAM_XYZ', category: 'irl', is_nsfw: 1, viewer_count: 50, thumbnail_url: null },
                { id: 3, username: 'elsewhere', display_name: 'Elsewhere', title: 'Foreign thumbnail', category: 'gaming', is_nsfw: 0, viewer_count: 1, thumbnail_url: 'https://evil.example/x.jpg' },
            ] });
        }
        // OpenVibe.Search (the same stub answers for it): the facets, and one category's recordings.
        if (p === '/api/v1/search') {
            // Words (/search): "robot" finds a recording (with a next page and the category facet) and a clip; "<script>" nothing.
            if (url.searchParams.get('q')) {
                if (url.searchParams.get('q') !== 'robot') return json(200, { results: [], next_cursor: null, ...(url.searchParams.get('facets') ? { facets: { category: [] } } : {}) });
                const type = url.searchParams.get('type');
                if (type === 'vod') {
                    return json(200, { results: [{ owner: 'live', type: 'vod', id: '101', title: 'A public recording', facets: { channel: 'streamer', category: 'gaming', duration_seconds: 45 } }],
                        next_cursor: url.searchParams.get('cursor') ? null : 'page2', facets: { category: [{ value: 'gaming', count: 1 }, { value: 'nope', count: 2 }] } });
                }
                if (type === 'clip') return json(200, { results: [{ owner: 'live', type: 'clip', id: '201', title: 'A clip', facets: { channel: 'clipper' } }, { owner: 'live', type: 'clip', id: 'javascript:x', title: 'bad' }], next_cursor: null });
                return json(200, { results: [{ owner: 'media-hub', type: 'video', id: 'vup_01HZZZZZZZZZZZZZZZZZZZZZZZ', title: 'Gone upload' }], next_cursor: null });
            }
            if (url.searchParams.get('facet.category') === 'gaming') {
                return json(200, { results: [{ owner: 'live', type: 'vod', id: '101', title: 'A public recording', facets: { channel: 'streamer', category: 'gaming', duration_seconds: 45 }, published_at: '2026-10-12T10:00:00.000Z' }], next_cursor: null });
            }
            // Music, when a test asks: a recording the Live catalog does not list, so its card comes from Live's /api/vods/104.
            if (url.searchParams.get('facet.category') === 'music' && state.musicFallback) {
                return json(200, { results: [{ owner: 'live', type: 'vod', id: '104', title: 'A long recording', facets: { channel: 'streamer', category: 'music', duration_seconds: 300 }, published_at: '2026-10-12T09:30:00.000Z' }], next_cursor: null });
            }
            if (url.searchParams.get('facet.category')) return json(200, { results: [], next_cursor: null });
            return json(200, { results: [], next_cursor: null, facets: {
                category: [{ value: 'gaming', count: 5 }, { value: 'not-a-category', count: 3 }, { value: 'music', count: 1 }],
                channel: [{ value: 'streamer', count: 3 }, { value: 'bad name!', count: 9 }, { value: 'once', count: 1 }],
            } });
        }
        if (p === '/api/content/feed') {
            const type = url.searchParams.get('type');
            if (liveFeedSlowMs) return setTimeout(() => json(200, { items: type === 'vods' ? [vodFeedItem] : [], next: null }), liveFeedSlowMs);
            // Live's Top order: the most watched of the month, with their view counts.
            if (url.searchParams.get('sort') === 'top') {
                if (type === 'vods') return json(200, { items: [{ ...vodFeedItem, views: 100 }], next: null });
                if (type === 'clips') return json(200, { items: [{ ...clipFeedItem, views: 250 }], next: null });
            }
            if (type === 'vods') return json(200, { items: agentFeed ? [vodFeedItem, { ...vodFeedItem, key: 'vod:104', id: 104, title: 'A long recording', duration_seconds: 300, watch_id: null }] : [vodFeedItem, { ...vodFeedItem, key: 'vod:109', id: 109, title: 'A two-second blip', duration_seconds: 2 }, { ...vodFeedItem, key: 'vod:110', id: 110, title: "Streamer's Channel", duration_seconds: 10, excerpt: null }], next: null });
            if (type === 'clips') return json(200, { items: state.withRevokedClip ? [clipFeedItem, { ...clipFeedItem, key: 'clip:206', id: 206, title: 'A clip from an unlisted recording' }] : [clipFeedItem], next: null });
            return json(200, { items: [], next: null });
        }
        if (p === '/api/vods') {
            const username = url.searchParams.get('username');
            if (!username) return json(200, { vods: agentFeed ? [vodListItem, { ...secondVod, watch_id: null }] : feedExtra ? [vodListItem, { ...vodListItem, id: 102, title: 'An unlisted recording', visibility: 'unlisted', watch_id: null, created_at: '2026-10-13T00:00:00.000Z' }, { ...vodListItem, id: 103, title: 'A private recording', visibility: 'private', watch_id: null, created_at: '2026-10-13T01:00:00.000Z' }] : [vodListItem], total: 812, hasMore: true });
            if (username === 'streamer') return json(200, { vods: [vodListItem], total: 1, hasMore: false });
            // The channel ItemList checks: a channel of clips only, and one with a recording and a clip.
            if (username === 'cliponly') return json(200, { vods: [], total: 0, hasMore: false });
            if (username === 'mixedchannel') return json(200, { vods: [{ ...vodListItem, id: 11, title: 'Recording eleven', username: 'mixedchannel' }], total: 1, hasMore: false });
            // A channel with 14 recordings (the third private), for "More from"'s next pages.
            if (username === 'longchannel') {
                const all = Array.from({ length: 14 }, (_, i) => ({ ...vodListItem, id: 900 + i, watch_id: null, title: `Long ${i}`, username: 'longchannel', visibility: i === 2 ? 'private' : 'public' }));
                const off = Number(url.searchParams.get('offset') || 0), lim = Number(url.searchParams.get('limit') || 10);
                return json(200, { vods: all.slice(off, off + lim), total: 14, hasMore: off + lim < 14 });
            }
            return json(200, { vods: [], total: 0, hasMore: false });
        }
        if (p === '/api/clips') {
            const username = url.searchParams.get('username');
            if (!username) return json(200, { clips: feedExtra ? [feedClip(), { ...clipListItem, id: 202, title: 'A private clip', visibility: 'private', watch_id: null, created_at: '2026-10-13T02:00:00.000Z' }] : [feedClip()], total: 399, hasMore: true });
            if (username === 'streamer') return json(200, { clips: [feedClip()], total: 1, hasMore: false });
            if (username === 'cliponly') return json(200, { clips: [{ ...clipListItem, id: 12, title: 'Clip twelve', username: 'cliponly' }, { ...clipListItem, id: 13, title: 'A private clip', visibility: 'private', username: 'cliponly' }], total: 2, hasMore: false });
            if (username === 'mixedchannel') return json(200, { clips: [{ ...clipListItem, id: 12, title: 'Clip twelve', username: 'mixedchannel' }], total: 1, hasMore: false });
            return json(200, { clips: [], total: 0, hasMore: false });
        }
        // What was heard (Live's sound cues, C15): a laugh, and two cues that must never reach the captions.
        const sounds = /^\/api\/vods\/(\d+)\/sounds$/.exec(p);
        if (sounds) {
            if (sounds[1] === '101') return json(200, { cues: [{ start: 1, end: 2.5, text: '[laughter]' }, { start: 3, end: 4, text: '<b>not a tag</b>' }, { start: 5, end: 4, text: '[backwards]' }] });
            return json(200, { cues: [] });
        }
        const memories = /^\/api\/vods\/(\d+)\/memories$/.exec(p);
        if (memories) {
            if (memories[1] === '103') return json(404, { error: 'not found' });
            if (memories[1] === '102') return json(200, { memories: [{ offset_seconds: 10, description: 'Intro & setup' }] });
            if (memories[1] === '101') {
                if (authorityReq && state.beforeVod101Memories) await state.beforeVod101Memories();
                if (state.vod101Private) {
                    let who = null;
                    try { who = JSON.parse(Buffer.from(String(req.headers.authorization || '').split(' ')[1].split('.')[1] || '', 'base64url').toString('utf8')).username || null; } catch { who = null; }
                    if (who !== 'streamer') return json(404, { error: 'not found' });
                }
                if (state.vod101NoMemories) return json(200, { memories: [] });
                return json(200, { memories: [{ offset_seconds: state.vod101ChapterAt ? state.vod101ChapterAt : 10, description: 'Intro & setup' }, { offset_seconds: 30, description: 'The <main> part' }] });
            }
            return json(200, { memories: [] });
        }
        const agentSteps = /^\/api\/vods\/(\d+)\/agent-steps$/.exec(p);
        if (agentSteps) {
            if (agentSteps[1] === '104') return json(200, { task: 'Fix checkout', stream_id: 'fixture-agent-stream', steps: [
                { offset_seconds: state.agent104FirstAt, title: 'Run checkout tests', status: 'started' },
                { offset_seconds: 8, title: 'A test failed', status: 'failed' },
                { offset_seconds: 15, title: 'Try again', status: 'started' },
            ] });
            if (agentSteps[1] === '1201') return json(404, { error: 'VOD not found' });
            if (agentSteps[1] === '1202') return json(200, null); // defensive missing answer, not Live's normal empty shape
            if (agentSteps[1] === '1203') await new Promise((r) => setTimeout(r, 80));
            return json(200, { task: null, stream_id: null, steps: [] });   // Live server/media-proxy/vods.js:725
        }
        // Live's stream history: stream 1001 (VOD 101) was streamed upright from a phone, then turned sideways later.
        const history = /^\/api\/streams\/(\d+)\/history$/.exec(p);
        if (history) {
            if (history[1] === '1001') return json(200, { stream_id: 1001, parts: [{ part: 1, vod_id: 101, at: 3.2, end: 48 }], shapes: [{ at: 2.9, width: 720, height: 1280 }, { at: 40, width: 1280, height: 720 }] });
            return json(404, { error: 'not found' });
        }
        const vodDetail = /^\/api\/vods\/(\d+)$/.exec(p);
        if (vodDetail) {
            if (['1201', '1202', '1203'].includes(vodDetail[1])) {
                return json(200, { vod: { ...secondVod, id: Number(vodDetail[1]), pips: [] }, clips: [] });
            }
            if (vodDetail[1] === '103') return json(404, { error: 'not found' });
            if (vodDetail[1] === '6027') return json(200, { vod: { id: 6027, title: 'Skipped middle part', description: '', duration_seconds: 300, created_at: '2026-10-26T20:54:07.000Z', thumbnail_url: null, playback_url: 'https://openvibe.media/v/6027', file_url: 'https://openvibe.media/v/6027', visibility: 'public', username: 'Maticus', display_name: 'Maticus', stream_started_at: '2026-10-26 20:53:39', recording: { id: 'med_REC7', vod_id: 6027, joined: true, duration_seconds: 300, start_sec: 0, parts: [{ vod_id: 6027, start_sec: 0, duration_sec: 100, stream_offset_sec: 10 }, { vod_id: 6028, start_sec: 100, duration_sec: 100, stream_offset_sec: '' }, { vod_id: 6029, start_sec: 200, duration_sec: 100, stream_offset_sec: 210 }] } }, clips: [] });
            if (vodDetail[1] === '6025') return json(200, { vod: { id: 6025, title: 'BIRD DRAMA', description: '', duration_seconds: 1899, created_at: '2026-10-26T20:54:07.000Z', thumbnail_url: null, playback_url: 'https://openvibe.media/v/6025', file_url: 'https://openvibe.media/v/6025', visibility: state.vod6025Private ? 'private' : 'public', username: 'Maticus', display_name: 'Maticus', stream_started_at: '2026-10-26 20:53:39', recording: { id: 'med_REC', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 0, parts: [{ vod_id: 6025, start_sec: 0, duration_sec: 678, stream_offset_sec: 28 }, { vod_id: 6026, start_sec: 678, duration_sec: 1221, stream_offset_sec: 709 }] } }, clips: [] });
            if (vodDetail[1] === '101') {
                if (state.vod101Unlisted) return json(200, { vod: { ...publicVod, visibility: 'unlisted' }, clips: [clipListItem] });
                const freshCounted = authorityReq && (state.vod101PrivateAfterFresh >= 0 || state.vod101UnlistedAfterFresh >= 0) ? ++state.vod101FreshReads : 0;
                const freshTurnedPrivate = state.vod101PrivateAfterFresh >= 0 && freshCounted > state.vod101PrivateAfterFresh;
                const freshTurnedUnlisted = state.vod101UnlistedAfterFresh >= 0 && freshCounted > state.vod101UnlistedAfterFresh;
                if (freshTurnedUnlisted && !state.vod101Private && !state.vod101Unlisted) return json(200, { vod: { ...publicVod, visibility: 'unlisted' }, clips: [clipListItem] });
                if (state.vod101Private || freshTurnedPrivate) {
                    let who = null;
                    try { who = JSON.parse(Buffer.from(String(req.headers.authorization || '').split(' ')[1].split('.')[1] || '', 'base64url').toString('utf8')).username || null; } catch { who = null; }
                    if (who !== 'streamer') return json(404, { error: 'not found' });
                }
                const vod = { ...publicVod,
                    ...(state.vod101Visibility ? { visibility: state.vod101Visibility } : {}),
                    ...(state.vod101Thumb !== undefined ? { thumbnail_url: state.vod101Thumb } : {}),
                    updated_at: state.vod101UpdatedAt || '2026-10-12T10:00:00.000Z',
                    source_revision: state.vod101Revision != null ? state.vod101Revision : 'a'.repeat(64),
                };
                return json(200, { vod, clips: [clipListItem] });
            }
            if (vodDetail[1] === '102') return json(200, { vod: unlistedVod, clips: [] });
            if (state.langVods[vodDetail[1]]) return json(200, { vod: { ...publicVod, object_id: undefined, id: Number(vodDetail[1]), ...state.langVods[vodDetail[1]] }, clips: [] });
            // Watch together's two refusals (plan 204): a private recording its owner opens, and a labelled public one.
            if (vodDetail[1] === '131') {
                let who = {};
                try { who = JSON.parse(Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, '').split('.')[1] || '', 'base64url').toString('utf8')) || {}; } catch { who = {}; }
                return who.username === 'streamer' ? json(200, { vod: { ...publicVod, id: 131, title: 'A private recording', visibility: 'private', creator_subject_id: who.subject_id, ai_transcript_json: null }, clips: [] }) : json(404, { error: 'not found' });
            }
            if (vodDetail[1] === '132') return json(200, { vod: { ...publicVod, id: 132, title: 'A labelled recording', content_labels: ['graphic'], ai_transcript_json: null }, clips: [] });
            if (vodDetail[1] === '104') return json(200, { vod: secondVod, clips: [] });
            if (vodDetail[1] === '106') return json(200, { vod: thinVod, clips: [] });
            if (vodDetail[1] === '105') return json(200, { vod: hlsFirstVod, clips: [] });
            if (vodDetail[1] === '107') return json(200, { vod: recordingVod, clips: [] });
            if (vodDetail[1] === '108') return json(200, { vod: { ...recordingVod, id: 108, file_path: '/data/vods/vod-live-108.webm', playback_url: 'https://openvibe.media/v/108' }, clips: [] });
            return json(404, { error: 'not found' });
        }
        const clipDetail = /^\/api\/clips\/(\d+)$/.exec(p);
        if (clipDetail) {
            if (clipDetail[1] === '201') {
                if (state.clip201Gone) return json(404, { error: 'not found' });
                const freshCounted = authorityReq && state.clip201StartAfterFresh >= 0 ? ++state.clip201FreshReads : 0;
                return json(200, { clip: clip201Now(state.clip201StartAfterFresh >= 0 && freshCounted > state.clip201StartAfterFresh) });
            }
            if (clipDetail[1] === '210') {
                const freshRepointed = authorityReq && state.clip210VodIdAfterFresh >= 0 && ++state.clip210FreshReads > state.clip210VodIdAfterFresh;
                return json(200, { clip: { ...publicClip, id: 210, vod_id: 6025, title: 'Across the join', start_time: 600, end_time: 750, duration_seconds: 150, ...(state.clip210Unlisted ? { visibility: 'unlisted' } : {}), ...(state.clip210VodId ? { vod_id: state.clip210VodId } : {}), ...(freshRepointed ? { vod_id: state.clip210FreshVodId } : {}) } });
            }
            if (clipDetail[1] === '212') return json(200, { clip: { ...publicClip, id: 212, vod_id: 6027, title: 'Across a skipped part', start_time: 50, end_time: 250, duration_seconds: 200 } });
            if (clipDetail[1] === '211') return json(200, { clip: { ...publicClip, id: 211, vod_id: 6025, title: 'Disagreeing window', start_time: 600, end_time: 5000, duration_seconds: 50 } });
            if (clipDetail[1] === '215') return json(200, { clip: { ...publicClip, id: 215, title: 'Fractional clip', start_time: 5.5, end_time: 15.25, duration_seconds: 9.75 } });
            if (clipDetail[1] === '216') return json(200, { clip: { ...publicClip, id: 216, title: 'Windowless clip', start_time: undefined, end_time: undefined, duration_seconds: undefined } });
            if (clipDetail[1] === '214') return json(200, { clip: { ...publicClip, id: 214, title: 'An unlisted clip', visibility: 'unlisted' } });
            if (clipDetail[1] === '206') return json(200, { clip: { ...publicClip, id: 206, vod_id: 102, title: 'A clip from an unlisted recording' } });
            if (clipDetail[1] === '207') return json(200, { clip: { ...publicClip, id: 207, start_time: 3600, end_time: 3610, duration_seconds: 10, title: 'A late clip' } });
            if (clipDetail[1] === '208') return json(200, { clip: { ...publicClip, id: 208, start_time: 5, end_time: 13, duration_seconds: 100, title: 'A clip whose duration lies' } });
            if (clipDetail[1] === '209') return json(200, { clip: { ...publicClip, id: 209, start_time: null, duration_seconds: 10, title: 'A clip with no start' } });
            if (clipDetail[1] === '204') return json(200, { clip: windowClip });
            if (clipDetail[1] === '205') return json(200, { clip: disagreeClip });
            if (clipDetail[1] === '203') {
                let who = null;
                try { who = JSON.parse(Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, '').split('.')[1] || '', 'base64url').toString('utf8')).username || null; } catch { who = null; }
                return who === 'streamer' ? json(200, { clip: privateClip }) : json(404, { error: 'not found' });
            }
            return json(404, { error: 'not found' });
        }
        const comments = /^\/api\/comments\/(vod|clip)\/(\d+)$/.exec(p);
        if (comments) {
            if (req.method === 'GET' && comments[1] === 'clip' && state.onClipComments) state.onClipComments(comments[2]);
            if (req.method === 'POST') {
                const chunks = [];
                req.on('data', (chunk) => chunks.push(chunk));
                req.on('end', () => {
                    state.commentPosts.push({ body: JSON.parse(Buffer.concat(chunks).toString('utf8')), authorization: req.headers.authorization });
                    json(201, { comment: { id: 99, message: 'a reply' } });
                });
                return;
            }
            if (comments[1] === 'vod' && comments[2] === '101') {
                return json(200, { comments: comments101, total: comments101.length, thread: { id: 'thr_vod_101', url: 'https://openvibe.community/t/vod-101' } });
            }
            return json(200, { comments: [], total: 0, thread: { id: `thr_${comments[1]}_${comments[2]}`, url: `https://openvibe.community/t/${comments[1]}-${comments[2]}` } });
        }
        const chatReplay = /^\/api\/chat\/(\d+)\/replay$/.exec(p);
        if (chatReplay) {
            if (state.chatDown) return json(503, { error: 'Chat is down' });
            if (chatReplay[1] === '1001') return json(200, { messages: chatMessages101 });
            if (chatReplay[1] === '1002') return json(200, { messages: manyChatMessages });
            return json(200, { messages: [] });
        }
        return json(404, { error: 'not found' });
    });

    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve({
            url: `http://127.0.0.1:${server.address().port}`,
            setDown: (v) => { state.down = v; },
            setVod101Private: (v) => { state.vod101Private = v; },
            setVod101UpdatedAt: (v) => { state.vod101UpdatedAt = v; },
            setVod101Revision: (v) => { state.vod101Revision = v; },
            setVod101PrivateAfterFresh: (n) => { state.vod101PrivateAfterFresh = n; state.vod101FreshReads = 0; },
            setVod101UnlistedAfterFresh: (n) => { state.vod101UnlistedAfterFresh = n; state.vod101FreshReads = 0; },
            setClip210VodIdAfterFresh: (n, vodId) => { state.clip210VodIdAfterFresh = n; state.clip210FreshReads = 0; state.clip210FreshVodId = vodId || 0; },
            setClip201Unlisted: (v) => { state.clip201Unlisted = v; },
            setClip201Revision: (v) => { state.clip201Revision = v; },
            // Main's name for the same override: null returns to Live's computed clip stamp.
            setClip201SourceRevision: (v) => { state.clip201Revision = v; },
            setClip201StartAfterFresh: (n, start) => { state.clip201StartAfterFresh = n; state.clip201FreshReads = 0; state.clip201StartFresh = start; },
            clip201Stamp: () => clip201Now().source_revision || null,
            setVod101Visibility: (v) => { state.vod101Visibility = v; },
            setVod101Thumb: (v) => { state.vod101Thumb = v; },
            // Recordings 141 and up are recording 101 with these fields (its lines' languages, plan card 67), each its own
            // id so no cached read stands in; clip 201 takes its fields on every read (null takes them back).
            setLangVod: (id, fields) => { state.langVods[id] = fields; },
            setClip201Extra: (v) => { state.clip201Extra = v; },
            setOnClipComments: (fn) => { state.onClipComments = fn; },
            setBeforeVod101Memories: (fn) => { state.beforeVod101Memories = fn; },
            setVod101Unlisted: (v) => { state.vod101Unlisted = v; },
            setVod6025Private: (v) => { state.vod6025Private = v; },
            setClip210Unlisted: (v) => { state.clip210Unlisted = v; },
            setClip210VodId: (v) => { state.clip210VodId = v; },
            setClip201Visibility: (v) => { state.clip201Visibility = v; },
            setClip201Gone: (v) => { state.clip201Gone = v; },
            setClip201Title: (v) => { state.clip201Title = v; },
            setClip201Detached: (v) => { state.clip201Detached = v; },
            setClip201AltVersion: (v) => { state.clip201AltVersion = v; },
            setClip201AltHls: (v) => { state.clip201AltHls = v; },
            setClip201AltTranscript: (v) => { state.clip201AltTranscript = v; },
            setClip201ObjectId: (v) => { state.clip201ObjectId = v; },
            setClip201Window: (v) => { state.clip201Window = v; },
            setDetailSlowMs: (v) => { state.detailSlowMs = v; },
            setWarmCache: (v) => { state.warmCache = v; if (!v) state.warm.clear(); },
            setFreshUnsupported: (v) => { state.freshUnsupported = v; },
            setWithRevokedClip: (v) => { state.withRevokedClip = v; },
            setMusicFallback: (v) => { state.musicFallback = v; },
            setClip201Thumb: (v) => { state.clip201Thumb = v; },
            setClip201VodId: (v) => { state.clip201VodId = v; },
            setClip201Subjects: (v) => { state.clip201Subjects = v; },
            setClip201Start: (v) => { state.clip201Start = v; },
            setClip201Auto: (v) => { state.clip201Auto = v; },
            setClip201WatchId: (v) => { state.clip201WatchId = v; },
            setVod101ChapterAt: (v) => { state.vod101ChapterAt = v; },
            setVod101NoMemories: (v) => { state.vod101NoMemories = v; },
            setClipFeedThumb: (v) => { state.clipFeedThumb = v; },
            setChatDown: (v) => { state.chatDown = v; },
            setAgent104FirstAt: (v) => { state.agent104FirstAt = v; },
            commentPosts: state.commentPosts,
            close: () => new Promise((r) => server.close(r)),
        }));
    });
}

function request(base, path, host, { method = 'GET', body = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + path);
        const req = http.request({
            hostname: u.hostname,
            port: u.port,
            path: u.pathname + u.search,
            method,
            headers: { Host: host, ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}), ...headers },
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

function pauseAfter(count = 1) {
    const reached = Promise.withResolvers();
    const resumed = Promise.withResolvers();
    let calls = 0;
    return {
        enter() { if (++calls === count) reached.resolve(); return resumed.promise; },
        async started(note) {
            let timer;
            try {
                await Promise.race([reached.promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(note)), 5000); })]);
            } finally { clearTimeout(timer); }
        },
        release: resumed.resolve,
    };
}

function countOccurrences(haystack, needle) {
    let n = 0;
    let i = 0;
    while ((i = haystack.indexOf(needle, i)) !== -1) { n++; i += needle.length; }
    return n;
}

(async () => {
    const live = await startLive();
    const t = await boot({
        env: {
            MEDIAHUB_VIDEO_URL: 'https://openvibe.video',
            MEDIAHUB_LIVE_URL: live.url,
            MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live',
            MEDIAHUB_CHAT_URL: live.url,
            MEDIAHUB_SEARCH_URL: live.url,
            MEDIAHUB_VIDEO_SEARCH: 'off',
        },
    });
    const getVideo = (p) => request(t.base, p, 'openvibe.video');
    const getDownload = (p) => request(t.base, p, 'openvibe.download');
    await check('cards and channel bylines use display spelling in initial HTML', async () => {
        const home = await getVideo('/');
        assert.match(home.text, /href="\/@streamer"[^>]*>@Streamer<\/a>/);
        assert.ok(!/href="\/@streamer"[^>]*>@streamer<\/a>/.test(home.text));
        const channel = await getVideo('/@streamer');
        assert.match(channel.text, /class="ovv-channel-name"[^>]*>@Streamer<\/span>/);
        assert.ok(channel.text.includes('/avatar/streamer'), 'addresses keep the lowercase handle');
    });

    // The watch route reads its comments after the entry clip/source pair and before its
    // final authority check. Change the fixture at that real boundary, not at an estimated
    // millisecond offset. A request that never reaches that boundary must fail the test.
    async function getDuringClipRender(path, mutate) {
        const id = /^\/c\/(\d+)(?:\?|$)/.exec(path)[1];
        let changed = false;
        live.setOnClipComments((clipId) => {
            if (!changed && clipId === id) { changed = true; mutate(); }
        });
        try {
            const page = await getVideo(path);
            assert.ok(changed, `clip ${id} reached its mid-render comment read`);
            return page;
        } finally { live.setOnClipComments(null); }
    }

    await check('Video comment API reads the Live thread and requires sign-in for writes', async () => {
        const read = await getVideo('/api/v1/video/comments/vod/101');
        assert.strictEqual(read.status, 200, read.text);
        assert.strictEqual(JSON.parse(read.text).comments[0].message, 'Nice <b>stream</b>!');
        const write = await request(t.base, '/api/v1/video/comments/vod/101', 'openvibe.video', { method: 'POST', body: JSON.stringify({ message: 'hello' }) });
        assert.strictEqual(write.status, 401, write.text);
        const person = t.network.addUser('videocommenter');
        const posted = await request(t.base, '/api/v1/video/comments/vod/101', 'openvibe.video', {
            method: 'POST', body: JSON.stringify({ message: 'a reply', parent_id: 4, attachments: [] }),
            headers: { Cookie: t.signIn(person), Origin: 'https://openvibe.video', 'Sec-Fetch-Site': 'same-origin' },
        });
        assert.strictEqual(posted.status, 201, posted.text);
        assert.deepStrictEqual(live.commentPosts[0].body, { message: 'a reply', parent_id: 4, attachments: [] });
        assert.match(live.commentPosts[0].authorization, /^Bearer /);
    });

    await check('Live being down renders a 502 page', async () => {
        live.setDown(true);
        const r = await getVideo('/v/101');
        assert.strictEqual(r.status, 502);
        assert.ok(r.text.includes('did not answer'), r.text.slice(0, 300));
        live.setDown(false);
    });

    await check('Chat being down still renders the VOD page without a chat panel', async () => {
        live.setChatDown(true);
        const r = await getVideo('/v/101');
        assert.strictEqual(r.status, 200);
        assert.ok(!r.text.includes('Chat replay'), 'no chat panel when Chat is down');
        assert.ok(!r.text.includes('ovv-chat'), 'no chat markup when Chat is down');
        live.setChatDown(false);
    });

    await check('the player opens in the recording\'s shape (an upright phone stream) from Live\'s stream history', async () => {
        const r = await getVideo('/v/101');
        assert.strictEqual(r.status, 200);
        const video = /<video class="ovv-player"[^>]*>/.exec(r.text)[0];
        assert.ok(video.includes('style="--ovv-ar: 0.5625"') && video.includes('data-ovv-ar="0.5625"'), video);
        assert.ok(!r.text.includes('The stream was recorded in'), 'a whole recording lists no parts');
        const other = await getVideo('/v/104');   // stream 1002: no history, so 16:9 until it plays, as before
        assert.ok(!/<video class="ovv-player"[^>]*--ovv-ar/.test(other.text));
    });

    await check('the player shows the item\'s picture until it plays (a 1280 px WebP of a Media thumbnail)', async () => {
        const vod = await getVideo('/v/101');
        assert.ok(/<video class="ovv-player"[^>]* poster="https:\/\/openvibe\.media\/t\/101\.jpg\?w=1280&amp;fmt=webp"/.test(vod.text), vod.text.match(/<video[^>]*>/)?.[0]);
        // The player's layered loading and glow (openvibe-shared 4.13): a 32 px preview and data-ov-ambient.
        assert.ok(/<video class="ovv-player"[^>]* data-ov-thumb="https:\/\/openvibe\.media\/t\/101\.jpg\?w=32&amp;fmt=webp" data-ov-ambient/.test(vod.text), vod.text.match(/<video[^>]*>/)?.[0]);
        // Faces are by handle: Network's /avatar/u/<subject> answers only a public profile (review of 46c9547a).
        assert.ok(vod.text.includes('/avatar/streamer"') && !vod.text.includes('/avatar/u/'), 'watch byline face is the streamer\'s handle, never a subject');
        const clip = await getVideo('/c/201');
        assert.strictEqual(clip.status, 200);
        const clipPlayer = clip.text.match(/<video class="ovv-player"[^>]*>/)?.[0] || '';
        assert.match(clipPlayer, /data-ov-avatar="[^"]*\/avatar\/clipper"/, 'clip player shows the clipper face, by handle');
        assert.ok(!clip.text.includes('/avatar/u/'), 'no face by subject on the clip page');
        assert.ok(clipPlayer.includes(`data-ovv-subject="${S2}"`), 'clip views are attributed to the immutable clipper subject');
        assert.match(clip.text, /class="ovv-avatar" href="https:\/\/openvibe[.]live\/@streamer"[^>]*>S<img src="[^"]*\/avatar\/streamer"/, 'clip byline links to the source streamer and shows their face');
        assert.ok(!clipPlayer.includes(' poster='), 'no thumbnail, no poster');
        // The subject face sits beside main's identity group: name and subject badge together, Follow for a guest.
        assert.match(clip.text, new RegExp(`class="ovv-channel-identity" title="@streamer"><a class="ovv-channel-name"[^>]*data-ov-subject="${S1}"[^>]*>@Streamer</a>`), 'clip byline groups the source streamer name with their subject');
        assert.match(vod.text, new RegExp(`class="ovv-channel-identity" title="@streamer"><a class="ovv-channel-name"[^>]*data-ov-subject="${S1}"[^>]*>@Streamer</a>`), 'recording byline groups the streamer name with their subject');
        assert.ok(clip.text.includes('data-ovv-follow="streamer"') && vod.text.includes('data-ovv-follow="streamer"'), 'a guest still gets Follow');
    });

    await check('the video host answers /release.json too (the shared release check reads its own origin)', async () => {
        const r = await getVideo('/release.json');
        assert.strictEqual(r.status, 200);
        const j = JSON.parse(r.text);
        assert.ok(j.release && j.service, JSON.stringify(j).slice(0, 200));
    });

    await check('the video home feeds recordings and clips with their watch links', async () => {
        const r = await getVideo('/');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('OpenVibe.Video'));
        assert.ok(r.text.includes('id="feed-title">For you'));
        assert.ok(r.text.includes('class="ovv-app-feed"'));
        assert.ok(r.text.includes('/v/101'));
        const ld = graphOf(r.text);
        assert.ok(ld.some((n) => n['@type'] === 'WebSite' && n.name === 'OpenVibe.Video'), 'the home says what the site is (JSON-LD)');
        assert.ok(r.text.includes('/c/201'));
        assert.ok(!r.text.includes('/v/102'), 'the unlisted VOD is not in a list');
        assert.ok(!r.text.includes('/v/109'), 'a recording under 15 seconds gets no tile on the front page');
        // openvibe.media thumbnails are asked for in sizes: a 480 px WebP by default, 320/480/640 in the srcset.
        assert.ok(r.text.includes('src="https://openvibe.media/t/101.jpg?w=480&amp;fmt=webp"'), 'a WebP thumbnail near the card width');
        assert.ok(r.text.includes('https://openvibe.media/t/101.jpg?w=320&amp;fmt=webp 320w, https://openvibe.media/t/101.jpg?w=480&amp;fmt=webp 480w, https://openvibe.media/t/101.jpg?w=640&amp;fmt=webp 640w'), 'the srcset ladder');
        assert.ok(/sizes="\(max-width: 520px\) calc\(100vw - 32px\)/.test(r.text), 'sizes follows the grid');
    });

    await check('the VOD watch page has a player, both tracks, chapters and a transcript', async () => {
        const r = await getVideo('/v/101');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('<video'), 'a video element');
        assert.ok(r.text.includes('src="https://openvibe.media/v/101"'), 'the playback url');
        assert.match(r.text, /class="ovv-avatar"[^>]*>S<img src="[^"]*\/avatar\/streamer" alt="" loading="lazy">/, 'the streamer\'s picture over the letter');
        assert.match(r.text, /<title>[^<]*\(@streamer, Oct 12, 2026\)[^<]*<\/title>/, 'the title names the channel and the day (streamers reuse stream titles)');
        assert.ok(r.text.includes('preload="metadata"'));
        assert.ok(r.text.includes('playsinline'));
        assert.ok(r.text.includes('data-ovv-video'));
        // The network's player (openvibe-shared player.js/css): marked, and both files load on the page.
        assert.ok(/<video class="ovv-player" data-ov-player data-ov-mini data-ov-mini-title="[^"]+" data-ov-mini-by="[^"]*" data-ov-mini-page="[^"]+" data-ov-mini-src="[^"]+" controls /.test(r.text), 'the video takes the network player, and may come along in the small player');
        // The streamer's face for an audio-only recording (openvibe-shared 4.90 player.js, plan R4): Network's avatar URL.
        assert.match(r.text, /<video class="ovv-player"[^>]* data-ov-avatar="[^"]+\/avatar\/streamer"/, 'the player knows the streamer\'s face');
        assert.match(r.text, new RegExp(`<video class="ovv-player"[^>]* data-ovv-subject="${S1}"`), 'recording views are attributed to the immutable creator subject');
        assert.ok(/<link rel="stylesheet" href="\/shared\/player\.css\?v=[0-9a-f]+">/.test(r.text) && /<script src="\/shared\/player\.js\?v=[0-9a-f]+" defer><\/script>/.test(r.text), 'player.css and player.js load');
        assert.ok(r.text.includes('data-ovv-view="https://openvibe.live/api/views/vod/101"'), 'playback counts a view on Live');
        const ld = graphOf(r.text).find((x) => x['@type'] === 'VideoObject');
        assert.ok(ld, 'a VideoObject');
        assert.strictEqual(ld.url, 'https://openvibe.video/v/101');
        assert.strictEqual(ld.name, 'A public recording');
        assert.strictEqual(ld.uploadDate, '2026-10-12T10:00:00.000Z');
        assert.strictEqual(ld.duration, 'PT45S');
        assert.deepStrictEqual(ld.thumbnailUrl, ['https://openvibe.media/t/101.jpg?w=640&fmt=webp'], 'the JSON-LD thumbnail is at card weight, like every other thumbnail surface (M68)');
        assert.strictEqual(ld.contentUrl, 'https://openvibe.media/v/101?raw=1', 'Media answers bots a page without ?raw=1');
        assert.deepStrictEqual(ld.author, { '@type': 'Person', name: 'Streamer', url: 'https://openvibe.video/@streamer' });
        assert.deepStrictEqual(ld.creator, ld.author);
        assert.strictEqual(ld.isLiveBroadcast, undefined, 'recordings are not live broadcasts');
        assert.ok(Array.isArray(ld.hasPart) && ld.hasPart.length >= 1 && ld.hasPart.every((c) => c['@type'] === 'Clip' && Number.isInteger(c.startOffset) && c.url.startsWith('https://openvibe.video/v/101?t=')), 'chapters as key moments');
        const vodCopyMap = (/<button[^>]*data-ovv-copy-time="[^"]*"[^>]*data-ovv-copy-time-map="([^"]+)"/.exec(r.text) || [])[1];
        assert.strictEqual(vodCopyMap, `0:-1:${Date.UTC(2026, 9, 12, 9, 30, 0)}`, 'the copy-time button carries the stream wall-clock segment (M71)');
        assert.match(r.text, /<meta property="og:image" content="https:\/\/openvibe\.media\/t\/101\.jpg\?w=640&amp;fmt=webp"/, 'the thumbnail is the share image at card weight (M73)');
        assert.ok(r.text.includes('data-ovv-hls="https://openvibe.media/o/med_101/master.m3u8"'), 'the timeline playlist');
        assert.ok(r.text.includes('data-ov-mini-hls="https://openvibe.media/o/med_101/master.m3u8"'), 'and the small player is given the same playlist');
        assert.ok(/data-ovv-hls-lib="\/vendor\/hls\.light\.min\.js\?v=[0-9a-f]{10}"/.test(r.text), 'hls.js, self-hosted and content-hashed');
        assert.ok(/media-src[^;]*blob:/.test(String(r.headers['content-security-policy'])), 'MSE plays from blob:');
        assert.ok(/connect-src[^;]*https:\/\/openvibe\.live/.test(String(r.headers['content-security-policy'])), 'the beacon may reach Live');
        assert.ok(/frame-src[^;]*https:\/\/openvibe\.live/.test(String(r.headers['content-security-policy'])), 'a carried live player may frame Live');
        assert.ok(r.text.includes('kind="captions"') && r.text.includes('src="/v/101/captions.vtt"'), 'the transcript track');
        assert.ok(r.text.includes('kind="chapters"') && r.text.includes('src="/v/101/chapters.vtt"'), 'the chapters track');
        assert.ok(r.text.includes('Chapters'));
        assert.ok(r.text.includes('Transcript'));
        assert.ok(r.text.includes('A public overview'));
        assert.ok(r.text.includes('<details class="ovv-about" id="about">') && r.text.includes('<span class="ovv-about-preview">A public stream</span>'), 'description has a collapsed preview');
        assert.ok(/class="ovv-about-facts"><span>100 views<\/span>.*ovv-vis-badge.*<span>· 45 s<\/span>/.test(r.text), 'views, visibility and short duration lead the description');
        assert.ok(r.text.includes('<p class="ovv-about-text">A public stream</p>') && r.text.includes('ovv-about-toggle-less'), 'full description is in the HTML for expansion');
        assert.ok(r.text.includes('/@streamer'));
        assert.ok(!r.text.includes('Edit this recording'), 'owner tools only for the channel (video-owner.test.js)');
        assert.ok(r.text.includes('Discuss on OpenVibe.Community'));
        // The comment section opens its Community thread as a forum thread (plan AD.43 D).
        // 12-15 (the owner: "this should happen automatically"): the comments are the forum thread; one way to it, the
        // thread's own head, and no second line under them.
        assert.ok(/<section class="ovv-panel ovv-comments">/.test(r.text) && !/ovv-forum-link|Open as a forum thread/.test(r.text), 'the comments say once that they are the forum thread');
        assert.ok(r.text.includes('data-ovv-chapter'));
        // 11-28 (openvibe.report/traffic): chapter links were /watch?v=ID?t=31, whose id is "ID?t=31", a 404 for everyone.
        const chapterLinks = r.text.match(/<a href="[^"]*" data-ovv-chapter/g) || [];
        assert.ok(chapterLinks.length && chapterLinks.every((a) => (a.match(/\?/g) || []).length === 1), 'one ? in a chapter link: ' + chapterLinks[0]);
        assert.ok(r.text.includes('data-ovv-seek'));
        // The Ask your agent chip (openvibe-shared 4.135.0): beside Share, the video's title and public address.
        const asks = r.text.match(/<button[^>]*data-ov-ask[^>]*>/g) || [];
        assert.strictEqual(asks.length, 1, 'one Ask your agent chip: ' + asks.join(' | '));
        assert.ok(asks[0].includes('data-ov-ask="About the video “A public recording” on OpenVibe.Video (https://openvibe.video/v/101): "'), asks[0]);
        assert.ok(asks[0].includes('class="ovk-ask ovk-btn'), 'the shared kit chip');
        // Watch together (Party watch v1): the party plays the recording's own file and keeps the page as its source.
        const party = (r.text.match(/<a class="ovv-btn" href="https:\/\/openvibe\.party\/new\?[^"]*"/) || [''])[0];
        assert.ok(party, 'a Watch together link');
        const q = new URL(party.slice(party.indexOf('https://'), -1).replace(/&amp;/g, '&')).searchParams;
        assert.strictEqual(q.get('media'), 'https://openvibe.media/v/101', 'the party plays the file, not the page');
        assert.strictEqual(q.get('source_url'), 'https://openvibe.video/v/101', 'the page goes with it');
        assert.strictEqual(q.get('title'), 'A public recording');
    });

    await check('a chapter moment is its own page (M45): title, description, canonical, strip', async () => {
        const r = await getVideo('/v/101?t=10');
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /<title>Intro &amp; setup — A public recording \(@streamer, Oct 12, 2026\)/, 'the moment titles the page');
        assert.ok(r.text.includes('<link rel="canonical" href="https://openvibe.video/v/101?t=10">'), 'the canonical is the moment address its Clip part already carried');
        assert.ok(r.text.includes('<meta name="description" content="Intro &amp; setup"'), 'the description is the moment (the stub transcript has no lines inside this chapter)');
        assert.ok(r.text.includes('class="ovv-moment"') && r.text.includes('Intro &amp; setup') && r.text.includes('0:10–0:30'), 'the strip names the chapter and its range');
        const plain = await getVideo('/v/101?t=11');
        assert.ok(!plain.text.includes('class="ovv-moment"'), 'a t= between chapters is just the video page');
        assert.ok(plain.text.includes('<link rel="canonical" href="https://openvibe.video/v/101">'), 'and keeps the video canonical');
        // Eligibility (re-check): unlisted means no moment page even though the chapters exist.
        live.setVod101Visibility('unlisted');
        const unlistedText = (await getVideo('/v/101?t=10')).text;
        live.setVod101Visibility(null);
        assert.ok(!unlistedText.includes('class="ovv-moment"'), 'an unlisted recording gets no moment page, chapters or not');
        // A clip moment rides its borrowed source only while that source is currently public.
        const clipMoment = await getVideo('/c/201?t=5');
        assert.ok(clipMoment.text.includes('class="ovv-moment"'), 'a clip moment renders over a currently-public source');
        live.setVod101Visibility('unlisted');
        const clipRestrictedText = (await getVideo('/c/201?t=5')).text;
        live.setVod101Visibility(null);
        assert.ok(!clipRestrictedText.includes('class="ovv-moment"'), 'no clip moment from a borrowed source that is no longer public');
    });

    await check('an agent recording replays its steps and takes chapters from started steps', async () => {
        const page = await getVideo('/v/104');
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('data-ovv-agent='));
        assert.ok(page.text.includes('Fix checkout'));
        assert.ok(page.text.includes('Run checkout tests'));
        assert.ok(page.text.includes('Try again'));
        const track = await getVideo('/v/104/chapters.vtt');
        assert.strictEqual(track.status, 200);
        assert.ok(track.text.includes('Run checkout tests'));
        assert.ok(track.text.includes('Try again'));
        assert.ok(!track.text.includes('A test failed'));
    });

    await check('a recording no agent worked in has no agent box over its picture', async () => {
        const page = await getVideo('/v/101');
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('data-ovv-video'), 'the player is there');
        assert.ok(!page.text.includes('data-ovv-agent') && !page.text.includes('class="ovv-agent-overlay"'), 'an empty list of steps draws nothing');
        for (const id of [1201, 1202, 1203]) {
            const absent = await getVideo('/v/' + id);
            assert.strictEqual(absent.status, 200, 'the watch page survives the optional answer');
            assert.ok(absent.text.includes('data-ovv-video'), 'the video is still served');
            assert.ok(!/data-ovv-agent|class="ovv-agent-overlay"|data-ovv-pips|data-ovv-stage/.test(absent.text), 'missing or late empty optional data has no markup');
        }
        const css = require('fs').readFileSync(require('path').join(__dirname, '../public/css/video.css'), 'utf8');
        const box = /(?:^|\n)\.ovv-agent-overlay \{([^}]*)\}/.exec(css)[1];
        assert.ok(/top:/.test(box) && !/bottom:/.test(box), 'where there is one, it stays off the timeline and the captions');
    });

    await check('the clip watch page attributes its maker and links the full recording', async () => {
        const r = await getVideo('/c/201');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('data-ovv-view="https://openvibe.live/api/views/clip/201"'), 'playback counts a clip view on Live');
        const cld = graphOf(r.text).find((x) => x['@type'] === 'VideoObject');
        assert.ok(cld && cld.url === 'https://openvibe.video/c/201', 'a clip VideoObject');
        // Ask your agent on a clip too (11-07: recordings and uploads had the chip, clips did not).
        const asks = r.text.match(/<button[^>]*data-ov-ask[^>]*>/g) || [];
        assert.strictEqual(asks.length, 1, 'one Ask your agent chip on a clip');
        assert.match(asks[0], /data-ov-ask="About the clip “[^"]+” on OpenVibe\.Video \(https:\/\/openvibe\.video\/[^)]+\): "/);
        assert.deepStrictEqual(cld.creator, cld.author);
        assert.strictEqual(cld.creator.url, 'https://openvibe.video/@clipper');
        assert.strictEqual(cld.isLiveBroadcast, undefined);
        assert.deepStrictEqual(cld.isPartOf, { '@type': 'VideoObject', url: 'https://openvibe.video/v/101' }, 'part of its recording');
        const clipCopyMap = (/<button[^>]*data-ovv-copy-time="[^"]*"[^>]*data-ovv-copy-time-map="([^"]+)"/.exec(r.text) || [])[1];
        assert.strictEqual(clipCopyMap, `-5000:-1:${Date.UTC(2026, 9, 12, 9, 30, 0)}`, 'the clip copy-time segment starts before the clip at the source stream start (M71)');
        const clipLdNode = graphOf(r.text).find((x) => x['@type'] === 'Clip');
        assert.ok(clipLdNode && clipLdNode.url === 'https://openvibe.video/c/201', 'the clip page carries a JSON-LD Clip node beside the VideoObject (M70)');
        assert.strictEqual(clipLdNode.startOffset, 5, 'Clip startOffset is the window start in the source');
        assert.strictEqual(clipLdNode.endOffset, 15, 'Clip endOffset is the window stop');
        assert.deepStrictEqual(clipLdNode.partOfVideo, { '@type': 'VideoObject', url: 'https://openvibe.video/v/101' }, 'Clip partOfVideo names its recording');
        const fracLd = graphOf((await getVideo('/c/215')).text).find((x) => x['@type'] === 'Clip');
        assert.ok(fracLd && fracLd.startOffset === 5.5 && fracLd.endOffset === 15.25, 'fractional Clip offsets stay exact, never floored');
        assert.strictEqual(graphOf((await getVideo('/c/216')).text).find((x) => x['@type'] === 'Clip'), undefined, 'a clip with no mappable window carries no Clip node');
        // An unlisted clip says nothing about itself: no Clip node (20:41) and no VideoObject source claim. The head may
        // still name the site and OpenVibe, which describe the site and not the clip.
        const saysNothingOfTheClip = (html) => { const t = graphOfAny(html).map((x) => x['@type']); return !t.includes('Clip') && !t.includes('VideoObject'); };
        assert.ok(saysNothingOfTheClip((await getVideo('/c/214')).text), 'an unlisted clip carries no Clip node and no VideoObject source claim');
        live.setVod101Private(true);
        try {
            const revokedPage = (await getVideo('/c/201')).text;
            assert.ok(saysNothingOfTheClip(revokedPage), 'a source that becomes private after warm-up drops the Clip node and the VideoObject source link together (fresh read)');
        } finally { live.setVod101Private(false); }
        // Ring re-check: warm the public clip (r above), then unlist ONLY the clip -- the
        // final authority reads its visibility fresh, so both relationships disappear even
        // though the catalog/entry copy was warmed public.
        live.setClip201Visibility('unlisted');
        try {
            const clipUnlistedPage = (await getVideo('/c/201')).text;
            assert.ok(saysNothingOfTheClip(clipUnlistedPage), 'a clip unlisted after warm-up drops partOfVideo and isPartOf together');
        } finally { live.setClip201Visibility(null); }
        assert.strictEqual(cld.duration, 'PT10S');
        assert.ok(r.text.includes('src="https://openvibe.media/c/201"'), 'the clip playback url');
        assert.ok(r.text.includes('Made by <span data-ov-user="clipper">Clipper</span>'), 'attributed to the person who made it, marked');
        assert.ok(r.text.includes('<span>49 views</span>') && r.text.includes('<span>· 10 s</span>'), 'clip stats use the short description line');
        assert.ok(/<summary>[\s\S]*Cut from <a href="\/v\/101\?t=5">/.test(r.text), 'the source link is in the short description');
        assert.ok(r.text.includes('Full recording</a>') && r.text.includes('title="Watch the recording it was cut from, from this moment"'));
        // UI note #646 (12-12): on a phone the sixth tile ran into Playlist; it is a tile on a wide screen and a row in More.
        assert.ok(r.text.includes('class="ovv-btn ovv-full-rec"') && r.text.includes('class="ovv-btn ovv-more-full"'), 'both the tile and the More row');
        const vcss = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
        assert.match(vcss, /@media \(max-width: 600px\) \{\s*\.ovv-watch \.ovv-actions > a\.ovv-full-rec \{ display: none; \}\s*\.ovv-watch \.ovv-actions \.ovv-more-actions > a\.ovv-more-full \{ display: flex; \}/, 'a phone keeps five tiles');
        assert.ok(r.text.includes('/v/101?t=5'), 'the full recording link carries the clip start');
        assert.ok(r.text.includes('Discuss on OpenVibe.Community'));
        assert.ok(/<section class="ovv-panel ovv-comments">/.test(r.text) && !/ovv-forum-link/.test(r.text), 'a clip\'s comments: no second forum line');
        assert.ok(!r.text.includes('Edit this clip'), 'owner tools only for its maker or channel (video-owner.test.js)');
    });

    await check('a recording in progress plays Media\'s DVR playlist when it is an MP4, the file when it is a WebM', async () => {
        let r = await getVideo('/v/107');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('This recording is still in progress'));
        assert.ok(r.text.includes('data-ovv-hls="https://openvibe.media/v/107/dvr.m3u8"'), 'the playlist over the growing file');
        r = await getVideo('/v/108');
        assert.ok(!r.text.includes('data-ovv-hls='), 'a WebM recording plays its file');
    });

    await check('an unlisted VOD is reachable but noindex', async () => {
        const r = await getVideo('/v/102');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('An unlisted recording'));
        assert.ok(!r.text.includes('data-ovv-hls='), 'a playlist on another origin than the file is not used');
        assert.ok(r.text.includes('<meta name="robots" content="noindex">'));
    });

    await check('a private VOD is a 404', async () => {
        assert.strictEqual((await getVideo('/v/103')).status, 404);
    });

    await check('watch together: a watch page resolves to the file a party plays; private, elsewhere and missing do not', async () => {
        const q = (u) => getVideo(`/api/v1/video/watchable?url=${encodeURIComponent(u)}`);
        const one = await q('https://openvibe.video/v/101');
        assert.strictEqual(one.status, 200, one.text);
        const doc = JSON.parse(one.text);
        assert.strictEqual(doc.kind, 'vod');
        assert.strictEqual(doc.file_url, 'https://openvibe.media/v/101', 'the file, not the page');
        assert.strictEqual(doc.title, 'A public recording');
        assert.match(doc.page_url, /^https:\/\/openvibe\.video\/(watch\?v=|v\/101)/);
        const clip = JSON.parse((await q('https://openvibe.video/c/201')).text);
        assert.strictEqual(clip.kind, 'clip');
        assert.ok(/^https:\/\//.test(clip.file_url), 'a clip resolves to its file');
        assert.strictEqual((await q('https://openvibe.video/v/102')).status, 200, 'an unlisted one: whoever has the link may watch it');
        assert.strictEqual((await q('https://openvibe.video/v/103')).status, 404, 'a private one never');
        assert.strictEqual((await q('https://evil.example/v/101')).status, 404, 'another site never');
        assert.strictEqual((await q('http://openvibe.video/v/101')).status, 404, 'https only');
        assert.strictEqual((await getVideo('/api/v1/video/watchable')).status, 400);
        const latest = await getVideo('/api/v1/video/watchable/latest?limit=6');
        assert.strictEqual(latest.status, 200, latest.text);
        const items = JSON.parse(latest.text).items;
        assert.ok(items.length > 0 && items.length <= 6);
        for (const x of items) {
            assert.ok(/^https:\/\/openvibe\.video\//.test(x.page_url), x.page_url);
            assert.strictEqual(x.file_url, undefined, 'the list names pages; the file is resolved when a party starts');
        }
        assert.ok(!items.some((x) => x.title === 'A two-second blip'), 'a two-second blip is not offered');
    });

    await check('watch together: the button only where a party may play it; a private or labelled page has none', async () => {
        // The page and the party resolver share one rule (plan 204): a button openvibe.party then refuses is never shown.
        const partyOf = (text) => /href="https:\/\/openvibe\.party\/new\?/.test(text);
        assert.ok(partyOf((await getVideo('/v/101')).text), 'a public recording offers it');
        assert.ok(partyOf((await getVideo('/v/102')).text), 'an unlisted one too: whoever has the link may watch it');
        assert.ok(partyOf((await getVideo('/c/201')).text), 'a public clip offers it');
        const cookie = { Cookie: t.signIn(t.network.addUser('streamer')) };
        const own = await request(t.base, '/v/131', 'openvibe.video', { headers: cookie });
        assert.strictEqual(own.status, 200, `the owner opens their private recording (${own.status})`);
        assert.ok(own.text.includes('Private: only you') && own.text.includes('data-ov-ask'), 'their private page, with its More menu');
        assert.ok(!partyOf(own.text), 'no Watch together on a private recording');
        assert.strictEqual((await getVideo('/v/131')).status, 404, 'and nobody else sees it');
        const ownClip = await request(t.base, '/c/203', 'openvibe.video', { headers: cookie });
        assert.strictEqual(ownClip.status, 200, `the maker opens their private clip (${ownClip.status})`);
        assert.ok(ownClip.text.includes('Private: only you') && !partyOf(ownClip.text), 'no Watch together on a private clip');
        const labelled = await getVideo('/v/132');
        assert.strictEqual(labelled.status, 200);
        assert.ok(labelled.text.includes('data-ov-labels="graphic"') && labelled.text.includes('data-ov-ask'), 'the labelled page, with its More menu');
        assert.ok(!partyOf(labelled.text), 'no Watch together while a content label is in force');
        assert.strictEqual((await getVideo(`/api/v1/video/watchable?url=${encodeURIComponent('https://openvibe.video/v/132')}`)).status, 404, 'which the party resolver refuses too');
        const { partyPlayable } = require('../server/video/pages');
        assert.strictEqual(partyPlayable({ visibility: 'public' }), true);
        assert.strictEqual(partyPlayable({ visibility: 'unlisted', status: 'ready', state: 'active' }), true);
        assert.strictEqual(partyPlayable({ visibility: 'private' }), false, 'private');
        assert.strictEqual(partyPlayable({}), false, 'an unknown audience fails closed');
        assert.strictEqual(partyPlayable({ visibility: 'public', status: 'processing' }), false, 'not ready');
        assert.strictEqual(partyPlayable({ visibility: 'public', status: 'ready', state: 'removed' }), false, 'removed');
        assert.strictEqual(partyPlayable({ visibility: 'public', content_labels: ['18+'] }), false, 'labelled');
    });

    await check('the channel page lists recordings and clips', async () => {
        const r = await getVideo('/@streamer');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('@streamer'));
        assert.ok(r.text.includes('Recordings'));
        assert.ok(r.text.includes('/v/101'));
        assert.ok(r.text.includes('Clips'));
        assert.ok(r.text.includes('/c/201'));
        // Network knows @streamer since the Watch together check signed them in, yet the face stays the handle:
        // /avatar/u/<subject> is a "?" for a private profile and would put the subject in the markup.
        const streamerSubject = t.network.state.byUsername.get('streamer').subject;
        assert.match(r.text, /class="ovv-avatar ovv-avatar--big"[^>]*>S<img src="[^"]*\/avatar\/streamer" alt="" loading="lazy">/, 'the person\'s picture over the letter');
        assert.ok(!r.text.includes('/avatar/u/') && !(r.text.match(/<img[^>]*>/g) || []).join('').includes(streamerSubject), 'no face by subject, no subject in an image');
        // One Share button, with the channel page's own public address.
        const buttons = r.text.match(/<button[^>]*data-ov-share-sheet[^>]*>/g) || [];
        assert.strictEqual(buttons.length, 1, 'one Share button: ' + buttons.join(' | '));
        assert.ok(buttons[0].includes('data-url="https://openvibe.video/@streamer"'), buttons[0]);
        assert.ok(!/class=""/.test(buttons[0]), 'a styled button, never class="": ' + buttons[0]);
    });

    await check('an unknown /api path on the video host is a JSON 404, not a page', async () => {
        const r = await getVideo('/api/nope');
        assert.strictEqual(r.status, 404);
        assert.match(String(r.headers['content-type']), /json/);
    });

    await check('a name nobody has, with nothing to show, is a 404 (not an empty channel page)', async () => {
        const r = await getVideo('/@nobody_here_x9');
        assert.strictEqual(r.status, 404);
        assert.ok(!r.text.includes('No recordings yet'));
    });

    await check('captions.vtt is exact, escaping and collapsing cue text, with what was heard in time order', async () => {
        const r = await getVideo('/v/101/captions.vtt');
        assert.ok(/max-age=0/.test(String(r.headers['cache-control'])) && !String(r.headers['cache-control']).includes('no-store'), 'anonymous public source captions revalidate, never private (00:59 flag fix)');
        assert.strictEqual(r.status, 200);
        assert.ok(String(r.headers['content-type']).includes('text/vtt'));
        assert.strictEqual(r.text, 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHi &amp; bye &lt;tag&gt; here\n\n00:00:01.000 --> 00:00:02.500\n[laughter]\n\n00:00:02.000 --> 00:00:04.000\nSecond line done\n',
            'the laugh sits between the lines; a cue that is not a bracketed tag, or runs backwards, is dropped');
    });

    await check('chapters.vtt runs each moment to the next or the end', async () => {
        const r = await getVideo('/v/101/chapters.vtt');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.text, 'WEBVTT\n\n00:00:10.000 --> 00:00:30.000\nIntro &amp; setup\n\n00:00:30.000 --> 00:00:45.000\nThe &lt;main&gt; part\n');
    });

    await check('captions and chapters stop serving the moment the recording is revoked (20:53)', async () => {
        assert.strictEqual((await getVideo('/v/101/captions.vtt')).status, 200, 'warm: captions serve while public');
        live.setVod101Private(true);
        try {
            assert.strictEqual((await getVideo('/v/101/captions.vtt')).status, 404, 'revoked: captions stop at once, no cached public copy serves');
            assert.strictEqual((await getVideo('/v/101/chapters.vtt')).status, 404, 'revoked: chapters stop at once too');
        } finally { live.setVod101Private(false); }
        assert.strictEqual((await getVideo('/v/101/captions.vtt')).status, 200, 'public again: captions serve again');
    });

    await check('the video home is a card feed with filters and one compact signed-out line', async () => {
        const r = await getVideo('/');
        assert.strictEqual(r.status, 200);
        assert.strictEqual((r.text.match(/<h1[\s>]/g) || []).length, 1, 'one h1');
        for (const label of ['All', 'New', 'Clips', 'Uploads']) assert.ok(r.text.includes('>' + label + '</span></a>'), label);
        assert.ok(!r.text.includes('href="/?feed=following"'), 'unavailable following feed is not offered to a guest');
        assert.ok(r.text.includes('class="ovv-app-home"') && r.text.includes('class="ovv-app-feed"'));
        assert.ok(r.text.includes('href="/auth/login?next=%2F"'), 'a sign-in chip');
        assert.ok(!r.text.includes('class="ovv-hero"') && !r.text.includes('ovv-hero-actions'), 'no marketing hero');
        assert.ok(!r.text.includes('ovv-search-form'), 'search is in the navbar');
        assert.ok(r.text.includes('/v/101') && r.text.includes('/c/201'), 'recordings and clips share the feed');
        assert.ok(r.text.includes('ovv-card-avatar'), 'cards show the channel face');
        assert.ok(r.text.includes('/avatar/streamer?s=80') && !r.text.includes('/avatar/u/'), 'card faces are by handle, even where the feed carries subjects');
        const ld = graphOf(r.text);
        assert.ok(ld.some((x) => x['@type'] === 'ItemList' && x.itemListElement.some((it) => it.url === 'https://openvibe.video/v/101')));
        const clips = await getVideo('/?feed=clips');
        assert.match(clips.text, /data-ovv-chip="clips"[^>]*aria-current="page"/);
        const clipFeed = clips.text.slice(clips.text.indexOf('class="ovv-app-feed"'));
        assert.ok(clipFeed.includes('/c/201') && !clipFeed.includes('href="/v/101"'));
        const following = await getVideo('/?feed=following');
        assert.ok(following.text.includes('No videos from the channels you follow yet.'));
        assert.ok(following.text.includes('href="https://openvibe.live/channels">Browse channels</a>'));
    });


    await check('a detail lookup slower than the enrichment budget does not hold the cold sitemap (re-check 16:22)', async () => {
        live.setDetailSlowMs(4000);
        live.setWithRevokedClip(true);
        let map;
        let elapsed;
        try {
            const t0 = Date.now();
            map = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            elapsed = Date.now() - t0;
        } finally {
            live.setDetailSlowMs(0);
        }
        assert.ok(elapsed < 3000, `the cold sitemap answered at the deadline, not after the slow lookup (${elapsed}ms)`);
        assert.ok(map.includes('<loc>https://openvibe.video/v/101</loc>'), 'the watch pages are in the sitemap regardless');
        assert.ok(!map.includes('/v/101?t='), 'the moment whose lookup outlasted the budget is left out of this build');
    });

    await check('the sitemap carries fresh recordings\' and clips\' chapter moments, none from unlisted or private items (M50)', async () => {
        // Cold-build budget (re-check): with every Live detail call slow, the first build must stay
        // within its deadline instead of serialising up to 200 lookups.
        live.setDetailSlowMs(200);
        live.setWithRevokedClip(true);
        live.setClip201Thumb('https://openvibe.media/t/201.jpg');
        let map;
        let elapsed;
        const nowReal = Date.now;
        try {
            Date.now = () => nowReal() + 11 * 60 * 1000;   // expire the built sitemap: the next ask serves it stale while the rebuild runs behind
            const t0 = Date.now();
            await getVideo('/sitemap.xml');
            elapsed = Date.now() - t0;
        } finally {
            Date.now = nowReal;
        }
        for (let i = 0; i < 80 && !map; i++) {
            const text = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            const clipEntry = text.split('<url>').find((u) => u.includes('/c/201?t=5')) || '';
            if (text.includes('/v/101?t=10') && clipEntry.includes('https://openvibe.media/t/201.jpg?w=640&fmt=webp')) map = text;
            else await new Promise((r) => setTimeout(r, 300));
        }
        live.setDetailSlowMs(0);
        live.setClip201Thumb(null);
        assert.ok(map, 'the rebuilt sitemap carries the moments once the lookups answer');
        assert.ok(elapsed < 3500, `the stale answer stayed within its enrichment budget (${elapsed}ms)`);
        assert.ok(map.includes('<loc>https://openvibe.video/v/101?t=10</loc>'), 'the public recording\'s chapter moment is in the sitemap');
        const momentEntry = map.split('<url>').find((u) => u.includes('/v/101?t=10')) || '';
        assert.ok(momentEntry.includes('<image:image>') && momentEntry.includes('https://openvibe.media/t/101.jpg?w=640&fmt=webp'), 'the moment entry carries the recording thumbnail as its image (M64)');
        assert.ok(!momentEntry.includes('<video:video>'), 'no per-moment video entry pairs a chapter segment with the whole recording file (20:14)');
        const clipMomentEntry = map.split('<url>').find((u) => u.includes('/c/201?t=5')) || '';
        assert.ok(clipMomentEntry.includes('<image:image>') && clipMomentEntry.includes('https://openvibe.media/t/201.jpg?w=640&fmt=webp'), 'the clip moment carries the FRESH clip thumbnail as its image, never the stale catalog one (20:14)');
        assert.ok(!clipMomentEntry.includes('<video:video>') && !clipMomentEntry.includes('/c/201.mp4'), 'no per-moment video entry from a stale preview or catalog duration (20:14)');
        // Reverse direction (ported from #720): the catalog feed copy now carries a stale thumbnail while
        // the fresh clip read has none -- the moment entry must carry no image at all.
        live.setClipFeedThumb('https://openvibe.media/t/STALE201.jpg');
        try {
            // 22 minutes: past the catalog stamp phase 1's rebuild may have taken under the advanced
            // clock too, so the catalog really re-reads the feed (with the stale thumb) for this build.
            Date.now = () => nowReal() + 22 * 60 * 1000;
            await getVideo('/sitemap.xml');
        } finally { Date.now = nowReal; }
        let staleMap = '';
        for (let i = 0; i < 50 && !staleMap; i++) {
            const text = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            const entry = text.split('<url>').find((x) => x.includes('/c/201?t=5')) || '';
            if (entry && !entry.includes('<image:image>')) staleMap = text;
            else await new Promise((r) => setTimeout(r, 300));
        }
        live.setClipFeedThumb(null);
        assert.ok(staleMap, 'the clip moment is still listed');
        const staleEntry = staleMap.split('<url>').find((x) => x.includes('/c/201?t=5')) || '';
        assert.ok(!staleEntry.includes('<image:image>') && !staleEntry.includes('STALE201'), 'a stale catalog thumbnail never reaches the XML (re-check)');
        // Serve-time recheck (20:53): revoke the source with NO clock advance -- the warmed
        // snapshot's moments leave the very next serve; public again restores them.
        live.setVod101Private(true);
        try {
            const revokedMap = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            assert.ok(!revokedMap.includes('/c/201?t=5'), 'a clip moment whose source just went private leaves the next serve at once');
            assert.ok(!revokedMap.includes('/v/101?t=10'), 'and the recording moment with it');
        } finally { live.setVod101Private(false); }
        const restoredMap = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
        assert.ok(restoredMap.includes('/c/201?t=5'), 'public again: moments serve again');
        // Fresh artwork (23:20): the warmed clip entry rebuilds its image from the fresh read
        // (replaced thumb shows, removed thumb leaves no image) instead of the snapshot's copy.
        live.setClip201Thumb('https://openvibe.media/t/NEW201.jpg');
        try {
            const freshArt = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            const clipEntry = freshArt.split('<url>').find((u) => u.includes('/c/201?t=5')) || '';
            assert.ok(clipEntry.includes('https://openvibe.media/t/NEW201.jpg?w=640&fmt=webp'), 'the clip moment carries the replaced artwork, not the warmed copy');
            live.setClip201Thumb(null);
            const noArt = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            const bareEntry = noArt.split('<url>').find((u) => u.includes('/c/201?t=5')) || '';
            assert.ok(!bareEntry.includes('<image>'), 'a removed thumbnail leaves no image on the warmed entry');
        } finally { live.setClip201Thumb(null); }
        assert.ok(map.includes('<loc>https://openvibe.video/c/201?t=5</loc>'), 'the public clip\'s rebased moment is in the sitemap');
        assert.ok(!map.includes('/v/102?t='), 'no moment from the unlisted recording, chapters or not');
        assert.ok(!map.includes('/c/203?t='), 'no moment from the private clip');
        assert.ok(!map.includes('/c/206?t='), 'no moment from a public clip whose source is not public');        // Bound to the original source (21:44): clip 201 re-pointed at another public recording
        // keeps its watch entry, but its cached moment was built from vod 101 and no longer verifies.
        live.setClip201VodId(104);
        try {
            const repointed = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            assert.ok(!repointed.includes('/c/201?t=5'), 'a clip moment whose clip now points at a different source leaves the serve');
            assert.ok(repointed.includes('/v/101?t=10'), 'the recording moment of the original source stands');
        } finally { live.setClip201VodId(0); }
        assert.ok((await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&').includes('/c/201?t=5'), 'pointed back at its source, the moment serves again');
        // Same-source trim (23:42): the clip is trimmed in place (same source, new window) --
        // the warmed snapshot's rebased offsets no longer describe the clip, so its moments
        // drop from this serve while the recording's moment stands.
        live.setClip201Start(8);
        try {
            const trimmed = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            assert.ok(!trimmed.includes('/c/201?t=5'), 'a same-source trim drops the stale-offset moments');
            assert.ok(trimmed.includes('/v/101?t=10'), 'the recording moment of the source stands');
        } finally { live.setClip201Start(0); }
        assert.ok((await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&').includes('/c/201?t=5'), 'window restored: moments serve again');
        // Auto-generated flip (23:42): AI clips stay out of search -- a clip that became
        // auto-generated loses its warmed moments at serve time.
        live.setClip201Auto(true);
        try {
            const auto = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            assert.ok(!auto.includes('/c/201?t=5'), 'a clip that became auto-generated loses its moments');
        } finally { live.setClip201Auto(false); }
        // Source chapters edited under the same clip window (00:23): the warmed t=5 link
        // must not survive -- the serve rebuilds the link from the CURRENT chapters (10->13s
        // in the source lands at t=8 in the clip).
        live.setVod101ChapterAt(13);
        try {
            const edited = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            assert.ok(edited.includes('/c/201?t=8'), 'the moment link is rebuilt from the current source chapters');
            assert.ok(!edited.includes('/c/201?t=5'), 'the stale warmed offset is gone');
        } finally { live.setVod101ChapterAt(0); }
        assert.ok((await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&').includes('/c/201?t=5'), 'chapters restored: the original link serves again');
        // Watch address changed (00:23): rebuilt links carry the clip's current watch id.
        live.setClip201WatchId('w201new');
        try {
            const watched = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            assert.ok(watched.includes('/watch?v=w201new&t=5'), 'the rebuilt link uses the current watch address');
            assert.ok(!watched.includes('/c/201?t=5'), 'the old numbered link is gone');
        } finally { live.setClip201WatchId(null); }
        // Creator-only chapters at COLD build (00:58): automatic memories gone and only
        // saved creator chapters exist -- the cold rebuild must seed the clip's moment
        // candidates (serve-time rebuilds only run for seeded checks).
        live.setVod101NoMemories(true);
        try {
            const expire = async () => { const realNow = Date.now; Date.now = () => realNow() + 11 * 60 * 1000; try { await getVideo('/sitemap.xml'); } finally { Date.now = realNow; } };
            const pollFor = async (needle) => { for (let i = 0; i < 80; i++) { const text = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&'); if (text.includes(needle)) return text; await new Promise((r) => setTimeout(r, 300)); } return null; };
            await expire();
            let goneMap = null;
            for (let i = 0; i < 80 && !goneMap; i++) {
                const text = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
                if (!text.includes('/c/201?t=')) goneMap = text;
                else await new Promise((r) => setTimeout(r, 300));
            }
            assert.ok(goneMap, 'no automatic chapters and none saved: the clip moments are gone after the cold rebuild');
            assert.ok(!goneMap.includes('/v/101?t='), 'and the recording moments are gone too when no chapter source exists (01:39)');
            const saverCold = t.network.addUser('bossCold', { role: 'admin' });
            const coldHeaders = { Cookie: t.signIn(saverCold), Origin: 'https://openvibe.video', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' };
            const savedCold = await request(t.base, '/v/101/chapters', 'openvibe.video', { method: 'POST', headers: coldHeaders, body: new URLSearchParams({ chapters_text: '0:00 Saved opener\n0:12 Saved twelve' }).toString() });
            assert.strictEqual(savedCold.status, 302, `creator chapters saved for the cold build (${savedCold.status})`);
            // Saved AFTER that snapshot was built: the seeded probe picks the chapters up
            // at serve time, inside the same snapshot's life -- no rebuild required (01:55).
            const probedMap = await pollFor('/v/101?t=12');
            assert.ok(probedMap, 'creator chapters saved after the snapshot appear at serve time via the seeded probe');
            await expire();
            const coldBuilt = await pollFor('/c/201?t=7');
            assert.ok(coldBuilt, 'creator-only chapters seed clip moments at cold build');
            assert.ok(coldBuilt.includes('/v/101?t=12'), 'and the recording moment at cold build');
            await request(t.base, '/v/101/chapters', 'openvibe.video', { method: 'POST', headers: coldHeaders, body: new URLSearchParams({ chapters_text: '' }).toString() });
        } finally { live.setVod101NoMemories(false); }
        // Creator-edited chapters (00:45): saved chapters are the current chapter source
        // for BOTH the recording's moments and the clip's rebased links.
        const saver = t.network.addUser('boss', { role: 'admin' });   // staff may edit chapters; the fake VOD carries no creator subject
        const saverHeaders = { Cookie: t.signIn(saver), Origin: 'https://openvibe.video', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' };
        const saved = await request(t.base, '/v/101/chapters', 'openvibe.video', { method: 'POST', headers: saverHeaders, body: new URLSearchParams({ chapters_text: '0:00 Saved opener\n0:12 Saved twelve' }).toString() });
        assert.strictEqual(saved.status, 302, `the owner saves creator chapters (${saved.status})`);
        const savedMap = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
        assert.ok(savedMap.includes('/v/101?t=12'), 'the recording moment rebuilds from creator chapters');
        assert.ok(!savedMap.includes('/v/101?t=10'), 'the automatic recording moment is gone');
        assert.ok(savedMap.includes('/c/201?t=7'), 'the clip link rebuilds from creator chapters (12-5)');
        assert.ok(!savedMap.includes('/c/201?t=5'), 'the automatic clip link is gone');
        await request(t.base, '/v/101/chapters', 'openvibe.video', { method: 'POST', headers: saverHeaders, body: new URLSearchParams({ chapters_text: '' }).toString() });
        const clearedMap = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
        assert.ok(clearedMap.includes('/v/101?t=10') && clearedMap.includes('/c/201?t=5'), 'cleared: automatic moments serve again');
        // Deadline (21:44): detail reads that stall past the serve deadline drop their moments
        // instead of holding the sitemap open.
        live.setDetailSlowMs(3000);
        try {
            const started = Date.now();
            const slowText = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            assert.ok(Date.now() - started < 2500, 'the sitemap answers at the deadline, not when stalled reads finish');
            assert.ok(!slowText.includes('/c/201?t=5') && !slowText.includes('/v/101?t=10'), 'rows unverified by the deadline drop from this serve');
        } finally { live.setDetailSlowMs(0); }
    });

    await check('warmed moments use the final clip eligibility, watch address and clip/VOD artwork', async () => {
        const read = async () => (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
        const clipMoment = '/c/201?t=5';
        const vodMoment = '/v/101?t=10';
        const entry = (map, loc) => map.split('<url>').find((u) => u.includes(loc)) || '';
        // Both current chapter requests are held, so the initial reads of clip 201 and VOD 101
        // have already answered. Same-window changes apply before either final authority read.
        const duringChapters = async (change) => {
            const gate = pauseAfter(2);
            live.setBeforeVod101Memories(gate.enter);
            const pending = read();
            try {
                await gate.started('the recording and clip both entered chapter resolution');
                change();
            } finally {
                live.setBeforeVod101Memories(null);
                gate.release();
            }
            return pending;
        };
        const warm = await read();
        assert.ok(entry(warm, clipMoment) && entry(warm, vodMoment), 'both moments exist before the change');

        try {
            let xml = await duringChapters(() => live.setClip201Visibility('unlisted'));
            assert.ok(!entry(xml, clipMoment), 'an unlisted clip loses its moment without a window change');
            assert.ok(entry(xml, vodMoment), 'the still-public VOD is not suppressed');
            live.setClip201Visibility(null);

            xml = await duringChapters(() => live.setClip201Auto(true));
            assert.ok(!entry(xml, clipMoment), 'a clip newly marked AI-generated loses its moment');
            live.setClip201Auto(false);

            xml = await duringChapters(() => live.setClip201WatchId('w201during'));
            assert.ok(!entry(xml, clipMoment) && !entry(xml, '/watch?v=w201during&t=5'), 'a changing watch address omits the unresolved clip moment');
            assert.ok(entry(await read(), '/watch?v=w201during&t=5'), 'the next stable request uses the new address');
            live.setClip201WatchId(null);

            live.setClip201Thumb('https://openvibe.media/t/final-gate-clip.jpg');
            live.setVod101Thumb('https://openvibe.media/t/final-gate-vod.jpg');
            const withArt = await read();
            assert.ok(entry(withArt, clipMoment).includes('final-gate-clip.jpg'));
            assert.ok(entry(withArt, vodMoment).includes('final-gate-vod.jpg'));
            xml = await duringChapters(() => {
                live.setClip201Thumb(null);
                live.setVod101Thumb(null);
            });
            assert.ok(entry(xml, clipMoment) && !entry(xml, clipMoment).includes('<image:image>'), 'a public clip remains listed without removed artwork');
            assert.ok(entry(xml, vodMoment) && !entry(xml, vodMoment).includes('<image:image>'), 'a public VOD remains listed without removed artwork');
        } finally {
            live.setClip201Visibility(null);
            live.setClip201Auto(false);
            live.setClip201WatchId(null);
            live.setClip201Thumb(null);
            live.setVod101Thumb(undefined);
        }
    });

    await check('the sitemap carries listed uploads\' chapter moments, and no moment whose audience is not public (M49)', async () => {
        const kim = t.network.addUser('kim');
        const sam = t.network.addUser('sam');
        const make = async (cookie, title) => {
            const sameSite = { Cookie: cookie, Origin: 'https://openvibe.video', 'Sec-Fetch-Site': 'same-origin' };
            const start = await request(t.base, '/api/v1/videos', 'openvibe.video', { method: 'POST', body: JSON.stringify({ title, size: 10, content_type: 'video/mp4', name: 'v.mp4', visibility: 'public' }), headers: sameSite });
            const id = JSON.parse(start.text).upload.id;
            await request(t.base, `/api/v1/videos/${id}/parts/1`, 'openvibe.video', { method: 'PUT', body: Buffer.alloc(10, 1), headers: { ...sameSite, 'Content-Type': 'application/octet-stream' } });
            await request(t.base, `/api/v1/videos/${id}/complete`, 'openvibe.video', { method: 'POST', headers: sameSite });
            return id;
        };
        const db = t.ctx.s.db;
        const pubId = await make(t.signIn(kim), 'Moment stairs');
        const linkId = await make(t.signIn(sam), 'Moment hills');
        for (let i = 0; i < 60; i++) { const n = await db.maybe("SELECT count(*)::int AS n FROM video_uploads WHERE status <> 'ready'"); if (!n || !n.n) break; await new Promise((r) => setTimeout(r, 50)); }
        const aiRow = (id) => db.query(`INSERT INTO video_upload_ai (upload_id, status, attempts, overview, chapters, segments, highlights, language, updated_at) VALUES ($1, 'done', 1, '', $2, '[]', '[]', 'en', '2026-01-01T00:00:00.000Z') ON CONFLICT (upload_id) DO UPDATE SET status = 'done', chapters = $2, updated_at = EXCLUDED.updated_at`, [id, JSON.stringify([{ start: 0, title: 'Opening' }, { start: 30, title: 'The middle' }])]);
        await aiRow(pubId);
        await aiRow(linkId);
        await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [linkId]);
        await t.ctx.sharing.register(`user:${sam.subject}`, 'video', linkId, 'link');
        const map = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
        const watchOf = async (id) => (await db.maybe('SELECT watch_id FROM video_uploads WHERE id = $1', [id])).watch_id;
        const pubAt = (await watchOf(pubId)) ? `/watch?v=${await watchOf(pubId)}` : `/u/${pubId}`;
        const linkAt = (await watchOf(linkId)) ? `/watch?v=${await watchOf(linkId)}` : `/u/${linkId}`;
        const sep = (at) => (at.includes('?') ? '&' : '?');
        assert.ok(map.includes(`<loc>https://openvibe.video${pubAt}${sep(pubAt)}t=30</loc>`), 'the public upload\'s chapter moment is in the sitemap');
        // The channel entry only exists from a build that saw the upload: expire the warm
        // snapshot and poll for the rebuilt one carrying it.
        { const realNow = Date.now; Date.now = () => realNow() + 11 * 60 * 1000; try { await getVideo('/sitemap.xml'); } finally { Date.now = realNow; } }
        let channelMap = '';
        for (let i = 0; i < 60 && !channelMap.includes('<loc>https://openvibe.video/@kim</loc>'); i++) { channelMap = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&'); if (!channelMap.includes('<loc>https://openvibe.video/@kim</loc>')) await new Promise((r) => setTimeout(r, 250)); }
        assert.ok(channelMap.includes('<loc>https://openvibe.video/@kim</loc>'), 'the upload-only channel entry is in the sitemap while its upload is public');
        assert.ok(!map.includes(`${linkAt}${sep(linkAt)}t=`), 'a link-audience upload contributes no moments, legacy bit notwithstanding');
        // Immediate revoke-serve (20:53): the cached XML was just built with the moment in it;
        // demoting the share takes it out of the very next serve, no rebuild waited for.
        await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [pubId]);
        await t.ctx.sharing.register(`user:${kim.subject}`, 'video', pubId, 'link');
        const revokedRes = await getVideo('/sitemap.xml');
        const revokedMap = revokedRes.text.replace(/&amp;/g, '&');
        assert.ok(!revokedMap.includes(`${pubAt}${sep(pubAt)}t=`), 'a moment revoked after the build leaves the next serve at once');
        assert.ok(!revokedMap.includes(`<loc>https://openvibe.video${pubAt}</loc>`), 'warm revocation takes the watch URL out too, not only its moments');
        assert.ok(!revokedMap.includes('<loc>https://openvibe.video/@kim</loc>'), 'and the upload-only channel leaves in the same answer (one visibility snapshot for watch, channel and moments, 11:20)');
        assert.ok(/max-age=0/.test(revokedRes.headers['cache-control'] || '') && !/max-age=[1-9]/.test(revokedRes.headers['cache-control'] || ''), `the sitemap serves with zero cache lifetime, never an hour (got ${revokedRes.headers['cache-control']})`);
        await db.query("DELETE FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [pubId]);
        const restoredMap = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
        assert.ok(restoredMap.includes(`<loc>https://openvibe.video${pubAt}${sep(pubAt)}t=30</loc>`), 'public again: the moment is served again (cache untouched)');
        // Removal (11:31): rebuild once so the warm cache carries the watch entry again, then
        // remove the upload exactly as uploads.js does (state only, share untouched) and serve:
        // watch, channel and moments all leave in the same answer -- a verdict read from the
        // cached row would still see public share+visibility and keep emitting them.
        { const realNow = Date.now; Date.now = () => realNow() + 11 * 60 * 1000; try { await getVideo('/sitemap.xml'); } finally { Date.now = realNow; } }
        let rebuiltPub = '';
        for (let i = 0; i < 60 && !rebuiltPub.includes(`<loc>https://openvibe.video${pubAt}</loc>`); i++) { rebuiltPub = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&'); if (!rebuiltPub.includes(`<loc>https://openvibe.video${pubAt}</loc>`)) await new Promise((r) => setTimeout(r, 250)); }
        assert.ok(rebuiltPub.includes(`<loc>https://openvibe.video${pubAt}</loc>`), 'the rebuilt cache carries the watch entry again');
        await db.query("UPDATE video_uploads SET state = 'removed' WHERE id = $1", [pubId]);
        const removedMap = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
        assert.ok(!removedMap.includes(`<loc>https://openvibe.video${pubAt}</loc>`), 'a removed upload loses its watch URL on the very next serve');
        assert.ok(!removedMap.includes(`${pubAt}${sep(pubAt)}t=`), 'and its chapter moments');
        assert.ok(!removedMap.includes('<loc>https://openvibe.video/@kim</loc>'), 'and its upload-only channel entry');
    });

    await check('the serve rechecks the exact candidate ids, not a second top-500 (11:40)', async () => {
        // 500 public uploads plus one newer private: the build's latest(500) still carries
        // every public watch entry, and the serve-time recheck must verdict those exact ids --
        // a second audience-blind top-500 scan would push the oldest public upload out and
        // drop its watch URL.
        const db = t.ctx.s.db;
        const owner = t.network.addUser('boundary');
        const idOf = (i) => `vup_T${String(i).padStart(6, '0')}`;
        const ins = (id, visibility) => db.query(`INSERT INTO video_uploads (id, watch_id, owner, owner_username, title, description, visibility, media_vod_id, content_type, size_bytes, part_size, parts_expected, parts_received, status, state, created_at, updated_at, ready_at) VALUES ($1, NULL, $2, 'boundary', $3, '', $4, NULL, 'video/mp4', 10, 10, 1, 1, 'ready', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`, [id, `user:${owner.subject}`, `Boundary ${id}`, visibility]);
        try {
            for (let i = 1; i <= 500; i++) await ins(idOf(i), 'public');
            await ins(idOf(501), 'private');
            // Expire once (M50's pattern), then poll on the real clock: holding the mock
            // through the polls would stamp the client catalog cache in the future and
            // poison later checks' list reads.
            { const realNow = Date.now; Date.now = () => realNow() + 11 * 60 * 1000; try { await getVideo('/sitemap.xml'); } finally { Date.now = realNow; } }
            const oldest = `<loc>https://openvibe.video/u/${idOf(1)}</loc>`;
            let map = '';
            for (let i = 0; i < 60 && !map.includes(oldest); i++) { map = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&'); if (!map.includes(oldest)) await new Promise((r) => setTimeout(r, 250)); }
            assert.ok(map.includes(oldest), 'the oldest of 500 public uploads keeps its watch entry with a newer private upload present');
            assert.ok(!map.includes(`/u/${idOf(501)}</loc>`), 'and the private newest upload has no entry');
        } finally {
            await db.query("DELETE FROM video_uploads WHERE id LIKE 'vup_T0%'");
            // Settle the cache past the deletion before later checks: expire once and poll
            // until the boundary entries are gone, so no stale in-flight build (joined by a
            // later check's expire) can serve a snapshot from before its uploads existed.
            { const realNow = Date.now; Date.now = () => realNow() + 11 * 60 * 1000; try { await getVideo('/sitemap.xml'); } finally { Date.now = realNow; } }
            for (let i = 0; i < 60; i++) { const text = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&'); if (!text.includes(`/u/${idOf(1)}</loc>`)) break; await new Promise((r) => setTimeout(r, 250)); }
        }
    });

    await check('wall-clock and relative ?t= redirect to the numeric offset (M51)', async () => {
        const wall = await getVideo('/v/101?t=2026-10-12T09%3A30%3A10Z');
        assert.strictEqual(wall.status, 302, 'an ISO t= redirects instead of rendering');
        assert.strictEqual(wall.headers.location, '/v/101?t=10', 'to the numeric offset from the stream start');
        const rel = await getVideo('/v/101?t=-35s');
        assert.strictEqual(rel.status, 302);
        assert.strictEqual(rel.headers.location, '/v/101?t=10', '35 seconds before the end of the 45 second recording');
        const numeric = await getVideo('/v/101?t=10');
        assert.strictEqual(numeric.status, 200, 'plain seconds are never redirected');
        const bogus = await getVideo('/v/101?t=banana');
        assert.strictEqual(bogus.status, 200, 'an unparseable t= is the plain page, not an error');
        assert.ok(bogus.text.includes('<link rel="canonical" href="https://openvibe.video/v/101">'), 'and keeps the plain canonical');
        const clipRel = await getVideo('/c/201?t=-5s');
        assert.strictEqual(clipRel.status, 302);
        assert.strictEqual(clipRel.headers.location, '/c/201?t=5', 'relative in a clip counts from the clip\'s end');
        const clipWall = await getVideo('/c/201?t=2026-10-12T09%3A30%3A10Z');
        assert.strictEqual(clipWall.headers.location, '/c/201?t=5', 'wall-clock in a clip counts from the source stream start plus the clip start');
        // Bounds (re-check): a clip-relative duration is already item-relative, so a clip starting an
        // hour into its source still converts -5s; a wall-clock past the item's end never redirects.
        const lateClip = await getVideo('/c/207?t=-5s');
        assert.strictEqual(lateClip.status, 302, 'a late clip\'s relative t= still converts');
        assert.strictEqual(lateClip.headers.location, '/c/207?t=5', 'five seconds before its own end');
        const pastEnd = await getVideo('/v/101?t=2026-10-12T09%3A31%3A00Z');
        assert.strictEqual(pastEnd.status, 200, 'a wall-clock past the recording\'s end does not redirect');
        assert.ok(pastEnd.text.includes('<link rel="canonical" href="https://openvibe.video/v/101">'), 'and keeps the plain canonical');
        const clipPastEnd = await getVideo('/c/201?t=2026-10-12T09%3A30%3A20Z');
        assert.strictEqual(clipPastEnd.status, 200, 'a wall-clock past the clip\'s end does not redirect');
        // Bounds come from clipWindowOf (re-check): this clip's duration field says 100s but its window
        // ends 8s in, so -5s lands at 3 and a wall-clock at +15s in-clip is past the window's end.
        const lying = await getVideo('/c/208?t=-5s');
        assert.strictEqual(lying.status, 302);
        assert.strictEqual(lying.headers.location, '/c/208?t=3', 'relative counts from the window stop, not the lying duration');
        const lyingWall = await getVideo('/c/208?t=2026-10-12T09%3A30%3A20Z');
        assert.strictEqual(lyingWall.status, 200, 'a wall-clock beyond the window does not redirect, whatever the duration field says');
        // No mappable window (re-check 16:50): a clip with no valid start_time leaves both seek
        // forms on the plain page instead of falling back to source offset 0 or an unverified end.
        const noStartWall = await getVideo('/c/209?t=2026-10-12T09%3A30%3A05Z');
        assert.strictEqual(noStartWall.status, 200, 'a wall-clock on an unmappable clip does not redirect');
        assert.ok(noStartWall.text.includes('<link rel="canonical" href="https://openvibe.video/c/209">'), 'and keeps the plain canonical');
        const noStartRel = await getVideo('/c/209?t=-5s');
        assert.strictEqual(noStartRel.status, 200, 'a relative seek with no window does not redirect either (re-check 16:50)');
        assert.ok(noStartRel.text.includes('<link rel="canonical" href="https://openvibe.video/c/209">'), 'and keeps the plain canonical');
    });

    await check('an uploaded video carries a video entry in the sitemap, like recordings and clips (M52)', async () => {
        const kim = t.network.addUser('kim');
        const cookie = t.signIn(kim);
        const sameSite = { Cookie: cookie, Origin: 'https://openvibe.video', 'Sec-Fetch-Site': 'same-origin' };
        const make = async (title) => {
            const start = await request(t.base, '/api/v1/videos', 'openvibe.video', { method: 'POST', body: JSON.stringify({ title, size: 10, content_type: 'video/mp4', name: 'v.mp4', visibility: 'public' }), headers: sameSite });
            assert.strictEqual(start.status, 201, start.text);
            const id = JSON.parse(start.text).upload.id;
            await request(t.base, `/api/v1/videos/${id}/parts/1`, 'openvibe.video', { method: 'PUT', body: Buffer.alloc(10, 1), headers: { ...sameSite, 'Content-Type': 'application/octet-stream' } });
            await request(t.base, `/api/v1/videos/${id}/complete`, 'openvibe.video', { method: 'POST', headers: sameSite });
            const db = t.ctx.s.db;
            for (let i = 0; i < 80; i++) { const row = await db.maybe('SELECT status, thumbnail_url FROM video_uploads WHERE id = $1', [id]); if (row && row.status === 'ready' && row.thumbnail_url) break; await new Promise((r) => setTimeout(r, 50)); }
            return id;
        };
        const db = t.ctx.s.db;
        const withVideo = await make('Sitemap upload');
        const bare = await make('Sitemap bare');
        await db.query('UPDATE video_uploads SET thumbnail_url = NULL WHERE id = $1', [bare]);
        const row = await db.maybe('SELECT * FROM video_uploads WHERE id = $1', [withVideo]);
        const expire = async () => { const realNow = Date.now; Date.now = () => realNow() + 11 * 60 * 1000; try { await getVideo('/sitemap.xml'); } finally { Date.now = realNow; } };
        await expire();
        let map = '';
        for (let i = 0; i < 60 && !map.includes('<video:title>Sitemap upload</video:title>'); i++) { map = (await getVideo('/sitemap.xml')).text; if (!map.includes('<video:title>Sitemap upload</video:title>')) await new Promise((r) => setTimeout(r, 250)); }
        const entryOf = (watchId, id) => map.split('<url>').find((u) => u.includes((watchId ? `/watch?v=${watchId}` : `/u/${id}`).replace('&', '&amp;'))) || '';
        const entry = entryOf(row.watch_id, withVideo);
        assert.ok(entry.includes('<video:thumbnail_loc>'), 'the upload entry carries a video thumbnail');
        assert.ok(entry.includes(`<video:content_loc>https://openvibe.media/v/${row.media_vod_id}?raw=1</video:content_loc>`), 'and the Media file as its content');
        assert.ok(entry.includes('<video:title>Sitemap upload</video:title>'), 'and its title');
        const bareEntry = entryOf((await db.maybe('SELECT watch_id FROM video_uploads WHERE id = $1', [bare])).watch_id, bare);
        assert.ok(!bareEntry.includes('<video:'), 'a thumbnail-less upload stays a plain entry');
    });

    await check('a revoked upload leaves the sitemap once its Sharing audience is restricted (re-check 16:23)', async () => {
        const kim = t.network.addUser('kimRevoked');
        const cookie = t.signIn(kim);
        const sameSite = { Cookie: cookie, Origin: 'https://openvibe.video', 'Sec-Fetch-Site': 'same-origin' };
        const start = await request(t.base, '/api/v1/videos', 'openvibe.video', { method: 'POST', body: JSON.stringify({ title: 'Sitemap revoked', size: 10, content_type: 'video/mp4', name: 'v.mp4', visibility: 'public' }), headers: sameSite });
        assert.strictEqual(start.status, 201, start.text);
        const id = JSON.parse(start.text).upload.id;
        await request(t.base, `/api/v1/videos/${id}/parts/1`, 'openvibe.video', { method: 'PUT', body: Buffer.alloc(10, 1), headers: { ...sameSite, 'Content-Type': 'application/octet-stream' } });
        await request(t.base, `/api/v1/videos/${id}/complete`, 'openvibe.video', { method: 'POST', headers: sameSite });
        const db = t.ctx.s.db;
        for (let i = 0; i < 80; i++) { const row = await db.maybe('SELECT status, thumbnail_url FROM video_uploads WHERE id = $1', [id]); if (row && row.status === 'ready' && row.thumbnail_url) break; await new Promise((r) => setTimeout(r, 50)); }
        const row = await db.maybe('SELECT * FROM video_uploads WHERE id = $1', [id]);
        const expire = async () => { const realNow = Date.now; Date.now = () => realNow() + 11 * 60 * 1000; try { await getVideo('/sitemap.xml'); } finally { Date.now = realNow; } };
        const pollFor = async (needle) => { for (let i = 0; i < 60; i++) { const text = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&'); if (text.includes(needle)) return text; await new Promise((r) => setTimeout(r, 250)); } return null; };
        const titleLoc = '<video:title>Sitemap revoked</video:title>';
        await expire();
        const whilePublic = await pollFor(titleLoc);
        assert.ok(whilePublic, 'the upload is in the sitemap while effectively public');
        assert.ok(whilePublic.includes('/@kimRevoked</loc>'), 'its uploader has a channel entry while the upload is public');
        // Revoke in Sharing only: the legacy column still says public (the state latest() cannot see).
        const share = await db.maybe("SELECT audience FROM shares WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(id)]);
        assert.ok(share, 'the upload has a share row to revoke');
        await db.query("UPDATE shares SET audience = 'people' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(id)]);
        const still = await db.maybe('SELECT visibility FROM video_uploads WHERE id = $1', [id]);
        assert.strictEqual(still.visibility, 'public', 'the legacy column still says public after the Sharing revocation');
        // The very next request (no clock advance, no expiry) already excludes it: the warmed
        // sitemap revalidates its uploads against the current Sharing audience before serving,
        // and the answer itself revalidates at every cache (re-check 16:50).
        const immediate = await getVideo('/sitemap.xml');
        const immediateText = immediate.text.replace(/&amp;/g, '&');
        assert.ok(!immediateText.includes(titleLoc) && !immediateText.includes(`/u/${id}</loc>`) && !(row.watch_id && immediateText.includes(`/watch?v=${row.watch_id}</loc>`)), 'the revoked upload (title, thumbnail and entry) is gone on the very next request');
        assert.ok(!immediateText.includes('/@kimRevoked</loc>'), 'the uploader whose only video was revoked loses the /@name entry on the very next request');
        assert.ok(/max-age=0/.test(immediate.headers['cache-control'] || ''), 'the sitemap answer revalidates instead of advertising an hour at the edge');
        // The same revocation while a rebuild is already in flight: the answer must not be the joined
        // pre-revocation build (re-check 17:06). Slow detail calls park the build in enrichment, past
        // its Sharing verdicts, when the flip lands.
        await db.query("UPDATE shares SET audience = 'public' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(id)]);
        await expire();
        assert.ok(await pollFor(titleLoc), 'public again: the upload is back in the sitemap');
        live.setDetailSlowMs(4000);
        try {
            await expire();
            await db.query("UPDATE shares SET audience = 'people' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(id)]);
            const inflight = await getVideo('/sitemap.xml');
            const inflightText = inflight.text.replace(/&amp;/g, '&');
            assert.ok(!inflightText.includes(titleLoc) && !inflightText.includes(`/u/${id}</loc>`), 'a request joining the pre-revocation build does not serve its answer');
        } finally {
            live.setDetailSlowMs(0);
        }
        // A rebuild publishing DURING a passing verification must not swap the answer (re-check 17:19):
        // the pinned snapshot is served though the newer build (with a second public upload) landed meanwhile.
        await db.query("UPDATE shares SET audience = 'public' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(id)]);
        await expire();
        assert.ok(await pollFor(titleLoc), 'public again for the pinned-snapshot scenario');
        const kimB = t.network.addUser('kimSitemapB');
        const cookieB = t.signIn(kimB);
        const sameSiteB = { Cookie: cookieB, Origin: 'https://openvibe.video', 'Sec-Fetch-Site': 'same-origin' };
        const startB = await request(t.base, '/api/v1/videos', 'openvibe.video', { method: 'POST', body: JSON.stringify({ title: 'Sitemap second', size: 10, content_type: 'video/mp4', name: 'v.mp4', visibility: 'public' }), headers: sameSiteB });
        assert.strictEqual(startB.status, 201, startB.text);
        const idB = JSON.parse(startB.text).upload.id;
        await request(t.base, `/api/v1/videos/${idB}/parts/1`, 'openvibe.video', { method: 'PUT', body: Buffer.alloc(10, 1), headers: { ...sameSiteB, 'Content-Type': 'application/octet-stream' } });
        await request(t.base, `/api/v1/videos/${idB}/complete`, 'openvibe.video', { method: 'POST', headers: sameSiteB });
        for (let i = 0; i < 80; i++) { const rowB = await db.maybe('SELECT status, thumbnail_url FROM video_uploads WHERE id = $1', [idB]); if (rowB && rowB.status === 'ready' && rowB.thumbnail_url) break; await new Promise((r) => setTimeout(r, 50)); }
        const realMany = db.many;
        const gate = pauseAfter();
        let parked = false;
        let pinned;
        try {
            db.many = async (sql, params) => {
                const rows = await realMany.call(db, sql, params);
                if (!parked && String(sql).includes('WHERE u.id = ANY($1)')) {
                    parked = true;
                    await gate.enter();
                }
                return rows;
            };
            pinned = getVideo('/sitemap.xml');
            await gate.started('the pinned request reached its single upload verdict');
            await expire();
            assert.ok(await pollFor('Sitemap second'), 'the newer snapshot is published while the original verdict is parked');
            gate.release();
            const during = await pinned;
            const duringText = during.text.replace(/&amp;/g, '&');
            assert.ok(duringText.includes(titleLoc), 'the pinned snapshot (with the first upload) is served');
            assert.ok(!duringText.includes('Sitemap second'), 'though the newer build (with the second upload) published during the check');
        } finally {
            gate.release();
            db.many = realMany;
            if (pinned) await pinned;
        }
        const afterText = (await pollFor('Sitemap second')) || '';
        assert.ok(afterText.includes('Sitemap second'), 'the next request serves the newer snapshot');
    });

    await check('a mixed channel keeps only its Live items day once its newer upload is revoked (re-check 18:11)', async () => {
        const db = t.ctx.s.db;
        const expire = async () => { const realNow = Date.now; Date.now = () => realNow() + 11 * 60 * 1000; try { await getVideo('/sitemap.xml'); } finally { Date.now = realNow; } };
        const pollFor = async (needle, { expireWhileWaiting = false } = {}) => {
            for (let i = 0; i < 60; i++) {
                // A previous stale serve can have left a rebuild that sampled before the upload was ready.
                // Exercise a new TTL expiry while waiting for the post-publication sitemap generation.
                if (expireWhileWaiting) await expire();
                const text = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
                if (text.includes(needle)) return text;
                await new Promise((r) => setTimeout(r, 250));
            }
            return null;
        };
        const streamerDay = (xml) => { const m = /<loc>https:\/\/openvibe\.video\/@streamer<\/loc>(?:<lastmod>([^<]*)<\/lastmod>)?/.exec(xml || ''); return m && m[1] ? m[1] : null; };
        // The channel's own day first, from its Live items alone ('streamer' owns the public recording).
        await expire();
        const baseline = await pollFor('/@streamer</loc>');
        assert.ok(baseline, 'the streamer channel entry is in the sitemap');
        const itemDay = streamerDay(baseline);
        assert.ok(itemDay, 'the channel entry carries its Live items day');
        const kim = t.network.addUser('streamer');
        const cookie = t.signIn(kim);
        const sameSite = { Cookie: cookie, Origin: 'https://openvibe.video', 'Sec-Fetch-Site': 'same-origin' };
        const start = await request(t.base, '/api/v1/videos', 'openvibe.video', { method: 'POST', body: JSON.stringify({ title: 'Sitemap mixed channel', size: 10, content_type: 'video/mp4', name: 'v.mp4', visibility: 'public' }), headers: sameSite });
        assert.strictEqual(start.status, 201, start.text);
        const id = JSON.parse(start.text).upload.id;
        await request(t.base, `/api/v1/videos/${id}/parts/1`, 'openvibe.video', { method: 'PUT', body: Buffer.alloc(10, 1), headers: { ...sameSite, 'Content-Type': 'application/octet-stream' } });
        await request(t.base, `/api/v1/videos/${id}/complete`, 'openvibe.video', { method: 'POST', headers: sameSite });
        for (let i = 0; i < 80; i++) { const row = await db.maybe('SELECT status, thumbnail_url FROM video_uploads WHERE id = $1', [id]); if (row && row.status === 'ready' && row.thumbnail_url) break; await new Promise((r) => setTimeout(r, 50)); }
        // A newer day than the channel's Live items: while public, the upload advances the entry.
        await db.query("UPDATE video_uploads SET ready_at = '2026-12-25T00:00:00.000Z' WHERE id = $1", [id]);
        const advanced = await pollFor('/@streamer</loc><lastmod>2026-12-25</lastmod>', { expireWhileWaiting: true });
        assert.ok(advanced, 'while public, the upload advanced the mixed channel entry');
        // Sharing-only revocation (the legacy column still says public), then a request whose every
        // rebuild check keeps failing -- forced with a counter stub: rebuild verdicts pass this
        // upload, serve-time rechecks fail it, so the answer comes from the fail-closed fallback.
        await db.query("UPDATE shares SET audience = 'people' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(id)]);
        const realMany = t.ctx.s.db.many;
        try {
            // The serve-time verdict read disagrees with the pinned snapshot for this upload
            // (12:12): force its audience non-public in the verdict rows only.
            t.ctx.s.db.many = async (sql, params) => { const rows = await realMany(sql, params); if (String(sql).includes('share_audience') && Array.isArray(rows)) { const hit = rows.find((r) => String(r.id) === String(id)); if (hit) hit.share_audience = 'link'; } return rows; };
            const res = await getVideo('/sitemap.xml');
            const text = res.text.replace(/&amp;/g, '&');
            assert.ok(!text.includes(`/u/${id}</loc>`) && !text.includes('Sitemap mixed channel'), 'the revoked upload is gone');
            assert.strictEqual(streamerDay(text), itemDay, 'the mixed channel keeps only its Live items day, not the revoked upload\'s newer day');
        } finally {
            t.ctx.s.db.many = realMany;
            await db.query("UPDATE shares SET audience = 'public' WHERE service = 'mediahub' AND kind = 'video' AND resource_id = $1", [String(id)]);
        }
    });

    await check('a category page lists its recordings from Search, with the thumbnails Live has', async () => {
        const r = await getVideo('/category/gaming');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('<h1>Gaming</h1>'));
        assert.ok(r.text.includes('href="/v/101"') && r.text.includes('https://openvibe.media/t/101.jpg'), 'the recording, with its thumbnail');
        assert.match(r.text, /<meta name="robots" content="noindex/, 'one recording is too thin to index');
        assert.ok(r.text.includes('href="/category/music"'), 'the other categories');
        assert.strictEqual((await getVideo('/category/not-a-category')).status, 404);
        const map = (await getVideo('/sitemap.xml')).text;
        assert.match(map, /<loc>https:\/\/openvibe\.video\/category\/gaming<\/loc>/, 'a category with four or more recordings is in the sitemap');
        assert.ok(!map.includes('/category/music'), 'a category with one is not');
    });

    // #890 after main's categoryItems(): a category recording the Live catalog does not list is read from Live's
    // /api/vods/:id, and its card still names the channel in display spelling, on /category/:slug and /?category=.
    await check('a category recording read from Live keeps the display spelling on both category views', async () => {
        live.setMusicFallback(true);
        try {
            for (const p of ['/category/music', '/?category=music']) {
                const r = await getVideo(p);
                assert.strictEqual(r.status, 200, `${p}: ${r.text.slice(0, 200)}`);
                const card = r.text.split('<article class="ovv-card"').find((c) => c.includes('href="/v/104"'));
                assert.ok(card, `${p}: the recording Search lists is a card`);
                assert.match(card, /<a href="\/@streamer" data-ov-user="streamer">@Streamer<\/a>/, `${p}: the channel in display spelling, linked by its handle`);
            }
        } finally { live.setMusicFallback(false); }
    });

    await check('/search finds recordings, clips and uploads through Search, filters recordings by category, and pages one kind', async () => {
        const empty = await getVideo('/search');
        assert.strictEqual(empty.status, 200);
        assert.ok(empty.text.includes('<h1>Search videos</h1>') && empty.text.includes('href="/category/gaming"'), 'a search box and the categories');
        assert.doesNotMatch(empty.text, /<meta name="robots" content="noindex/);
        const r = await getVideo('/search?q=robot');
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /<meta name="robots" content="noindex/, 'results are not indexed');
        assert.ok(r.text.includes('href="/v/101"') && r.text.includes('https://openvibe.media/t/101.jpg'), 'the recording, with the thumbnail Live has');
        assert.ok(r.text.includes('href="/c/201"') && !r.text.includes('javascript:x'), 'the clip; a malformed id is dropped');
        assert.ok(!r.text.includes('Gone upload'), 'an upload Search still lists but Video does not have publicly is left out');
        assert.ok(r.text.includes('href="/search?q=robot&amp;type=vod"') && r.text.includes('More stream recordings'), 'more of one kind');
        assert.ok(r.text.includes('href="/search?q=robot&amp;type=vod&amp;category=gaming"') && !r.text.includes('category=nope'), 'known categories only');
        const one = await getVideo('/search?q=robot&type=vod&category=gaming');
        assert.match(one.text, /href="\/search\?q=robot&amp;type=vod&amp;category=gaming"[^>]*aria-current="true"/);
        assert.ok(one.text.includes('after=page2') && one.text.includes('More results'), 'the next page');
        const none = await getVideo('/search?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E');
        assert.ok(none.text.includes('Nothing matched') && !none.text.includes('<script>alert(1)'), 'nothing found, and the words are escaped');
    });

    // Plan card 83 (PLATFORM-04): the "Categories" crumb on a category page and "browse by category" on an empty search
    // pointed at /#categories, and the home page has no such section, so both landed at the top of the feed. Follow each
    // same-site link with a #part to the page it names and check the part is there.
    await check('the links to all categories land on a page that lists them', async () => {
        for (const from of ['/category/gaming', '/search?q=nothing-matches-this']) {
            const r = await getVideo(from);
            assert.strictEqual(r.status, 200, from);
            const links = [...r.text.matchAll(/href="(\/[^"#]*)#([A-Za-z][\w-]*)"/g)].map((m) => ({ path: m[1], part: m[2] }));
            assert.ok(links.some((l) => l.part === 'categories'), `${from} links to the categories`);
            for (const l of links) {
                const to = await getVideo(l.path);
                assert.strictEqual(to.status, 200, `${from} -> ${l.path}`);
                assert.ok(to.text.includes(`id="${l.part}"`), `${from} -> ${l.path}#${l.part} lands on that part`);
            }
        }
        const list = (await getVideo('/search')).text;
        assert.match(list, /<section class="ovv-section" id="categories"[^>]*>.*href="\/category\/gaming"/s, 'the list holds the categories');
        assert.ok(!(await getVideo('/category/gaming')).text.includes('/#categories'), 'no link to the home page\'s missing part');
    });

    // The bar (2026-10-28): the places with icons (the phone app bar), Playlists under More, Search is the magnifier
    // (this site's search first); the page without JavaScript keeps its Search link.
    await check('the navbar names the site\'s places: Videos, Upload, Record, Your videos, and Playlists under More; Search is the magnifier', async () => {
        const home = (await getVideo('/')).text;
        assert.match(home, /"links":\[\{"label":"Videos","href":"\/","icon":"play","active":true\},\{"label":"Search","href":"\/search","icon":"search","hidden":true,"active":false\},\{"label":"Upload","href":"\/upload","icon":"upload","active":false\},\{"label":"Record","href":"\/record","icon":"video","active":false\},\{"label":"Your videos","short":"Yours","href":"\/me\/videos","icon":"film","active":false\},\{"label":"Playlists","href":"\/playlists","icon":"steps","more":true,"active":false\}\]/);
        assert.ok(/"appBar":true/.test(home) && /"search":\{"page":"\/search","label":"OpenVibe.Video"\}/.test(home), 'the app bar, and the magnifier offers Video\'s search first');
        assert.ok(home.includes('data-ov-server-nav="true"') && home.includes('href="/playlists"') && home.includes('href="/search"'), 'the no-JS server nav links Playlists and Search too');
    });

    await check('/updates: the shared update log on the video host, one heading, in the sitemap', async () => {
        const r = await getVideo('/updates');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('<h1>What shipped on OpenVibe.Video</h1>') && r.text.includes('data-ov-shipped="log" data-service="media-hub"'));
        assert.strictEqual((r.text.match(/<h1[\s>]/g) || []).length, 1);
        assert.match(r.text, /<script src="\/shared\/shipped\.js\?v=[0-9a-f]+" defer><\/script>/);
        assert.match((await getVideo('/sitemap.xml')).text, /<loc>[^<]+\/updates<\/loc>/);
    });

    // 11-20: the walk of Live's feed takes ~5 s and crawlers come every ~15 minutes, so nearly every one waited (p95 8.4 s).
    await check('an expired sitemap is served at once while the next is built behind it', async () => {
        const first = (await getVideo('/sitemap.xml')).text;
        const realNow = Date.now;
        liveFeedSlowMs = 1500;
        Date.now = () => realNow() + 11 * 60 * 1000;   // past the sitemap's ten minutes and the Live client's stale window
        try {
            const t0 = realNow();
            const r = await getVideo('/sitemap.xml');
            const took = realNow() - t0;
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.text, first, 'the last one');
            assert.ok(took < 1000, `not waiting for the walk (${took} ms)`);
        } finally { Date.now = realNow; liveFeedSlowMs = 0; }
    });

    await check('the sitemap lists public items and leaves the unlisted VOD out', async () => {
        const r = await getVideo('/sitemap.xml');
        assert.match(r.text, /<loc>https:\/\/openvibe\.video\/<\/loc><lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/, 'the home, dated by the newest item');
        assert.match(r.text, /<loc>https:\/\/openvibe\.video\/v\/101<\/loc><lastmod>2026-10-12<\/lastmod>/, 'a recording, dated');
        assert.match(r.text, /<loc>https:\/\/openvibe\.video\/@streamer<\/loc>/, 'its channel');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('https://openvibe.video/v/101'));
        assert.ok(r.text.includes('https://openvibe.video/c/201'));
        assert.ok(!r.text.includes('/v/102'));
    });

    await check('a recording nobody wrote about gets a description of its own, not the site tagline', async () => {
        const r = await getVideo('/v/104');
        assert.strictEqual(r.status, 200);
        const want = 'Stream recording by @streamer on OpenVibe.Live: 5 minutes, Oct 12, 2026. Watch with AI captions and chapters on OpenVibe.Video.';
        assert.ok(r.text.includes(`<meta name="description" content="${want}">`), r.text.slice(0, 1500));
        assert.ok(!r.text.includes('content="noindex'), 'five minutes is indexable');
        const clip = await getVideo('/c/201');
        assert.ok(clip.text.includes('<meta name="description" content="A clip overview">'), 'written text still wins');
    });

    await check('a short recording with nothing written about it is noindex and out of the sitemap', async () => {
        const r = await getVideo('/v/106');
        assert.strictEqual(r.status, 200, 'it still plays');
        assert.ok(r.text.includes('<meta name="robots" content="noindex">'));
        assert.ok(r.text.includes('content="Stream recording by @streamer on OpenVibe.Live: 20 seconds, Oct 12, 2026.'));
        const map = (await getVideo('/sitemap.xml')).text;
        assert.ok(!map.includes('/v/110<'), 'the 10-second feed item with no text is left out');
        assert.ok(map.includes('/v/109<'), 'a short one with a description stays');
    });

    await check('the sitemap carries a video entry for each listed recording and clip', async () => {
        // Isolation from the M50 check above (ported from #720): its thumbnail overrides are
        // cleared, but a built snapshot can still carry them -- expire and poll for a rebuild.
        live.setClip201Thumb(null);
        live.setClipFeedThumb(null);
        const nowRealIsolation = Date.now;
        try {
            Date.now = () => nowRealIsolation() + 22 * 60 * 1000;
            await getVideo('/sitemap.xml');
        } finally { Date.now = nowRealIsolation; }
        let map = '';
        for (let i = 0; i < 50 && !map; i++) {
            const text = (await getVideo('/sitemap.xml')).text;
            const entry = text.split('<url>').find((x) => x.includes('<loc>https://openvibe.video/c/201</loc>')) || '';
            if (entry && !entry.includes('<image:image>') && !entry.includes('<video:video>')) map = text;
            else await new Promise((r) => setTimeout(r, 300));
        }
        assert.ok(map, 'a rebuilt sitemap without the M50 thumbnail overrides');
        assert.ok(map.includes('xmlns:video="http://www.google.com/schemas/sitemap-video/1.1"'));
        assert.ok(map.includes('xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"'));
        assert.ok(!map.includes('<video:live>'), 'recordings and clips are not currently live');
        assert.ok(map.includes('<loc>https://openvibe.video/v/101</loc><lastmod>2026-10-12</lastmod>'
            + '<image:image><image:loc>https://openvibe.media/t/101.jpg?w=640&amp;fmt=webp</image:loc></image:image>'
            + '<video:video><video:thumbnail_loc>https://openvibe.media/t/101.jpg?w=640&amp;fmt=webp</video:thumbnail_loc>'
            + '<video:title>A public recording</video:title><video:description>A public stream</video:description>'
            + '<video:content_loc>https://openvibe.media/v/101?raw=1</video:content_loc><video:duration>45</video:duration><video:view_count>100</video:view_count>'
            + '<video:publication_date>2026-10-12T10:00:00.000Z</video:publication_date><video:uploader info="https://openvibe.video/@streamer">streamer</video:uploader></video:video></url>'), map);
        assert.ok(map.includes('<loc>https://openvibe.video/c/201</loc><lastmod>2026-10-12</lastmod></url>'), 'a clip without a thumbnail has no video entry');
        // Every entry with a video thumbnail carries that thumbnail as <image:image> on the same entry (SEO-17); a
        // chapter-moment entry may carry the item's thumbnail without a <video:video> of its own (20:14); any other
        // entry with nothing to show carries no image either.
        const entries = [...map.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((m) => m[1]);
        assert.ok(entries.some((body) => body.includes('<video:thumbnail_loc>')));
        for (const body of entries) {
            const thumb = /<video:thumbnail_loc>([^<]+)<\/video:thumbnail_loc>/.exec(body);
            const image = /<image:image><image:loc>([^<]+)<\/image:loc><\/image:image>/.exec(body);
            const loc = /<loc>([^<]+)<\/loc>/.exec(body);
            if (thumb) assert.deepStrictEqual(image && image[1], thumb[1], `the image is the video's own thumbnail: ${body.slice(0, 160)}`);
            else if (image) assert.ok(loc && /\?t=\d/.test(loc[1]) && /^https:/.test(image[1]), `an image without a video entry only rides a chapter-moment entry, https: ${body.slice(0, 160)}`);
        }
    });

    await check('RSS and Atom feeds list the newest public videos, with cache validators, head links and llms Feeds line', async () => {
        feedExtra = true;
        try {
            const rss = await getVideo('/feed.xml');
            assert.strictEqual(rss.status, 200, rss.text);
            assert.match(rss.headers['content-type'], /^application\/rss\+xml/);
            assert.strictEqual(rss.headers['cache-control'], 'public, max-age=300');
            assert.ok(rss.headers.etag, 'RSS has an ETag');
            assert.match(rss.text, /<rss version="2\.0"/);
            assert.match(rss.text, /<title>A public recording<\/title><link>https:\/\/openvibe\.video\/v\/101<\/link>/);
            assert.match(rss.text, /<guid isPermaLink="false">urn:openvibe\.video:vod:101<\/guid>/);
            assert.match(rss.text, /<description>A public stream<\/description><pubDate>/);
            assert.ok(!rss.text.includes('An unlisted recording') && !rss.text.includes('A private recording') && !rss.text.includes('A private clip'), 'non-public items stay out');
            const atom = await getVideo('/feed.atom');
            assert.strictEqual(atom.status, 200, atom.text);
            assert.match(atom.headers['content-type'], /^application\/atom\+xml/);
            assert.strictEqual(atom.headers['cache-control'], 'public, max-age=300');
            assert.ok(atom.headers.etag, 'Atom has an ETag');
            assert.match(atom.text, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/);
            assert.match(atom.text, /<title>A clip<\/title><link href="https:\/\/openvibe\.video\/c\/201"\/>/);
            assert.ok(atom.text.indexOf('A clip') < atom.text.indexOf('A public recording'), 'newest first');
            const cached = await request(t.base, '/feed.atom', 'openvibe.video', { headers: { 'If-None-Match': atom.headers.etag } });
            assert.strictEqual(cached.status, 304, 'If-None-Match revalidates with 304');
            for (const p of ['/', '/category/gaming']) {
                const page = await getVideo(p);
                assert.ok(page.text.includes('<link rel="alternate" type="application/rss+xml" title="OpenVibe.Video: newest videos (RSS)" href="/feed.xml">'), `${p}: RSS head link`);
                assert.ok(page.text.includes('<link rel="alternate" type="application/atom+xml" title="OpenVibe.Video: newest videos (Atom)" href="/feed.atom">'), `${p}: Atom head link`);
            }
            const llms = (await getVideo('/llms.txt')).text;
            assert.ok(llms.includes('- [Feeds](https://openvibe.video/feed.xml): RSS and Atom (https://openvibe.video/feed.atom) for the newest public videos'), llms);            const driveRss = await request(t.base, '/feed.xml', 'openvibe.download');
            assert.strictEqual(driveRss.status, 200, driveRss.text);
            assert.match(driveRss.headers['content-type'], /^application\/rss\+xml/);
            const picsFeed = await request(t.base, '/feed.xml', 'openvibe.pics');
            assert.strictEqual(picsFeed.status, 404, 'Pics has no video feed');
            const driveHome = await t.get('/');
            assert.ok(driveHome.text.includes('<link rel="alternate" type="application/rss+xml" title="OpenVibe.MediaHub: newest videos (RSS)" href="/feed.xml">'), 'MediaHub home names the RSS feed');
            assert.ok(driveHome.text.includes('<link rel="alternate" type="application/atom+xml" title="OpenVibe.MediaHub: newest videos (Atom)" href="/feed.atom">'), 'MediaHub home names the Atom feed');

        } finally { feedExtra = false; }
    });

    await check('robots.txt and llms.txt answer on the video host', async () => {
        const robots = await getVideo('/robots.txt');
        assert.strictEqual(robots.status, 200);
        assert.ok(robots.text.includes('https://openvibe.video/sitemap.xml'));
        const llms = await getVideo('/llms.txt');
        assert.strictEqual(llms.status, 200);
        assert.ok(llms.text.includes('# OpenVibe.Video'));
        // AGT-5: Video's own pages are linked at their Markdown twins, and the secondary links end in Optional.
        assert.match(llms.text, /\]\(https:\/\/openvibe\.video\/index\.md\)/, 'the home link is not its twin');
        assert.ok(llms.text.includes('\n## Optional\n'), 'no ## Optional section');
        // SEO-33: the same, in full.
        const full = await getVideo('/llms-full.txt');
        assert.strictEqual(full.status, 200);
        assert.ok(full.text.startsWith('# OpenVibe.Video'));
        assert.match(full.text, /## About\n\n### OpenVibe\.Video\n/);
        assert.ok(full.text.length > 500, `${full.text.length} characters`);
    });

    await check('legal pages on the video host name openvibe.video', async () => {
        const terms = await getVideo('/terms');
        assert.strictEqual(terms.status, 200);
        assert.ok(terms.text.includes('openvibe.video'));
        assert.ok(terms.text.includes('OpenVibe.Video'));
    });

    await check('the drive routes 404 on the video host', async () => {
        assert.strictEqual((await getVideo('/files')).status, 404);
        assert.strictEqual((await getVideo('/api/v1/files')).status, 404);
    });

    await check("the drive's home on openvibe.download is unchanged", async () => {
        const r = await getDownload('/');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('private drive'));
    });

    await check('an answer whose playback_url is the playlist plays the file_url as the file, with the playlist for hls.js', async () => {
        const r = await getVideo('/v/105');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('src="https://openvibe.media/v/105"'), 'the file is the <video> source');
        assert.ok(r.text.includes('data-ovv-hls="https://openvibe.media/o/med_105/master.m3u8"'));
        assert.ok(r.text.includes('"contentUrl":"https://openvibe.media/v/105?raw=1"'), 'contentUrl is the file');
    });

    await check('the VOD page lists the chat replay with offsets, escaping and no private fields', async () => {
        const r = await getVideo('/v/101');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('Chat replay'));
        assert.ok(r.text.includes('data-ovv-at="5"'), 'the first message is 5 seconds in');
        assert.ok(r.text.includes('data-ovv-seek="5"'), 'the seek button carries the offset');
        assert.ok(r.text.includes('>0:05</button>'), 'the offset reads as the player shows it (m:ss under an hour)');
        assert.ok(r.text.includes('data-ovv-at="25"'), 'the second message is 25 seconds in');
        assert.ok(r.text.includes('>0:25</button>'));
        assert.ok(r.text.includes('Hello &lt;b&gt;world&lt;/b&gt;'), 'message text is escaped');
        assert.ok(!r.text.includes('Hello <b>world</b>'), 'raw HTML never appears');
        assert.ok(!r.text.includes('EARLY_MSG_XYZ'), 'message before the stream start is dropped');
        assert.ok(!r.text.includes('DELETED_MSG_XYZ'), 'deleted message is dropped');
        assert.ok(!r.text.includes('FILTERED_MSG_XYZ'), 'filtered message is dropped');
        assert.ok(!r.text.includes('SYSTEM_MSG_XYZ'), 'non-chat message is dropped');
        assert.ok(!r.text.includes('LATE_MSG_XYZ'), 'message after the end + 60 s is dropped');
        assert.ok(!r.text.includes('anon-PRIVATE'), 'anon ids never render');
        assert.ok(!r.text.includes('meta-PRIVATE'), 'metadata never renders');
        assert.ok(!r.text.includes('PRIVATE-COLOR'), 'colours never render');
        assert.ok(!r.text.includes('PRIVATE-ROLE'), 'roles never render');
        assert.ok(!r.text.includes('900002'), 'user ids never render');
        assert.ok(!r.text.includes('user_id'), 'user id field never renders');
    });

    await check('the chat replay caps at 1,000 messages and says how many were left out', async () => {
        const r = await getVideo('/v/104');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('The first 1,000 messages are shown here; the download has all 1,005.'), 'the cap note names the count');
        assert.strictEqual(countOccurrences(r.text, 'class="ovv-chat-row"'), 1000, 'exactly 1,000 rows render');
        assert.ok(r.text.includes('1005 messages'), 'the Download menu counts every message');
    });

    await check('More from a channel keeps going: the next recordings as cards, then the end (12-15, lazy infinite scroll)', async () => {
        const a = await getVideo('/@longchannel/more?offset=4&not=905');
        assert.strictEqual(a.status, 200);
        const j = JSON.parse(a.text);
        const titles = [...j.html.matchAll(/class="ovv-card-title"><a href="[^"]+">([^<]+)</g)].map((m) => m[1]);
        assert.deepStrictEqual(titles, ['Long 4', 'Long 6', 'Long 7', 'Long 8', 'Long 9'], 'the next six, without the one playing');
        assert.strictEqual(j.next, 10, 'where the page after starts');
        const b = JSON.parse((await getVideo('/@longchannel/more?offset=10')).text);
        assert.strictEqual((b.html.match(/class="ovv-card"/g) || []).length, 4, 'the last four');
        assert.strictEqual(b.next, null, 'and then the end');
        const p = JSON.parse((await getVideo('/@longchannel/more?offset=0')).text);
        assert.ok(!/Long 2</.test(p.html), 'a private recording never comes');
        assert.strictEqual((await getVideo('/@bad name/more')).status, 404);
        // A channel with nothing past what the page shows has no next page to ask for.
        assert.ok(!/data-ov-more=/.test((await getVideo('/v/101')).text), 'no more to load for a channel of one');
    });

    await check('the VOD page renders replies, targets, attachments, order and the Community link', async () => {
        const r = await getVideo('/v/101');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('Comments'));
        assert.ok(r.text.includes('Commenter'), 'author display name');
        assert.ok(r.text.includes('other_user'), 'username fallback for the author');
        assert.ok(r.text.includes('Nice &lt;b&gt;stream&lt;/b&gt;!'), 'comment text is escaped');
        assert.ok(!r.text.includes('Nice <b>stream</b>!'), 'raw comment HTML never appears');
        assert.ok(r.text.includes('1 more reply'), 'the remaining replies load separately');
        assert.ok(r.text.includes('class="ovc-target"'), 'the exact reply target is shown');
        assert.ok(r.text.includes('class="ovc-attach ovc-attach--image"'), 'the picture attachment is shown');
        assert.ok(r.text.includes('<time datetime='), 'a relative date is shown');
        assert.strictEqual(countOccurrences(r.text, 'class="ovc-comment"'), 5, 'top-level comments and first replies are rendered');
        assert.ok(r.text.includes('class="ovc-order"'), 'Top and Newest are server-rendered');
        assert.ok(r.text.includes('Sign in to comment.'), 'the signed-out composer spot has a sign-in action');
        assert.ok(r.text.includes('Discuss on OpenVibe.Community'));
        assert.ok(r.text.includes('href="https://openvibe.community/t/vod-101"'));
    });

    await check('a VOD with no comments says so on the sign-in line and keeps the Community link', async () => {
        const r = await getVideo('/v/102');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('Be the first to comment'));
        assert.ok(r.text.includes('href="https://openvibe.community/t/vod-102"'));
    });

    await check('VOD translation tracks: page advertises stored languages, ?lang= proxies Media, unknown language 404s (M35)', async () => {
        t.media.objects.set('med_01M35V0D101ABJECT000000001', {
            id: 'med_01M35V0D101ABJECT000000001', legacy_ref: 'legacy:live:vod:101',
            visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/webm', size_bytes: 10,
            content_hash: 'x', owner_subject: 'user:streamer1', filename: 'vod101.webm', created_at: '2026-10-12T10:00:00.000Z',
        });
        t.media.seedVodCaptions(101, 'es', 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHola a todos\n');
        t.media.seedVodCaptions(101, 'en-GB', 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nGday from the British track\n');
        t.media.seedVodCaptions(101, 'zh-Hant-TW', 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n大家好\n');
        const realLangs = t.ctx.videoAi.objectCaptionLangs;
        t.ctx.videoAi.objectCaptionLangs = async (objectId) => {
            assert.strictEqual(objectId, 'med_01M35V0D101ABJECT000000001', 'the probe asks for the resolved object');
            return [{ lang: 'en', source_lang: 'en' }, { lang: 'es', source_lang: 'en' }, { lang: 'en-GB', source_lang: 'en' }, { lang: 'zh-Hant-TW', source_lang: 'en' }];
        };
        try {
            const page = await getVideo('/v/101');
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('srclang="es"') && page.text.includes('/v/101/captions.vtt?lang=es'), 'the es track is advertised');
            assert.ok(page.text.includes('<track kind="captions" label="Transcript (AI)" src="/v/101/captions.vtt" default>'), 'the source track stays default');
            const es = await getVideo('/v/101/captions.vtt?lang=es');
            assert.strictEqual(es.status, 200, `the es track proxies (${es.status})`);
            assert.ok(es.text.includes('Hola a todos'));
            assert.strictEqual((await getVideo('/v/101/captions.vtt?lang=fr')).status, 404, 'an unstored language 404s, never relabelled');
            // Full-tag matching (05:45): a stored en-GB track is advertised and proxies
            // its own bytes -- never shadowed by the en source -- while an unstored
            // en-AU variant 404s instead of returning the English source.
            assert.ok(page.text.includes('srclang="en-GB"') && page.text.includes('/v/101/captions.vtt?lang=en-GB'), 'the stored en-GB track is advertised');
            const gb = await getVideo('/v/101/captions.vtt?lang=en-GB');
            assert.strictEqual(gb.status, 200, `the en-GB track proxies (${gb.status})`);
            assert.ok(gb.text.includes('Gday from the British track'), 'the en-GB track serves its own bytes, not the source');
            assert.strictEqual((await getVideo('/v/101/captions.vtt?lang=en-AU')).status, 404, 'an unstored en-AU variant 404s, never the English source');
            // Script+region end to end (06:13): Media accepts the same canonical tags
            // MediaHub advertises, so zh-Hant-TW proxies its own bytes and an unstored
            // multi-subtag ask fails closed -- never default captions under that label.
            assert.ok(page.text.includes('srclang="zh-Hant-TW"') && page.text.includes('/v/101/captions.vtt?lang=zh-Hant-TW'), 'the stored zh-Hant-TW track is advertised');
            const zh = await getVideo('/v/101/captions.vtt?lang=zh-Hant-TW');
            assert.strictEqual(zh.status, 200, `the zh-Hant-TW track proxies (${zh.status})`);
            assert.ok(zh.text.includes('大家好'), 'the zh-Hant-TW track serves its own bytes, not the default');
            assert.strictEqual((await getVideo('/v/101/captions.vtt?lang=zh-Hans-CN')).status, 404, 'an unstored multi-subtag language 404s');
            const en = await getVideo('/v/101/captions.vtt?lang=en');
            assert.strictEqual(en.status, 200);
            assert.ok(en.text.includes('Hi &amp; bye'), 'the source language serves the Live transcript');
            assert.ok(String(es.headers['cache-control']).includes('max-age=0') && !String(es.headers['cache-control']).includes('private') && !String(es.headers['cache-control']).includes('max-age=300'), 'an anonymous public translation revalidates on every serve (main policy), never fresh');
            assert.strictEqual((await getVideo('/v/101/captions.vtt?lang=../../etc')).status, 404, 'an invalid language tag 404s instead of returning source text (20:53)');
            // Revoked after warm-up (20:53): the fresh read stops every track for guests at once;
            // the owner keeps theirs, never shared-cached.
            live.setVod101Private(true);
            try {
                assert.strictEqual((await getVideo('/v/101/captions.vtt?lang=es')).status, 404, 'revoked: the translation track stops serving');
                assert.strictEqual((await getVideo('/v/101/captions.vtt')).status, 404, 'revoked: the source track stops serving');
                assert.strictEqual((await getVideo('/v/101/chapters.vtt')).status, 404, 'revoked: chapters stop serving');
                const owner = t.network.addUser('streamer');
                const own = await request(t.base, '/v/101/captions.vtt?lang=es', 'openvibe.video', { headers: { Cookie: t.signIn(owner) } });
                assert.strictEqual(own.status, 200, 'the owner still reads the translation of their private recording');
                assert.ok(String(own.headers['cache-control']).includes('private') && String(own.headers['cache-control']).includes('no-store'), 'a privileged track is never shared-cached');
            } finally { live.setVod101Private(false); }
            // Revoked during the translation fetch (21:52): the entry read saw public, the
            // bytes arrived after the revocation -- reauthorized at send, a guest gets
            // nothing and the owner keeps theirs, private.
            const realVodText = t.ctx.media.vodCaptionsText;
            t.ctx.media.vodCaptionsText = async (...a) => { live.setVod101Private(true); return realVodText(...a); };
            try {
                assert.strictEqual((await getVideo('/v/101/captions.vtt?lang=es')).status, 404, 'revoked during the fetch: no translated bytes for a guest');
                const owner2 = t.network.addUser('streamer');
                const own2 = await request(t.base, '/v/101/captions.vtt?lang=es', 'openvibe.video', { headers: { Cookie: t.signIn(owner2) } });
                assert.strictEqual(own2.status, 200, 'the owner reauthorizes at send and keeps their track');
                assert.ok(String(own2.headers['cache-control']).includes('private') && String(own2.headers['cache-control']).includes('no-store'), 'still never shared-cached');
            } finally { t.ctx.media.vodCaptionsText = realVodText; live.setVod101Private(false); }
            // Signed-out unlisted access (00:25): the entry gate is the page policy, so an
            // anonymous reader with the link gets captions and translations -- never
            // shared-cached, like every non-public serve.
            live.setVod101Unlisted(true);
            try {
                const unlisted = await getVideo('/v/101/captions.vtt');
                assert.strictEqual(unlisted.status, 200, 'signed-out unlisted captions serve');
                assert.ok(unlisted.text.includes('Hi &amp; bye'), 'the unlisted source track serves its transcript');
                assert.ok(String(unlisted.headers['cache-control']).includes('private') && String(unlisted.headers['cache-control']).includes('no-store'), 'unlisted is never shared-cached');
                const unlistedEs = await getVideo('/v/101/captions.vtt?lang=es');
                assert.strictEqual(unlistedEs.status, 200, 'signed-out unlisted translation serves');
                assert.ok(String(unlistedEs.headers['cache-control']).includes('private'), 'the unlisted translation is never shared-cached either');
            } finally { live.setVod101Unlisted(false); }
        } finally {
            t.ctx.videoAi.objectCaptionLangs = realLangs;
        }
    });

    await check('source_lang auto stays unknown: the verified source wins, the auto track stays a translation (06:26)', async () => {
        t.media.seedVodCaptions(101, 'fr', 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nBonjour le monde\n');
        const realLangs = t.ctx.videoAi.objectCaptionLangs;
        t.ctx.videoAi.objectCaptionLangs = async () => [{ lang: 'es', source_lang: 'auto' }, { lang: 'fr', source_lang: 'fr' }];
        try {
            const page = await getVideo('/v/101');
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('srclang="es"'), 'the auto Spanish track is advertised as a translation');
            assert.ok(!page.text.includes('srclang="fr"'), 'the verified French source is not advertised as a translation');
            const es = await getVideo('/v/101/captions.vtt?lang=es');
            assert.strictEqual(es.status, 200, `the Spanish track proxies (${es.status})`);
            assert.ok(es.text.includes('Hola a todos'), 'the stored Spanish track serves its own bytes, not the source transcript');
            const fr = await getVideo('/v/101/captions.vtt?lang=fr');
            assert.strictEqual(fr.status, 200);
            assert.ok(fr.text.includes('Hi &amp; bye'), 'the verified French source serves the Live transcript');
            assert.ok(!fr.text.includes('Bonjour le monde'), 'the source ask never proxies a stored track');
        } finally {
            t.ctx.videoAi.objectCaptionLangs = realLangs;
        }
    });

    await check('Clip caption tracks: page advertises source + stored languages, ?lang= proxies Media, unknown language 404s (M36)', async () => {
        t.media.objects.set('med_01M36C11P201ABJECT00000001', {
            id: 'med_01M36C11P201ABJECT00000001', legacy_ref: 'legacy:live:clip:201',
            visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/webm', size_bytes: 10,
            content_hash: 'x', owner_subject: 'user:clipper', filename: 'clip201.webm', created_at: '2026-10-12T10:00:00.000Z',
        });
        t.media.seedClipCaptions(201, 'es', 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHola a todos\n');
        // The track was generated against the CLIP stamp (Live #1546 -> AI -> Media's header),
        // which is not the source recording's stamp.
        const clipStamp = live.clip201Stamp();
        const vodStamp = 'a'.repeat(64);
        assert.ok(/^[0-9a-f]{64}$/.test(clipStamp) && clipStamp !== vodStamp, 'the fixture gives the clip and its VOD different stamps');
        t.media.seedClipCaptionRev(201, 'es', clipStamp);
        const realLangs = t.ctx.videoAi && t.ctx.videoAi.objectCaptionLangs;
        t.ctx.videoAi = t.ctx.videoAi || {};
        t.ctx.videoAi.objectCaptionLangs = async (objectId) => {
            assert.strictEqual(objectId, 'med_01M36C11P201ABJECT00000001', 'the probe asks for the resolved object');
            return [{ lang: 'en', source_lang: 'en' }, { lang: 'es', source_lang: 'en' }];
        };
        try {
            const page = await getVideo('/c/201');
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('<track kind="captions" label="Transcript (AI)" src="/c/201/captions.vtt" default>'), 'the source track is advertised');
            assert.ok(page.text.includes('srclang="es"') && page.text.includes('/c/201/captions.vtt?lang=es'), 'the es track is advertised');
            const es = await getVideo('/c/201/captions.vtt?lang=es');
            assert.strictEqual(es.status, 200, `the es track proxies (${es.status})`);
            assert.ok(es.text.includes('Hola a todos'));
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=fr')).status, 404, 'an unstored language 404s, never relabelled');
            const en = await getVideo('/c/201/captions.vtt?lang=en');
            assert.strictEqual(en.status, 200);
            assert.ok(en.text.includes('Clip words here'), 'the source language serves the clip transcript');
            const plain = await getVideo('/c/201/captions.vtt');
            assert.strictEqual(plain.status, 200);
            assert.ok(plain.text.includes('Clip words here'), 'no ask serves the source transcript');
            assert.ok(String(es.headers['cache-control']).includes('max-age=0') && !String(es.headers['cache-control']).includes('private') && !String(es.headers['cache-control']).includes('max-age=300'), 'an anonymous public clip translation revalidates on every serve, never fresh');
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=../../etc')).status, 404, 'an invalid language tag 404s instead of returning source text');
            // Each revocation separately (20:53): clip unlisted only, then source private only.
            live.setClip201Unlisted(true);
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'clip unlisted: translation stops serving');
                assert.strictEqual((await getVideo('/c/201/captions.vtt')).status, 404, 'clip unlisted: source track stops serving');
                const maker = t.network.addUser('clipper');
                const own = await request(t.base, '/c/201/captions.vtt?lang=es', 'openvibe.video', { headers: { Cookie: t.signIn(maker) } });
                assert.strictEqual(own.status, 200, 'the maker still reads their unlisted clip translation');
                assert.ok(String(own.headers['cache-control']).includes('private') && String(own.headers['cache-control']).includes('no-store'), 'a viewer-only track is never shared-cached');
            } finally { live.setClip201Unlisted(false); }
            live.setVod101Private(true);
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'source private: translation stops serving though the clip is public');
                assert.strictEqual((await getVideo('/c/201/captions.vtt')).status, 404, 'source private: source track stops serving');
            } finally { live.setVod101Private(false); }
            // Revoked during the downstream fetch (21:52): bytes in hand do not serve. The
            // post-fetch recheck of clip and source decides -- the maker included.
            const realClipText = t.ctx.media.clipCaptionsTrack;
            t.ctx.media.clipCaptionsTrack = async (...a) => { live.setVod101Private(true); return realClipText(...a); };
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'source revoked during the translation fetch: no bytes for a guest');
                const maker2 = t.network.addUser('clipper');
                assert.strictEqual((await request(t.base, '/c/201/captions.vtt?lang=es', 'openvibe.video', { headers: { Cookie: t.signIn(maker2) } })).status, 404, 'the maker too: borrowed-source authority rechecked after the fetch');
            } finally { t.ctx.media.clipCaptionsTrack = realClipText; live.setVod101Private(false); }
            // Bound to the fetched revision (00:25): the clip is re-pointed at another
            // public recording DURING the translation fetch -- both sources are public, so
            // an unbound final check would approve and ship the previous source's bytes.
            t.ctx.media.clipCaptionsTrack = async (...a) => { live.setClip201VodId(104); return realClipText(...a); };
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 're-pointed during the fetch: previous source bytes do not serve under the new source');
            } finally { t.ctx.media.clipCaptionsTrack = realClipText; live.setClip201VodId(0); }
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 200, 'pointed back at its source, the translation serves again');
            // Same binding for a same-source trim during the fetch (window moved).
            t.ctx.media.clipCaptionsTrack = async (...a) => { live.setClip201Start(8); return realClipText(...a); };
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'trimmed during the fetch: bytes from the old window do not serve');
            } finally { t.ctx.media.clipCaptionsTrack = realClipText; live.setClip201Start(0); }
            // Exact source revision (00:36): the source RECORDING is edited during the fetch
            // (same clip, same window, both public) -- its updated-at moves, so the delivered
            // bytes no longer match the revision they were fetched against: refuse.
            live.setVod101Revision('a'.repeat(64));
            t.ctx.media.clipCaptionsTrack = async (...a) => { live.setVod101Revision('b'.repeat(64)); return realClipText(...a); };
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'source edited during the fetch: bytes from the old source revision do not serve');
            } finally { t.ctx.media.clipCaptionsTrack = realClipText; live.setVod101Revision(null); }
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 200, 'revision stable again: the translation serves');
            // Stale track revision (00:49): entry and final reads agree with each other,
            // but the DELIVERED track proves an older clip revision -- refuse it.
            t.media.seedClipCaptionRev(201, 'es', 'c'.repeat(64));
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'a track generated against an older clip revision does not serve');
            // Only the CLIP stamp is accepted: a track stamped with the source recording's
            // (VOD) stamp proves nothing about this clip's window and never serves.
            t.media.seedClipCaptionRev(201, 'es', vodStamp);
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'a track carrying the VOD stamp is refused');
            t.media.seedClipCaptionRev(201, 'es', clipStamp);
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 200, 'a track carrying the clip stamp serves');
            t.media.seedClipCaptionRev(201, 'es', '');
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'a track with no generation stamp never serves (missing stays off)');
            t.media.seedClipCaptionRev(201, 'es', clipStamp);
            // The clip stamp is required on the fresh clip reads too. Same source, same
            // window, both public: only the clip's stamp moves during the fetch (Live #1546:
            // a same-window clip-object replacement) -- the bytes in hand do not serve.
            t.ctx.media.clipCaptionsTrack = async (...a) => { live.setClip201Revision('e'.repeat(64)); return realClipText(...a); };
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'clip stamp moved during the fetch: refused');
            } finally { t.ctx.media.clipCaptionsTrack = realClipText; live.setClip201Revision(null); }
            // A fresh read stamped with the VOD's value instead of the clip's is not a match either.
            t.ctx.media.clipCaptionsTrack = async (...a) => { live.setClip201Revision(vodStamp); return realClipText(...a); };
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'the final clip read must present the clip stamp, not the VOD stamp');
            } finally { t.ctx.media.clipCaptionsTrack = realClipText; live.setClip201Revision(null); }
            // Live answers the clip unstamped (its proof timed out): no track, translation or source.
            live.setClip201Revision('');
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'an unstamped clip read approves no translation');
                assert.strictEqual((await getVideo('/c/201/captions.vtt')).status, 404, 'an unstamped clip read approves no source track');
            } finally { live.setClip201Revision(null); }
            // Unstamped mid-fetch: the entry read was stamped, the final one is not.
            t.ctx.media.clipCaptionsTrack = async (...a) => { live.setClip201Revision(''); return realClipText(...a); };
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'final clip read unstamped: refused');
            } finally { t.ctx.media.clipCaptionsTrack = realClipText; live.setClip201Revision(null); }
            // The source recording's own stamp is not the binding (the clip stamp carries
            // it): an unstamped VOD read leaves the clip-stamped track to the access checks.
            live.setVod101Revision('');
            live.setClip201Revision(clipStamp);
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 200, 'VOD unstamped, clip stamped: the clip stamp decides');
            } finally { live.setClip201Revision(null); live.setVod101Revision(null); }
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 200, 'stamps back to normal: the translation serves');
            // No freshness proof on the decision reads (01:09): a Live that ignores
            // ?fresh=1 answers without the proof header -- tracks are refused outright
            // (anonymous and owner alike) until corrected Live #1509 is deployed.
            live.setFreshUnsupported(true);
            try {
                assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 404, 'no freshness proof on the clip/source reads: no track exposed');
                assert.strictEqual((await getVideo('/c/201/captions.vtt')).status, 404, 'source track alike refuses without proof');
            } finally { live.setFreshUnsupported(false); }
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=es')).status, 200, 'proof back: the translation serves again');
            // Viewer-aware source authority (22:03): the SOURCE owner keeps the borrowed
            // track while the source is private -- the anonymous 404 must not deny them.
            live.setVod101Private(true);
            try {
                const srcOwner = t.network.addUser('streamer');
                const sr = await request(t.base, '/c/201/captions.vtt?lang=es', 'openvibe.video', { headers: { Cookie: t.signIn(srcOwner) } });
                assert.strictEqual(sr.status, 200, 'the source owner reauthorizes as the viewer and keeps the track');
                assert.ok(String(sr.headers['cache-control']).includes('private'), 'still never shared-cached');
            } finally { live.setVod101Private(false); }
        } finally {
            if (realLangs) t.ctx.videoAi.objectCaptionLangs = realLangs; else delete t.ctx.videoAi.objectCaptionLangs;
        }
    });

    await check('a replay\'s own captions track says the language its lines were heard in, on recordings and clips (plan card 67)', async () => {
        const trackOf = async (path) => {
            const page = await getVideo(path);
            assert.strictEqual(page.status, 200, path);
            const tracks = page.text.match(new RegExp(`<track kind="captions"[^>]*src="${path}/captions\\.vtt" default>`, 'g')) || [];
            assert.strictEqual(tracks.length, 1, `${path}: one source track`);
            return tracks[0];
        };
        let nextId = 141;
        const vodWith = async (fields) => { const id = nextId++; live.setLangVod(id, fields); return { id, track: await trackOf(`/v/${id}`) }; };
        const plain = (id) => `<track kind="captions" label="Transcript (AI)" src="/v/${id}/captions.vtt" default>`;
        // Lines with no language (every Live before #1797): the track is as it was.
        let r = await vodWith({ transcript_lang: undefined });
        assert.strictEqual(r.track, plain(r.id));
        // Most shown lines are Spanish. A junk or "undetermined" tag counts for nothing, and lines the captions do not
        // show (blank, no length, only "-->") count for nothing either, though there are more of them.
        r = await vodWith({ transcript_lang: 'en', ai_transcript_json: [
            { start: 0, end: 2, text: 'Hola a todos', lang: 'es' },
            { start: 2, end: 3, text: 'okay chat', lang: 'en' },
            { start: 3, end: 4, text: 'qué tal', lang: 'ES' },
            { start: 4, end: 5, text: 'mystery', lang: 'not a language' },
            { start: 5, end: 6, text: 'hmm', lang: 'und' },
            { start: 6, end: 7, text: 'mm', lang: 'zxx' },
            { start: 7, end: 8, text: '   ', lang: 'fr' },
            { start: 8, end: 8, text: 'zero', lang: 'fr' },
            { start: 9, end: 10, text: '-->', lang: 'fr' },
        ] });
        assert.strictEqual(r.track, `<track kind="captions" srclang="es" label="Transcript (AI, Spanish)" src="/v/${r.id}/captions.vtt" default>`,
            'the lines decide, not the track-wide answer beside them');
        // The words in the captions file stay the words.
        const vtt = await getVideo(`/v/${r.id}/captions.vtt`);
        assert.strictEqual(vtt.status, 200);
        assert.ok(vtt.text.startsWith('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHola a todos\n'), vtt.text);
        // Live's JSON string form says the same; a tie goes to the language heard first.
        r = await vodWith({ ai_transcript_json: JSON.stringify([{ start: 0, end: 1, text: 'hello', lang: 'en' }, { start: 1, end: 2, text: 'hola', lang: 'es' }]) });
        assert.ok(r.track.includes(' srclang="en" label="Transcript (AI, English)" '), r.track);
        // No line names one: Live's own answer for the whole track (a full pass).
        r = await vodWith({ transcript_lang: 'pt-br', ai_transcript_json: [{ start: 0, end: 2, text: 'Olá' }] });
        assert.match(r.track, /^<track kind="captions" srclang="pt-br" label="Transcript \(AI, Brazilian Portuguese\)" src="\/v\/\d+\/captions\.vtt" default>$/i);
        for (const unknown of ['auto', 'und', 'mul', '', 'x', null, 7]) {
            r = await vodWith({ transcript_lang: unknown, ai_transcript_json: [{ start: 0, end: 2, text: 'Hi', lang: 'not a language' }] });
            assert.strictEqual(r.track, plain(r.id), `${JSON.stringify(unknown)} is no language`);
        }

        // The clip page draws the same track from its own lines.
        try {
            assert.strictEqual(await trackOf('/c/201'), '<track kind="captions" label="Transcript (AI)" src="/c/201/captions.vtt" default>');
            live.setClip201Extra({ ai_transcript_json: [{ start: 5, end: 7, text: 'Clip words here', lang: 'es' }] });
            assert.strictEqual(await trackOf('/c/201'), '<track kind="captions" srclang="es" label="Transcript (AI, Spanish)" src="/c/201/captions.vtt" default>');
        } finally { live.setClip201Extra(null); }
    });

    await check('a replay\'s own captions track never takes the language of a translation track beside it (plan card 67)', async () => {
        // The shared caption menu (OVCaptions) keys tracks by srclang: two tracks in one language make one of them
        // unreachable and both marked "On". AI can hold a stored Spanish track for a recording whose source it does not
        // know (source_lang auto) while Live says the lines were heard in Spanish.
        const capTracks = (text) => text.match(/<track kind="captions"[^>]*>/g) || [];
        const langsOf = (text) => capTracks(text).map((tr) => (/ srclang="([^"]*)"/.exec(tr) || [])[1]).filter(Boolean).map((l) => l.toLowerCase());
        const realLangs = t.ctx.videoAi.objectCaptionLangs;
        let inventory = [];
        t.ctx.videoAi.objectCaptionLangs = async () => inventory;
        const spanish = [{ start: 0, end: 2, text: 'Hola a todos', lang: 'es' }, { start: 2, end: 4, text: 'qué tal', lang: 'es' }];
        try {
            inventory = [{ lang: 'es', source_lang: 'auto' }, { lang: 'fr', source_lang: 'auto' }];
            live.setLangVod(161, { object_id: 'med_01M35V0D101ABJECT000000001', ai_transcript_json: spanish });
            let page = await getVideo('/v/161');
            assert.strictEqual(page.status, 200);
            let langs = langsOf(page.text);
            assert.deepStrictEqual([...new Set(langs)], langs, `one track per language on the recording page: ${capTracks(page.text).join(' ')}`);
            assert.ok(page.text.includes('<track kind="captions" label="Transcript (AI)" src="/v/161/captions.vtt" default>'), 'the source track stays as it was');
            assert.ok(page.text.includes('srclang="es" label="Captions (Spanish)" src="/v/161/captions.vtt?lang=es"'), 'the stored Spanish track is still offered');
            // A pt-br line beside a stored pt-BR track is the same language too.
            inventory = [{ lang: 'pt-BR', source_lang: 'auto' }];
            live.setLangVod(162, { object_id: 'med_01M35V0D101ABJECT000000001', transcript_lang: 'pt-br', ai_transcript_json: [{ start: 0, end: 2, text: 'Olá' }] });
            page = await getVideo('/v/162');
            langs = langsOf(page.text);
            assert.deepStrictEqual([...new Set(langs)], langs, `pt-br once: ${capTracks(page.text).join(' ')}`);
            // No clash: the source track still says its language.
            inventory = [{ lang: 'fr', source_lang: 'auto' }];
            live.setLangVod(163, { object_id: 'med_01M35V0D101ABJECT000000001', ai_transcript_json: spanish });
            page = await getVideo('/v/163');
            assert.ok(page.text.includes('<track kind="captions" srclang="es" label="Transcript (AI, Spanish)" src="/v/163/captions.vtt" default>'), capTracks(page.text).join(' '));

            // The clip page, the same.
            inventory = [{ lang: 'es', source_lang: 'auto' }];
            live.setClip201Extra({ ai_transcript_json: [{ start: 5, end: 7, text: 'Clip words here', lang: 'es' }] });
            page = await getVideo('/c/201');
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('srclang="es" label="Captions (Spanish)" src="/c/201/captions.vtt?lang=es"'), `the clip's stored Spanish track is offered: ${capTracks(page.text).join(' ')}`);
            langs = langsOf(page.text);
            assert.deepStrictEqual([...new Set(langs)], langs, `one track per language on the clip page: ${capTracks(page.text).join(' ')}`);
            assert.ok(page.text.includes('<track kind="captions" label="Transcript (AI)" src="/c/201/captions.vtt" default>'), 'the clip source track stays as it was');
        } finally {
            t.ctx.videoAi.objectCaptionLangs = realLangs;
            live.setClip201Extra(null);
        }
    });

    await check('Clip caption variants: only the exact canonical source tag serves the clip transcript; a stored same-base variant serves its own track (M36, as the VOD 05:45)', async () => {
        const clipStamp = live.clip201Stamp();
        t.media.seedClipCaptions(201, 'en-GB', 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nGday from the British clip track\n');
        t.media.seedClipCaptionRev(201, 'en-GB', clipStamp);
        t.media.seedClipCaptions(201, 'zh-Hant-TW', 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n剪輯大家好\n');
        t.media.seedClipCaptionRev(201, 'zh-Hant-TW', clipStamp);
        const realLangs = t.ctx.videoAi && t.ctx.videoAi.objectCaptionLangs;
        t.ctx.videoAi = t.ctx.videoAi || {};
        let inventory = [{ lang: 'en', source_lang: 'en' }, { lang: 'en-GB', source_lang: 'en' }, { lang: 'zh-Hant-TW', source_lang: 'en' }];
        t.ctx.videoAi.objectCaptionLangs = async () => inventory;
        try {
            const page = await getVideo('/c/201');
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('srclang="en-GB"') && page.text.includes('/c/201/captions.vtt?lang=en-GB'), 'the stored en-GB clip track is advertised');
            assert.ok(!page.text.includes('srclang="en"'), 'the exact source tag is not advertised as a translation');
            const gb = await getVideo('/c/201/captions.vtt?lang=en-GB');
            assert.strictEqual(gb.status, 200, `the en-GB clip track proxies (${gb.status})`);
            assert.ok(gb.text.includes('Gday from the British clip track') && !gb.text.includes('Clip words here'), 'en-GB serves its own stored bytes, never the en source transcript under that label');
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=en-AU')).status, 404, 'an unstored en-AU variant 404s, never the English source');
            const en = await getVideo('/c/201/captions.vtt?lang=en');
            assert.strictEqual(en.status, 200);
            assert.ok(en.text.includes('Clip words here'), 'the exact source tag serves the clip transcript');
            // Script+region against a script source: zh-Hant-TW beside a zh-Hans source.
            inventory = [{ lang: 'zh-Hans', source_lang: 'zh-Hans' }, { lang: 'zh-Hant-TW', source_lang: 'zh-Hans' }];
            const zhPage = await getVideo('/c/201');
            assert.ok(zhPage.text.includes('srclang="zh-Hant-TW"') && !zhPage.text.includes('srclang="zh-Hans"'), 'zh-Hant-TW is advertised; the zh-Hans source is not offered twice');
            const tw = await getVideo('/c/201/captions.vtt?lang=zh-Hant-TW');
            assert.strictEqual(tw.status, 200, `the zh-Hant-TW clip track proxies (${tw.status})`);
            assert.ok(tw.text.includes('剪輯大家好') && !tw.text.includes('Clip words here'), 'zh-Hant-TW serves its own stored bytes, never the zh-Hans source transcript');
            const hans = await getVideo('/c/201/captions.vtt?lang=zh-Hans');
            assert.strictEqual(hans.status, 200);
            assert.ok(hans.text.includes('Clip words here'), 'the exact zh-Hans source tag serves the clip transcript');
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=zh')).status, 404, 'a bare base tag is neither the source nor stored: 404');
            assert.strictEqual((await getVideo('/c/201/captions.vtt?lang=zh-Hans-CN')).status, 404, 'an unstored region of the source script 404s');
        } finally {
            if (realLangs) t.ctx.videoAi.objectCaptionLangs = realLangs; else delete t.ctx.videoAi.objectCaptionLangs;
        }
    });

    await check('the clip page offers only caption tracks the captions route serves: none when the final clip is unstamped, detached or its source unreadable (M36)', async () => {
        t.media.seedClipCaptions(201, 'es', 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHola a todos\n');
        t.media.seedClipCaptionRev(201, 'es', live.clip201Stamp());
        const realLangs = t.ctx.videoAi && t.ctx.videoAi.objectCaptionLangs;
        t.ctx.videoAi = t.ctx.videoAi || {};
        t.ctx.videoAi.objectCaptionLangs = async () => [{ lang: 'en', source_lang: 'en' }, { lang: 'es', source_lang: 'en' }];
        const offered = (text) => [...text.matchAll(/<track kind="captions"[^>]* src="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
        // Every track a page offers must serve to the same viewer.
        const allServe = async (text, headers) => {
            for (const src of offered(text)) {
                const r = await request(t.base, src, 'openvibe.video', headers ? { headers } : undefined);
                assert.strictEqual(r.status, 200, `the offered track ${src} serves (${r.status})`);
            }
        };
        try {
            const page = await getVideo('/c/201');
            assert.deepStrictEqual(offered(page.text), ['/c/201/captions.vtt', '/c/201/captions.vtt?lang=es'], 'a stamped public clip of a public source offers its source and stored tracks');
            await allServe(page.text);
            // Unstamped final clip (Live's proof timed out): the route serves nothing, so the page offers nothing.
            live.setClip201Revision('');
            try {
                const unstamped = await getVideo('/c/201');
                assert.strictEqual(unstamped.status, 200, 'the clip itself still plays');
                assert.ok(unstamped.text.includes('data-ovv-video'), 'the player is still there');
                assert.deepStrictEqual(offered(unstamped.text), [], 'an unstamped clip offers no caption track');
                assert.strictEqual((await getVideo('/c/201/captions.vtt')).status, 404, 'which the route would have refused');
            } finally { live.setClip201Revision(null); }
            // The source recording turned private: a guest can no longer read it, so no track.
            live.setVod101Private(true);
            try {
                const srcGone = await getVideo('/c/201');
                assert.strictEqual(srcGone.status, 200, 'the clip itself still plays');
                assert.deepStrictEqual(offered(srcGone.text), [], 'a source the guest cannot read offers no caption track');
                assert.strictEqual((await getVideo('/c/201/captions.vtt')).status, 404, 'which the route would have refused');
                // The source owner still reads it: their page offers the tracks, and each serves.
                const owner = t.network.addUser('streamer');
                const cookie = { Cookie: t.signIn(owner) };
                const ownPage = await request(t.base, '/c/201', 'openvibe.video', { headers: cookie });
                assert.strictEqual(ownPage.status, 200);
                assert.deepStrictEqual(offered(ownPage.text), ['/c/201/captions.vtt', '/c/201/captions.vtt?lang=es'], 'the source owner is offered both tracks');
                await allServe(ownPage.text, cookie);
            } finally { live.setVod101Private(false); }
            // A clip detached from its source: the route serves no borrowed-source track.
            live.setClip201Detached(true);
            try {
                const detached = await getVideo('/c/201');
                assert.strictEqual(detached.status, 200, 'the detached clip itself still plays');
                assert.deepStrictEqual(offered(detached.text), [], 'a detached clip offers no caption track');
                assert.strictEqual((await getVideo('/c/201/captions.vtt')).status, 404, 'which the route would have refused');
            } finally { live.setClip201Detached(false); }
            const back = await getVideo('/c/201');
            assert.strictEqual(offered(back.text).length, 2, 'back to normal: both tracks are offered again');
        } finally {
            if (realLangs) t.ctx.videoAi.objectCaptionLangs = realLangs; else delete t.ctx.videoAi.objectCaptionLangs;
        }
    });

    await check('Clip chapters: source recording chapters rebased into the clip window (M39)', async () => {
        const page = await getVideo('/c/201');
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('<track kind="chapters" src="/c/201/chapters.vtt">'), 'the clip player carries the chapters track');
        assert.ok(page.text.includes('Intro'), 'the companion panel lists the in-window chapter');
        // Clip parts are held (M47): every read behind this page is fresh-proven and public, but
        // separate reads prove no shared clip-and-source visibility revision, so the VideoObject
        // carries no parts -- while the page keeps its chapter track, names and downloads.
        const clipLd = graphOf(page.text).find((x) => x['@type'] === 'VideoObject');
        assert.ok(clipLd, 'the public clip keeps its VideoObject');
        assert.ok(!clipLd.hasPart || !clipLd.hasPart.length, 'no Clip parts from separate fresh reads: they prove no shared clip-and-source visibility revision (M47 held)');
        const dlMenu = page.text.slice(page.text.indexOf('<details class="ovv-dl"'), page.text.indexOf('</details>', page.text.indexOf('<details class="ovv-dl"')));
        assert.ok(dlMenu.includes('href="/c/201/download/chapters.vtt"'), 'the clip Download menu keeps its chapter downloads while the parts are held');
        // Live's clip source_revision stamp binds content (id, source, window, object), never
        // visibility: a stamped answer is no visibility proof, so still no parts.
        live.setClip201SourceRevision('a'.repeat(64));
        try {
            const stamped = await getVideo('/c/201');
            assert.strictEqual(stamped.status, 200);
            const stampedLd = graphOf(stamped.text).find((x) => x['@type'] === 'VideoObject');
            assert.ok(stampedLd && (!stampedLd.hasPart || !stampedLd.hasPart.length), 'a content-stamped clip answer still carries no Clip parts: the stamp leaves visibility out');
            assert.ok(stamped.text.includes('<track kind="chapters" src="/c/201/chapters.vtt">') && stamped.text.includes('Intro'), 'and the stamped clip keeps its chapter track and names');
        } finally { live.setClip201SourceRevision(null); }
        // No extra proof gates what already shipped: against a Live that sends no freshness
        // proof header (as the downloads suite's Live), the page is what it was -- chapter track,
        // names, the Download menu's chapter files and shared caching all stay, where an unproven
        // pair read used to strip them (the hosted chapters-download failure).
        const cacheHdr = (r) => (r.headers && (r.headers['cache-control'] || (r.headers.get && r.headers.get('cache-control')))) || '';
        const baseline = await getVideo('/c/201');
        live.setFreshUnsupported(true);
        try {
            const unproven = await getVideo('/c/201');
            assert.strictEqual(unproven.status, 200);
            assert.ok(unproven.text.includes('<track kind="chapters" src="/c/201/chapters.vtt">') && unproven.text.includes('Intro'), 'the chapter track and names stay without a freshness-proven pair');
            const unprovenMenu = unproven.text.slice(unproven.text.indexOf('<details class="ovv-dl"'), unproven.text.indexOf('</details>', unproven.text.indexOf('<details class="ovv-dl"')));
            assert.ok(unprovenMenu.includes('href="/c/201/download/chapters.vtt"'), 'the Download menu keeps the chapter files without a freshness-proven pair');
            assert.strictEqual(cacheHdr(unproven), cacheHdr(baseline), 'and the page caches as before, not forced private');
            const unprovenLd = graphOf(unproven.text).find((x) => x['@type'] === 'VideoObject');
            assert.ok(unprovenLd && (!unprovenLd.hasPart || !unprovenLd.hasPart.length), 'still no Clip parts');
        } finally { live.setFreshUnsupported(false); }
        const vtt = await getVideo('/c/201/chapters.vtt');
        assert.strictEqual(vtt.status, 200, `the clip chapters serve (${vtt.status})`);
        assert.ok(vtt.text.includes('00:00:05.000'), 'the 10 s chapter lands at 5 s into the clip (start 5 s)');
        assert.ok(vtt.text.includes('Intro'), 'the in-window chapter is served');
        assert.ok(!vtt.text.includes('main'), 'the chapter after the clip window is not served');
        assert.strictEqual((await getVideo('/c/999/chapters.vtt')).status, 404, 'an unknown clip 404s');
        const cacheOf = (r) => (r.headers && (r.headers['cache-control'] || (r.headers.get && r.headers.get('cache-control')))) || '';
        assert.ok(/max-age=0/.test(cacheOf(vtt)) && /stale-while-revalidate=0/.test(cacheOf(vtt)) && !/max-age=300/.test(cacheOf(vtt)), 'the public clip track revalidates on every serve, never shared-served stale after revocation');
        // Private clip (M39 fix): a guest finds nothing; the maker reads it with private caching.
        assert.strictEqual((await getVideo('/c/203/chapters.vtt')).status, 404, 'a guest finds no private clip chapters');
        const streamer = t.network.addUser('streamer');
        const own = await request(t.base, '/c/203/chapters.vtt', 'openvibe.video', { headers: { Cookie: t.signIn(streamer) } });
        assert.strictEqual(own.status, 200, `the maker reads their private clip chapters (${own.status})`);
        assert.ok(own.text.includes('Intro'), 'private chapters serve to their maker');
        assert.ok(/private/.test(cacheOf(own)), 'private chapters are never shared-cached');
        // Warmed public -> private source (re-check 10:57): the cache holds the public source from the
        // reads above; once Live says private, guests get no track and the page carries no chapters,
        // while the source owner still reads it, private no-store.
        live.setVod101Private(true);
        assert.strictEqual((await getVideo('/c/201/chapters.vtt')).status, 404, 'a newly private source yields no clip chapters to a guest');
        const pageAfter = await getVideo('/c/201');
        assert.ok(!pageAfter.text.includes('<track kind="chapters"'), 'the clip page drops the chapters track once the source is private');
        const ldAfter = graphOfAny(pageAfter.text).find((x) => x['@type'] === 'VideoObject');
        assert.ok(!ldAfter || !ldAfter.hasPart || !ldAfter.hasPart.length, 'no Clip parts once the borrowed source is private (M47)');
        const ownerAfter = await request(t.base, '/c/201/chapters.vtt', 'openvibe.video', { headers: { Cookie: t.signIn(streamer) } });
        assert.strictEqual(ownerAfter.status, 200, 'the source owner still reads the chapters');
        assert.ok(/private/.test(cacheOf(ownerAfter)), 'owner-authorized chapters are private, no-store');
        assert.ok(ownerAfter.text.includes('Intro'), 'the owner\'s automatic chapters arrive with their credentials on the track');
        const ownerPageAfter = await request(t.base, '/c/201', 'openvibe.video', { headers: { Cookie: t.signIn(streamer) } });
        assert.ok(ownerPageAfter.text.includes('<track kind="chapters"') && ownerPageAfter.text.includes('Intro'), 'the owner\'s page carries the same automatic chapters');
        live.setVod101Private(false);
        // One playback window: duration missing / disagreeing fields still bound the last cue.
        const noDur = await getVideo('/c/204/chapters.vtt');
        assert.strictEqual(noDur.status, 200, 'a clip with end_time but no duration serves chapters');
        assert.ok(noDur.text.includes('00:00:05.000 --> 00:00:10.000'), 'the last cue runs to the window end with positive length');
        const disagree = await getVideo('/c/205/chapters.vtt');
        assert.strictEqual(disagree.status, 200, 'a clip whose fields disagree serves chapters');
        assert.ok(!disagree.text.includes('main'), 'chapters past the duration bound are excluded');
        assert.ok(disagree.text.includes('00:00:05.000 --> 00:00:10.000'), 'the last cue stops at the duration bound, not the far end_time');
        // Clip revoked after warm-up (20:53): the warm catalog copy still says public, but the
        // fresh read withholds the chapters from structured data.
        live.setClip201Unlisted(true);
        try {
            const unlistedPage = await getVideo('/c/201');
            const uld = graphOfAny(unlistedPage.text).find((x) => x['@type'] === 'VideoObject');
            assert.ok(!uld || !uld.hasPart || !uld.hasPart.length, 'no Clip parts once the clip itself is unlisted (fresh read)');
            assert.ok(unlistedPage.text.includes('<track kind="chapters"'), 'a readable direct unlisted clip keeps chapter navigation (authorization is not crawlability, 11:17)');
            assert.ok(unlistedPage.text.includes('Intro'), 'and its chapter names');
        } finally { live.setClip201Unlisted(false); }
    });

    await check('a source turned private or a clip re-pointed during rendering ships no borrowed chapters (10:21, 10:29)', async () => {
        // The source turns private while the chapter read is in flight (after the entry
        // and fresh-pair reads have both seen it public): the post-enrichment recheck
        // withholds the rows everywhere -- companion, track and structured data.
        live.setVod101PrivateAfterFresh(2);
        try {
            const page = await getVideo('/c/201');
            assert.strictEqual(page.status, 200);
            assert.ok(!page.text.includes('<track kind="chapters"'), 'no chapter track once the source turns private during the chapter read');
            assert.ok(!page.text.includes('Intro'), 'no borrowed chapter names anywhere on the page');
            const ld = graphOfAny(page.text).find((x) => x['@type'] === 'VideoObject');
            assert.ok(!ld || !ld.hasPart || !ld.hasPart.length, 'no Clip parts once the fresh source read is private');
        } finally { live.setVod101PrivateAfterFresh(-1); }
        // The clip re-points only on the post-enrichment read: its window must not bound
        // the old source's chapters in structured data.
        live.setClip210VodIdAfterFresh(2, 9999);
        try {
            const page = await getVideo('/c/210');
            assert.strictEqual(page.status, 200);
            const ld = graphOfAny(page.text).find((x) => x['@type'] === 'VideoObject');
            assert.ok(!ld || !ld.hasPart || !ld.hasPart.length, 'no Clip parts from the old source once the fresh clip re-points');
        } finally { live.setClip210VodIdAfterFresh(-1, 0); }
    });

    await check('rows follow the final source read: an unlisted source withholds chapters on every path (10:39)', async () => {
        // The final source read reports UNLISTED (200 with visibility unlisted) while the
        // entry reads saw public: anonymous HTML withholds the borrowed rows everywhere,
        // not only the JSON-LD parts.
        live.setVod101UnlistedAfterFresh(2);
        try {
            const page = await getVideo('/c/201');
            assert.strictEqual(page.status, 200);
            assert.ok(!page.text.includes('<track kind="chapters"'), 'no chapter track once the final source read is unlisted');
            assert.ok(!page.text.includes('Intro'), 'no borrowed chapter names on the page');
            const ld = graphOfAny(page.text).find((x) => x['@type'] === 'VideoObject');
            assert.ok(!ld || !ld.hasPart || !ld.hasPart.length, 'no Clip parts either');
        } finally { live.setVod101UnlistedAfterFresh(-1); }
    });

    await check('a trim during the final source wait breaks the pair binding (11:17)', async () => {
        // The clip is trimmed on a later fresh read, during the final waits: the bound pair
        // no longer describes one revision, so the old window's chapters withhold
        // everywhere -- track, names and structured data -- instead of entering public metadata.
        live.setClip201StartAfterFresh(2, 7);
        try {
            const page = await getVideo('/c/201');
            assert.strictEqual(page.status, 200);
            assert.ok(!page.text.includes('<track kind="chapters"'), 'no chapter track once the bound re-read sees the trim');
            assert.ok(!page.text.includes('Intro'), 'no borrowed chapter names after the trim');
            const ld = graphOfAny(page.text).find((x) => x['@type'] === 'VideoObject');
            assert.ok(!ld || !ld.hasPart || !ld.hasPart.length, 'no Clip parts from the pre-trim window');
        } finally { live.setClip201StartAfterFresh(-1, 0); }
    });

    await check('an expired sitemap snapshot still rechecks its moments (21:44)', async () => {
        // Warm the snapshot with moments present first.
        let warm = '';
        for (let i = 0; i < 40 && !warm.includes('/c/201?t=5'); i++) { warm = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&'); if (!warm.includes('/c/201?t=5')) await new Promise((r) => setTimeout(r, 250)); }
        assert.ok(warm.includes('/c/201?t=5'), 'the warmed snapshot carries the clip moment');
        live.setVod101Private(true);
        const nowReal2 = Date.now;
        Date.now = () => nowReal2() + 11 * 60 * 1000;
        try {
            const expiredMap = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&');
            assert.ok(!expiredMap.includes('/c/201?t=5') && !expiredMap.includes('/v/101?t=10'), 'an expired snapshot does not republish revoked moments');
        } finally { Date.now = nowReal2; live.setVod101Private(false); }
    });

    await check('the warm sitemap follows a producer agent-offset update, not the cached steps (02:05)', async () => {
        // Warm the snapshot (and this client's agent-steps cache) at the producer's first
        // offset, then the producer moves the first started step: the warm rebuild reads
        // agent steps FRESH (?fresh=1), so the new offset lands without waiting out the cache.
        // The clock stays jumped (+11 min, M50's pattern) so the catalog/client caches walk
        // fresh and actually see the agent recording join the list.
        agentFeed = true;
        const realNow = Date.now;
        let jumpMs = 25 * 60 * 1000;
        Date.now = () => realNow() + jumpMs;
        try {
            let warm104 = '';
            for (let i = 0; i < 40 && !warm104.includes('<loc>https://openvibe.video/v/104?t=2</loc>'); i++) { warm104 = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&'); if (i === 7) jumpMs = 50 * 60 * 1000; if (!warm104.includes('<loc>https://openvibe.video/v/104?t=2</loc>')) await new Promise((r) => setTimeout(r, 250)); }
            assert.ok(warm104.includes('<loc>https://openvibe.video/v/104?t=2</loc>'), 'the warmed sitemap carries the agent moment at the original offset');
            live.setAgent104FirstAt(42);
            let moved = '';
            for (let i = 0; i < 40 && !moved.includes('<loc>https://openvibe.video/v/104?t=42</loc>'); i++) { moved = (await getVideo('/sitemap.xml')).text.replace(/&amp;/g, '&'); if (!moved.includes('<loc>https://openvibe.video/v/104?t=42</loc>')) await new Promise((r) => setTimeout(r, 250)); }
            assert.ok(moved.includes('<loc>https://openvibe.video/v/104?t=42</loc>'), 'the warm serve emits the producer-updated agent offset');
            assert.ok(!moved.includes('<loc>https://openvibe.video/v/104?t=2</loc>'), 'and not the cached offset');
        } finally { Date.now = realNow; live.setAgent104FirstAt(2); agentFeed = false; }
    });

    await check('a clip from a joined recording lists the source parts it spans (M69)', async () => {
        const page = (await getVideo('/c/210')).text;
        assert.ok(page.includes('ovv-about-parts'), 'the source parts list renders');
        assert.ok(page.includes('Part 1') && page.includes('Part 2'), 'both spanned parts are listed (600-750 crosses the join at 678)');
        assert.ok(page.includes('href="/v/6025?t=678"'), 'part 2 links to the source at its start');
        const plain = (await getVideo('/c/201')).text;
        assert.ok(!plain.includes('ovv-about-parts'), 'a clip from an unjoined recording lists no parts');
        // Disagreeing fields (20:14): end_time says 5000, duration says the clip stops at 650 --
        // clipWindowOf takes the earlier stop, so part 2 (starts 678) is not listed.
        const disagreePage = (await getVideo('/c/211')).text;
        assert.ok(disagreePage.includes('ovv-about-parts') && disagreePage.includes('Part 1'), 'the disagreeing clip still spans part 1');
        assert.ok(!disagreePage.includes('Part 2'), 'an end_time past the duration bound lists no parts the clip never reaches');
        // Revoked source (20:14): the catalog copy was warmed public by the reads above; the parts
        // list reads fresh, so a newly private source exposes no part timings.
        live.setVod6025Private(true);
        try {
            const revoked = (await getVideo('/c/210')).text;
            assert.ok(!revoked.includes('ovv-about-parts'), 'a revoked source exposes no part timings (fresh read, fail closed)');
        } finally { live.setVod6025Private(false); }
        // The clip itself unlisted fresh (22:03): the parts list goes even though the source
        // is still public -- both objects are checked on the fresh reads.
        live.setClip210Unlisted(true);
        try {
            const unlisted = (await getVideo('/c/210')).text;
            assert.ok(!unlisted.includes('ovv-about-parts'), 'a freshly unlisted clip lists no source parts');
        } finally { live.setClip210Unlisted(false); }
        // Original ordinals (22:03): the middle part is unverified and skipped, so the third
        // part keeps its producer number instead of renumbering to Part 2.
        const skipped = (await getVideo('/c/212')).text;
        assert.ok(skipped.includes('Part 1') && skipped.includes('Part 3'), 'verified parts keep their original numbers');
        assert.ok(!skipped.includes('Part 2'), 'the skipped middle part is not renumbered into Part 2');
        // Re-pointed clip (23:20): the fresh clip names a different (public) recording than
        // the catalog clip this page links to -- window, source and links would disagree, so
        // the parts list is omitted rather than mixed.
        live.setClip210VodId(6027);
        try {
            const repointed = (await getVideo('/c/210')).text;
            assert.ok(!repointed.includes('ovv-about-parts'), 'a clip re-pointed at another recording lists no parts from either');
        } finally { live.setClip210VodId(0); }
        // Warm upstream cache (23:30): the gate's fresh reads revalidate past the warmed
        // public copies, so a revocation the cache has not caught up with still hides parts.
        live.setWarmCache(true);
        try {
            const warmed = (await getVideo('/c/210')).text;
            assert.ok(warmed.includes('ovv-about-parts'), 'with a warm upstream cache the public parts list renders (and fills it)');
            live.setVod6025Private(true);
            try {
                const revokedWarm = (await getVideo('/c/210')).text;
                assert.ok(!revokedWarm.includes('ovv-about-parts'), 'source revoked while the upstream cache is warm: no part timings');
            } finally { live.setVod6025Private(false); }
            live.setClip210Unlisted(true);
            try {
                const unlistedWarm = (await getVideo('/c/210')).text;
                assert.ok(!unlistedWarm.includes('ovv-about-parts'), 'clip unlisted while the upstream cache is warm: no parts');
            } finally { live.setClip210Unlisted(false); }
        } finally { live.setWarmCache(false); }
        // Fresh unsupported by the deployed Live (00:46): its answers carry no no-store, so
        // the gate cannot trust them -- part timings suppress entirely until corrected Live lands.
        live.setFreshUnsupported(true);
        try {
            const unsupported = (await getVideo('/c/210')).text;
            assert.ok(!unsupported.includes('ovv-about-parts'), 'fresh unsupported: no part timings');
        } finally { live.setFreshUnsupported(false); }
        assert.ok((await getVideo('/c/210')).text.includes('ovv-about-parts'), 'fresh supported again: parts return');
    });

    await check('a clip wall-clock seek and copy map bind to the final pair, not the entry source (re-check)', async () => {
        const wall = await getVideo('/c/210?t=2026-10-26T21%3A05%3A50.000Z');
        assert.strictEqual(wall.status, 302, 'a wall-clock link into the clip window redirects');
        assert.ok(String(wall.headers.location).includes('t=100'), `mapped through the pair to the clip offset (${wall.headers.location})`);
        try {
            const page = await getDuringClipRender('/c/210?t=2026-10-26T21%3A05%3A50.000Z', () => live.setClip210VodId(6027));
            assert.strictEqual(page.status, 200, 'a re-point during rendering must not redirect on the entry-time source map');
            assert.ok(!page.text.includes('data-ovv-copy-time-map='), 'the rendered copy map is elapsed-only when the final pair cannot be verified');
        } finally {
            live.setClip210VodId(0);
        }
        live.setFreshUnsupported(true);
        try {
            const unproven = await getVideo('/c/210?t=2026-10-26T21%3A05%3A50.000Z');
            assert.strictEqual(unproven.status, 200, 'without freshness proof on the final reads the wall-clock seek does not convert');
            assert.ok(!unproven.text.includes('data-ovv-copy-time-map='), 'and the copy map is elapsed-only');
            const rel = await getVideo('/c/210?t=-5s');
            assert.strictEqual(rel.status, 302, 'a relative seek still resolves from the clip window alone');
            assert.ok(String(rel.headers.location).includes('t=145'), `relative seek lands 5s before the clip end (${rel.headers.location})`);
        } finally { live.setFreshUnsupported(false); }
        live.setVod101Visibility('unlisted');
        try {
            const relUnlisted = await getVideo('/c/201?t=-5s');
            assert.strictEqual(relUnlisted.status, 302, 'an unlisted source does not block a clip-relative seek');
            assert.ok(String(relUnlisted.headers.location).includes('t=5'), `relative seek lands in the window (${relUnlisted.headers.location})`);
            const wallUnlisted = await getVideo('/c/201?t=2026-10-26T21%3A05%3A50.000Z');
            assert.strictEqual(wallUnlisted.status, 200, 'a wall-clock seek still needs the verified pair');
        } finally { live.setVod101Visibility(null); }
    });

    await check('a source revoked during rendering emits no borrowed chapters (21:39)', async () => {
        const normal = (await getVideo('/c/201')).text;
        assert.ok(normal.includes('<track kind="chapters"'), 'the public source lends its chapters to the clip page');
        // The source goes private after the entry reads. The final recheck must drop
        // the borrowed chapters instead of emitting them on the entry-time public read.
        try {
            const page = (await getDuringClipRender('/c/201', () => live.setVod101Private(true))).text;
            assert.ok(!page.includes('<track kind="chapters"'), 'no borrowed chapter track after a mid-render revocation');
        } finally {
            live.setVod101Private(false);
        }
    });

    await check('a clip\'s byline subject is the final clip\'s; every face stays a handle (#734)', async () => {
        const S3 = 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RP';
        const S4 = 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RQ';
        // The clip's streamer and clipper subjects change after the entry reads: the byline's subject (its Follow
        // decision and badge) follows the final clip that names them, never the entry copy. Faces are handles.
        try {
            const page = (await getDuringClipRender('/c/201', () => live.setClip201Subjects({ channel_subject_id: S3, creator_subject_id: S4 }))).text;
            assert.match(page, /class="ovv-avatar" href="https:\/\/openvibe[.]live\/@streamer"[^>]*>S<img src="[^"]*\/avatar\/streamer"/, 'the byline face is the streamer\'s handle');
            assert.match(page, new RegExp(`class="ovv-channel-name"[^>]*data-ov-subject="${S3}"[^>]*>@Streamer</a>`), 'the byline name carries the same subject');
            const player = page.match(/<video class="ovv-player"[^>]*>/)?.[0] || '';
            assert.match(player, /data-ov-avatar="[^"]*\/avatar\/clipper"/, 'the player face is the clipper\'s handle');
            assert.ok(player.includes(`data-ovv-subject="${S4}"`), 'the views subject is the final clipper subject');
            assert.ok(!page.includes('/avatar/u/'), 'no face by subject');
            assert.ok(!page.includes(`data-ov-subject="${S1}"`), 'nothing of the entry copy\'s streamer');
        } finally { live.setClip201Subjects(null); }
    });

    await check('a clip made unlisted or re-windowed during rendering loses its moment and borrowed chapters (10:06)', async () => {
        const normal = await getVideo('/c/201?t=5');
        assert.ok(normal.text.includes('class="ovv-moment"'), 'baseline: the clip moment renders');
        try {
            const page = await getDuringClipRender('/c/201?t=5', () => live.setClip201Visibility('unlisted'));
            assert.ok(!page.text.includes('class="ovv-moment"'), 'no indexable moment when the clip goes unlisted mid-render');
            assert.ok(page.text.includes('<meta name="robots" content="noindex">'), 'noindex on the final decision');
        } finally { live.setClip201Visibility(null); }
        try {
            const page = await getDuringClipRender('/c/201', () => live.setClip201Window([8, 15]));
            assert.ok(!page.text.includes('<track kind="chapters"'), 'borrowed chapters drop when the clip window changes mid-render');
        } finally { live.setClip201Window(null); }
    });

    await check('a source revoked or a window edit during rendering also drops the clip moment metadata (10:16)', async () => {
        const noMomentMetadata = (body) => !body.includes('class="ovv-moment"') && !/<link rel="canonical"[^>]*\?t=/.test(body);
        const normal = await getVideo('/c/201?t=5');
        assert.ok(normal.text.includes('class="ovv-moment"'), 'baseline: the clip moment renders');
        // Source private mid-render: the borrowed chapters already drop (21:39); the moment
        // title, description and canonical built from the entry reads must die with them,
        // and no public metadata or cache may survive the revocation.
        try {
            const page = await getDuringClipRender('/c/201?t=5', () => live.setVod101Private(true));
            assert.ok(noMomentMetadata(page.text), 'no moment metadata after a mid-render source revocation');
            assert.ok(page.text.includes('<meta name="robots" content="noindex">'), 'noindex on the final decision');
            assert.ok(/private/.test((page.headers && page.headers['cache-control']) || ''), 'no public cache after revocation');
        } finally { live.setVod101Private(false); }
        // Window edit mid-render: the moment was resolved against the old window.
        try {
            const page = await getDuringClipRender('/c/201?t=5', () => live.setClip201Window([8, 15]));
            assert.ok(noMomentMetadata(page.text), 'no moment metadata after a mid-render window edit');
        } finally { live.setClip201Window(null); }
    });

    await check('a clip removed or made private during rendering answers 404 with no player (10:40)', async () => {
        try {
            const page = await getDuringClipRender('/c/201', () => live.setClip201Gone(true));
            assert.strictEqual(page.status, 404, 'a clip removed mid-render answers 404');
            assert.ok(!page.text.includes('<video'), 'no player from the entry-time clip');
        } finally { live.setClip201Gone(false); }
        try {
            const page = await getDuringClipRender('/c/201', () => live.setClip201Visibility('private'));
            assert.strictEqual(page.status, 404, 'a clip made private mid-render answers 404 to a guest');
            assert.ok(!page.text.includes('<video'), 'no player after a mid-render privatization');
        } finally { live.setClip201Visibility(null); }
    });

    await check('a revoked source or a rename during rendering leaves no old links, parts or title (10:40)', async () => {
        const normal = await getVideo('/c/201');
        assert.ok(normal.text.includes('ovv-full-rec'), 'baseline: the full-recording link renders');
        try {
            const page = await getDuringClipRender('/c/201', () => live.setVod101Private(true));
            assert.ok(!page.text.includes('ovv-full-rec'), 'no full-recording link to the revoked source');
            assert.ok(!page.text.includes('ovv-about-parts'), 'no source parts list for the revoked source');
        } finally { live.setVod101Private(false); }
        try {
            const page = await getDuringClipRender('/c/201', () => live.setClip201Title('Renamed mid-render'));
            assert.ok(page.text.includes('Renamed mid-render'), 'the final title ships, not the entry copy');
        } finally { live.setClip201Title(null); }
    });

    await check('detaching the clip mid-render clears the prior recording link, parts and credit (10:49)', async () => {
        const normal = await getVideo('/c/201');
        assert.ok(normal.text.includes('ovv-full-rec'), 'baseline: the full-recording link renders');
        try {
            const page = await getDuringClipRender('/c/201', () => live.setClip201Detached(true));
            assert.strictEqual(page.status, 200, 'the detached clip itself still renders');
            assert.ok(!page.text.includes('ovv-full-rec'), 'no full-recording link after detach');
            assert.ok(!page.text.includes('ovv-about-parts'), 'no source parts after detach');
            assert.ok(!page.text.includes('href="/v/101"') && !page.text.includes('href="/watch?v='), 'no link to the prior recording');
        } finally { live.setClip201Detached(false); }
    });

    await check('a version change mid-render recomputes the HLS pairing from the final clip (10:49)', async () => {
        try {
            const page = await getDuringClipRender('/c/201', () => live.setClip201AltVersion(true));
            assert.ok(page.text.includes('201-alt.mp4'), 'the final MP4 ships');
            assert.ok(page.text.includes('med_201alt/master.m3u8'), 'the HLS URL is recomputed from the final version, not the entry one');
        } finally { live.setClip201AltVersion(false); }
    });

    await check('same-MP4 identity changes rebuild HLS, transcript and the moment excerpt from the final row (10:56)', async () => {
        // HLS URL changes under a stable MP4: the shipped playlist is the final read's.
        try {
            const page = await getDuringClipRender('/c/201', () => live.setClip201AltHls(true));
            assert.ok(page.text.includes('med_201new/master.m3u8'), 'the final HLS URL ships under the same MP4');
        } finally { live.setClip201AltHls(false); }
        // Transcript changes under a stable MP4: the moment excerpt rebuilds from the
        // final transcript instead of riding the entry-time copy.
        try {
            const page = await getDuringClipRender('/c/201?t=5', () => live.setClip201AltTranscript(true));
            assert.ok(page.text.includes('CURRENT-TEXT'), 'the final transcript text ships');
        } finally { live.setClip201AltTranscript(false); }
    });

    await check('an object-only clip replacement cannot reuse the prior translation menu', async () => {
        const first = 'med_' + 'A'.repeat(26);
        const replacement = 'med_' + 'B'.repeat(26);
        const originalLangs = t.ctx.videoAi.objectCaptionLangs;
        const probes = [];
        let swapDuringInventory = false;
        live.setClip201ObjectId(first);
        live.setClip201AltTranscript(true);
        t.ctx.videoAi.objectCaptionLangs = async (objectId) => {
            probes.push(objectId);
            if (objectId === first && swapDuringInventory) live.setClip201ObjectId(replacement);
            return [{ lang: 'en', source_lang: 'en' }, { lang: objectId === first ? 'es' : 'de', source_lang: 'en' }];
        };
        try {
            const oldTrack = '/c/201/download/transcript.es.vtt';
            const baseline = await getVideo('/c/201');
            assert.ok(baseline.text.includes(oldTrack), 'baseline offers the first object’s stored translation');

            swapDuringInventory = true;
            const swapped = await getVideo('/c/201');
            assert.strictEqual(swapped.status, 200);
            assert.ok(swapped.text.includes('CURRENT-TEXT'), 'the unchanged source transcript stays readable');
            assert.ok(!swapped.text.includes(oldTrack), 'no prior inventory when only the canonical object changes');
            // Each render reads the inventory twice -- the Download menu and the player's
            // tracks, as on the recording page -- and every read is of the entry object.
            assert.deepStrictEqual(probes, [first, first, first, first], 'the swap happened while reading the entry object inventory');

            const next = await getVideo('/c/201');
            assert.ok(next.text.includes('/c/201/download/transcript.de.vtt'), 'a stable replacement offers its own languages');
            assert.ok(!next.text.includes(oldTrack));
        } finally {
            live.setClip201ObjectId(null);
            live.setClip201AltTranscript(false);
            t.ctx.videoAi.objectCaptionLangs = originalLangs;
        }
    });

    await check('a final trim re-derives the full-recording link; a denied source disables downloads (10:56)', async () => {
        try {
            const page = await getDuringClipRender('/c/201', () => live.setClip201Window([8, 15]));
            assert.match(page.text, /class="ovv-btn ovv-full-rec" href="\/v\/101\?t=8"/, 'the tile seeks to the final window start');
            assert.match(page.text, /class="ovv-btn ovv-more-full" href="\/v\/101\?t=8"/, 'the More action seeks to that same start');
            assert.match(page.text, /class="ovv-source">Cut from <a href="\/v\/101\?t=8">A public recording<\/a> at 0:08/, 'the About credit links to and displays the final start');
            assert.ok(!page.text.includes('href="/v/101?t=5"') && !page.text.includes('</a> at 0:05'), 'no stale entry-window seek or displayed time');
            assert.ok(!page.text.includes('ovv-about-parts'), 'no parts spanned on the entry window');
        } finally { live.setClip201Window(null); }
        const normal = await getVideo('/c/201');
        assert.ok(normal.text.includes('class="ovv-dl"'), 'baseline: the download menu renders');
        try {
            const page = await getDuringClipRender('/c/201', () => live.setVod101Private(true));
            assert.ok(!page.text.includes('class="ovv-dl"'), 'denied source access disables the download menu');
            assert.ok(!page.text.includes('ovv-more-dl'), 'and its More-menu download entry');
        } finally { live.setVod101Private(false); }
    });

    // PR #808: the "Categories" crumb and "browse by category" go to /search#categories, and that list was drawn only from
    // Search's category counts. A process whose Search read of the counts fails (5xx, a timeout) or answers no categories
    // still drew the category page with the crumb, but /search had no #categories part. The categories are this site's
    // own list, so /search names every one of them then, without counts.
    for (const [why, answer] of [['answers 503 for the counts', () => new Response('{}', { status: 503 })],
        ['answers no category counts', () => Response.json({ results: [], next_cursor: null, facets: { category: [], channel: [] } })]]) {
        await check(`/search#categories distinguishes unknown counts from empty counts when Search ${why}`, async () => {
            const shelvesRead = (u) => u.pathname === '/api/v1/search' && u.searchParams.get('facets') === 'category,channel';
            const t2 = await boot({
                env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live',
                    MEDIAHUB_CHAT_URL: live.url, MEDIAHUB_SEARCH_URL: live.url, MEDIAHUB_VIDEO_SEARCH: 'off' },
                fetchImpl: (url, o) => (shelvesRead(new URL(String(url))) ? Promise.resolve(answer()) : fetch(url, o)),
            });
            try {
                const cat = await request(t2.base, '/category/gaming', 'openvibe.video');
                assert.strictEqual(cat.status, 200, cat.text);
                assert.ok(cat.text.includes('href="/search#categories"'), 'the crumb goes to the list');
                const list = await request(t2.base, '/search', 'openvibe.video');
                assert.strictEqual(list.status, 200);
                const part = /<section class="ovv-section" id="categories"[^>]*>(.*?)<\/section>/s.exec(list.text);
                assert.ok(part, '/search has the #categories part');
                for (const slug of ['gaming', 'irl', 'music', 'other']) {
                    if (why.includes('503')) assert.ok(part[1].includes(`href="/category/${slug}"`), `unknown counts keep ${slug} discoverable`);
                    else assert.ok(!part[1].includes(`href="/category/${slug}"`), `measured-empty ${slug} is not shown`);
                }
                assert.ok(!/title="[\d,]+ recordings?"/.test(part[1]), 'no made-up counts');
            } finally { await t2.close(); }
        });
    }

    // The owner, 12-27: pages say what they belong to. Read from the page itself, at the pinned openvibe-shared: the
    // crawler check (openvibe-shared/crawler-readability, Shared #1317) is not in a released Shared yet, and the
    // WebSite and Organization nodes every page gets come with that release's seo.js, not from this repository.
    await check('a channel page and a watch page say what they belong to', async () => {
        const channel = await getVideo('/@streamer');
        assert.strictEqual(channel.status, 200);
        const nodes = graphOf(channel.text);
        const profile = nodes.find((x) => x['@type'] === 'ProfilePage');
        assert.ok(profile, 'the channel page is a ProfilePage: ' + nodes.map((x) => x['@type']).join(', '));
        assert.strictEqual(profile.url, 'https://openvibe.video/@streamer');
        // Names in Network's display spelling (@Streamer), addresses on the lowercase handle (#890).
        assert.strictEqual(profile.name, '@Streamer');
        assert.deepStrictEqual(profile.mainEntity, { '@type': 'Person', name: '@Streamer', url: 'https://openvibe.live/@streamer' }, 'about the person whose channel it is');
        const trail = nodes.find((x) => x['@type'] === 'BreadcrumbList');
        assert.ok(trail, 'the channel page carries its breadcrumbs');
        assert.deepStrictEqual(trail.itemListElement.map((x) => [x.name, x.item]), [['Home', 'https://openvibe.video/'], ['@Streamer', 'https://openvibe.video/@streamer']]);
        assert.match(channel.text, /<nav class="crumbs" aria-label="Breadcrumbs"><a href="\/">Home<\/a> \/ @Streamer<\/nav>/, 'and shows the same trail');
        assert.match(channel.text, /<h1><span class="ovv-channel-identity"[^>]*><span class="ovv-channel-name"[^>]*>@Streamer<\/span>/, 'the heading in the same spelling');
        const list = nodes.find((x) => x['@type'] === 'ItemList');
        assert.ok(list && list.itemListElement.length >= 1, 'an ItemList of what the page lists');
        for (const item of list.itemListElement) {
            const path = new URL(item.url).pathname + new URL(item.url).search;
            assert.ok(channel.text.includes(`href="${path}"`), `the listed ${item.url} is a link on the page, not only in the schema`);
        }
        assert.ok(channel.text.includes('<link rel="alternate" type="text/markdown" href="https://openvibe.video/@streamer.md">'), 'the head names its Markdown copy');
        assert.ok(String(channel.headers.link || '').includes('<https://openvibe.video/@streamer.md>; rel="alternate"; type="text/markdown"'), 'and the Link header');
        const twin = await getVideo('/@streamer.md');
        assert.strictEqual(twin.status, 200, 'the Markdown copy it names is there');
        assert.match(String(twin.headers['content-type']), /^text\/markdown/);
        assert.ok(twin.text.includes('canonical: "https://openvibe.video/@streamer"'), 'and names its page');

        const watch = await getVideo('/v/101');
        assert.strictEqual(watch.status, 200);
        const watchNodes = graphOf(watch.text);
        const video = watchNodes.find((x) => x['@type'] === 'VideoObject');
        assert.strictEqual(video.transcript, 'Hi & bye <tag> --> here Second line --> done', 'the VideoObject carries the words on the page');
        const watchTrail = watchNodes.find((x) => x['@type'] === 'BreadcrumbList');
        assert.ok(watchTrail, 'the watch page carries its breadcrumbs');
        assert.deepStrictEqual(watchTrail.itemListElement.slice(0, 2).map((x) => [x.name, x.item]), [['Home', 'https://openvibe.video/'], ['@streamer', 'https://openvibe.video/@streamer']], 'under the channel it belongs to');
    });

    // channel-public-clip-only-item-list (review of #912, 12-28): the ItemList is what the page draws as cards, so a channel
    // with only clips lists its public clip, a mixed one lists the recording and the clip, and an empty one has none.
    await check('channel-public-clip-only-item-list: a channel ItemList names every public card it draws, clips too', async () => {
        const itemsOf = (text) => {
            const list = graphOf(text).find((x) => x['@type'] === 'ItemList');
            return list ? list.itemListElement.map((x) => x.url) : null;
        };
        const clipOnly = await getVideo('/@cliponly');
        assert.strictEqual(clipOnly.status, 200, clipOnly.text);
        assert.ok(clipOnly.text.includes('href="/c/12"'), 'the clip is a card on the page');
        assert.ok(!clipOnly.text.includes('/c/13'), 'the private clip is not');
        assert.deepStrictEqual(itemsOf(clipOnly.text), ['https://openvibe.video/c/12'], 'a clip-only channel lists its visible clip, and only it');

        const mixed = await getVideo('/@mixedchannel');
        assert.strictEqual(mixed.status, 200, mixed.text);
        assert.deepStrictEqual(itemsOf(mixed.text), ['https://openvibe.video/v/11', 'https://openvibe.video/c/12'], 'a mixed channel lists the recording and the clip');
        for (const path of ['/v/11', '/c/12']) assert.ok(mixed.text.includes(`href="${path}"`), `${path} is a card on the page`);

        t.network.addUser('emptychannel');
        const empty = await getVideo('/@emptychannel');
        assert.strictEqual(empty.status, 200, empty.text);
        assert.strictEqual(itemsOf(empty.text), null, 'a channel with nothing to show has no ItemList');
    });

    await t.close();
    await live.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
