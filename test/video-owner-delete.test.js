'use strict';
/**
 * The owner deletes a recording or clip from the More menu. Delete sits beside Edit there as a small question with
 * one button; the form carries confirm=1 for the route's check; the edit panel no longer hides a second delete.
 *
 *   node test/video-owner-delete.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { deleteAction } = require('../server/video/watch-ui');

const out = String(deleteAction({ action: '/v/42', what: 'recording' }));
assert.match(out, /<details class="ovv-pop ovv-deleter" data-ovv-menu>/, 'a small confirmation menu');
assert.match(out, /Delete this recording\?/, 'it asks first');
assert.match(out, /<form method="post" action="\/v\/42\/delete"><input type="hidden" name="confirm" value="1">/, 'the form confirms itself');
assert.match(out, /Delete for good<\/button>/, 'one button says what happens');

const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'video', 'pages.js'), 'utf8');
// The owner's controls ride on the title row, on both watch pages (11-17, Maticus: Edit and Delete were buried in
// More; 12-20, the owner: the controls move onto the title row beside the title, not a boxed row below it).
assert.ok(pages.includes('deleteAction({ action: `/${kind === \'vod\' ? \'v\' : \'c\'}/${id}`, what })'), 'Delete is in the owner controls');
// 11-18: staff's controls say it is staff's ("As staff"), so each page says whether the viewer owns it.
assert.ok(pages.includes("titleLine('Stream recording', vod.title || 'Stream recording', manageable ? ownerBar('vod', id, vod, !owns(req, 'vod', vod)) : '')") && pages.includes("titleLine(aiClip ? 'AI clip' : 'Clip', clip.title || 'Clip', manageable ? ownerBar('clip', id, clip, !owns(req, 'clip', clip), mayChangeVisibility(req, 'clip', clip, currentSource && currentSource.username)) : '')"), 'owner controls on the title row of both watch pages');
const uploads = fs.readFileSync(path.join(__dirname, '..', 'server', 'video', 'upload-routes.js'), 'utf8');
assert.ok(uploads.includes("titleLine('Upload', row.title, ownerBar)"), 'and on an upload\'s watch page');
const more = pages.slice(pages.indexOf('const watchMore = '), pages.indexOf('const ownerBar = '));
assert.ok(!/deleteAction|editButton/.test(more), 'not in More');
const panel = pages.slice(pages.indexOf('function ownerPanel('), pages.indexOf('// The shell\'s navbar/footer scripts'));
assert.ok(!/ovv-danger|I want to delete it for good/.test(panel), 'the edit panel no longer hides a second delete');
console.log('video: Delete is in the owner bar, one question, one button');
