CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  jid TEXT NOT NULL,
  name TEXT NOT NULL,
  goal TEXT NOT NULL,
  opening TEXT,
  status TEXT NOT NULL CHECK (status IN ('PENDING_APPROVAL','ACTIVE','ENDED')),
  end_reason TEXT,
  summary TEXT,
  max_turns INTEGER NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  minutes INTEGER NOT NULL,
  seen_seq INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  approved_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE conversation_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  wa_id TEXT NOT NULL,
  from_me INTEGER NOT NULL,
  body_enc TEXT NOT NULL,
  ts INTEGER NOT NULL,
  UNIQUE (conversation_id, wa_id)
);
