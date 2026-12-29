'use strict';
/**
 * Our own browser scripts (public/js/*.js), minified once per process the way /shared is (openvibe-shared/minify),
 * in front of express.static. It fails open: a file the minifier cannot handle, or one it would not make smaller,
 * is served as it is; a file that is not there falls through to express.static (its 404) and is not remembered.
 *
 *   r.get(SCRIPT_PATH, minifiedScripts(PUBLIC_DIR, assetVersion));
 */
const fs = require('fs');
const path = require('path');
const cache = require('openvibe-shared/cache-policy');
const { minifyFile } = require('openvibe-shared/minify');

const SCRIPT_PATH = /^\/js\/[\w-]+\.js$/;
const bodies = new Map();

function minifiedScripts(publicDir, assetVersion) {
    return (req, res, next) => {
        const rel = req.path.slice(1);
        const file = path.join(publicDir, rel);
        if (!bodies.has(file)) {
            // Only a file that is there is kept: a miss leaves no entry, or any caller could grow the map one name at a time.
            bodies.set(file, fs.promises.readFile(file)
                .then((raw) => minifyFile(rel, raw).then((min) => (min.length < raw.length ? min : raw), () => raw), () => { bodies.delete(file); return null; }));
        }
        bodies.get(file).then((body) => {
            if (!body) return next();
            const v = req.query && req.query.v;
            res.set('Cache-Control', cache.assetHeaders(rel, { hashed: !!v && v === assetVersion(rel) }));
            res.type('application/javascript; charset=utf-8').send(body);
        }, next);
    };
}

module.exports = { minifiedScripts, SCRIPT_PATH, cachedScripts: () => bodies.size };
