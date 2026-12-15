# Anyi Traffic Extension — Cycle Accounting Design

Status: design baseline for Phase 2. This document does not change runtime behavior.

## Goals

Add optional quota-cycle accounting to managed Profile traffic without changing the Agent/Xray collection contract or losing the existing cumulative counters.

Phase 2 scope:

- Keep the current cumulative accounting as the default and preserve it for existing accounts.
- Add an opt-in UTC calendar-month cycle.
- Show current-cycle upload, download, total, remaining quota, and cycle boundaries in the Profile traffic panel.
- Preserve historical cycle totals and explicit policy-change/reset audit records.
- Keep subscription metadata consistent with the usage shown in the panel.
- Make report retries, duplicate requests, concurrent reports, and cycle rollover safe.

Out of scope:

- Automatically disconnecting users or disabling Xray when quota is reached.
- Resetting Xray StatsService counters, Agent state, Agent sequence numbers, or Agent credentials.
- Arbitrary billing-day/time-zone cycles, custom periods, prepaid packages, alerts, charts, and additional adapters. These can be considered in later phases.
- Any automatic Production migration or deployment.

## Existing behavior and constraints

The current data model has one row per Agent/source in `traffic_usage`. Its upload/download values are the latest cumulative snapshot reported by the Agent. The Agent row stores the last accepted sequence and payload hash; that pair provides retry idempotency without an unbounded report log.

The current Profile aggregation sums the enabled sources' latest cumulative snapshots. `traffic_accounts.total_bytes = 0` means unlimited. Profile expiry remains controlled by the existing Profile expiry field.

Consequences:

1. A monthly cycle must not clear or rewrite `traffic_usage` as a reset mechanism.
2. It must not reset Agent sequence numbers or local state. Doing so risks replay, duplicate accounting, and loss of the trusted baseline.
3. Existing accounts must remain in cumulative mode after the migration.
4. Enabling a cycle mid-month must not silently count all historical usage as usage in the new cycle.
5. Disabled/revoked Agent sources retain their last trusted usage according to the current semantics; cycle accounting must not erase that usage.
6. A report is a cumulative snapshot, not a delta. Cycle totals must be derived from the difference between accepted snapshots, not by adding each snapshot value.
7. The current report handler advances `traffic_agents.last_sequence` before writing source snapshots, then guards each snapshot write against that sequence/hash. Phase 2 must retain this accepted-report gate and make all cycle writes conditional on the same gate.

## Proposed policy

Add account-level policy fields (or an equivalent one-row policy table):

| Field | Meaning |
| --- | --- |
| `cycle_mode` | `cumulative` (default) or `monthly` |
| `cycle_timezone` | Fixed to `UTC` in Phase 2 |
| `cycle_effective_at` | UTC instant from which monthly accounting is enabled |
| `cycle_policy_version` | Monotonic version used to identify policy changes |

Policy rules:

- Existing rows migrate to `cumulative`; no existing account changes behavior.
- Monthly mode uses UTC calendar months: `YYYY-MM-01T00:00:00Z` through the next month boundary.
- An administrator explicitly enables monthly mode. The activation instant is recorded; historical usage before that instant is not charged to the first cycle.
- Enabling monthly mode must seed the current-cycle baseline from each source's latest accepted `traffic_usage` snapshot in the same D1 batch as the policy change. This prevents already-recorded cumulative usage from being charged retroactively.
- A source with no `traffic_usage` row at activation has no known baseline. Its first accepted report in monthly mode must establish the baseline from that incoming cumulative snapshot and contribute **zero** cycle usage. Do not use zero as the baseline for a first-ever report: that would charge unknown pre-activation traffic.
- For a source first observed after a cycle boundary, seed its baseline from the previous accepted snapshot if one exists. If no previous snapshot exists, use the first incoming snapshot and add zero.
- Changing monthly back to cumulative stops cycle aggregation but does not delete historical cycle records.
- Changing policy creates an audit record with actor, old/new mode, effective timestamp, and reason where available.
- Phase 2 does not offer an arbitrary reset button. The normal monthly boundary is automatic and deterministic.

## Data model proposal

Keep `traffic_usage` unchanged as the latest trusted cumulative snapshot.

Add dedicated, additive tables under the `traffic_*` namespace:

### `traffic_cycle_usage`

One aggregate row per account, source, and UTC cycle:

