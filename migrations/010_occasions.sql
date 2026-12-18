-- Birthdays, anniversaries and other dates worth a message.
CREATE TABLE occasions (
  id TEXT PRIMARY KEY,
  jid TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('birthday','anniversary','other')),
  label TEXT,
  month INTEGER NOT NULL,
  day INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (jid, kind, month, day)
);
