-- phase: expand
-- Creator-edited chapters for OpenVibe.Video uploads (media-brain §2.2 "a creator can edit them",
-- and "applies to every media type"): the chapters an upload's owner (or staff) saves in the watch
-- page's editor, one row per upload. When a row exists the upload's watch page, chapters.vtt, chapter
-- downloads and chapter moments serve it instead of the automatic AI chapters; clearing the editor
-- deletes the row and returns the upload to its AI chapters.
CREATE TABLE IF NOT EXISTS video_upload_chapters (
    upload_id text COLLATE "C" PRIMARY KEY REFERENCES video_uploads(id) ON DELETE CASCADE,
    chapters jsonb NOT NULL,
    updated_by text NOT NULL,
    updated_at text NOT NULL
);
