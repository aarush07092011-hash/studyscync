-- Phase 3: chat-with-guide conversation history.
-- One row per message. We keep the whole transcript so the AI can use prior
-- turns as context. Indexed by (guide_id, created_at) so a guide's history
-- loads in chronological order with a single index scan.

CREATE TABLE IF NOT EXISTS guide_chat_messages (
    id         SERIAL PRIMARY KEY,
    guide_id   INTEGER NOT NULL REFERENCES study_guides(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role       VARCHAR(20) NOT NULL CHECK (role IN ('user', 'assistant')),
    content    TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_guide_chat_messages_guide_id_created_at
    ON guide_chat_messages (guide_id, created_at);

CREATE INDEX IF NOT EXISTS idx_guide_chat_messages_user_id
    ON guide_chat_messages (user_id);