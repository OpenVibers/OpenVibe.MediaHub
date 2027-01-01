'use strict';

// Honest discovery for anonymous Video API reads. Do not add owner-only,
// authenticated or write operations here. Download has its own OpenAPI spec.
const str = (extra = {}) => ({ type: 'string', ...extra });
const nullable = (type, extra = {}) => ({ type: [type, 'null'], ...extra });
const integer = (extra = {}) => ({ type: 'integer', ...extra });
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const array = (items) => ({ type: 'array', items });
const ref = (name) => ({ $ref: '#/components/schemas/' + name });
const json = (description, schema) => ({ description, content: { 'application/json': { schema } } });
const problem = (description) => ({
    description,
    content: { 'application/problem+json': { schema: ref('Problem') } },
});
const query = (name, schema, description, required = false) => ({ name, in: 'query', required, schema, description });
const path = (name, schema, description) => ({ name, in: 'path', required: true, schema, description });
const watchable = {
    kind: str({ enum: ['vod', 'clip', 'upload'] }),
    title: str({ maxLength: 200 }),
    page_url: str({ format: 'uri' }),
    thumbnail_url: nullable('string', { format: 'uri' }),
    duration_s: nullable('integer', { minimum: 0 }),
    channel: nullable('string'),
};
const SCHEMAS = {
    Watchable: object(watchable),
    Playable: object({ ...watchable, file_url: str({ format: 'uri' }) }),
    PublicPlaylist: object({
        id: str(),
        title: str(),
        description: str(),
        visibility: str({ const: 'public' }),
        item_count: integer({ minimum: 0 }),
        created_at: str({ format: 'date-time' }),
        updated_at: str({ format: 'date-time' }),
    }),
    Problem: object({
        type: str({ format: 'uri' }),
        title: str(),
        status: integer(),
        detail: str(),
        code: str(),
        error: str(),
        request_id: str(),
        trace_id: str(),
        retry_after_seconds: integer({ minimum: 0 }),
    }, ['title', 'status']),
};

const PUBLIC_READS = Object.freeze({
    '/api/v1/video/watchable': {
        operationId: 'resolveWatchableVideo',
        summary: 'Resolve a watch link to a playable video',
        description: 'Find a ready recording, clip or upload anyone with the link may watch. Private, unavailable and restricted items are not returned.',
        parameters: [query('url', str({ format: 'uri', maxLength: 2048 }), 'An HTTPS OpenVibe.Video watch page or supported legacy OpenVibe.Live recording or clip address.', true)],
        responses: {
            200: json('Playable video and its watch page.', ref('Playable')),
            400: problem('No watch page URL supplied.'),
            404: problem('The link does not identify a video anyone with the link may watch.'),
            503: problem('OpenVibe.Live did not answer the recording or clip lookup; try again later (Retry-After). Not kept.'),
        },
    },
    '/api/v1/video/watchable/latest': {
        operationId: 'listLatestWatchableVideos',
        summary: 'List recent watchable videos',
        description: 'List recent recordings, clips and uploads from public listings. Each result links to its watch page and does not include a file URL.',
        parameters: [query('limit', integer({ minimum: 1, maximum: 12, default: 8 }), 'Maximum number of videos to return.')],
        responses: { 200: json('Recent watchable videos, newest first.', object({ items: array(ref('Watchable')) })) },
    },
    '/api/v1/video/users/{username}/playlists': {
        operationId: 'listPublicVideoPlaylistsByUsername',
        summary: 'List a person’s public playlists',
        description: 'Resolve a current Network username and list only their public playlists. Private and unlisted playlists are not included.',
        parameters: [
            path('username', str({ pattern: '^[A-Za-z0-9_]{1,32}$' }), 'The person’s current OpenVibe username.'),
            query('limit', integer({ minimum: 1, maximum: 50, default: 20 }), 'Maximum number of playlists to return.'),
            query('cursor', str(), 'Opaque next_cursor returned by the previous page.'),
        ],
        responses: {
            200: json('Public playlists and the next cursor, or null when no further page remains.', object({
                playlists: array(ref('PublicPlaylist')),
                next_cursor: nullable('string'),
            })),
            404: problem('No current user could be resolved for that username.'),
            429: {
                ...problem('Playlist read budget exceeded. Retry after the indicated delay when supplied.'),
                headers: { 'Retry-After': { description: 'Seconds to wait before retrying.', schema: integer({ minimum: 0 }) } },
            },
        },
    },
});

function document(videoUrl) {
    return {
        openapi: '3.1.0',
        info: {
            title: 'OpenVibe.Video public read API',
            version: require('../../package.json').version,
            description: 'Anonymous discovery for watchable videos and public playlists. This document does not describe the OpenVibe.Download drive API.',
        },
        servers: [{ url: new URL(videoUrl).origin }],
        paths: Object.fromEntries(Object.entries(PUBLIC_READS).map(([url, read]) => [url, { get: read }])),
        components: { schemas: SCHEMAS },
    };
}

function mount(app, { videoHost, videoUrl }) {
    if (!videoHost) return;
    const spec = document(videoUrl);
    app.get('/openapi.json', (req, res, next) => {
        if (req.hostname !== videoHost) return next();
        return res.vary('Host').set('Cache-Control', 'public, max-age=300').json(spec);
    });
}

module.exports = { mount, document, PUBLIC_READS };
