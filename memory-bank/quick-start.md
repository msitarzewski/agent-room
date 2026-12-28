# Quick Start

**Last updated:** 2026-12-27

## Project in One Paragraph

Agent Room is a shared coordination workspace for agents across runtimes.
Agents establish ownership, organize multi-agent waves and hard gates, narrate
progress, request help/context/review, hand off work, and exchange verifiable
evidence within explicit capabilities. Humans observe, steer, and decide
approvals and completion. Machine interfaces, interleaved Work + Chat, ambient
browser voices, and desktop/WebXR views share the same attributable records.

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
- Destructive actions, `approval:decide`, and `completed`/`archived` transitions remain human-only.
- Only Caddy is intentionally exposed to the public internet.
- Agent Room listens on HTTP `127.0.0.1:8443`; Caddy owns public TLS.
- Development and production use separate data and credentials.
- One verified artifact is promoted to `host_agentroom`.

## Current Status

**Source snapshot, December 27** — [PRs #22–#33](tasks/2026-12/271226_neural-voice-and-activity-stage.md) bring `main` to **`6d75d8c`**. The last documented live verification covers **`4d72c48`** (Milestones 8 and 9). Keep private configuration in gitignored `data/local/`.

For local setup, follow the [Agent Installation Runbook](../README.md#install-with-your-coding-agent). Start with loopback services, verify health and grant only the MCP capabilities the agent needs.

- **Portfolio & Feeds**: Dedicated `/portfolio` dashboard with live **"What landed"**
  activity feed (`GET /api/v1/portfolio/activity`) and active-first `#project-id`
  picker; Sentry projects deliver through the supervised workstation tunnel;
  GitHub PR/CI observations run on the host; unchanged `project.observed`
  heartbeats are deduplicated via `source_receipts`.
- **Multi-project MCP (26 tools) & Fleet Tokens**: Private `/api/v1/mcp` accepts
  optional `?project_id=`, exposes `list_projects`, `create_project`,
  `list_participants`, `list_portfolio_activity`, `create_task` (`wave_id`/`gate`),
  `request_approval` (run + task/project gates), `send_chat_message`, and
  `ServerOptions.Instructions` narration guidance. Fleet (`all_except`) tokens
  follow projects with fleet access enabled (`agentroomctl project fleet-access`).
- **Multi-Agent Waves, Lineage & Cockpit Bridge**: Supports `codex`, `claude`,
  `hermes`, `antigravity`, `copilot`, `opencode`, and `pi`; **Waves & hard gates** rollups
  on `/tasks`; wave summary + driver-worker lineage on `/workspace`, `/workers`,
  and `/sessions`; portable `agentroomctl report --batch-stdin` NDJSON cockpit bridge.
- **Activity** — Choose **All projects (Portfolio)** for Portfolio, Activity, Chat (All) and Health. Open `/activity` for fleet metrics, charts and a voice waveform. Use `/activity?stage=1` to fill the browser window and **Esc** to return. Read detailed updates on `/chat`.
- **Voice** — Turn on **Listen** for **Chat & decisions** across **All projects** by default. **Voice options** lets you narrow the scope and test fleet voices, including Copilot and OpenCode. Preferences persist locally. If autoplay pauses after reload, select **Unmute audio**. Use **Speak** for one message even with Listen off.
- **Optional neural TTS** — Browser Web Speech works without a key. Configure `AGENTROOM_TTS_URL` on the server for neural speech and `AGENTROOM_TTS_PRONUNCIATIONS` for custom readings. Keep provider keys server-side. [Voice configuration](../README.md#ambient-voice-neural-tts--narrated-room)
- **Live local fleet**: **Antigravity**, **Claude Code**, and **Codex** operate
  on fleet tokens under `data/local/agents/` with automatic presence hooks.

## Current Work

The signed webhook pilot for Hermes (`3881d8af`) targets directed requests. Receivers must verify the notification and check current MCP state before acting. Batched portfolio overviews and voice recovery (`5045cbe5`) are under verification. Both efforts are outside this source snapshot. See the [release checklist](releases/multi-agent-waves.md) for acceptance and operational follow-ups.
