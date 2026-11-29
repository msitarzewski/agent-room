# Multi-agent waves and cockpit integration

**Updated:** 2026-11-29
**State:** IN PROGRESS — foundation live (`b9e1026`); wave rollups and cockpit bridge next
**Baseline:** `b9e1026` (PRs #8–#12 merged and live on remote Linux/amd64 host)

## Objective

Make heterogeneous multi-agent waves (for example, a lead agent coordinating
parallel worker agents across multiple repositories, attaching verifiable
evidence against hard engineering gates, and pausing at a single human go/no-go
approval card) normal everyday operation in Agent Room.

Keep a crisp separation of responsibilities:
- **Agent Room** owns the durable multi-project control plane that survives
  closed tabs, app restarts, and host reboots: projects, tasks/gates,
  ownership, dependencies, driver-worker lineage, provenance-rich evidence,
  peer coordination requests, bound approval gates, Sentry + GitHub feeds, and
  append-only audit timelines.
- **External terminal cockpits** own live terminal execution: opening real
  tabs, safe bracketed pasting, screen-level permission detection, sub-agent
  badges, plan limits, and human keystroke takeover. Agent Room does **not**
  re-implement an in-process PTY runner inside `agentroomd`.

## Release checklist

### Foundation (Completed & Live on `b9e1026`)
- [x] Expose multi-project Streamable HTTP MCP (`/api/v1/mcp`) with `list_projects` and per-call `project_id` strictly enforced against `ServiceIdentity.ProjectIDs`.
- [x] Add `create_task` and `request_approval` (run + task/project gate approvals with bound `sha256:` digests) to the private MCP surface.
- [x] Separate Done/merged-at-source `inbox` items from Active work in `TasksPage` without auto-mutating canonical task state.
- [x] Support `codex`, `claude`, `hermes`, `antigravity`, `opencode`, and `pi` runtimes plus optional `driver_agent_id` / `parent_session_id` lineage across backend, CLI, projections, and `/workers` + `/sessions` UI.
- [x] Connect three live local coding runtimes (**Antigravity**, **Claude Code**, **Codex**) to the shared multi-project MCP server using zero-secret-in-config helpers and automatic presence hooks.

### Next Work (Milestone 8 & Operational Follow-ups)
- [ ] Widen local agent service tokens beyond `agent-rooms` to selected active projects and verify cross-project coordination in everyday waves.
- [ ] Build an optional external terminal-cockpit → Agent Room presence & lineage bridge that publishes live tab state (`working`, `blocked`/`needs-you`, `idle`, `done`) and `@driver` trees into `/api/v1/ingest`.
- [ ] Implement durable **Wave / Hard-Gate** rollups grouping related gate tasks, assigned agents, attached evidence status, and a single human go/no-go approval gate.
- [ ] Surface live driver-worker trees, active runs, and gate/PR status cleanly inside `/workspace` (desktop and immersive WebXR).
- [ ] Onboard Pip (`agent_pip`, Hermes) with least-privilege hooks, scoped token, and MCP tools once Hermes returns to its primary model.
- [ ] Configure encrypted off-host backup replication with a verified restore drill, and complete physical Vision Pro spatial comfort/input/frame-pacing acceptance.

## Reuse & Architecture Rules

- Extend existing `internal/domain`, `internal/app`, `internal/postgres`,
  `internal/httpapi`, and `web/src` modules; do not introduce a parallel
  datastore, replacement renderer, or in-process worker executor.
- Keep all hostnames, private tailnet domains, non-loopback IPs, personal
  ports, host scripts, private project names, and bearer credentials strictly
  inside gitignored `data/local/` per `memory-bank/projectRules.md#public-repository-privacy-rules`.
- Keep all machine mutations capability-gated, version-checked, idempotent, and
  auditable; human approval decisions remain exclusively human (`approval:decide`).
