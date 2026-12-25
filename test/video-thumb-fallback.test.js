'use strict';
/**
 * A video's picture lies over its kind's icon (plan 83 PLATFORM-04, as Surf #367 did for /watch): a thumbnail that
 * fails to load (a 404, Media down) leaves the icon showing instead of an empty box, with no script. The icon is drawn
 * in the page (an inline SVG), before the picture, and video.css lays the picture over it. Checked on the three places
 * a video's picture is drawn: the card grids (the home), a playlist's rows, and Your videos.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const glyphs = require('openvibe-shared/glyphs');
const { boot, check, done } = require('./helpers/boot');

const PIC = 'https://openvibe.media/t/med_pic1';
const NOW = '2026-12-24T12:00:00.000Z';
const VODS = [
    { id: 1, title: 'With a picture', created_at: NOW, duration_seconds: 600, thumbnail_url: PIC, username: 'streamer', display_name: 'Streamer', visibility: 'public' },
    { id: 2, title: 'No picture', created_at: '2026-12-24T11:00:00.000Z', duration_seconds: 600, thumbnail_url: null, username: 'streamer', display_name: 'Streamer', visibility: 'public' },
];
const CLIPS = [{ id: 100, title: 'A clip', created_at: '2026-12-24T10:00:00.000Z', duration_seconds: 20, thumbnail_url: 'https://openvibe.media/t/med_pic2', username: 'clipper', visibility: 'public' }];

function startLive() {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
            if (u.pathname === '/api/vods' && !u.searchParams.get('username')) return json(200, { vods: VODS, total: VODS.length });
            if (u.pathname === '/api/clips' && !u.searchParams.get('username')) return json(200, { clips: CLIPS, total: CLIPS.length });
            if (u.pathname === '/api/vods/1') return json(200, { vod: VODS[0] });
            if (u.pathname === '/api/content/feed') return json(200, { items: [], next: null });
            return json(404, { error: 'not found' });
        });
        server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }));
    });
}

function request(base, p, cookie) {
    return new Promise((resolve, reject) => {
        const u = new URL(base + p);
        http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Host: 'openvibe.video', ...(cookie ? { cookie } : {}) } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}

/** The inside of the picture link with this class that goes to `href`. */
function mediaOf(text, cls, href) {
    const open = `<a class="${cls}" href="${href}"`;
    const at = text.indexOf(open);
    assert.ok(at >= 0, `no ${cls} for ${href}`);
    return text.slice(at, text.indexOf('</a>', at));
}

/** The icon, drawn (an SVG of that glyph, not a script's placeholder), and the picture after it. */
function assertIconUnder(block, icon, what) {
    const under = block.indexOf('ovv-thumb-under');
    const img = block.indexOf('<img');
    assert.ok(img >= 0, `${what}: the picture is there`);
    assert.ok(under >= 0 && under < img, `${what}: the kind's icon comes before the picture, so the picture lies over it`);
    const span = block.slice(under, img);
    assert.ok(span.includes('aria-hidden="true"'), `${what}: the icon is hidden from screen readers (the title names the video)`);
    assert.ok(span.includes('<svg') && span.includes(glyphs.path(icon)), `${what}: the ${icon} glyph, drawn in the page with no script`);
}

