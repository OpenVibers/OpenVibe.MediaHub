-- phase: expand
-- Internal receipt of OpenVibe.Video uploads actually served in GET /api/v1/feed/public, so a public upload that
-- later becomes hidden, removed, unlisted or private is explicitly withdrawn from OpenVibe.Network's public feed
-- (including oldest/last/empty/below-page cases and ETag/304 refreshes) and a republished one outside the page can
-- be restored at its original publication time. Only the upload id and whether its withdrawal was announced are
-- stored (never title, description, thumbnail, owner or bytes).
CREATE TABLE IF NOT EXISTS video_feed_publications (
    source_id  text COLLATE "C" PRIMARY KEY,
    withdrawn  boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
-- Reconcile uploads published through the public mediahub.video.published event before this ledger existed.
INSERT INTO video_feed_publications (source_id)
    SELECT id FROM video_uploads WHERE published_at IS NOT NULL
    ON CONFLICT (source_id) DO NOTHING;
