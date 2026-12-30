ALTER TABLE conversation_members ADD COLUMN private_latest_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversation_members ADD COLUMN private_last_preview TEXT;
ALTER TABLE conversation_members ADD COLUMN private_last_sender_id TEXT;
ALTER TABLE conversation_members ADD COLUMN private_updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversation_members ADD COLUMN private_unread_count INTEGER NOT NULL DEFAULT 0;
