CREATE TABLE IF NOT EXISTS whatsapp_reply_outbox (
  message_id TEXT PRIMARY KEY,
  recipient TEXT NOT NULL,
  reply_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'needs_review')),
  created_at TEXT NOT NULL,
  started_at TEXT,
  sent_at TEXT,
  provider_message_id TEXT,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_reply_outbox_status_created
  ON whatsapp_reply_outbox(status, created_at);
