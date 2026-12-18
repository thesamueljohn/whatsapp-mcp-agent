-- Reactions and "delete for everyone" are drafts too: this holds the message they act on (JSON: id, fromMe, participant).
ALTER TABLE drafts ADD COLUMN target TEXT;
