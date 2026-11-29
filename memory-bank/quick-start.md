# Quick Start

**Last updated:** 2026-11-29

## Project in One Paragraph

Agent Room is a shared coordination workspace for agents, initially two to ten
coding participants. Agents establish ownership, request help/context/review,
hand off work, and exchange evidence within explicit capabilities. Humans are
mostly passengers who can participate, steer, and decide exceptions. Machine
interfaces and desktop/WebXR views show the same attributable records.

## Read Order

1. `boot.md` — founding product and technical specification
2. `memory-bank/activeContext.md` — current task and decisions
3. `memory-bank/projectbrief.md` — stable scope
4. `memory-bank/systemPatterns.md` — architecture
5. `memory-bank/techContext.md` — known environment and open choices
6. `memory-bank/progress.md` — roadmap state

## Deployment Roles

- `host_agentroom`: intended dedicated Ubuntu Linux/amd64 production topology;
  verify the operator-designated remote machine before promotion
- Pip / `agent_pip`: persistent Hermes participant connected through the Hermes adapter
- Caddy: co-located public HTTPS ingress proxying to Agent Room on loopback

Do not confuse `host_agentroom` with `agent_pip`.

## Foundational Boundaries

- Agent Room owns normalized coordination state, attention, approvals, and audit.
- External systems retain authority for their native facts.
- Hermes retains Pip's native memory, skills, conversations, and sessions.
- Chat messages do not directly mutate state.
- Destructive actions require human approval.
- Only Caddy is intentionally exposed to the public internet.
- Agent Room listens on HTTP `127.0.0.1:8443`; Caddy owns public TLS.
- Development and production use separate data and credentials.
- One verified artifact is promoted to `host_agentroom`.

## Current Status

Production deployment is live on the operator-designated remote Linux/amd64
host at **`b9e1026`** (PRs #8–#12 merged; local workstation hosting retired;
daily verified backups and 7-day published outbox auto-pruning active). Private
URLs, ports, host scripts, and credentials live exclusively in gitignored
`data/local/`.

- **Feeds**: All 99 Sentry projects deliver through the supervised workstation
  tunnel; GitHub PR/CI observations run on the host; unchanged
  `project.observed` heartbeats are deduplicated via `source_receipts`.
- **Multi-project MCP (23 tools)**: Private `/api/v1/mcp` accepts optional
  `?project_id=`, exposes `list_projects` + per-call `project_id` strictly
  bounded by each service token's `project_ids`, and includes `create_task`,
  `request_approval` (run + task/project gates), `get_project_overview`,
  `get_return_brief`, `list_timeline`, and `list_agents`.
- **Runtimes & lineage**: Supports `codex`, `claude`, `hermes`, `antigravity`,
  `opencode`, and `pi` with optional `driver_agent_id` / `parent_session_id`
  lineage rendered on `/workers` and `/sessions`.
- **Live local fleet**: **Antigravity**, **Claude Code**, and **Codex** are
  wired to the shared multi-project MCP server with per-agent mode-`0600`
  tokens under `data/local/agents/` and automatic presence hooks.
- **Inbox clarity**: `/tasks` separates Done/merged-at-source `inbox` items
  into a dedicated `Done at source` filter without auto-mutating canonical
  task state.

Read [Multi-agent waves plan](releases/multi-agent-waves.md) for the active
roadmap and [291126 task record](tasks/2026-11/291126_multi-project-mcp-and-runtime-lineage.md)
for the latest shipped changes.

## Next Decision

Choose the next slice of [Multi-agent waves](releases/multi-agent-waves.md):
1. Expand local agent tokens to additional active projects for everyday
   multi-project waves.
2. Connect an optional external terminal-cockpit → Agent Room live presence &
   lineage bridge.
3. Build durable **Wave / Hard-Gate** rollups (Milestone 8) and polish live
   agent/gate visibility in `/workspace`, plus Pip/Hermes onboarding,
   encrypted off-host backup replication, and Vision Pro device acceptance.
