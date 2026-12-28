# Multi-agent waves and cockpit integration

**Updated:** 2026-12-27
**State:** Milestones 8 and 9 complete. Signed webhooks and portfolio/voice follow-ups in progress.

**Baseline:** `main` at `6d75d8c` (PR #33). Last documented live verification at `4d72c48` (PR #20).

## Objective

Make heterogeneous multi-agent waves (for example, a lead agent coordinating
parallel worker agents across multiple repositories, attaching verifiable
evidence against hard engineering gates, narrating milestones in a shared room,
and pausing at a single human go/no-go approval card) normal everyday operation
in Agent Room.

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

### Milestone 8 & Milestone 9 (Completed & Live on `4d72c48`)
- [x] Widen local agent service tokens across authorized projects via default-allow fleet (`all_except`) tokens (`0004_fleet_access_and_projects.sql`, `agentroomctl service-token create-fleet`, PR #15) and verify cross-project coordination in everyday waves.
- [x] Add cross-project **"What landed"** portfolio activity feed (`0005_portfolio_activity_index.sql`, `GET /api/v1/portfolio/activity`, MCP `list_portfolio_activity`), dedicated `/portfolio` dashboard, active-first `#project-id` picker, and human-only `completed`/`archived` enforcement (PRs #14, #16–#18).
- [x] Build portable external terminal-cockpit → Agent Room presence & lineage bridge (`agentroomctl report --batch-stdin` NDJSON with normalized `cockpit_state` mappings and per-lane durable queues, PR #19).
- [x] Implement durable **Wave / Hard-Gate** rollups (`wave_id` + `gate` on `Task`, Waves & hard gates rollup + wave filter on `/tasks`, PR #19).
- [x] Surface live driver-worker trees, active runs, and wave/gate status cleanly inside `/workspace` (PR #19).
- [x] Add MCP `ServerOptions.Instructions` narration guidance, interleaved **Work + Chat** room on `/chat`, and opt-in zero-key browser Web Speech **Ambient Voice** (Milestone 9, PR #20).

### Merged after Milestone 9 (PRs #22–#33)

- [x] Record the earlier promotion (#22) and add optional neural TTS with browser fallback, fleet voice controls, persisted Listen, audio unlock, spoken ID filtering and configurable pronunciations (#23–#28).
- [x] Add mode-aware Portfolio navigation, live `/activity` telemetry, the reactive waveform and full-window Stage view (#29–#32).
- [x] Publish the [Agent Installation Runbook](../../README.md#install-with-your-coding-agent) (#33). [December task record](../tasks/2026-12/271226_neural-voice-and-activity-stage.md)

### Remaining Operational & Follow-up Items
- [ ] **Signed webhook pilot for Hermes (`3881d8af`)** — Deliver only opted-in, directed coordination requests. Verify signed metadata, freshness, recipient and current MCP state. Confirm one acknowledgement across retries and restart, no action on unrelated chat or stale work, and observable replay and disable controls.
- [ ] **Portfolio and voice (`5045cbe5`)** — Verify batched portfolio overviews and voice recovery before integration.
- [ ] Agree on the Hermes receiver contract and obtain operator approval before live enablement. Keep Pip onboarding scoped to least-privilege hooks, tokens and MCP tools.
- [ ] Configure encrypted off-host backup replication with a verified restore drill, and complete physical Vision Pro spatial comfort/input/frame-pacing acceptance.

## Reuse & Architecture Rules

- Extend existing `internal/domain`, `internal/app`, `internal/postgres`,
  `internal/httpapi`, and `web/src` modules; do not introduce a parallel
  datastore, replacement renderer, or in-process worker executor.
- Keep all hostnames, private tailnet domains, non-loopback IPs, personal
  ports, host scripts, private project names, and bearer credentials strictly
  inside gitignored `data/local/` per `memory-bank/projectRules.md#public-repository-privacy-rules`.
- Keep all machine mutations capability-gated, version-checked, idempotent, and
  auditable; human approval decisions (`approval:decide`) and task completion
  (`completed`/`archived`) remain exclusively human.
