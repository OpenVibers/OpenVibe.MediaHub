-- phase: expand
-- Pending caption translations (M32 Review 7): a signed-in GET enqueues a translation;
-- the ai-edit sweep drains a bounded number per tick, so a web request never spends AI
-- budget synchronously. 'done' rows are the served cache (unchanged semantics).
ALTER TABLE video_upload_captions ADD COLUMN state text COLLATE "C" NOT NULL DEFAULT 'done';
CREATE INDEX video_upload_captions_pending ON video_upload_captions (state, created_at) WHERE state = 'pending';
