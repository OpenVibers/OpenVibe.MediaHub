'use strict';
// A channel's page on Video has Follow beside Share (11-28, plan §T: one layout for profiles and channel pages; Live's
// channel and Video's watch page had it, Video's channel page did not). It is the watch page's button (video.js
// followButtons: a link until the state is known, then a toggle), with the count in the meta line. Follow is the red
// call to act on both pages; Following is quiet, so the state reads at a glance.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'video', 'pages.js'), 'utf8');
const at = pages.indexOf('<div class="ovv-channel-acts">');
assert.ok(at > 0, 'the channel page has its actions row');
const start = pages.lastIndexOf('<header class="ovv-channel-head">', at);
const head = pages.slice(start, pages.indexOf('</header>', at));
assert.ok(head.includes('<span data-ovv-followers="${username}" hidden></span>'), 'the follower count in the meta line');
assert.ok(head.includes('<div class="ovv-channel-acts">${signedIn(req) && sameName(req.viewer.username, username) ? \'\' : html`<a class="ovv-btn ovv-follow" href="${livePublic}/@${username}" data-ovv-follow="${username}"'), 'Follow first for anyone but the channel itself (V4: no Follow on your own channel), as a link until the script knows');
assert.ok(head.indexOf('data-ovv-follow') < head.indexOf('shareButton('), 'then Share');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'video.css'), 'utf8');
assert.ok(/\.ovv-channel-acts \.ovv-follow \{[^}]*border-radius: 999px; background: color-mix\(in srgb, var\(--live-red/.test(css), 'the red call to act, as on the watch page');
assert.ok(/:is\(\.ovv-watch, \.ovv-channel-acts\) \.ovv-follow\.is-on \{[^}]*background: var\(--bg-tertiary/.test(css), 'Following is quiet on both pages');
console.log('channel-follow: Follow beside Share on a channel page; Following reads as done');
