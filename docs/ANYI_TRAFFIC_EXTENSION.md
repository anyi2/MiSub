# Anyi Traffic Extension

## Fork rules

- `main` remains the mirror of `imzyb/MiSub:main`.
- An yi changes are developed on `anyi/traffic-integration` and feature branches.
- Do not point the production Cloudflare Pages deployment at this branch before explicit review and deployment approval.
- Prefer new files under `functions/modules/traffic/`, `functions/services/traffic-*.js`, `migrations/traffic/`, `agent/`, and dedicated UI components.
- Every future upstream sync must review semantic changes in the four integration points below even when Git reports no textual conflict.

## Upstream synchronization workflow

Add the upstream remote once:

```bash
git remote add upstream https://github.com/imzyb/MiSub.git
```

For every upstream release:

```bash
git fetch upstream
git switch main
git merge --ff-only upstream/main
git push origin main
git switch anyi/traffic-integration
git rebase main
```

Before pushing the rebased integration branch, review the three integration points listed below and rerun the traffic-specific tests, upstream test suite, lint, build, and Agent tests. If the remote feature branch is already shared, use `git push --force-with-lease` only after coordinating with its reviewers. Never force-push `main`.

## New files

- `migrations/traffic/0001_traffic_accounts.sql`: dedicated D1 schema.
- `functions/services/traffic-service.js`: D1 access, Profile aggregation, response header helper.
- `functions/modules/traffic/traffic-agent-handler.js`: bearer-authenticated report endpoint.
- `functions/modules/traffic/traffic-admin-handler.js`: administrator account and Agent endpoints.
- `src/components/profiles/TrafficUsagePanel.vue`: Profile usage display and Agent registration.
- `agent/`: self-contained Xray collector and systemd installer.
- `tests/unit/traffic-service.test.js`: pure calculation validation.

## Upstream integration points

1. `functions/modules/api-router.js`: routes `POST /api/traffic/v1/report` before the admin-session gate; all `/api/traffic/*` management routes remain behind the existing admin auth gate.
2. `functions/modules/subscription/main-handler.js`: for a Profile with an enabled managed account, use the D1 aggregate for `Subscription-Userinfo` and force MiSub-controlled output rather than third-party 302 redirects. Profiles without managed accounts retain the existing airport UserInfo aggregation.
3. `src/components/profiles/ProfileCard.vue`: mounts the standalone traffic panel; no traffic business logic belongs in the card.
4. `src/i18n/messages.js`: adds Chinese and English strings under `profiles.traffic`; keep both locales in sync when adding or changing panel labels.

## Data semantics

- Profile internal `id` is the account key; `customId` and `linkId` remain public-link identifiers only.
- One Profile account has one total quota. Multiple Agent sources add their upload/download usage to that same quota.
- `total_bytes = 0` means unlimited; `Profile.expiresAt` remains the expiry authority.
- Managed and external UserInfo modes do not mix. Managed mode uses only Agent reports; external airport subscription usage is not included. Do not enable a managed account for a mixed group unless all traffic sources are measured by registered Agents.
- Agent reports are cumulative snapshots with monotonically increasing sequence numbers. The Agent row stores the latest sequence and payload hash, making retries idempotent without an unbounded report history table.
- Offline or revoked Agents keep the latest trusted usage snapshot in the Profile quota; revocation only blocks future reports.
- A Profile's managed account counts only its directly bound Agent sources. Nested child Profiles are not automatically folded into the parent account.
- No automatic expiry reset or usage reset is implemented.
- Quota is reporting/display only in this phase; exceeding total does not yet disable Xray users or nodes.

## D1 migration

Apply `migrations/traffic/0001_traffic_accounts.sql` manually to the preview D1 database first. The Worker does not auto-create these tables. Do not modify production D1 as part of coding. The migration adds only `traffic_*` tables and indexes.

## Security

- Xray StatsService must remain loopback-only.
- Agent only makes outbound HTTPS requests; no Agent listener is exposed.
- Agent token is random and shown once; D1 stores only SHA-256.
- Xray email/UUID is discovered locally by port + user level and is never uploaded.
- Administrator endpoints use MiSub's existing admin session; Agent endpoint uses only its bearer token.
- Invalid/unknown sources and stale sequence numbers are rejected.
- If Agent state is missing/corrupt, the process stops instead of resetting accumulated counters.

## Current limitations / next gates

- First Agent adapter is Xray only; sing-box and Hysteria adapters are not implemented.
- Initial UI creates one Agent and one source at a time. Multi-source per Agent can be added after the first pilot.
- The 302 route is forced to MiSub's local output for managed accounts; format-by-format acceptance is still required.
- D1 migration, production environment bindings, Cloudflare Pages deployment, and VPS installation remain manual approval steps.
- Do not call this feature production-ready until the test D1 migration, API tests, full MiSub test suite, build, Agent restart test, and Shadowrocket verification pass.