- `account_id`
- `source_id`
- `cycle_key` (UTC month, e.g. `2026-12`)
- `upload_bytes`
- `download_bytes`
- `first_reported_at`
- `last_reported_at`
- Unique key: (`account_id`, `source_id`, `cycle_key`)

The row stores deltas attributed to the cycle, not raw cumulative snapshots.

### `traffic_cycle_baselines`

Stores the cumulative snapshot baseline for a source when it first enters a cycle or when monthly mode is activated:

- `account_id`
- `source_id`
- `cycle_key`
- `baseline_upload_bytes`
- `baseline_download_bytes`
- `created_at`
- `updated_at` (needed if a counter discontinuity requires rebasing)

Unique key: (`account_id`, `source_id`, `cycle_key`).

The baseline is an audit/reference point. The delta for each report must be calculated against the immediately previous accepted `traffic_usage` snapshot, not by subtracting the cycle baseline from every report.

### `traffic_cycle_events`

Append-only audit history for policy changes, cycle initialization, and counter discontinuities:

- stable event ID
- account ID
- event type (policy enabled/disabled, cycle initialized, counter discontinuity)
- source ID where applicable
- old/new policy values where relevant
- cycle key and effective timestamp
- actor identifier where available
- created timestamp

Do not store bearer tokens, Xray UUIDs, or other secrets in these tables. Keep event creation bounded to actual state transitions; do not append a new event for every normal report.

## Accounting algorithm and D1 transaction requirements

The report endpoint remains the sole writer of accepted Agent snapshots. It must preserve the current authentication, source-binding, monotonic sequence, payload-hash, and D1 batch transaction checks.

For each accepted source snapshot:

1. Resolve the UTC cycle key from server receipt time, not from an Agent-controlled timestamp.
2. In the same D1 batch/transaction, first advance `traffic_agents.last_sequence` under the existing `last_sequence < incoming_sequence` guard.
3. For each source, create a cycle baseline if absent:
   - use the previous `traffic_usage` snapshot if one exists;
   - otherwise use the incoming snapshot itself (zero initial delta).
4. Compute upload and download deltas independently against the immediately previous accepted `traffic_usage` row. If no previous row exists, both deltas are zero.
5. Insert/update `traffic_cycle_usage` only when the report's Agent row still matches the incoming sequence and payload hash. The upsert adds the computed non-negative deltas.
6. Update `traffic_usage` with the new cumulative snapshot under the same sequence/hash guard.
7. Commit sequence, baseline, cycle aggregate, and latest snapshot atomically.

**Do not** fetch the old usage row in application code, calculate a delta outside the transaction, then write it later. That read/modify/write sequence races when reports overlap. Use SQL statements in the D1 batch so the prior snapshot is read by the database transaction immediately before it is replaced. The SQL must use the pre-update `traffic_usage` value to calculate the delta, and the cycle upsert must be guarded by the accepted Agent sequence/hash. D1 batch rollback must leave neither a partially advanced sequence nor a partial cycle aggregate.

A duplicate sequence with the same payload returns the existing duplicate response and writes no cycle data. A stale or reused sequence writes no cycle data. If a higher sequence wins a race, a lower sequence's guarded statements must be no-ops; it must not be reported as accepted. Preserve the handler's post-batch verification of the Agent sequence/hash.

The implementation must test the actual D1/SQLite SQL semantics, including `INSERT ... SELECT ... ON CONFLICT` behavior, statement order, and batch rollback. Do not assume a JavaScript pre-read is transactionally coupled to a later D1 batch.

### Activation transaction

Enabling monthly mode is a state transition, not merely a policy-field update. In one D1 batch:

1. Verify the account is enabled and still in the expected prior policy version.
2. Set monthly mode, UTC timezone, effective timestamp, and incremented policy version.
3. Seed baselines for the current UTC cycle from all existing `traffic_usage` rows joined to the account's sources.
4. Record the policy-change event.
5. If the guarded policy update affects no row, do not seed baselines or report success.

Sources without a usage row are intentionally left without a baseline until their first report, which establishes a zero-delta baseline as described above. The policy update and baseline seeding must be atomic.

### Boundary precision

The Agent reports periodically (currently every 15 seconds). A cumulative-counter delta spanning a UTC month boundary cannot be split exactly without a counter sample at the exact boundary. Attribute the delta to the cycle in which the server accepts the report and document this bounded polling-window approximation. Do not claim second-level billing precision.

### Counter decreases

If a new cumulative counter is lower than the previous accepted snapshot, do not subtract from an aggregate or create a negative delta. Treat it as a counter discontinuity:

