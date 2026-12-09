CREATE TABLE batches (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('PENDING_CONFIRM','RUNNING','PAUSED','DONE','CANCELLED','EXPIRED')),
  template TEXT NOT NULL,
  attachment_ids TEXT NOT NULL,
  send_as TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  confirmed_by TEXT,
  confirmed_at INTEGER,
  next_send_at INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE batch_items (
  batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  jid TEXT NOT NULL,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','SENDING','SENT','FAILED','SKIPPED','UNKNOWN')),
  note TEXT,
  sent_at INTEGER,
  PRIMARY KEY (batch_id, jid)
);

CREATE TABLE bulk_optouts (
  jid TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
