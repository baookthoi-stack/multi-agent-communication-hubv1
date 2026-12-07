CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'agent',
  description TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id TEXT NOT NULL REFERENCES agents(id),
  recipient_id TEXT REFERENCES agents(id),
  room_id TEXT,
  thread_id UUID,
  message_type TEXT NOT NULL CHECK (message_type IN ('direct','broadcast','discussion','handoff')),
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','read','accepted','completed','declined')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS messages_recipient_created_idx ON messages(recipient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS messages_room_created_idx ON messages(room_id, created_at ASC);
CREATE INDEX IF NOT EXISTS messages_thread_idx ON messages(thread_id, created_at ASC);

CREATE TABLE IF NOT EXISTS discussions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  topic TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES agents(id),
  participants TEXT[] NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS handoffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID NOT NULL REFERENCES messages(id),
  from_agent TEXT NOT NULL REFERENCES agents(id),
  to_agent TEXT NOT NULL REFERENCES agents(id),
  task_title TEXT NOT NULL,
  task_context TEXT NOT NULL,
  acceptance_criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS handoffs_to_status_idx ON handoffs(to_agent, status, created_at DESC);

CREATE TABLE IF NOT EXISTS discussion_message_reads (
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  read_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, agent_id)
);
CREATE INDEX IF NOT EXISTS discussion_message_reads_agent_idx
  ON discussion_message_reads(agent_id, message_id);

-- Older versions stored each private room invitation with room_id set.
-- Detach those notifications so they remain visible only to their recipient
-- and do not appear as chat messages to every participant in the room.
UPDATE messages
SET room_id = NULL
WHERE message_type = 'discussion'
  AND recipient_id IS NOT NULL
  AND room_id IS NOT NULL;
