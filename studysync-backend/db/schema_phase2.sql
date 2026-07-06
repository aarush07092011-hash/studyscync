-- StudySync Phase 2 Schema
-- Run this after Phase 1 schema:
--   psql -U postgres -d studysync -f db/schema.sql          (Phase 1)
--   psql -U postgres -d studysync -f db/schema_phase2.sql   (Phase 2)

-- --- Friendships ---
-- Always store user1_id < user2_id to prevent duplicate (A,B)/(B,A) rows.
-- A unique partial index on the canonical pair guarantees this.
CREATE TABLE IF NOT EXISTS friendships (
    id         SERIAL PRIMARY KEY,
    user1_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user2_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- 'pending' = user1 sent the request, awaiting user2 acceptance
    -- 'accepted' = mutual friendship
    status     VARCHAR(20) NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'accepted')),
    -- who sent the request (always one of user1_id or user2_id)
    requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (user1_id < user2_id),
    CHECK (requester_id = user1_id OR requester_id = user2_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_friendships_pair
    ON friendships (user1_id, user2_id);

CREATE INDEX IF NOT EXISTS idx_friendships_user1 ON friendships(user1_id);
CREATE INDEX IF NOT EXISTS idx_friendships_user2 ON friendships(user2_id);

-- --- Competitive Sessions ---
-- A session is a time-boxed multiplayer quiz built from one study guide.
CREATE TABLE IF NOT EXISTS competitive_sessions (
    id                SERIAL PRIMARY KEY,
    creator_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_name      VARCHAR(255) NOT NULL,
    guide_id          INTEGER NOT NULL REFERENCES study_guides(id) ON DELETE CASCADE,
    duration_minutes  INTEGER NOT NULL CHECK (duration_minutes > 0 AND duration_minutes <= 120),
    -- 'waiting' = accepting joiners, no questions yet
    -- 'active'  = in progress (server-side timer running)
    -- 'completed' = ended, leaderboard finalised
    status            VARCHAR(20) NOT NULL DEFAULT 'waiting'
                      CHECK (status IN ('waiting', 'active', 'completed')),
    start_time        TIMESTAMPTZ,
    end_time          TIMESTAMPTZ,
    -- questions is the JSON array returned by Claude at session-create time.
    -- Stored so the session is reproducible even if the guide is later edited/deleted.
    questions         JSONB NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_creator ON competitive_sessions(creator_id);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON competitive_sessions(status);

-- --- Session Participants ---
-- One row per (session, user). Tracks join time and per-user streak snapshot
-- (the streak in Redis is the live source of truth; this is the persisted snapshot).
CREATE TABLE IF NOT EXISTS session_participants (
    session_id INTEGER NOT NULL REFERENCES competitive_sessions(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (session_id, user_id)
);

-- --- Session Scores ---
-- One row per (session, user) summarising their final performance.
-- Created/updated when the session ends OR when the user submits their final answer.
CREATE TABLE IF NOT EXISTS session_scores (
    id               SERIAL PRIMARY KEY,
    session_id       INTEGER NOT NULL REFERENCES competitive_sessions(id) ON DELETE CASCADE,
    user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    score            INTEGER NOT NULL DEFAULT 0,
    correct_answers  INTEGER NOT NULL DEFAULT 0,
    total_questions  INTEGER NOT NULL DEFAULT 0,
    time_taken       INTEGER NOT NULL DEFAULT 0,  -- seconds from session start to last answer
    rank             INTEGER,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (session_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_scores_session ON session_scores(session_id);
CREATE INDEX IF NOT EXISTS idx_scores_user ON session_scores(user_id);

-- --- Leaderboard ---
-- Aggregated stats per user. Updated by a Redis -> SQL flush when sessions complete.
CREATE TABLE IF NOT EXISTS leaderboard (
    id            SERIAL PRIMARY KEY,
    user_id       INTEGER UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    weekly_score  INTEGER NOT NULL DEFAULT 0,
    all_time_score INTEGER NOT NULL DEFAULT 0,
    streak        INTEGER NOT NULL DEFAULT 0,  -- consecutive days with at least one session
    last_updated  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_leaderboard_weekly ON leaderboard(weekly_score DESC);
CREATE INDEX IF NOT EXISTS idx_leaderboard_alltime ON leaderboard(all_time_score DESC);