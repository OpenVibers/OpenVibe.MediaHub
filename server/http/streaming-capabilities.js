'use strict';

/**
 * Public streaming capability discovery for OpenVibe.Video (Streaming Core order step 8): what this server serves
 * to viewers, in the streaming.capabilities@1 shape. It is anonymous metadata only: no stream key, per-item offer
 * or access grant. The watch pages play HLS (Media's segment timeline) with a direct MP4/file fallback; uploads
 * are files, not a streaming ingest protocol, so ingest is empty. Served on the video host only.
 */
const PATH = '/api/v1/streaming/capabilities';
const REF = 'streaming.capabilities@1';
const OPTIONS_HEADERS = new Set(['accept', 'content-type']);

function videoHostname(config) {
    try { return new URL(config && config.video && config.video.url).hostname.toLowerCase(); } catch { return null; }
}

/** Router capabilities of the viewer surface, not claims about any single item's codecs. */
function capabilities() {
    return {
        service: 'media-hub',
        ingest: [],
        egress: [
            { tech: 'hls', latency_class: 'standard', enabled: true },
            { tech: 'mp4', latency_class: 'standard', enabled: true },
        ],
        transcode: { allowed: false, targets: [] },
    };
}

function contractRegistry(contracts) {
    try {
        const entry = contracts.resolve(REF);
        return entry && entry.id === 'streaming.capabilities' && /^1\./.test(entry.version) &&
            typeof contracts.validate === 'function' ? contracts : null;
    } catch { return null; }
}

function addPublicHeaders(res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
}

/** Mount GET/HEAD/OPTIONS on the exact public resource before the credentialed API and page routes. */
function mountPublicCapabilities(app, { config, contracts = require('openvibe-contracts') }) {
    const registry = contractRegistry(contracts);
    const siteHost = videoHostname(config);
    const exact = (req, res, next, run) => (req.path === PATH && (!siteHost || String(req.hostname || '').toLowerCase() === siteHost))
        ? run() : next();
    function get(req, res, next) {
        return exact(req, res, next, () => {
            addPublicHeaders(res);
            const unavailable = () => res.set('Cache-Control', 'no-store').status(503)
                .json({ error: 'Streaming capabilities unavailable' });
            try {
                if (!registry) return unavailable();
                const doc = capabilities(config);
                if (registry.validate(REF, doc).valid !== true) return unavailable();
                return res.set('Cache-Control', 'public, max-age=60, must-revalidate').json(doc);
            } catch { return unavailable(); }
        });
    }
    app.route(PATH).head(get).get(get).options((req, res, next) => exact(req, res, next, () => {
        res.set('Cache-Control', 'no-store');
        const method = req.get('Access-Control-Request-Method');
        const headers = String(req.get('Access-Control-Request-Headers') || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
        if ((method && method !== 'GET' && method !== 'HEAD') || headers.some((h) => !OPTIONS_HEADERS.has(h))) {
            return res.status(403).end();
        }
        addPublicHeaders(res);
        return res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
            .set('Access-Control-Allow-Headers', 'Accept, Content-Type').status(204).end();
    }));
}

module.exports = { PATH, REF, capabilities, mountPublicCapabilities, videoHostname };