- add zero for the decreased counter direction on that report (the other direction may still have a positive delta);
- update the cycle baseline to the new counter snapshot for diagnostics/reference;
- record a bounded discontinuity event;
- continue counting subsequent positive deltas from the new accepted snapshot.

The latest `traffic_usage` row is still updated to the new snapshot. Do not silently turn a counter reset into negative usage or add the new cumulative value as fresh usage.

## Read/API behavior

- The existing account GET response should expose policy mode, current cycle key/start/end, current-cycle upload/download/used bytes, and historical cycle summaries (bounded, newest first).
- Existing fields (`uploadBytes`, `downloadBytes`, `usedBytes`, `remainingBytes`) retain their existing meaning in cumulative mode.
- In monthly mode, those displayed quota fields represent the current cycle; historical totals remain separately available and are not added to the current quota.
- `total_bytes = 0` remains unlimited; unlimited does not mean accounting/history is disabled.
- The managed `Subscription-Userinfo` total/used values must use the same active mode and cycle totals as the Profile panel. Profile expiry remains unchanged.
- API responses must not expose token hashes, raw Agent tokens, or Xray identifiers.
- Aggregation must preserve the existing rule: only enabled sources are included in the account total; a revoked Agent's last trusted usage remains visible while its source remains enabled.

## UI behavior

The Profile traffic panel should show:

- Accounting mode (cumulative / monthly UTC).
- Current cycle range when monthly mode is enabled.
- Current-cycle upload, download, total, quota, and remaining bytes.
- A clear note that switching to monthly mode starts from the activation baseline and does not include earlier usage.
- A bounded history list of prior monthly cycles.
- A confirmation before switching modes because it changes quota interpretation.

Do not label a UTC month as a user-local billing period. The UI must explicitly say UTC.

## Migration and compatibility

- One new additive migration; no destructive ALTER/rebuild of existing traffic tables.
- New policy defaults to cumulative for every existing and newly created account unless an administrator explicitly opts in.
- Preserve all existing columns, indexes, Agent protocol fields, and installer configuration.
- No changes to the report JSON schema or Agent binary are required.
- Migration must be tested against a copy of the existing Phase 1 schema and representative account/source/usage rows.
- Include rollback guidance. Rollback must disable the new feature and retain historical cycle data; it must not attempt to reconstruct cumulative counters from cycle aggregates.

## Required tests

### Migration / defaults
- Existing account rows become cumulative without changing current displayed totals.
- New accounts default to cumulative.
- Migration is additive and leaves Agent/source/usage rows intact.

### Accounting
- Enabling monthly mode seeds baselines from existing accepted snapshots and adds no pre-activation usage.
- First report for a source with no previous snapshot establishes a baseline from the incoming snapshot and adds zero usage.
- Normal increasing snapshots add only the difference.
- Upload and download deltas are calculated independently; one counter may decrease while the other increases.
- Multiple sources aggregate into one account cycle.
- Multiple accounts remain isolated.
- Duplicate same-sequence/same-payload report does not add usage twice.
- Stale sequence and reused sequence do not write cycle rows.
- Concurrent report attempts cannot double-apply a delta; a lower sequence losing a race is not accepted.
- Month rollover initializes the next cycle from the last accepted cumulative snapshot and attributes the next accepted delta to the new cycle.
- Counter decrease records a discontinuity and does not create negative usage or double-count the reset value.
- Disabled sources follow the documented inclusion rule.
- Switching back to cumulative preserves history and restores legacy aggregation semantics.

### API / UI / protocol
- Account API exposes cycle metadata and bounded history without secrets.
- Profile panel and `Subscription-Userinfo` agree on the active cycle totals.
- Unlimited quota and Profile expiry retain existing semantics.
- Cumulative-mode accounts have byte-for-byte equivalent usage behavior to Phase 1.
- UTC month boundaries and the polling-window approximation are covered by tests.

## Delivery gates

Phase 2 must be a separate Draft PR from Phase 1. It must not depend on unmerged Phase 1 changes unless the dependency is explicitly rebased and documented after Phase 1 merges.

Before implementation is considered ready:

1. Independent review of this design and the D1 transaction semantics.
2. Unit tests for delta accounting and idempotency.
3. D1 integration tests using the Miniflare/D1 test harness.
4. Full upstream test suite, traffic extension tests, lint, and production build.
5. Preview-only migration and end-to-end acceptance after explicit approval.
6. No Production D1 migration, deployment, or VPS changes without separate explicit authorization.
