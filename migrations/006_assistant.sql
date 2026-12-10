-- When each chat last wrote to the owner; kept even when message history is off.
CREATE TABLE last_incoming (jid TEXT PRIMARY KEY, ts INTEGER NOT NULL);

CREATE TABLE reply_drafts (
  id TEXT PRIMARY KEY,
  jid TEXT NOT NULL,
  name TEXT NOT NULL,
  body_enc TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','SENT','DISCARDED')),
  created_at INTEGER NOT NULL
);

CREATE TABLE follow_ups (
  id TEXT PRIMARY KEY,
  jid TEXT NOT NULL,
  name TEXT NOT NULL,
  note TEXT NOT NULL,
  since INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  schedule_id TEXT
);

-- A scheduled message with this set is dropped if the recipient writes after it.
ALTER TABLE scheduled_sends ADD COLUMN unless_reply_since INTEGER;
