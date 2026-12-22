-- phase: expand
-- Durable IndexNow announcement queue for every OpenVibe.Video upload, independent of whether
-- the upload has an AI edit row. Creator chapter saves/clears enqueue here and acknowledge
-- without waiting on the network; sweeps drain due rows with backoff and completion bound to
-- the effective chapter version sent.
CREATE TABLE IF NOT EXISTS video_upload_announce (
    upload_id text COLLATE "C" PRIMARY KEY REFERENCES video_uploads(id) ON DELETE CASCADE,
    state text COLLATE "C" NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done')),
    attempts integer NOT NULL DEFAULT 0,
    generation bigint NOT NULL DEFAULT 1,
    next_at text COLLATE "C",
    updated_at text COLLATE "C" NOT NULL
);
CREATE INDEX IF NOT EXISTS video_upload_announce_due ON video_upload_announce (state, next_at);

-- Resume the old queue on upgrade, preserving any scheduled delay. A newer queue entry wins if
-- the backfill runs again; a previously completed announcement must not be reopened.
INSERT INTO video_upload_announce (upload_id, next_at, updated_at)
    SELECT a.upload_id, a.announce_at, a.updated_at
    FROM video_upload_ai a JOIN video_uploads u ON u.id = a.upload_id
    WHERE a.status = 'done' AND a.announce_state = 'pending'
    ON CONFLICT (upload_id) DO NOTHING;
