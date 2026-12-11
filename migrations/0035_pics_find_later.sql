-- phase: expand
-- Plan 3.3c (12-11): "Find it later" on your own picture. Off by default (consent by opt-in): when the owner turns it on, a
-- 224-pixel copy goes to OpenVibe.Vision's private index under their own token (server/pics/find-later.js). When that was,
-- or NULL while it is off.
ALTER TABLE pics_images ADD COLUMN IF NOT EXISTS find_later_at text COLLATE "C";
