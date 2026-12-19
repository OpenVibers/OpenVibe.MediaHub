-- phase: expand
-- Durable IndexNow announcement queue for every OpenVibe.Video upload, independent of whether
-- the upload has an AI edit row. Creator chapter saves/clears enqueue here and acknowledge
-- without waiting on the network; sweeps drain due rows with backoff and completion bound to
-- the effective chapter version sent.
CREATE TABLE IF NOT EXISTS video_upload_announce (
    upload_id text COLLATE "C" PRIMARY KEY REFERENCES video_uploads(id) ON DELETE CASCADE,
    state text COLLATE "C" NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done')),
    attempts integer NOT NULL DEFAULT 0,
    next_at text COLLATE "C",
    updated_at text COLLATE "C" NOT NULL
);
CREATE INDEX IF NOT EXISTS video_upload_announce_due ON video_upload_announce (state, next_at);
