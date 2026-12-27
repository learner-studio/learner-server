-- The `habits` database: what learner-desktop reports (packages/core/src/services/learner-desktop-habits-store.ts writes it,
-- GrowthBook reads habit_events). It is not the `learner` database: scripts/habits.ts applies this file, as the
-- database's owner, when a server is installed. Every statement can run again.
CREATE TABLE IF NOT EXISTS habit_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id text NOT NULL,
    call_app text,
    call_category text DEFAULT 'work',
    "timestamp" timestamptz NOT NULL,
    habit_type text NOT NULL,
    treatment_arm text NOT NULL,
    turn_duration_sec real NOT NULL,
    words_spoken integer DEFAULT 0,
    -- The streak in seconds when the cue fired, not a time.
    warning_fired_at real,
    shock_fired_at real,
    latency_to_yield_sec real,
    breached_30s integer DEFAULT 0,
    breached_60s integer DEFAULT 0,
    was_rewarded integer DEFAULT 0,
    metadata jsonb DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_habit_experiment ON habit_events (habit_type, treatment_arm, "timestamp");
CREATE INDEX IF NOT EXISTS idx_habit_metrics ON habit_events USING gin (metadata);
CREATE INDEX IF NOT EXISTS idx_habit_session ON habit_events (session_id);

CREATE TABLE IF NOT EXISTS call_transcripts (
    call_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id text NOT NULL UNIQUE,
    filename text NOT NULL,
    meeting_title text NOT NULL,
    platform text,
    event_time timestamptz NOT NULL,
    participants jsonb DEFAULT '[]',
    ben_present boolean DEFAULT false,
    ben_spoke boolean DEFAULT false,
    is_demo boolean DEFAULT false,
    call_category text DEFAULT 'work',
    total_turns integer DEFAULT 0,
    ben_turns integer DEFAULT 0,
    ben_total_speech_sec real DEFAULT 0,
    clean_transcript text NOT NULL,
    metadata jsonb DEFAULT '{}',
    created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_call_category ON call_transcripts (call_category);
CREATE INDEX IF NOT EXISTS idx_call_time ON call_transcripts (event_time);
