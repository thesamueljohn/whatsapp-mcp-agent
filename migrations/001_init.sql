-- Sensitive columns hold AES-256-GCM ciphertext produced by src/security/crypto.ts.

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Baileys credentials + Signal keys (all key types, incl. v7 lid-mapping/device-list/tctoken).
CREATE TABLE wa_auth (
  type TEXT NOT NULL,          -- 'creds' or a signal key type
  id TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (type, id)
);

CREATE TABLE contacts (
  jid TEXT PRIMARY KEY,
  lid TEXT,
  phone_e164 TEXT,
  display_name TEXT,
  push_name TEXT,
  is_group INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_contacts_name ON contacts(display_name COLLATE NOCASE);
CREATE INDEX idx_contacts_phone ON contacts(phone_e164);
CREATE INDEX idx_contacts_lid ON contacts(lid);

CREATE TABLE chats (
  jid TEXT PRIMARY KEY,
  name TEXT,
  is_group INTEGER NOT NULL DEFAULT 0,
  last_message_at INTEGER,
  unread_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_chats_recent ON chats(last_message_at DESC);

CREATE TABLE messages (
  id TEXT NOT NULL,
  chat_jid TEXT NOT NULL,
  from_me INTEGER NOT NULL,
  sender_jid TEXT,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  body_enc TEXT,               -- encrypted; only stored when history sync is enabled
  PRIMARY KEY (chat_jid, id)
);
CREATE INDEX idx_messages_chat_ts ON messages(chat_jid, ts DESC);

CREATE TABLE recipient_aliases (
  alias TEXT PRIMARY KEY COLLATE NOCASE,
  jid TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE media (
  id TEXT PRIMARY KEY,
  original_name TEXT NOT NULL,
  stored_path TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  source TEXT NOT NULL,        -- upload | url | drive
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_media_expiry ON media(expires_at);

CREATE TABLE upload_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  media_id TEXT REFERENCES media(id) ON DELETE SET NULL
);

CREATE TABLE drafts (
  id TEXT PRIMARY KEY,
  recipient_jid TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  message_type TEXT NOT NULL CHECK (message_type IN ('text','image','document')),
  text TEXT,
  caption TEXT,
  attachment_ids TEXT NOT NULL DEFAULT '[]',   -- JSON array of media ids
  attachment_hashes TEXT NOT NULL DEFAULT '[]',-- JSON array of sha256
  send_as_document INTEGER NOT NULL DEFAULT 0,
  quoted_message_id TEXT,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('DRAFT','AWAITING_APPROVAL','APPROVED','SUBMITTING','SUBMITTED','DELIVERED','READ','FAILED','UNKNOWN','EXPIRED','REJECTED')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_drafts_status ON drafts(status);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES drafts(id),
  content_hash TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE TABLE outgoing_messages (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL UNIQUE REFERENCES drafts(id),
  wa_message_id TEXT,
  status TEXT NOT NULL,
  error TEXT,
  submitted_at INTEGER,
  delivered_at INTEGER,
  read_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_outgoing_wa_id ON outgoing_messages(wa_message_id);

CREATE TABLE idempotency_keys (
  key TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL,
  response_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE owner_credentials (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('passkey','totp')),
  data_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE oauth_records (
  model TEXT NOT NULL,
  id TEXT NOT NULL,
  payload_enc TEXT NOT NULL,
  grant_id TEXT,
  uid TEXT,
  user_code TEXT,
  expires_at INTEGER,
  consumed_at INTEGER,
  PRIMARY KEY (model, id)
);
CREATE INDEX idx_oauth_grant ON oauth_records(grant_id);
CREATE INDEX idx_oauth_uid ON oauth_records(uid);
CREATE INDEX idx_oauth_expiry ON oauth_records(expires_at);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,         -- owner | client:<id> | system
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);
CREATE INDEX idx_audit_ts ON audit_log(ts DESC);

CREATE TABLE owner_sessions (
  id_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  stepup_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE secrets (
  name TEXT PRIMARY KEY,
  value_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
