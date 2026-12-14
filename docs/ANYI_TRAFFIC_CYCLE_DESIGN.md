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

Stores the accepted cumulative snapshot baseline for a source when it first enters a cycle or when monthly mode is activated:

- `account_id`
- `source_id`
- `cycle_key`
- `baseline_upload_bytes`
- `baseline_download_bytes`
- `created_at`

Unique key: (`account_id`, `source_id`, `cycle_key`).

### `traffic_cycle_events`

Append-only audit history for policy changes and cycle initialization/rollover events:

- stable event ID
- account ID
- event type (policy enabled/disabled, cycle initialized)
- old/new policy values where relevant
- cycle key and effective timestamp
- actor identifier where available
- created timestamp

Do not store bearer tokens, Xray UUIDs, or other secrets in these tables.

## Accounting algorithm

The report endpoint remains the sole writer of accepted Agent snapshots. It must preserve the current authentication, source-binding, monotonic sequence, payload-hash, and D1 batch transaction checks.

For each accepted source snapshot:

1. Read the previously accepted cumulative upload/download snapshot from `traffic_usage` before replacing it.
2. Resolve the UTC cycle key from the server receipt time, not from an Agent-controlled timestamp.
3. If monthly mode is active and the cycle baseline does not exist, initialize it from the previous accepted snapshot. If no previous snapshot exists, use zero.
4. Compute non-negative deltas from the new snapshot minus the previous snapshot. Never add the full cumulative snapshot to a cycle aggregate.
5. Insert/update the matching `traffic_cycle_usage` row using an atomic upsert.
6. Update `traffic_usage` with the new cumulative snapshot.
7. Advance the Agent sequence/payload hash under the existing guarded write.
8. Commit the accepted snapshot, cycle delta, and sequence update atomically.

All writes for one Agent report must be in one D1 batch/transaction. A duplicate sequence with the same payload must return the existing duplicate response and must not write another cycle delta. A stale or reused sequence must not affect any cycle table.

### Boundary precision

The Agent reports periodically (currently every 15 seconds). A cumulative-counter delta spanning a UTC month boundary cannot be split exactly without a counter sample at the exact boundary. Phase 2 should attribute the delta to the cycle in which the server accepts the report and document this bounded polling-window approximation. Do not claim second-level billing precision.

### Counter decreases

If a new cumulative counter is lower than the previous accepted snapshot, do not subtract from an aggregate or create a negative delta. Treat it as a counter discontinuity:

- record a bounded diagnostic event/counter-reset marker;
- establish a new baseline at the new snapshot;
- add zero for the discontinuity report;
- continue counting subsequent positive deltas.

The implementation must not silently turn a counter reset into negative usage or double-count the new snapshot.

## Read/API behavior

- The existing account GET response should expose policy mode, current cycle key/start/end, current-cycle upload/download/used bytes, and historical cycle summaries (bounded, newest first).
- Existing fields (`uploadBytes`, `downloadBytes`, `usedBytes`, `remainingBytes`) retain their existing meaning in cumulative mode.
- In monthly mode, those displayed quota fields represent the current cycle; historical totals remain separately available and are not added to the current quota.
- `total_bytes = 0` remains unlimited; unlimited does not mean accounting/history is disabled.
- The managed `Subscription-Userinfo` total/used values must use the same active mode and cycle totals as the Profile panel. Profile expiry remains unchanged.
- API responses must not expose token hashes, raw Agent tokens, or Xray identifiers.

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
- First report for a source initializes a baseline and does not charge pre-activation usage.
- Normal increasing snapshots add only the difference.
- Upload and download deltas are calculated independently.
- Multiple sources aggregate into one account cycle.
- Multiple accounts remain isolated.
- Duplicate same-sequence/same-payload report does not add usage twice.
- Stale sequence and reused sequence do not write cycle rows.
- Concurrent report attempts cannot double-apply a delta.
- Month rollover initializes the next cycle from the last accepted cumulative snapshot.
- Counter decrease records a discontinuity and does not create negative usage.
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
