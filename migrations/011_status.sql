-- Scheduled status posts (JSON: media kind, background, chosen viewers).
ALTER TABLE scheduled_sends ADD COLUMN status_post TEXT;
