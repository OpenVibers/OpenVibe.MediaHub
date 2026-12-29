'use strict';
// The Markdown twins of openvibe.video's public pages (openvibe-shared/agent-layer): the home, API docs, channel pages
// and watch pages of a recording or clip, at /watch?v=<watch id> (and the numbered /v/:id, /c/:id pages it still answers).
//
// A twin is the page's own render: the video router answers the request in-process, signed out, so a
// twin cannot drift from the page a browser gets and never carries a signed-in person's view. A page
// that is not public (a private recording, a missing item) has no twin. A channel page (/@name) has one for every name
// Live answers (live-client.js isUsername, 1-32 of A-Z a-z 0-9 _): 3-24 left the shortest and longest channels without.
const TWIN_PATH_RE = /^(?:\/(?:v|c)\/\d+|\/watch|\/@[A-Za-z0-9_]{1,32})$/;

/**
 * The pages with a Markdown twin: the home, API docs, every channel page (/@name) and every watch page (a recording's,
 * clip's or upload's /watch?v=<watch id>, and the numbered /v/:id, /c/:id pages still answered for an id without one). One predicate
 * for the twin renderer and the HTML page's head/Link discovery, so a page never claims a twin it does not have.
 */
function isTwinPath(path) {
    let p = String(path || '/').split(/[?#]/)[0];
    if (p === '/index.md') p = '/';
    else if (p.length > 3 && p.endsWith('.md')) p = p.slice(0, -3);
    p = p.replace(/\/+$/, '') || '/';
    return p === '/' || p === '/docs' || TWIN_PATH_RE.test(p);
}

/** A request as an anonymous browser makes it: no session, no cookies, the video host. */
function anonymousRequest(path, search, host) {
    const url = path + search;
    return {
        method: 'GET', url, originalUrl: url, path,
        params: {}, query: Object.fromEntries(new URLSearchParams(String(search || '').replace(/^\?/, ''))),
        headers: { accept: 'text/html', host },
        cookies: {}, body: undefined, protocol: 'https', secure: true,
        ip: '127.0.0.1', ips: ['127.0.0.1'], hostname: host,
        viewer: { kind: 'anonymous' },
        get(name) { return this.headers[String(name || '').toLowerCase()] || ''; },
        accepts(types) {
            if (!Array.isArray(types)) return 'text/html';
            return types.some((t) => t === 'html' || t === 'text/html') ? 'html' : false;
        },
        is() { return false; },
    };
}

/** A response that keeps what the page wrote, so the twin can be built from it. */
function captureResponse() {
    return {
        statusCode: 200, headers: {}, body: null, headersSent: false,
        status(code) { this.statusCode = code; return this; },
        set(name, value) { this.headers[String(name)] = value; return this; },
        setHeader(name, value) { this.headers[String(name)] = value; return this; },
        getHeader(name) { return this.headers[String(name)]; },
        get(name) { return this.headers[String(name)]; },
        removeHeader(name) { delete this.headers[String(name)]; },
        type(value) { this.headers['Content-Type'] = value === 'html' ? 'text/html; charset=utf-8' : String(value); return this; },
        location(url) { this.headers.Location = url; return this; },
        send(body) { this.body = body; this.headersSent = true; return this; },
        json(body) { this.body = JSON.stringify(body); this.headersSent = true; return this; },
        redirect(code, url) { this.statusCode = code; this.headers.Location = url; this.body = ''; this.headersSent = true; return this; },
        end(body) { if (body !== undefined) this.body = body; this.headersSent = true; return this; },
        cookie() { return this; }, clearCookie() { return this; },
    };
}

/** One page of `router`, answered in-process for an anonymous browser on `host`: { html } for a 200 HTML page, else null. */
async function renderIn(router, host, p, search = '') {
    const req = anonymousRequest(p, search, host);
    const res = captureResponse();
    await new Promise((resolve) => {
        let settled = false;
        const finish = () => { if (!settled) { settled = true; resolve(); } };
        const send = res.send.bind(res);
        res.send = (body) => { send(body); finish(); return res; };
        const redirect = res.redirect.bind(res);
        res.redirect = (code, url) => { redirect(code, url); finish(); return res; };
        try { router(req, res, () => finish()); } catch { finish(); }
        const timer = setTimeout(finish, 10000);
        if (timer.unref) timer.unref();
    });
    // A page that is not public (a private recording, a missing item, a redirect) has no twin.
    if (res.statusCode !== 200 || res.body == null) return null;
    const html = Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body);
    if (!/^text\/html/i.test(String(res.headers['Content-Type'] || ''))) return null;
    return { html };
}

function createAgentPages({ router, videoHost }) {
    async function renderPublicPage(path, { query } = {}) {
        const p = String(path || '/').replace(/\/+$/, '') || '/';
        if (!isTwinPath(p)) return null;
        return renderIn(router, videoHost, p, query && query.toString() ? `?${query.toString()}` : '');
    }

    return { renderPublicPage };
}

module.exports = { createAgentPages, TWIN_PATH_RE, isTwinPath, renderIn };
