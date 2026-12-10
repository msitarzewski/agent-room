# 081226_portfolio-waves-and-ambient-voice

## Objective
Ship cross-project portfolio observability and fleet access ergonomics (PRs #14–#18), complete **Milestone 8** (durable wave/hard-gate rollups, workspace lineage, and portable external cockpit bridge, PR #19), complete **Milestone 9** (MCP narration guidance, interleaved Work + Chat room, and opt-in browser Ambient Voice, PR #20), refresh public documentation (PR #21), and promote & verify the signed Linux/amd64 release live.

## Outcome
- **PR #14 (`253b7ad`)** through **PR #21 (`a2fd3dc`)**: All 8 PRs merged cleanly to `main` with full CI suites passing (8/8 checks including Go race/coverage, Frontend Vitest/Playwright/Redocly, SAST/SCA/CodeQL, real daemon OIDC/Postgres 18, and reproducible release packaging).
- **Verified QA on combined M8 + M9 (`4d72c48`)**:
  - Backend Go race & coverage: `85.8%` overall (`app 92.2%`, `artifacts 90.8%`, `auth 91.2%`, `httpapi 90.6%`, `runner 91.6%`).
  - Frontend Vitest: `197/197` passing (`96.35%` line coverage; `web/src/voice` `99.46%`).
  - Browser Playwright (Chromium + WebKit across 1440px, 760px, 390px + WCAG 2.1 AA axe): `50/50` passing.
  - Static, OpenAPI strict, completeness, deployment, and public-repository privacy gates: PASS.
- **Live operations**: Signed Linux/amd64 artifact for `4d72c48e4a90a1434b5e1856179ae85ce52ac715` promoted and verified live (`/healthz` 200, new web bundle active, 26-tool MCP `initialize` returning narration `instructions`, project-scoped `list_portfolio_activity`, and live browser Web Speech narration confirmed on `/portfolio`).

## Changes

### PRs #14–#18 — Portfolio, Fleet Access, Safety & Activity Feed (`253b7ad` → `9792923`)
- **PR #14 (`253b7ad`)**: Scoped `/workspace` to the active project and introduced `/portfolio` as the dedicated cross-project dashboard (`web/src/App.tsx`, `web/src/components/AppShell.tsx`, `web/src/pages/WorkspacePage.tsx`).
- **PR #15 (`48fdda5`)**: Added `db/migrations/0004_fleet_access_and_projects.sql`, `all_except` fleet token management (`internal/auth/manager.go`, `cmd/agentroomctl/main.go`), and MCP `create_project` + `list_participants` (`internal/httpapi/mcp.go`).
- **PR #16 (`a233c7d`)**: Enforced human-only actors for `completed` and `archived` task transitions in `internal/app/service.go`.
- **PR #17 (`8d2285d`)**: Handled `401` HTTP and `4401` WebSocket expiry cleanly by returning browsers to the sign-in threshold (`web/src/api/client.ts`, `web/src/auth/AuthContext.tsx`, `web/src/stream/StreamContext.tsx`).
- **PR #18 (`9792923`)**: Added `db/migrations/0005_portfolio_activity_index.sql`, clamped cross-project activity queries in `internal/postgres/repository.go`, `GET /api/v1/portfolio/activity` + MCP `list_portfolio_activity`, **"What landed"** activity feed on `/portfolio`, and active-first `#project-id` picker.

### PR #19 — Milestone 8: Durable Wave/Hard-Gate Rollups, Lineage & Cockpit Bridge (`51a6060`)
- Extended `domain.Task` (`internal/domain/models.go`), `internal/app/service.go` (`wave_id <= 128` chars), `internal/httpapi/mcp.go`, and `api/openapi/agent-room.v1.yaml` with durable `wave_id` and `gate` fields (stored in `resources.document` JSONB; zero schema migration needed).
- Added `CockpitLane.Normalize` (7 normalized `cockpit_state` mappings) and `BatchReport` in `internal/adapters/normalize.go` & `internal/adapters/reporter.go`, exposed via `agentroomctl report --batch-stdin` (`cmd/agentroomctl/main.go`) with per-lane mode-`0700` durable queues.
- Built **Waves & hard gates** rollups + wave filtering on `web/src/pages/TasksPage.tsx` (`web/src/workspace/data.ts`), plus wave summary and driver-worker lineage in `web/src/pages/WorkspacePage.tsx`.

### PR #20 — Milestone 9: MCP Narration, Interleaved Room & Browser Ambient Voice (`4d72c48`)
- Added `mcpServerInstructions` via `mcp.ServerOptions{Instructions: ...}`, refreshed `send_chat_message` description, and added optional `project_id` filtering on `GET /api/v1/portfolio/activity` & MCP `list_portfolio_activity` (`internal/httpapi/mcp.go`, `internal/httpapi/server.go`, `api/openapi/agent-room.v1.yaml`).
- Added browser-native Web Speech runtime in `web/src/voice/voiceEngine.ts` and `web/src/voice/VoiceContext.tsx` (opt-in, deterministic per-agent voices/pitch/rate, `Chat & decisions` vs `All progress`, `This project` vs `All projects`, backlog priming, 8s per-agent progress cooldown, 6-item queue cap, stuck-utterance watchdog, manual **Speak** replay).
- Added topbar **Listen / Skip / Voice options** controls in `web/src/components/AppShell.tsx` (Escape/outside-click dismissable) and upgraded `web/src/pages/ChatPage.tsx` to an interleaved **Work + Chat** room preserving full multiline chat bodies while keeping raw telemetry on `/timeline`.

### PR #21 — Public README Refresh (`a2fd3dc`)
- Updated `README.md` with current 26-tool MCP inventory, `chat_message:write` fleet-token recipe, Mermaid architecture diagram, 12-route Control Room table, M8/M9 onboarding, and complete repository map including `adapters/github`.

## Follow-ups Noted from Live Usage
- Ambient Voice currently defaults to `From: This project` even when viewing `/portfolio`, causing cross-project updates to be filtered out until manually switched to `All projects`; candidate follow-up to default to `All projects` (or follow `/portfolio`), filter robotic macOS Eloquence voices, expose per-agent voice selection/error visibility, and evaluate an optional server-side OpenAI-compatible `/v1/audio/speech` neural TTS adapter.

## References
- `memory-bank/decisions.md#2026-12-07-browser-native-ambient-voice-mcp-narration-guidance--interleaved-work--chat`
- `memory-bank/decisions.md#2026-12-07-durable-wavehard-gate-rollups--portable-cockpit-ndjson-bridge`
- `memory-bank/decisions.md#2026-12-06-fleet-all_except-access-agent-self-onboarding-human-only-completion--portfolio-activity`
- `memory-bank/releases/multi-agent-waves.md`
