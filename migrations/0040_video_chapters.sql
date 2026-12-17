-- phase: expand
-- Creator-edited chapters (M38, media-brain §2.2 "a creator can edit them"): the chapters a recording's
-- owner saved in the watch page's editor, one row per recording. When a row exists the shared chapter
-- resolver serves it as-is (source: your chapters) instead of the automatic AI/Rundown/events merge, so
-- the watch page, seek bar, chapters.vtt and the chapter downloads all show the same list. Deleting the
-- row (empty editor save) returns the recording to automatic chapters.
CREATE TABLE IF NOT EXISTS video_chapters (
    vod_id integer PRIMARY KEY,
    chapters jsonb NOT NULL,
    updated_by text NOT NULL,
    updated_at text NOT NULL
);
