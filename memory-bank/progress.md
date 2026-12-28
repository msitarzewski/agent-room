# Progress

**Last updated:** 2026-12-27

## Current Phase

**December 27** — `main` is at **`6d75d8c`**. The signed webhook pilot for Hermes and the portfolio/voice follow-up are in progress. [Immediate next work](#immediate-next-work)

### December 10–13 — PRs #22–#33

- **Voice** — After the PR #22 release record, PRs #23–#28 added optional server-side neural TTS, Copilot and OpenCode fleet controls, persistent Listen, audio unlock on reload and speech-only text cleanup. Operators can configure pronunciations without changing stored chat.
- **Activity** — PRs #29–#32 added mode-aware navigation and a telemetry dashboard with a reactive waveform. Stage view fills the browser window and keeps the same charts.
- **Installation** — PR #33 added the [Agent Installation Runbook](../README.md#install-with-your-coding-agent). The [task record](tasks/2026-12/271226_neural-voice-and-activity-stage.md) lists each commit. The last documented live verification covers `4d72c48`.

### December 1–10 — PRs #14–#21

- **Portfolio dashboard & project-scoped Observatory** (PR #14, `253b7ad`): Separated `/portfolio` (brand portfolio dashboard) from project-scoped `/workspace` so navigation and URL sharing stay unambiguous across large portfolios.
- **Default-allow fleet tokens & agent project onboarding** (PR #15, `48fdda5`): Added `db/migrations/0004_fleet_access_and_projects.sql`, `all_except` fleet tokens (`agentroomctl service-token create-fleet`, `project fleet-access enable|disable`), and MCP `create_project` + `list_participants`.
- **Human-only completion & session-expiry recovery** (PR #16 `a233c7d`, PR #17 `8d2285d`): Restricted `completed` and `archived` task transitions strictly to human actors, and returned browsers to the sign-in threshold cleanly on `401` HTTP / `4401` WebSocket session expiry.
- **Cross-project "What landed" feed & active-first picker** (PR #18, `9792923`): Added `db/migrations/0005_portfolio_activity_index.sql`, `GET /api/v1/portfolio/activity` + MCP `list_portfolio_activity`, live **"What landed"** activity feed on `/portfolio`, and active-first `#project-id` project switching.
- **Milestone 8 — Durable Wave/Hard-Gate rollups, lineage & cockpit bridge** (PR #19, `51a6060`): Added durable `wave_id` and `gate` on `Task` (API, OpenAPI, MCP `create_task`), **Waves & hard gates** rollup + wave filter on `/tasks`, `/workspace` wave summary + driver-worker lineage, and portable `agentroomctl report --batch-stdin` NDJSON external cockpit bridge.
- **Milestone 9 — MCP narration, interleaved Work + Chat & browser Ambient Voice** (PR #20, `4d72c48`): Added MCP `ServerOptions.Instructions` encouraging concise `send_chat_message` pulses, optional `project_id` filtering on `/api/v1/portfolio/activity` & MCP, interleaved **Work + Chat** room on `/chat` (preserving full multiline bodies, filtering raw telemetry, manual **Speak** replay), and opt-in browser Web Speech Ambient Voice (`web/src/voice/`) with distinct per-agent voices, `Chat & decisions` vs `All progress`, backlog priming, cooldowns, queue cap, and watchdog recovery.
- **Public README refresh** (PR #21, `a2fd3dc`): Refreshed `README.md` with current 26-tool MCP surface, 12 control-room views, Mermaid architecture diagram, and M8/M9 onboarding.
- **Live verification**: Combined M8 + M9 Linux/amd64 release (`4d72c48`) cosign-signed, promoted, and verified live (`/healthz` 200, live web bundle, 26-tool MCP `initialize` instructions, project-scoped `list_portfolio_activity`, and real spoken browser Ambient Voice verified on `/portfolio`). See [portfolio, waves, and ambient voice record](tasks/2026-12/081226_portfolio-waves-and-ambient-voice.md) and [multi-agent waves plan](releases/multi-agent-waves.md).

### November 26–29 — Multi-agent coordination, privacy hygiene, and runtime lineage
(PRs #9–#12, deployed on **`b9e1026`**):

- **Storage compaction & health** (PR #9, `a65b266`): Added `source_receipts`
  migration, unchanged `project.observed` heartbeat deduplication, hourly 7-day
  published outbox auto-pruning, `/health` service-token expiry visibility, and
  MCP read expansion (`list_agents`, `get_project_overview`, `get_return_brief`,
  `list_timeline`).
- **Public repository privacy & CLI flags** (PR #10, `defb225`): Removed personal
  host scripts/topology from tracked files into gitignored `data/local/ops/`,
  codified Public Repository Privacy Rules in `AGENTS.md` and `projectRules.md`,
  and fixed `agentroomctl` subcommand flag forwarding.
- **Multi-project MCP, gate approvals & Inbox clarity** (PR #11, `85af65a`):
  Opened `/api/v1/mcp` to multi-project tokens (`list_projects` + optional
  per-call `project_id` strictly enforced against `ServiceIdentity.ProjectIDs`),
  added `create_task` and `request_approval` (run + task/project gate approvals
  with bound `sha256:` digests), and separated Done-at-source `inbox` items out
  of Active work in `TasksPage.tsx`.
- **Extended runtimes & driver/worker lineage** (PR #12, `b9e1026`): Expanded
  supported runtimes to `codex`, `claude`, `hermes`, `antigravity`, `opencode`,
  and `pi` via canonical `domain.IsRuntimeObservationSource`, added optional
  `driver_agent_id` / `parent_session_id` lineage across backend/CLI/projections,
  and grouped driven workers under their drivers in `WorkersPage.tsx` and
  `SessionsPage.tsx`.
- **Live operations & 3-agent room**: Remote host upgraded and verified on
  `b9e1026`, local workstation hosting retired, daily verified backups
  scheduled, and three local coding runtimes (**Antigravity**, **Claude Code**,
  **Codex**) connected to the live multi-project MCP server with mode-`0600`
  per-agent tokens and automatic presence hooks under gitignored
  `data/local/agents/`. See
  [multi-project MCP and runtime lineage](tasks/2026-11/291126_multi-project-mcp-and-runtime-lineage.md)
  and [multi-agent waves plan](releases/multi-agent-waves.md).

2026-11-24 operational and observability hardening: fixed Sentry `partial` vs.
`complete` classification for readable window-aged task archives, added
`project_heartbeat_seconds` throttling and offline pending-heartbeat coalescing
to reduce `project.observed` event amplification, added service-token expiry
visibility to `agentroomctl doctor` and `service-token expiring`, added
`backup` and `upgrade` modes to `deploy/shared-host.sh`, fixed
`deploy/run-migration.py check` phase preservation, and refined Attention brief
routine-monitoring wording. All Go race tests, Python collector/deployment
tests, frontend Vitest/ESLint/build, and static/security gates pass. See
[observability and ops hardening](tasks/2026-11/241126_observability-and-ops-hardening.md).

Shared-host cutover completed on November 18 at 18:22 CST. The destination passed the remote checks, and all 99 local Sentry projects delivered through the supervised tunnel. Device acceptance and local retirement remain pending. [Cutover outcome](tasks/2026-11/181126_cutover-recovery.md#cutover-outcome)

2026-11-17 migration continuation: local ingestion recovered completely,
pending/quarantined queues are zero and all 99 projects have fresh successful
delivery. Recovery preserved 101,973 immutable observations, backed up SQLite,
and rescheduled only prior 401 retry timers. Cutover now verifies staged
signature/hash, destination identity and operator sudo access before shutting
down any local service. All 129 migration/collector tests and shell/static/
completeness checks pass. The destination remains staged and inactive; the
remaining step needs Michael's interactive Terminal/sudo, followed by actual
remote/browser verification and explicit local retirement.

2026-11-17 credential recovery: Michael approved a Sentry publisher replacement
through December 31, 2026. The exact end-of-day Central expiry, original actor,
99-project scope and ingestion-only capabilities are verified. The credential
was atomically installed, a genuine queued observation accepted with 202, and
the expired predecessor revoked. Publisher retry backoff is still in effect;
the queued backlog is preserved and automatic drainage is not yet claimed.
No service restart or remote activation occurred.

2026-11-17: System review confirms the workstation app/login/live connection and
99-project desktop walkthrough work, with no browser/server failures. All 120
migration/collector tests and deployment/static/completeness checks pass. The
destination is still only staged and the checkpoint remains in local fencing;
remote activation never happened. GitHub remains disabled from that attempt.
Sentry's source credential expired November 14, so collection continues but all
99 projects' deliveries fail 401 and roughly 100,500 observations are preserved
in its queue. Credential recovery, verified queue drainage and supervised
cutover are the immediate operational work. No runtime or credential changes
were made during this review. Migration code/docs are still uncommitted on the
feature branch; public main remains `ee4a897`.

2026-10-20: The approved shared-host migration kit is prepared and verified on
`feat/shared-host-migration`; destination execution remains Michael-run per its
canonical guide. Read-only SSH/platform checks pass. The signed clean `582567d`
Linux/web release, private consistent snapshots, isolated two-database restore
rehearsal and pinned Linux signature verification pass. 63 migration tests and
53 collector tests, shell/static/completeness/secret checks pass. Local app and
publishers still run. Subsequent checkpoint/read-only verification confirms
destination provisioning/restoration is staged, PostgreSQL alone running and
application activation/cutover pending. Noninteractive shell invocation now
reports the terminal/sudo requirement clearly; two new regressions pass. Private
host/credential data remains ignored. See
[shared-host migration](build-deployment.md#shared-host-migration) for actual
stage/cutover/check/explicit-retirement commands and recovery boundaries.

2026-10-17: Read-only GitHub observation support is merged in PR #7 (`582567d`)
and running locally with clean merged native/Linux/web provenance. Seven real
PRs and current-head CI/review/merged states feed the existing workspace without
changing canonical ownership or human decisions. GitHub and Sentry freshness
remain independent; both supervised publishers are healthy at final checks.
53 collector tests, frontend 140/36, backend 84.9% and all CI gates (including
54 Linux browser checks and reproducible packaging) pass. Michael's next focus
is the agent-first desktop/spatial interface. See
[GitHub observations](releases/github-observations.md).

2026-10-15 UX follow-up: necessary information now occupies separate desktop
and immersive spaces, with long recorded context fully available through
wrapping/paging. 140 frontend tests and 30 Chromium/WebKit browser checks pass;
actual authenticated 99-project HTTPS checks cover wide/narrow/200%-text layout.
The clean `5ef2b30` frontend is installed with rollback copies and verified
through HTTPS; native binaries remain `14b5c43` and source services are unchanged.
See [information layout follow-up](releases/agent-coordination-workspace.md#information-layout-follow-up--2026-10-15).

2026-10-15 product clarification: agents are the primary participants; Michael
is mostly a passenger. The approved coordination iteration now implements typed
requests, ownership, reviews, handoffs, and explicit runtime self-reporting, with
human escalations separate. Actual coding agents exercised native-session
reporting, MCP ownership/evidence, and peer request/response/resolution. The
99-project desktop/XR portfolio uses four semantic regions and twelve-project
pages. Full isolated gates and actual Chromium/WebKit HTTPS acceptance pass.
Automatic provider hooks and worker execution are still absent. See
`decisions.md#2026-10-15-agents-are-the-primary-participants`.
Read [Agent coordination workspace](releases/agent-coordination-workspace.md)
for the complete verification and remaining device/promotion checks.

First spatial workspace release candidate is complete locally on
`feat/spatial-workspace`. The observatory, authorized snapshots, typed Sentry
observations, accessible inspection, safe controls, and WebXR implementation
are built and locally verified. The Mac staging deployment is running over
Tailscale HTTPS with OIDC, persistent databases, supervised service operation,
and verified live updates in Chromium/WebKit. Physical Vision Pro acceptance
and remote production promotion remain separate.
[Release progress](releases/spatial-workspace.md) is tracked by Sentry.

Spatial checkpoint `95f166b` and continuous-feed implementation `880b5e1` are
committed. Michael explicitly approved full portfolio setup on 2026-10-15:
99 projects are now provisioned with full operator project permissions and an
exact-scoped, source-ingestion-only publisher. Durable delivery and live
Chromium/WebKit portfolio checks pass, with no backlog or quarantine. Source
collection, delivery receipt, and connection health have separate labels. The
earlier automatic-review scope rejection is resolved by that approval. Read the
[continuous-feed release](releases/continuous-sentry-observations.md).

## Completed Foundations

- [x] Refined mission from passive awareness to trustworthy supervision
- [x] Defined initial customer and coding-agent wedge
- [x] Established attention and evidence as core product concepts
- [x] Clarified command, event, projection, and telemetry boundaries
- [x] Separated agent, instance, run, session, and host identity
- [x] Defined Pip as a persistent Hermes participant
- [x] Defined co-located Caddy and loopback Agent Room production topology
- [x] Defined build-once development-to-production contract
- [x] Reordered roadmap around validated supervisory outcomes

## Implementation Roadmap

### Milestone 1: Real Work Ingestion

**Status:** Implemented and verified locally

- minimal local daemon
- event store and deterministic projections
- one automatic coding-agent adapter
- source provenance
- reconnect-safe ingestion

### Milestone 2: Timeline and Evidence

**Status:** Implemented and verified locally

- browser UI
- active work and timeline
- task state
- evidence and artifacts
- replay and filtering

### Milestone 3: Attention Inbox

**Status:** Implemented and verified locally

- situation detection
- attention lifecycle
- deduplication and acknowledgement
- brief and recommendations

### Milestone 4: Safe Human Control

**Status:** Implemented and verified locally

- approvals and interventions
- policy evaluation
- budgets
- command audit

### Milestone 5: Second Runtime Adapter

**Status:** Implemented and verified locally

### Milestone 6: Hermes Adapter and Pip

**Status:** Integration implemented; live Pip configuration pending

### Milestone 7: Production on Remote Host

**Status:** Complete and live (`4d72c48`; local workstation hosting retired; daily verified backups scheduled; encrypted off-host backup sync remains open)

### Milestone 8: Multi-Agent Waves & Hard-Gate Rollups

**Status:** Complete and live (PRs #11–#12, #15, #18–#19; live on `4d72c48`)

- Multi-project MCP (26 tools), fleet (`all_except`) tokens, `create_project`, `list_participants`, `create_task` (`wave_id` + `gate`), `request_approval` (run/task/project gates), `list_portfolio_activity`, 6 runtimes, and `driver_agent_id`/`parent_session_id` lineage are live.
- **Waves & hard gates** rollups + wave filters on `/tasks`, `/workspace` wave summary + driver-worker lineage, and portable `agentroomctl report --batch-stdin` external cockpit bridge are live.
- Live terminal spawning, safe pasting, and human keystroke takeover remain in external terminal cockpits rather than an in-process daemon PTY runner. See [multi-agent waves plan](releases/multi-agent-waves.md).

### Milestone 9: Voice and Ambient Awareness

**Status:** Browser narration verified live (PR #20, `4d72c48`). Neural speech and revised controls merged in PRs #23–#28.

- MCP `ServerOptions.Instructions` guides connected agents to narrate milestones concisely via `send_chat_message` without turning chat into a command bus.
- `/chat` defaults to an interleaved **Work + Chat** room with full multiline chat bodies, speaker colors, project/portfolio scope toggles, and manual **Speak** replay.
- Opt-in browser Web Speech Ambient Voice (`web/src/voice/`) runs zero-key in Safari/visionOS/Chromium with distinct per-agent voices, `Chat & decisions` vs `All progress`, backlog priming, 8s progress cooldown, 6-item queue cap, and stuck-utterance watchdog.
- New profiles default to **All projects**. Listen stays opt-in, and **Voice options** supports per-agent selection and testing.

### Milestone 10: Vision Pro

**Status:** Remote HTTPS deployment live; immersive mode confirmed (2026-10-15); detailed headset comfort/input/frame-pacing acceptance pending

The first observatory reuses the existing control plane and MiradorXR's technical
patterns. It adds desktop WebGPU/WebGL fallback and dedicated WebGL WebXR, with
shared selection, natural-input contracts, and in-world task/evidence inspection.
No headset frame-rate or comfort measurement has been claimed.

## Immediate Next Work

1. **Signed webhooks for Hermes (`3881d8af`)** — Verify directed delivery, duplicate suppression, recovery after restart, replay and disable controls. Invalid or stale events and unrelated chat must cause no action.
2. **Portfolio and voice (`5045cbe5`)** — Check batched overview loading and speech recovery against the current Activity and Listen behavior.
3. Finish scoped Hermes onboarding, verify encrypted off-host restores and complete physical Vision Pro acceptance.

## Current Blockers

- encrypted off-host backup destination and restore drill
- Hermes receiver agreement and operator approval for live configuration
- physical Vision Pro comfort, input, and frame-pacing acceptance on the exact visionOS build
