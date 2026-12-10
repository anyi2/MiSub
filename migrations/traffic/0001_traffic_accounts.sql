-- Anyi traffic extension v1.0
-- Apply manually to the PREVIEW D1 database first. Never auto-run this on production.
CREATE TABLE IF NOT EXISTS traffic_accounts (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL UNIQUE,
    total_bytes INTEGER NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS traffic_agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    adapter_type TEXT NOT NULL CHECK (adapter_type IN ('xray')),
    token_hash TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
    last_seen_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS traffic_sources (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    label TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (agent_id, id)
);

CREATE INDEX IF NOT EXISTS idx_traffic_sources_account
    ON traffic_sources(account_id, enabled);
CREATE INDEX IF NOT EXISTS idx_traffic_sources_agent
    ON traffic_sources(agent_id, enabled);

CREATE TABLE IF NOT EXISTS traffic_usage (
    agent_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    upload_bytes INTEGER NOT NULL DEFAULT 0 CHECK (upload_bytes >= 0),
    download_bytes INTEGER NOT NULL DEFAULT 0 CHECK (download_bytes >= 0),
    sequence INTEGER NOT NULL CHECK (sequence >= 0),
    reported_at TEXT NOT NULL,
    PRIMARY KEY (agent_id, source_id)
);

CREATE INDEX IF NOT EXISTS idx_traffic_usage_source
    ON traffic_usage(source_id);

-- Report ledger makes retries idempotent. The Agent sequence is global and monotonic.
CREATE TABLE IF NOT EXISTS traffic_agent_reports (
    agent_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence >= 0),
    payload_hash TEXT NOT NULL,
    reported_at TEXT NOT NULL,
    PRIMARY KEY (agent_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_traffic_reports_time
    ON traffic_agent_reports(reported_at);
