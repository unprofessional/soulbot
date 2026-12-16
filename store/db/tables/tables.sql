-- -- -- -- -- --
-- DISCORD MESSSAGE ARCHIVER
-- -- -- -- -- --

-- TODO: use this to store member nicks?
-- CREATE TABLE IF NOT EXISTS user (
--     id SERIAL PRIMARY KEY,
--     username VARCHAR(50) NOT NULL UNIQUE,
--     password_hash TEXT NOT NULL,
--     created_at TIMESTAMP DEFAULT NOW()
-- );

CREATE TABLE IF NOT EXISTS guild (
    id SERIAL PRIMARY KEY,
    guild_id VARCHAR(50) NOT NULL UNIQUE,
    meta JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE guild
ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS channel (
    id SERIAL PRIMARY KEY,
    channel_id VARCHAR(50) NOT NULL UNIQUE,
    created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS member (
    id SERIAL PRIMARY KEY,
    member_id VARCHAR(50) NOT NULL UNIQUE,
    prefix VARCHAR(50) NOT NULL,
    created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS member_guild_event (
    id BIGSERIAL PRIMARY KEY,
    guild_id VARCHAR(50) NOT NULL,
    member_id VARCHAR(50) NOT NULL,
    event_type VARCHAR(10) NOT NULL CHECK (event_type IN ('join', 'leave')),
    username TEXT,
    global_name TEXT,
    display_name TEXT,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS member_sticky_role (
    guild_id VARCHAR(50) NOT NULL,
    member_id VARCHAR(50) NOT NULL,
    role_id VARCHAR(50) NOT NULL,
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (guild_id, member_id, role_id)
);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'member_sticky_role'
          AND column_name = 'captured_at'
    ) AND NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'member_sticky_role'
          AND column_name = 'assigned_at'
    ) THEN
        DELETE FROM member_sticky_role;
        ALTER TABLE member_sticky_role
        RENAME COLUMN captured_at TO assigned_at;
    END IF;
END $$;

ALTER TABLE member
ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE member
ALTER COLUMN prefix DROP NOT NULL;

CREATE TABLE IF NOT EXISTS feature (
    id SERIAL PRIMARY KEY,
    type VARCHAR(50) NOT NULL UNIQUE,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ollama_member_whitelist (
    id SERIAL PRIMARY KEY,
    member_id VARCHAR(50) NOT NULL UNIQUE,
    created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS llm_memory (
    id SERIAL PRIMARY KEY,
    member_id VARCHAR(50) NOT NULL,
    channel_id VARCHAR(50) NOT NULL,
    summary TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW(),
    UNIQUE (member_id, channel_id)
);

CREATE TABLE IF NOT EXISTS message (
    id SERIAL PRIMARY KEY,
    user_id VARCHAR(50), -- user/member/account owner of message
    guild_id VARCHAR(50), -- Stores the guild ID; nullable for direct messages
    channel_id VARCHAR(50), -- Stores the channel ID; nullable for direct messages
    message_id VARCHAR(50), -- Stores the message ID;
    content TEXT NOT NULL, -- Message content
    attachments TEXT[], -- Stores URLs of attachments as an array
    meta JSONB, -- Catch-all for other misc: username, server_name, channel_name, thread_id, 
    created_at TIMESTAMP DEFAULT NOW() -- Timestamp of the message
);

ALTER TABLE message
ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW();

ALTER TABLE message
ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;

CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS idx_guild_guild_id ON guild (guild_id);
CREATE INDEX IF NOT EXISTS idx_channel_channel_id ON channel (channel_id);
CREATE INDEX IF NOT EXISTS idx_member_member_id ON member (member_id);
CREATE INDEX IF NOT EXISTS idx_member_guild_event_member_history
ON member_guild_event (guild_id, member_id, event_type, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_member_guild_event_occurred_at
ON member_guild_event (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_member_sticky_role_member
ON member_sticky_role (guild_id, member_id);
CREATE INDEX IF NOT EXISTS idx_feature_type ON feature (type);
CREATE INDEX IF NOT EXISTS idx_ollama_member_whitelist_member_id ON ollama_member_whitelist (member_id);
CREATE INDEX IF NOT EXISTS idx_llm_memory_member_channel ON llm_memory (member_id, channel_id);
CREATE INDEX IF NOT EXISTS idx_message_user_id ON message (user_id);
CREATE INDEX IF NOT EXISTS idx_message_guild_id ON message (guild_id);
CREATE INDEX IF NOT EXISTS idx_message_content_trgm ON message USING GIN (content gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_message_guild_created ON message (guild_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_message_twitter_render_original_link
ON message (LOWER(meta->>'originalLink'), created_at DESC)
WHERE deleted_at IS NULL
  AND meta->>'kind' = 'twitter_render'
  AND attachments IS NOT NULL
  AND cardinality(attachments) > 0;
CREATE INDEX IF NOT EXISTS idx_message_twitter_render_owner_created
ON message ((meta->>'owningUserId'), created_at DESC)
WHERE meta->>'kind' = 'twitter_render'
  AND meta->>'originalLink' IS NOT NULL
  AND attachments IS NOT NULL
  AND cardinality(attachments) > 0;

INSERT INTO feature (type, enabled)
VALUES ('twitter', TRUE)
ON CONFLICT (type) DO NOTHING;

CREATE TABLE IF NOT EXISTS spamton_message (
    message_id TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS spamton_media (
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    original_message_id TEXT NOT NULL,
    times BIGINT NOT NULL DEFAULT 1,
    PRIMARY KEY (guild_id, channel_id, user_id, fingerprint)
);

CREATE TABLE IF NOT EXISTS spamton_server_media (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    original_message_id TEXT NOT NULL,
    times BIGINT NOT NULL DEFAULT 1,
    PRIMARY KEY (guild_id, user_id, fingerprint)
);

-- Preserve each server total and the oldest original (Discord snowflakes are decimal IDs).
WITH legacy AS (
    SELECT DISTINCT ON (guild_id, user_id, fingerprint)
        guild_id, user_id, fingerprint, channel_id, original_message_id,
        SUM(times) OVER (PARTITION BY guild_id, user_id, fingerprint) AS times
    FROM spamton_media
    ORDER BY guild_id, user_id, fingerprint, length(original_message_id), original_message_id
)
INSERT INTO spamton_server_media (guild_id, user_id, fingerprint, channel_id, original_message_id, times)
SELECT guild_id, user_id, fingerprint, channel_id, original_message_id, times FROM legacy
ON CONFLICT (guild_id, user_id, fingerprint) DO NOTHING;
