ALTER TABLE users ADD COLUMN principal_type TEXT NOT NULL DEFAULT 'user';

CREATE TABLE IF NOT EXISTS agents (
  agent_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  avatar_url TEXT,
  description TEXT,
  persona_key TEXT NOT NULL,
  system_prompt TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agents_owner ON agents(owner_user_id);
