-- phase: expand
-- What the picture of an upload shows (12-12, the owner: uploads should have "all the AI analysis … like our live shit
-- does"): OpenVibe.AI's media.analyze looks at a frame of each scene (input vision: true) and answers what each shows
-- and their tags. The tags show under the description and go into search; the frames stay for the next use.
ALTER TABLE video_upload_ai ADD COLUMN IF NOT EXISTS tags jsonb NOT NULL DEFAULT '[]';
ALTER TABLE video_upload_ai ADD COLUMN IF NOT EXISTS seen jsonb NOT NULL DEFAULT '[]';
