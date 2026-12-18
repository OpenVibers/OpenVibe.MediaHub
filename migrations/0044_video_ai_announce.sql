-- phase: expand
-- Persisted IndexNow announcement state for an upload's AI edit (M46 review): the analysis
-- marks itself done when the edit lands, but the announcement (watch page + chapter moments)
-- can fail after its retries; announce_state keeps that work resumable by the sweep instead
-- of losing the unsent chunk with the completed analysis. Existing rows are 'done' (already
-- announced, or never public); a fresh completion sets 'pending' in the same save.
ALTER TABLE video_upload_ai ADD COLUMN announce_state text COLLATE "C" NOT NULL DEFAULT 'done';
ALTER TABLE video_upload_ai ADD COLUMN announce_at text COLLATE "C";
CREATE INDEX video_upload_ai_announce_due ON video_upload_ai (announce_state, announce_at);
