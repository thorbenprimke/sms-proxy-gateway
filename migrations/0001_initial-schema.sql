-- Messages audit log
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  telnyx_message_id TEXT,
  telnyx_group_message_id TEXT,
  client_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  message_type TEXT NOT NULL CHECK (message_type IN ('sms', 'mms', 'group_mms')),
  from_number TEXT NOT NULL,
  to_numbers TEXT NOT NULL,
  body TEXT,
  media_urls TEXT,
  status TEXT,
  telnyx_cost TEXT,
  webhook_forwarded_at TEXT,
  webhook_forward_status INTEGER,
  raw_payload TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_messages_client_id ON messages(client_id);
CREATE INDEX idx_messages_direction ON messages(direction);
CREATE INDEX idx_messages_created_at ON messages(created_at);
CREATE INDEX idx_messages_telnyx_message_id ON messages(telnyx_message_id);
CREATE INDEX idx_messages_from_number ON messages(from_number);

-- Webhook events log
CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  telnyx_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  client_id TEXT,
  phone_number TEXT,
  signature_valid INTEGER NOT NULL,
  forwarded INTEGER NOT NULL DEFAULT 0,
  forward_status INTEGER,
  raw_payload TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_webhook_events_event_type ON webhook_events(event_type);
CREATE INDEX idx_webhook_events_client_id ON webhook_events(client_id);
CREATE INDEX idx_webhook_events_created_at ON webhook_events(created_at);
