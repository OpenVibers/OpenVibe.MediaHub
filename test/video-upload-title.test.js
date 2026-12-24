'use strict';
/**
 * Choosing the file keeps a title typed before it (12-08, the config agent's walk: openvibe.video/upload replaced the
 * custom title with the file's name). An empty box still takes the name. The real choose() and titleOf() from
 * public/js/video-upload.js run here with stand-ins for the page.
 *
 *   node test/video-upload-title.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'video-upload.js'), 'utf8');
function pick(name) {
    const at = src.indexOf(`function ${name}(`);
    assert.ok(at > 0, `${name} is in video-upload.js`);
    let depth = 0;
    let i = src.indexOf('{', at);
    while (i < src.length) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}') { depth -= 1; if (depth === 0) break; }
        i += 1;
    }
    return src.slice(at, i + 1);
}

function run(typed, fileName) {
    const form = { elements: { title: { value: typed } } };
    const env = { state: {}, form, meterEl: {}, button: {}, meter: { update() {} }, start() {}, say() {}, check: () => Promise.resolve(null), lookup: null };
    // eslint-disable-next-line no-new-func
    new Function(...Object.keys(env), `${pick('titleOf')}\n${pick('choose')}\nchoose({ name: ${JSON.stringify(fileName)}, size: 10 });`)(...Object.values(env));
    return form.elements.title.value;
}

assert.strictEqual(run('My trip to the coast', 'IMG_2041.mp4'), 'My trip to the coast', 'a typed title stays');
assert.strictEqual(run('', 'my_trip-video.mp4'), 'my trip video', 'an empty box takes the file name');
assert.strictEqual(run('   ', 'clip.mov'), 'clip', 'spaces are an empty box');
console.log('video upload title: all checks passed');
