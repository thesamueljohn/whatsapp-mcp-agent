-- Files people sent, recorded (not downloaded) while message history is on. content_enc holds name, caption and fetch keys.
CREATE TABLE incoming_files (
  id TEXT PRIMARY KEY,
  msg_id TEXT NOT NULL,
  chat_jid TEXT NOT NULL,
  sender_jid TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  content_enc TEXT NOT NULL,
  UNIQUE (chat_jid, msg_id)
);
CREATE INDEX idx_incoming_files_ts ON incoming_files (ts DESC);
