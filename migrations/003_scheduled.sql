CREATE TABLE scheduled_sends (
  id TEXT PRIMARY KEY,
  recipient_jid TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  message_type TEXT NOT NULL,
  text TEXT,
  caption TEXT,
  attachment_ids TEXT NOT NULL,
  attachment_hashes TEXT NOT NULL,
  send_as TEXT NOT NULL,
  first_run_at INTEGER NOT NULL,
  run_at INTEGER NOT NULL,
  recurrence TEXT NOT NULL CHECK (recurrence IN ('none','daily','weekly')),
  status TEXT NOT NULL CHECK (status IN ('PENDING_APPROVAL','SCHEDULED','RUNNING','DONE','CANCELLED','MISSED','FAILED','UNKNOWN')),
  content_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  approved_by TEXT,
  last_run_at INTEGER,
  last_result TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX scheduled_due ON scheduled_sends (status, run_at);
