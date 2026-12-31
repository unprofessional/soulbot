CREATE TABLE IF NOT EXISTS counting_game (
    id BIGSERIAL PRIMARY KEY,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','suspended','retired')),
    mistake_policy TEXT NOT NULL DEFAULT 'reject' CHECK (mistake_policy IN ('reject','reset')),
    allow_consecutive BOOLEAN NOT NULL DEFAULT FALSE,
    current_count BIGINT NOT NULL DEFAULT 0 CHECK (current_count BETWEEN 0 AND 9007199254740991),
    record BIGINT NOT NULL DEFAULT 0,
    history_id BIGINT NOT NULL DEFAULT 1,
    run_id BIGINT NOT NULL DEFAULT 1,
    version BIGINT NOT NULL DEFAULT 1,
    last_author_id TEXT,
    last_message_id TEXT,
    UNIQUE (guild_id, channel_id)
);
-- Channel remains the team/game identity. Roles are reusable eligibility filters.
CREATE TABLE IF NOT EXISTS counting_allowed_role (
    game_id BIGINT NOT NULL REFERENCES counting_game(id) ON DELETE CASCADE,
    role_id TEXT NOT NULL,
    PRIMARY KEY (game_id, role_id)
);
CREATE INDEX IF NOT EXISTS counting_allowed_role_lookup ON counting_allowed_role(role_id, game_id);
DROP INDEX IF EXISTS counting_active_role;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema=current_schema() AND table_name='counting_game' AND column_name='role_id') THEN
        INSERT INTO counting_allowed_role(game_id, role_id)
            SELECT id, role_id FROM counting_game WHERE role_id IS NOT NULL
            ON CONFLICT DO NOTHING;
        ALTER TABLE counting_game DROP COLUMN role_id;
    END IF;
END $$;
CREATE TABLE IF NOT EXISTS counting_event (
    id BIGSERIAL PRIMARY KEY,
    game_id BIGINT NOT NULL REFERENCES counting_game(id),
    history_id BIGINT NOT NULL,
    run_id BIGINT NOT NULL,
    version BIGINT NOT NULL,
    kind TEXT NOT NULL,
    author_id TEXT,
    message_id TEXT UNIQUE,
    number BIGINT,
    detail JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS counting_event_game ON counting_event(game_id, history_id, run_id);

-- Optional effects are disabled on every existing game until explicitly configured.
ALTER TABLE counting_game ADD COLUMN IF NOT EXISTS reward_role_id TEXT;
ALTER TABLE counting_game ADD COLUMN IF NOT EXISTS punishment_role_id TEXT;
CREATE TABLE IF NOT EXISTS counting_role_action (
    id BIGSERIAL PRIMARY KEY,
    game_id BIGINT NOT NULL REFERENCES counting_game(id) ON DELETE CASCADE,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('reward','punishment')),
    to_role_id TEXT NOT NULL,
    trigger_message_id TEXT NOT NULL UNIQUE,
    outcome TEXT NOT NULL,
    role_ids TEXT[] NOT NULL DEFAULT '{}',
    planned BOOLEAN NOT NULL DEFAULT FALSE,
    progress JSONB NOT NULL DEFAULT '{}',
    exceptions JSONB NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','failed','cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS counting_role_action_pending ON counting_role_action(state,next_attempt_at,id);
CREATE INDEX IF NOT EXISTS counting_role_action_member ON counting_role_action(guild_id,member_id,id);

-- Timeouts are committed with their triggering ruin and use a fixed expiry
-- so retries cannot extend a punishment after an uncertain Discord response.
CREATE TABLE IF NOT EXISTS counting_timeout_action (
    message_id TEXT PRIMARY KEY REFERENCES counting_event(message_id) ON DELETE CASCADE,
    ruin_count BIGINT NOT NULL CHECK (ruin_count >= 2),
    duration_minutes INTEGER NOT NULL CHECK (duration_minutes BETWEEN 10 AND 40320),
    expires_at TIMESTAMPTZ NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','failed','expired')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS counting_timeout_pending
    ON counting_timeout_action(next_attempt_at) WHERE state='pending';
CREATE INDEX IF NOT EXISTS counting_ruins_by_author
    ON counting_event(author_id, game_id) WHERE message_id IS NOT NULL AND author_id IS NOT NULL
    AND (kind='reset' OR detail @> '{"ruined":true}');

ALTER TABLE counting_game ADD COLUMN IF NOT EXISTS free_hand_enabled BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS counting_free_hand (
    game_id BIGINT NOT NULL REFERENCES counting_game(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL,
    credits BIGINT NOT NULL DEFAULT 0 CHECK (credits >= 0),
    generation BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (game_id, member_id)
);

ALTER TABLE counting_game ADD COLUMN IF NOT EXISTS punishment_effect TEXT
    CHECK (punishment_effect IN ('jailbreak'));
ALTER TABLE counting_game ADD COLUMN IF NOT EXISTS jailbreak_role_id TEXT;
CREATE TABLE IF NOT EXISTS counting_jailbreak_action (
    message_id TEXT PRIMARY KEY REFERENCES counting_event(message_id) ON DELETE CASCADE,
    mute_role_id TEXT,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','done','interrupted','expired')),
    released INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS counting_jailbreak_pending
    ON counting_jailbreak_action(message_id) WHERE state='pending';
-- The previous Discord leader has already stopped by schema initialization.
UPDATE counting_jailbreak_action SET state='interrupted' WHERE state='running';

ALTER TABLE counting_game ADD COLUMN IF NOT EXISTS announcement_channel_id TEXT;
