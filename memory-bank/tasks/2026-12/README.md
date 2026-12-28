# December 2026 Tasks

## In progress — 2026-12-27

- **Signed webhooks for Hermes (`3881d8af`)** — Pilot opt-in delivery of directed coordination requests with authenticated MCP checks and duplicate suppression.
- **Portfolio and voice (`5045cbe5`)** — Verify batched portfolio overviews and voice recovery. See the [release checklist](../../releases/multi-agent-waves.md#remaining-operational--follow-up-items).

## Completed

### 2026-12-10–13 — Neural voice, Activity, Stage view and agent installation (PRs #22–#33)

- **#22–#28** recorded the prior release, added optional neural TTS and fleet voices, persisted Listen, restored audio after reload and improved spoken text and pronunciations.
- **#29–#33** added portfolio navigation by mode, live `/activity` telemetry, a full-window waveform and charts at `/activity?stage=1`, and the [Agent Installation Runbook](../../../README.md#install-with-your-coding-agent).
- [December 27 task record](271226_neural-voice-and-activity-stage.md) covers `main` through `6d75d8c`. The last documented live verification was `4d72c48`.

### 2026-12-01–10 — Portfolio activity, fleet access, Milestone 8 waves/cockpit bridge, Milestone 9 ambient voice, and README refresh (PRs #14–#21)

- **PR #14 (`253b7ad`)**: Split dedicated `/portfolio` dashboard from project-scoped `/workspace`.
- **PR #15 (`48fdda5`)**: Added `db/migrations/0004_fleet_access_and_projects.sql`, default-allow `all_except` fleet service tokens (`agentroomctl service-token create-fleet`, `project fleet-access enable|disable`), and MCP `create_project` + `list_participants`.
- **PR #16 (`a233c7d`) & PR #17 (`8d2285d`)**: Enforced human-only actors on `completed`/`archived` task transitions and automatic return to sign-in on `401` HTTP / `4401` WebSocket session expiry.
- **PR #18 (`9792923`)**: Added `db/migrations/0005_portfolio_activity_index.sql`, `GET /api/v1/portfolio/activity` + MCP `list_portfolio_activity`, live **"What landed"** activity feed on `/portfolio`, and active-first `#project-id` picker.
- **PR #19 (`51a6060`, Milestone 8)**: Added durable `wave_id`/`gate` on `Task` + MCP `create_task`, **Waves & hard gates** rollups + wave filter on `/tasks`, `/workspace` wave summary + driver-worker lineage, and portable `agentroomctl report --batch-stdin` external cockpit bridge.
- **PR #20 (`4d72c48`, Milestone 9)**: Added MCP `ServerOptions.Instructions` narration guidance, optional `project_id` filter on `/api/v1/portfolio/activity` & MCP, interleaved **Work + Chat** room on `/chat` (full multiline chat bodies, speaker colors, **Speak** replay), and opt-in zero-key browser Web Speech **Ambient Voice**.
- **PR #21 (`a2fd3dc`)**: Refreshed public [README.md](../../../README.md) with full 26-tool MCP surface, 12 control-room views, Mermaid architecture diagram, and M8/M9 onboarding.
- **Live promotion**: Signed Linux/amd64 release (`4d72c48`) promoted and verified live (`/healthz` 200, live web bundle, 26-tool MCP `initialize` instructions, project-scoped `list_portfolio_activity`, and real spoken browser Ambient Voice on `/portfolio`). [Task record](081226_portfolio-waves-and-ambient-voice.md) · [Multi-agent waves checklist](../../releases/multi-agent-waves.md)
