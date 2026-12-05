'use strict';
// A picture or video kept on Pics or Video shows its own thumbnail on openvibe.download/files (the owner, 2026-12-05:
// every card was a kind icon, because only Download's own files had pictures). Without a thumbnail it stays the icon.
const assert = require('assert');
const ui = require('../server/drive/ui');

const pic = { id: 7, name: 'FOOD', size: 885000, created_at: '2026-10-28T00:00:00Z', content_type: 'image/jpeg', source: 'pics', source_label: 'OpenVibe.Pics', source_url: 'https://openvibe.pics/i/food', thumb_url: 'https://openvibe.pics/i/food/thumb.webp' };
const vid = { id: 'u1', name: 'Cat wheel locked', size: 60e6, created_at: '2026-11-05T00:00:00Z', content_type: 'video/mp4', source: 'video', source_label: 'OpenVibe.Video', source_url: 'https://openvibe.video/u/u1', thumb_url: 'https://openvibe.media/t/vod-1-1796485436700-8a6b4c.jpg' };
const bare = { ...vid, thumb_url: null };
assert.ok(String(ui.fileCard(pic)).includes('<span class="dr-thumb is-pic" data-kind="image"><img src="https://openvibe.pics/i/food/thumb.webp"'), 'a Pics picture shows its thumbnail');
assert.ok(String(ui.fileCard(vid)).includes('<img src="https://openvibe.media/t/vod-1-1796485436700-8a6b4c.jpg"'), 'a Video upload shows its poster');
assert.ok(!String(ui.fileCard(bare)).includes('<img'), 'without a thumbnail the card keeps its kind icon');
console.log('drive source thumbs: Pics and Video cards show their own pictures: passed');
