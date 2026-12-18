-- phase: expand
-- Caption-translation cache entries are versioned by transcript revision (M32 Review 6):
-- ai-edit stamps each entry with a hash of the transcript it translated, so a reanalysis
-- (new words or timings) misses instead of serving stale translations, and the AI
-- idempotency key rotates with the revision.
ALTER TABLE video_upload_captions ADD COLUMN rev text COLLATE "C" NOT NULL DEFAULT '';
