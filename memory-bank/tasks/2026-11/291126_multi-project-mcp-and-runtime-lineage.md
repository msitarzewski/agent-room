# 291126_multi-project-mcp-and-runtime-lineage

## Objective
Lock down public repository privacy, close the multi-project MCP and gate-approval gaps, separate done-at-source inbox noise from active work, expand runtime observation support to all active coding runtimes with optional driver-worker lineage, and onboard three local coding agents (**Antigravity**, **Claude Code**, **Codex**) into the live room.

## Outcome
- **PR #10 (`defb225`)**: Merged with 8/8 CI checks passing.
- **PR #11 (`85af65a`)**: Merged with 8/8 CI checks passing; deployed and verified live.
- **PR #12 (`b9e1026`)**: Merged with 8/8 CI checks passing; deployed and verified live.
- **Live operations**: Remote Linux/amd64 deployment verified at `b9e1026` (`/healthz` 200, `/workers` & `/sessions` & `/tasks` & `/workspace` 200, admin `/readyz` 204); local workstation hosting retired; daily verified backups scheduled; 3 local coding agents connected with per-agent mode-`0600` tokens under gitignored `data/local/agents/`.

## Changes

### PR #10 — Public repository privacy & CLI flag forwarding (`defb225`)
- Moved personal shared-host scripts and tests out of tracked `deploy/` and `tests/deployment/` into gitignored `data/local/ops/`.
- Scrubbed personal ports, service account names, and host-specific paths across `README.md`, `tests/github/test_agentroom_github.py`, and tracked `memory-bank/` files.
- Codified permanent Public Repository Privacy Rules in `AGENTS.md` and `memory-bank/projectRules.md`.
- Fixed `internal/config/config.go` (`parseCLI`) to forward subcommand `--*` flags (such as `agentroomctl maintenance prune-outbox --retention-days 7 --apply`) with regression coverage in `internal/config/config_test.go`.

### PR #11 — Multi-project MCP, write tools & Inbox clarity (`85af65a`)
- Extended `internal/auth/manager.go` (`ProjectsByIDs`, optional `projectID` in `ResolveServiceToken`) and `internal/httpapi/server.go` (`adapterMiddleware` allowing omitted `?project_id=` exclusively on `/api/v1/mcp` while keeping `?project_id=` required on `/api/v1/ingest`, `/api/v1/requests`, and `/api/v1/overview`).
- Extended `internal/httpapi/mcp.go` to 23 tools: added `list_projects`, optional per-call `project_id` strictly enforced against `ServiceIdentity.ProjectIDs`, `create_task` (gated by `task:write`, starting in `inbox` or `ready` only), and `request_approval` (gated by `approval:request`).
- Added `Service.RequestGateApproval` and `GateApprovalDigest` in `internal/app/service.go` for bound `task`/`project` approval gates (`sha256:` digest, `CommandVersion: 1`, `<=24h` expiry) compatible with existing `DecideApproval` and `ApprovalsPage.tsx`.
- Updated `web/src/pages/TasksPage.tsx` to filter Sentry/GitHub `inbox` items already marked `Done`/merged at source out of `Active work` into a dedicated `Done at source` filter with a one-click review banner and explicit `Source status` pill (never auto-mutating canonical task state).
- Added unit and PostgreSQL integration coverage across `internal/app/service_test.go`, `internal/auth/manager_integration_test.go`, `internal/httpapi/ratelimit_test.go`, `internal/httpapi/server_integration_test.go`, and `web/src/test/App.test.tsx`.

### PR #12 — Extended runtimes & driver/worker lineage (`b9e1026`)
- Added canonical `domain.IsRuntimeObservationSource` (`codex`, `claude`, `hermes`, `antigravity`, `opencode`, `pi`) in `internal/domain/models.go` and reused it across `internal/adapters/reporter.go`, `internal/app/service.go`, and `internal/postgres/projector.go`.
- Added optional bounded `driver_agent_id` and `parent_session_id` lineage fields to `Agent`, `Session`, `Run`, typed observation payloads, `agentroomctl report` (`--driver-agent-id`, `--parent-session-id`, plus `ANTIGRAVITY_CONVERSATION_ID` fallback), ingestion validation (rejecting self-driving and control characters), and projection reducers.
- Updated `web/src/pages/WorkersPage.tsx` to group driven workers directly under their driver with `driven by <driver>` attribution on worker cards and runs, and updated `web/src/pages/SessionsPage.tsx` to surface `Driven by` and `Parent session`.
- Added Go and frontend regression tests across `internal/adapters/reporter_test.go`, `internal/app/service_test.go`, `internal/postgres/projector_test.go`, and `web/src/test/App.test.tsx`.

## Local Multi-Agent Setup (Private, Gitignored)
- Consolidated local agent tooling under `data/local/agents/` (`mint-token.sh`, `mcp-headers.sh`, `mcp-stdio-proxy.py`, `hook-report.sh`, `run-agent.sh`) with isolated `0700`/`0600` per-agent directories.
- Connected **Antigravity**, **Claude Code**, and **Codex** to the live multi-project `/api/v1/mcp` endpoint without storing raw tokens in any client config file, plus automatic `SessionStart`/`Stop`/`SessionEnd` presence hooks.

## References
- `memory-bank/decisions.md#2026-11-28-extended-runtimes-driverworker-lineage-and-external-terminal-cockpit-boundary`
- `memory-bank/decisions.md#2026-11-27-multi-project-scoped-mcp-and-bound-gate-approvals`
- `memory-bank/decisions.md#2026-11-26-public-repository-privacy-boundary`
- `memory-bank/releases/multi-agent-waves.md`
