-- phase: expand
-- The sha256 the uploader's browser computed for a video before it was sent (public/js/video-upload.js through
-- Shared's OVUpload.preflight). It is only ever used to find the same person's own earlier copy and offer it
-- before the bytes go up again; it is never shown, never matched across owners and never trusted for anything else.
-- Uploads made before this column, recordings and AI cuts have none, so they never match.
ALTER TABLE video_uploads ADD COLUMN IF NOT EXISTS source_sha256 text COLLATE "C";
CREATE INDEX IF NOT EXISTS video_uploads_owner_sha256 ON video_uploads (owner, source_sha256, created_at DESC) WHERE source_sha256 IS NOT NULL;
