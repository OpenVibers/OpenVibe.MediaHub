-- phase: expand
-- Internal receipt of OpenVibe.Video uploads actually served in GET /api/v1/feed/public, so a public upload that
-- later becomes hidden, removed, unlisted or private is explicitly withdrawn from OpenVibe.Network's public feed
-- (including oldest/last/empty/below-page cases and ETag/304 refreshes) and a republished one outside the page can
-- be restored at its original card time. Only the upload id, whether its withdrawal was announced and the timestamp
-- of the first card served (card_at) are stored (never title, description, thumbnail, owner or bytes).
CREATE TABLE IF NOT EXISTS video_feed_publications (
    source_id  text COLLATE "C" PRIMARY KEY,
    withdrawn  boolean NOT NULL DEFAULT false,
    card_at    text COLLATE "C",
    created_at timestamptz NOT NULL DEFAULT now()
);
-- Reconcile uploads published through the public mediahub.video.published event before this ledger existed.
-- published_at alone is not proof: 0017_published_backfill set it to COALESCE(ready_at, created_at) on legacy
-- uploads without any event, and one may since be link-only or private, so its id in `withdrawn` would announce
-- it. Evidence is the event row still in the outbox (pending or sent, not rejected) or, once the relay pruned it,
-- a published_at that maybePublished wrote (anything but 0017's value) on a person's upload whose event was not
-- rejected. A legacy upload without evidence is tracked only once a GET actually serves it.
INSERT INTO video_feed_publications (source_id)
    SELECT v.id FROM video_uploads v
    WHERE v.published_at IS NOT NULL
      AND (EXISTS (SELECT 1 FROM event_outbox o WHERE o.rejected_at IS NULL
                     AND o.envelope->>'event_type' = 'mediahub.video.published' AND o.envelope->'subject'->>'id' = v.id)
           OR (v.owner ~ '^(user:)?usr_' AND v.published_at IS DISTINCT FROM COALESCE(v.ready_at, v.created_at)
               AND NOT EXISTS (SELECT 1 FROM event_outbox o WHERE o.rejected_at IS NOT NULL
                     AND o.envelope->>'event_type' = 'mediahub.video.published' AND o.envelope->'subject'->>'id' = v.id)))
    ON CONFLICT (source_id) DO NOTHING;
