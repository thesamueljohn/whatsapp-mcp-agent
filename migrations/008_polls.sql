-- Polls, plus a copy of every sent message so WhatsApp can ask for a re-send and so poll votes can be decrypted.
ALTER TABLE drafts ADD COLUMN poll TEXT;
ALTER TABLE scheduled_sends ADD COLUMN poll TEXT;
ALTER TABLE scheduled_sends ADD COLUMN results_of TEXT;

CREATE TABLE sent_messages (
  wa_message_id TEXT PRIMARY KEY,
  chat_jid TEXT NOT NULL,
  content_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_sent_created ON sent_messages (created_at);

CREATE TABLE polls (
  id TEXT PRIMARY KEY,
  chat_jid TEXT NOT NULL,
  question TEXT NOT NULL,
  options TEXT NOT NULL,
  multiple INTEGER NOT NULL,
  draft_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_polls_created ON polls (created_at DESC);

CREATE TABLE poll_votes (
  poll_id TEXT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  voter_jid TEXT NOT NULL,
  selected TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (poll_id, voter_jid)
);
