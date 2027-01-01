'use strict';
// The video feed-source must export no reusable `list` helper: the old one turned whatever rows its store
// returned into feed cards through feedItemOf alone, with no public/ready/active eligibility check of its own
// (and no withdrawals), unlike serve(), which re-reads every candidate under PUBLIC_WHERE before emitting.
// It had no caller, so it is dropped rather than kept as a footgun for the next reuse. The guarded paths stay.
const assert = require('assert');
const feed = require('../server/video/feed-source');

assert.strictEqual(feed.list, undefined, 'no exported list: nothing can reuse the unfiltered helper');
assert.strictEqual(typeof feed.serve, 'function', 'serve (the filtered, reconciling read) stays');
assert.strictEqual(typeof feed.createVideoFeedHandler, 'function', 'the HTTP feed handler stays');
assert.strictEqual(typeof feed.feedItemOf, 'function', 'feedItemOf stays for serve()');
