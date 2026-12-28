-- phase: expand
-- Only public category counts, not channels, recordings or viewer data. One last known answer survives restart.
CREATE TABLE IF NOT EXISTS video_home_category_snapshot (
    singleton boolean PRIMARY KEY CHECK (singleton),
    categories jsonb NOT NULL CHECK (jsonb_typeof(categories) = 'array'),
    observed_at bigint NOT NULL
);