(async () => {
    const live = await startLive();
    const t = await boot({ env: { MEDIAHUB_VIDEO_URL: 'https://openvibe.video', MEDIAHUB_LIVE_URL: live.url, MEDIAHUB_LIVE_PUBLIC_URL: 'https://openvibe.live', MEDIAHUB_VIDEO_SEARCH: 'off' } });
    const db = t.ctx.s.db;

    await check('the home grid: a card with a picture has its kind\'s icon under it; one with none keeps the maker\'s face', async () => {
        const home = await request(t.base, '/?kind=all');
        assert.strictEqual(home.status, 200, home.text.slice(0, 300));
        assertIconUnder(mediaOf(home.text, 'ovv-card-media', '/v/1'), 'video', 'a recording');
        assertIconUnder(mediaOf(home.text, 'ovv-card-media', '/c/100'), 'scissors', 'a clip');
        const none = mediaOf(home.text, 'ovv-card-media', '/v/2');
        assert.ok(!none.includes('ovv-thumb-under') && none.includes('ovv-card-who'), 'no picture: the placeholder as before, no second layer');
    });

    await check('a playlist\'s rows: the same icon under each picture', async () => {
        await db.exec(`INSERT INTO video_playlists (id, owner, owner_username, title, description, visibility, created_at, updated_at)
                       VALUES ('vpl_01M9A00000000000000000THMB', 'user:usr_kim', 'kim', 'Thumbs', '', 'public', $1, $1)`, [NOW]);
        await db.exec(`INSERT INTO video_playlist_items (playlist_id, kind, item_id, position, added_at) VALUES ('vpl_01M9A00000000000000000THMB', 'vod', 1, 0, $1)`, [NOW]);
        const pl = await request(t.base, '/playlists/vpl_01M9A00000000000000000THMB');
        assert.strictEqual(pl.status, 200, pl.text.slice(0, 300));
        assertIconUnder(mediaOf(pl.text, 'ovv-item-media', '/v/1'), 'video', 'a playlist row');
    });

    await check('Your videos: the film icon under an upload\'s picture', async () => {
        const kim = t.network.addUser('kim');
        await db.exec(`INSERT INTO video_uploads (id, watch_id, owner, owner_username, title, description, visibility, media_vod_id, content_type, size_bytes, part_size, parts_expected, parts_received, status, state, created_at, updated_at, ready_at, duration_seconds, thumbnail_url)
                       VALUES ('vup_01M9A00000000000000000001', 'upthumb1', $1, 'kim', 'My trip', '', 'public', 9001, 'video/mp4', 1000, 1000, 1, 1, 'ready', 'active', $2, $2, $2, 30, $3)`,
        [`user:${kim.subject}`, NOW, PIC]);
        const mine = await request(t.base, '/me/videos', t.signIn(kim));
        assert.strictEqual(mine.status, 200, mine.text.slice(0, 300));
        assertIconUnder(mediaOf(mine.text, 'ovv-mythumb', '/watch?v=upthumb1'), 'film', 'Your videos');
    });

    await check('video.css lays each picture over the icon, and sizes the icon to the box\'s text', async () => {
        const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
        assert.ok(css.includes(':is(.ovv-card-media, .ovv-item-media, .ovv-mythumb) > img { position: absolute; inset: 0; }'), 'the picture lies over the icon');
        for (const box of ['.ovv-card-media', '.ovv-item-media', '.ovv-mythumb']) {
            assert.ok(new RegExp(`(^|\\n)${box.replace('.', '\\.')} \\{[^}]*position: relative`).test(css), `${box} holds the picture it lays over`);
        }
        assert.ok(css.includes('.ovv-thumb-under svg { width: 1em; height: 1em; }'), 'the icon at the placeholder\'s size');
    });

    await check('Chrome\'s broken-picture mark is painted over with the box\'s own background, leaving the icon', async () => {
        const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
        const rule = /:is\(\.ovv-card-media, \.ovv-item-media, \.ovv-mythumb\) > img::before \{([^}]*)\}/.exec(css);
        assert.ok(rule, 'only a failed picture has a ::before: the rule that covers its mark');
        assert.ok(/content: ''; position: absolute; inset: 0; background: var\(--ovv-ph-bg\);/.test(rule[1]), 'the cover fills the box with the background under it');
        // The mask keeps the cover to the corner (the mark's icon) and the edges (its frame): the middle, where the kind's
        // icon is, stays clear.
        const mask = /(?:^|\s)mask: ([^;]+);/.exec(rule[1]);
        assert.ok(mask, 'a mask');
        assert.ok(mask[1].includes('0 0 / 28px 28px no-repeat'), 'the corner');
        for (const edge of ['0 0 / 100% 3px', '0 100% / 100% 3px', '0 0 / 3px 100%', '100% 0 / 3px 100%']) assert.ok(mask[1].includes(edge), `the edge ${edge}`);
        assert.ok(!/(^|,)\s*var\(--ovv-m\)\s*(,|$)/.test(mask[1]), 'no layer covers the whole box');
        // One background for both, so the cover matches what is under it.
        assert.ok(/\.ovv-card-placeholder \{[^}]*background: var\(--ovv-ph-bg, var\(--ovv-card\)\);/.test(css), 'the placeholder paints --ovv-ph-bg');
        assert.ok(/\.ovv-card-media, \.ovv-item-media \{ --ovv-ph-bg: radial-gradient\(/.test(css), 'cards and playlist rows set it');
        assert.ok(/\.ovv-mythumb \{[^}]*--ovv-ph-bg: color-mix\(in srgb, var\(--ovv-accent\) 12%, var\(--ovv-card\)\);/.test(css), 'Your videos sets its own tint over the row');
    });

    await t.close();
    await live.close();
    done();
})();
