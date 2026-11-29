# November 2026 Tasks

## Completed

### 2026-11-26–29 — Public privacy hygiene, multi-project MCP, gate approvals, and runtime lineage (PRs #10–#12)

- **PR #10 (`defb225`)**: Moved personal shared-host scripts/tests out of tracked files into gitignored `data/local/ops/`, scrubbed personal ports/paths across docs and tests, codified Public Repository Privacy Rules in `AGENTS.md` and `memory-bank/projectRules.md`, and fixed `agentroomctl` subcommand flag forwarding.
- **PR #11 (`85af65a`)**: Added multi-project `/api/v1/mcp` (`list_projects` + optional per-call `project_id` strictly enforced against `ServiceIdentity.ProjectIDs`), `create_task`, `request_approval` (run + task/project gate approvals with bound `sha256:` digests), and `TasksPage` Active work vs. Done-at-source filtering.
- **PR #12 (`b9e1026`)**: Added canonical `domain.IsRuntimeObservationSource` (`codex`, `claude`, `hermes`, `antigravity`, `opencode`, `pi`), optional `driver_agent_id`/`parent_session_id` lineage across backend/CLI/projections, and driver-grouped rendering on `WorkersPage` and `SessionsPage`.
- Upgraded and verified remote Linux/amd64 deployment on `b9e1026`, retired local workstation hosting, scheduled daily verified backups, and wired **Antigravity**, **Claude Code**, and **Codex** to the live multi-project MCP server with automatic presence hooks under gitignored `data/local/agents/`. [Task record](291126_multi-project-mcp-and-runtime-lineage.md) · [Next release plan](../../releases/multi-agent-waves.md)

### 2026-11-25 — Agent MCP expansion, source_receipts compaction, and token health

- Added `db/migrations/0003_source_receipts.sql`, server-side unchanged `project.observed` heartbeat deduplication, `agentroomctl maintenance prune-outbox`, and hourly 7-day published outbox pruning while keeping `events` strictly append-only.
- Added `list_agents`, `get_project_overview`, `get_return_brief`, and `list_timeline` MCP tools to `internal/httpapi/mcp.go`.
- Added non-secret `service_tokens` health summary to `GET /api/v1/health/components`, OpenAPI schema, and `HealthPage.tsx`. [Task record](251126_mcp-and-storage-compaction.md)

### 2026-11-24 — Observability, Sentry coverage, token expiry, and shared-host ops hardening

- Fixed Sentry age-window `kept` classification so readable archived task files no longer trap healthy projects in `partial` / Coverage unknown, and added `project_heartbeat_seconds` throttling + pending-heartbeat coalescing + `auth_error_projects` reporting in `adapters/source.py` and `adapters/sentry/agentroom_sentry.py`.
- Added service-token expiry visibility to `agentroomctl doctor` and `agentroomctl service-token expiring [window-days]`.
- Fixed `deploy/run-migration.py check` to preserve `cutover-complete`/`retired` checkpoint phases, and added `backup` and `upgrade` modes to `deploy/shared-host.sh`.
- Refined Attention brief pluralization and quiet routine-monitoring copy in `web/src/pages/AttentionPage.tsx`.
- Verified Go (`go vet` + `go test -race ./...`), Python (24 Sentry + 30 GitHub + 86 deployment), Web (typecheck, ESLint, 148 Vitest, build), ShellCheck, and static/security gates. [Task record](241126_observability-and-ops-hardening.md)

### 2026-11-18 — Timeline pagination and event-type filtering

Deployed at 18:58 CST. Signed-in Safari displayed the controls. The production API for a high-volume observed project returned two 50-event pages and all seven `task.observed` events under the exact type filter. [Timeline task record](181126_timeline-pagination.md)

### 2026-11-18 — Shared-host cutover recovery

- Cutover completed at 18:22 CST. Both databases were restored, GitHub delivered from the destination, and Sentry delivered for all 99 projects through the Mac's SSH tunnel. Browser acceptance and local retirement remain pending.
- All 83 deployment tests and 53 collector tests passed in the deployment checkout. [Recovery record](181126_cutover-recovery.md)

## Earlier migration work

### 2026-11-17: Shared-host migration and source recovery

- Michael reaffirmed remote deployment as the goal. State: APPLY / WAITING_TOOL,
  working on `feat/shared-host-migration`.
- The local app/login/99-project walkthrough passes. The destination is staged
  but inactive; its isolated PostgreSQL service alone is running.
- Replaced the expired Sentry ingestion token at Michael's request with exact
  end-of-day December 31, 2026 Central expiry. Original actor, 99 project scopes
  and ingestion-only capabilities are preserved; old token revoked.
- Preserved 101,973 immutable queue records, took a consistent private backup,
  and rescheduled only failed authentication retry timers under the process
  lock. All 99 delivery errors cleared; pending and quarantined are both zero,
  with fresh successful delivery for every mapped project.
- Added remote staged-manifest/signature/privilege preflight before any local
  shutdown. It runs reviewed code inline against the old staged bundle, fails
  before fencing, and preserves uncertain-activation recovery behavior.
- Remote sudo requires interactive operator input under the canonical host
  guide. Actual cutover, remote browser acceptance and local retirement remain
  pending. No password belongs in chat or source control.
- Michael explicitly requested assistant execution. The reviewed cutover is now
  running in a dedicated native Terminal window (`Agent Room migration`) so he
  can enter sudo directly. The preflight reached sudo before any new local
  shutdown; final export/activation remain unattempted at the last check.
- 76 migration tests and 53 collector tests pass (129 total), plus bundle,
  shell/static/completeness checks. Prepared one exact interactive cutover
  command, retaining old staged hash binding and requiring fresh final exports.
- See [current context](../../activeContext.md#destination-cutover-continuation--2026-11-17)
  and [deployment procedure](../../build-deployment.md#shared-host-migration).
