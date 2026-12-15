-- Anyi traffic extension v1.1: optional UTC monthly quota cycles.
-- Additive only. Existing accounts remain in cumulative mode.
-- Apply to a dedicated test/Preview D1 database first; never auto-run on Production.

ALTER TABLE traffic_accounts
    ADD COLUMN cycle_mode TEXT NOT NULL DEFAULT 'cumulative'
    CHECK (cycle_mode IN ('cumulative', 'monthly'));

ALTER TABLE traffic_accounts
    ADD COLUMN cycle_timezone TEXT NOT NULL DEFAULT 'UTC'
    CHECK (cycle_timezone = 'UTC');

ALTER TABLE traffic_accounts
    ADD COLUMN cycle_effective_at TEXT;

ALTER TABLE traffic_accounts
    ADD COLUMN cycle_policy_version INTEGER NOT NULL DEFAULT 1
    CHECK (cycle_policy_version >= 1);

CREATE TABLE IF NOT EXISTS traffic_cycle_usage (
    account_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    cycle_key TEXT NOT NULL CHECK (length(cycle_key) = 7),
    upload_bytes INTEGER NOT NULL DEFAULT 0 CHECK (upload_bytes >= 0),
    download_bytes INTEGER NOT NULL DEFAULT 0 CHECK (download_bytes >= 0),
    first_reported_at TEXT NOT NULL,
    last_reported_at TEXT NOT NULL,
    PRIMARY KEY (account_id, source_id, cycle_key)
);

CREATE INDEX IF NOT EXISTS idx_traffic_cycle_usage_account_cycle
    ON traffic_cycle_usage(account_id, cycle_key DESC);

CREATE TABLE IF NOT EXISTS traffic_cycle_baselines (
    account_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    cycle_key TEXT NOT NULL CHECK (length(cycle_key) = 7),
    baseline_upload_bytes INTEGER NOT NULL CHECK (baseline_upload_bytes >= 0),
    baseline_download_bytes INTEGER NOT NULL CHECK (baseline_download_bytes >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_id, source_id, cycle_key)
);

CREATE TABLE IF NOT EXISTS traffic_cycle_events (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    source_id TEXT,
    event_type TEXT NOT NULL CHECK (
        event_type IN ('policy_enabled', 'policy_disabled', 'cycle_initialized', 'counter_discontinuity')
    ),
    cycle_key TEXT,
    old_policy TEXT,
    new_policy TEXT,
    actor TEXT,
    reason TEXT,
    effective_at TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_traffic_cycle_events_account_created
    ON traffic_cycle_events(account_id, created_at DESC);
