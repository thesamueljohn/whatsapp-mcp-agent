-- Reusable recipient lists and message templates.
CREATE TABLE saved (
  kind TEXT NOT NULL CHECK (kind IN ('list','template')),
  name TEXT NOT NULL COLLATE NOCASE,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, name)
);
