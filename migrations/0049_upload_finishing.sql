-- phase: expand
-- A drive upload keeps its row (with file_id) after it completes, until expires_at, so a "complete" sent again
-- after a lost reply answers the same file instead of a second copy. finishing_at claims the one complete in
-- progress: a second call at the same moment is told to wait, and a claim older than ten minutes (a process that
-- stopped halfway) can be taken again. Rows made before this have both columns empty: an open upload, as before.
ALTER TABLE mh_uploads ADD COLUMN IF NOT EXISTS finishing_at text COLLATE "C";
