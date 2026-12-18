-- phase: expand
-- Per-language caption translations of an upload's AI transcript (server/video/ai-edit.js,
-- M32): /u/:id/captions.vtt?lang=xx serves these, translated once through OpenVibe.AI's
-- ai.translate workflow and cached here per (upload, language). One row per language kept.
CREATE TABLE video_upload_captions (
    upload_id   text COLLATE "C" NOT NULL REFERENCES video_uploads(id) ON DELETE CASCADE,
    lang        text COLLATE "C" NOT NULL,
    segments    jsonb NOT NULL DEFAULT '[]',     -- [{ start, end, text, translation }] in seconds
    created_at  text COLLATE "C" NOT NULL
);
CREATE UNIQUE INDEX video_upload_captions_key ON video_upload_captions (upload_id, lang);
