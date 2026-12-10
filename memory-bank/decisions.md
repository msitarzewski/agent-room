# Decisions

**Last updated:** 2026-12-10

Only accepted decisions belong here. Open technical choices remain in `techContext.md` and `build-deployment.md`.

## 2026-12-07: Browser-Native Ambient Voice, MCP Narration Guidance & Interleaved Work + Chat

**Status:** Accepted and implemented in PR #20 (`4d72c48`).

**Context:** Connected agents were recording structured tasks, evidence, and reviews, but humans had to actively poll multiple views to feel the rhythm of live multi-agent work. The founding design called for ambient awareness and distinct agent voices without turning chat into a command bus or requiring cloud TTS API keys to get started.

**Decision:**
1. Publish concise narration guidance via MCP `ServerOptions.Instructions` encouraging connected agents to post short human-readable pulses via `send_chat_message` alongside structured tool calls.
2. Add optional `project_id` filtering on `GET /api/v1/portfolio/activity` and MCP `list_portfolio_activity` (failing closed on unauthorized projects).
3. Upgrade `/chat` into an interleaved **Work + Chat** room (preserving full multiline project chat bodies, filtering out raw runtime telemetry, offering **Work + Chat / Chat only** and **This project / All projects** toggles, and providing instant **Speak** replay).
4. Implement an opt-in browser Web Speech Ambient Voice runtime (`web/src/voice/`) with deterministic per-agent voice/pitch/rate assignment, `Chat & decisions` vs `All progress` priority filtering, backlog priming, an 8-second per-agent progress cooldown, a 6-item queue cap, and a stuck-utterance watchdog.

**Consequences:** Any browser with Web Speech (Safari, visionOS, Chromium) gets immediate zero-key ambient narration with zero server audio load; preferences remain local to the browser; chat stays strictly non-commanding. Server-side neural TTS (such as an optional OpenAI-compatible `/v1/audio/speech` adapter) can layer cleanly behind the same voice runtime later without exposing provider keys to browsers.

**References:** `internal/httpapi/mcp.go`; `internal/httpapi/server.go`; `web/src/voice/voiceEngine.ts`; `web/src/voice/VoiceContext.tsx`; `web/src/pages/ChatPage.tsx`; `web/src/components/AppShell.tsx`; `tasks/2026-12/081226_portfolio-waves-and-ambient-voice.md`.

## 2026-12-07: Durable Wave/Hard-Gate Rollups & Portable Cockpit NDJSON Bridge

**Status:** Accepted and implemented in PR #19 (`51a6060`).

**Context:** Parallel multi-agent waves needed a durable way to group lanes and release-deciding hard gates across tasks, surface driver-worker trees in `/workspace`, and accept real-time tab status from any external terminal cockpit (tmux, Warp, iTerm, CI, or custom tab managers) without building an in-process PTY runner inside `agentroomd`.

**Decision:** Add optional bounded `wave_id` (`<=128` chars) and `gate` boolean fields to `domain.Task`, validation in `internal/app/service.go`, and MCP `create_task` + OpenAPI without requiring a schema migration (stored in `resources.document` JSONB). Surface **Waves & hard gates** rollups and wave filtering on `/tasks` and compact wave + driver-worker lineage summaries in `/workspace`. Add `agentroomctl report --batch-stdin` (`internal/adapters/normalize.go` `CockpitLane.Normalize` + `BatchReport`) translating 7 normalized `cockpit_state` values into typed runtime observations through per-lane mode-`0700` durable queues.

**Consequences:** Multi-agent wave coordination and external cockpit integration are portable for any open-source user without coupling Agent Room to a specific terminal emulator or compromising the no-in-process-execution boundary.

**References:** `internal/domain/models.go`; `internal/app/service.go`; `internal/adapters/normalize.go`; `internal/adapters/reporter.go`; `cmd/agentroomctl/main.go`; `web/src/pages/TasksPage.tsx`; `web/src/pages/WorkspacePage.tsx`; `releases/multi-agent-waves.md`.

## 2026-12-06: Fleet (`all_except`) Access, Agent Self-Onboarding, Human-Only Completion & Portfolio Activity

**Status:** Accepted and implemented across PRs #14–#18 (`253b7ad`–`9792923`).

**Context:** Managing static per-project allowlists for every agent token across 100+ projects created operational friction, agents needed a safe way to register new repositories, completion transitions needed hard server-side enforcement against non-human actors, expired browser sessions needed clean redirect recovery, and humans needed a single cross-project **"What landed"** activity view.

**Decision:**
1. Separate `/portfolio` from project-scoped `/workspace` (PR #14).
2. Add `0004_fleet_access_and_projects.sql` introducing `fleet_access_enabled` on projects and `all_except` fleet service tokens (`agentroomctl service-token create-fleet`, `project fleet-access`), plus capability-gated MCP `create_project` (`project:create`) and `list_participants` (PR #15).
3. Enforce human-only actors in `Service.TransitionTask` for `completed` and `archived` statuses (PR #16), and return the SPA to the sign-in threshold on `401` HTTP / `4401` WebSocket session expiry (PR #17).
4. Add `0005_portfolio_activity_index.sql`, `GET /api/v1/portfolio/activity` + MCP `list_portfolio_activity` (clamped, non-heartbeat progress events across authorized projects), the `/portfolio` **"What landed"** feed, and an active-first `#project-id` picker (PR #18).

**Consequences:** One fleet token per agent scales across active repositories while preserving explicit project exclusion and least-privilege capabilities; humans keep unambiguous control of task completion and fast situational awareness across the entire portfolio.

**References:** `db/migrations/0004_fleet_access_and_projects.sql`; `db/migrations/0005_portfolio_activity_index.sql`; `internal/auth/manager.go`; `internal/app/service.go`; `internal/postgres/repository.go`; `internal/httpapi/server.go`; `internal/httpapi/mcp.go`; `web/src/pages/WorkspacePage.tsx`; `tasks/2026-12/081226_portfolio-waves-and-ambient-voice.md`.

## 2026-11-28: Extended Runtimes, Driver/Worker Lineage, and External Terminal-Cockpit Boundary

**Status:** Accepted and implemented in PR #12 (`b9e1026`).

**Context:** Real multi-agent workflows run heterogeneous lead and worker
sessions in parallel (for example, an Antigravity lead driving Claude and Codex
workers in live terminal tabs) while also spanning `opencode`, `pi`, and
`hermes`. Agent Room previously only accepted `codex`, `claude`, and `hermes`
runtime observations and had no way to represent which coordinating agent was
driving a worker's session or run.

**Decision:** Centralize allowed runtime reporters in
`domain.IsRuntimeObservationSource` (`codex`, `claude`, `hermes`,
`antigravity`, `opencode`, `pi`) and add optional bounded `driver_agent_id` and
`parent_session_id` lineage fields to `Agent`, `Session`, `Run`, their typed
observations, `agentroomctl report`, and the `/workers` and `/sessions` views.
Keep live terminal spawning, bracketed pasting, screen-level permission
detection, and human keystroke takeover in external terminal cockpits rather
than building an in-process PTY runner inside `agentroomd`.

**Consequences:** Agent Room remains the durable coordination, gate, evidence,
and approval record that outlives closed tabs and host reboots, while mirroring
real driver-worker trees across heterogeneous runtimes. Self-driving loops
(`driver_agent_id == actor.ID`) are rejected at both CLI and ingestion
boundaries.

**References:** `internal/domain/models.go`; `internal/adapters/reporter.go`;
`internal/app/service.go`; `internal/postgres/projector.go`;
`web/src/pages/WorkersPage.tsx`; `releases/multi-agent-waves.md`.

## 2026-11-27: Multi-Project Scoped MCP and Bound Gate Approvals

**Status:** Accepted and implemented in PR #11 (`85af65a`).

**Context:** Pinning `/api/v1/mcp` to a single `?project_id=` query parameter
forced one MCP server entry per project and prevented agents working across a
multi-project portfolio from discovering authorized projects. Agents also
lacked MCP tools to create structured gate tasks or submit formal human
approval requests for non-run decisions (such as launching a multi-agent wave).

**Decision:** Allow `/api/v1/mcp` (and only `/api/v1/mcp`) to authenticate a
service token without a query `project_id`, expose `list_projects`, and accept
an optional per-call `project_id` on every tool strictly checked against
`ServiceIdentity.ProjectIDs` (preserving 100% compatibility with
`/api/v1/mcp?project_id=...` URLs and keeping `?project_id=` mandatory on
`/api/v1/ingest`, `/api/v1/requests`, and `/api/v1/overview`). Add `create_task`
(starting in `inbox` or `ready` only, gated by `task:write`) and
`request_approval` (reusing `RequestRunApproval` for runs and adding
`RequestGateApproval` with bound `sha256:` digests and `<=24h` expiry for
`task`/`project` gates, gated by `approval:request`).

**Consequences:** One MCP server entry per agent scales to any set of
authorized projects without weakening project isolation. Agents can propose
structured gate tasks and formal approval cards directly into `/approvals`
while humans retain exclusive decision authority (`approval:decide`).

**References:** `internal/auth/manager.go`; `internal/httpapi/server.go`;
`internal/httpapi/mcp.go`; `internal/app/service.go`;
`tasks/2026-11/291126_multi-project-mcp-and-runtime-lineage.md`.

## 2026-11-26: Public Repository Privacy Boundary

**Status:** Accepted and codified in PR #10 (`defb225`).

**Context:** `msitarzewski/agent-room` is a public repository. Host-specific
shared-host scripts, personal port mappings, service account names, and
host-specific filesystem paths had accumulated in `deploy/`, tests, and
Memory Bank documentation during migration work.

**Decision:** Never commit personal machine/host names, private Tailscale/DNS
domains, non-loopback IP addresses, personal port mappings, host-specific
script paths or service account names, private project names, or credentials to
any tracked file, commit message, PR description, or `memory-bank/` entry. Keep
all personal deployment scripts, host metadata, and per-agent runtime tokens
under gitignored `data/local/`. Retain Michael's name as part of the public
project brand.

**Consequences:** Personal shared-host scripts live under `data/local/ops/` and
reusable local agent helpers/tokens live under `data/local/agents/`. Tracked
docs describe architectural patterns generically using loopback examples.

**References:** `AGENTS.md#non-negotiables`; `projectRules.md#public-repository-privacy-rules`;
`tasks/2026-11/291126_multi-project-mcp-and-runtime-lineage.md`.

## 2026-10-15: Agents Are the Primary Participants

**Status:** Explicitly clarified by Michael; applies to product/design direction.

**Context:** The 99-project immersive proposal centered a human Needs You tray.
Michael reminded us that the project is really for agents and he is mostly a
passenger. Earlier human-supervision language does not capture that priority.

**Decision:** Center agent work, ownership, requests, dependencies, reviews, and
handoffs. Machine-readable coordination and authorized tools come first; desktop
and XR show the same world to a human observer or occasional participant.
Routine asks should reach the responsible agent. Human escalation is reserved
for permissions, policy decisions, or issues agents cannot resolve within their
authority. Repositories supply context rather than every repository becoming
an equally prominent actor in the room.

**Consequences:** Revise the legibility proposal around Work, Coordination,
Evidence, and Human Escalations. Existing agent/run/session/task models and
adapters are extension points. Sentry provides repository/task observations;
live agent coordination still needs real runtime signals and verified request/
handoff contracts. This clarification does not authorize launching workers,
relaxing permissions, broadening source tokens, or claiming unimplemented
autonomous orchestration. Existing evidence, review, audit, and safety rules
remain in force.

**Approved implementation:** Michael's subsequent "proceed with this plan"
authorized the typed coordination iteration. Existing resource/command/event/
audit storage now carries named participant requests and versioned lifecycle
actions, with recipient privacy across reads, events, streams, and audit details.
Ordinary runtime source credentials accept actor-bound typed observations;
metadata-only explicit reporting uses durable retry and five-minute leases.
The same authorized summaries drive four stable desktop/XR regions with
twelve-project pages. Known work/asks take priority while incomplete coverage
remains qualified; only complete recent coverage can be Quiet. Actual two-agent
reporting, ownership, evidence, peer response/resolution, and real 99-project
HTTPS viewing are verified. Automatic worker execution/hooks remain outside
this decision's implementation claim. No SQL migration or dependency is added.

**References:** `projectbrief.md#mission`; `productContext.md#core-experience`;
`tasks/2026-10/zoomable-control-room-plan.md#99-project-immersive-feedback--2026-10-15`.
Implementation record: `releases/agent-coordination-workspace.md`.

## 2026-10-14: Independent Durable Sentry Publisher

**Status:** Accepted for the local continuous-feed build. Michael explicitly
approved full operator project permissions and source-only publisher access for
all discovered projects on 2026-10-15; the 99-project setup is complete.

**Context:** One-time imports do not keep the observatory current. Sentry already
owns repository discovery and Markdown parsing, while its existing Vikunja
board, watcher, Git history, and backups must continue independently.

**Decision:** Reuse Sentry's scanner read-only in an Agent Room-owned Python
stdlib collector. Persist immutable observations, fingerprints, sequences, and
identity bindings in private SQLite before HTTP delivery. Operator commands own
project/access setup; source publishers have exact scopes and only ingestion
capabilities. Add typed project scan reports so zero-task scans, partial reads,
collection time, and receipt time remain explicit. Never infer deletion from
absence or promote source status into human supervision.

**Alternatives:** Modifying Sentry's board sync would couple independent
services. A transient script would lose observations during an outage. Reusing
the server outbox alone cannot protect observations before server ingestion.

**Consequences:** The source workstation retains a separate private queue and
expiring token. Initial observation covered the existing Agent Room project.
After Michael's explicit 2026-10-15 approval, the existing publisher covers all
99 freshly discovered projects with exact source-only scopes, and the operator
has full project permissions. No Sentry source/configuration change or new
background process was needed. Future unmapped discoveries remain explicit
provisioning needs rather than silently inheriting access.

**References:** `releases/continuous-sentry-observations.md`;
`systemPatterns.md#source-observations-and-supervision`;
`build-deployment.md#local-sentry-publisher`.

## 2026-10-14: Local Tailnet Deployment Uses MiradorXR's HTTPS Pattern

**Status:** Local staging step toward the operator-designated remote machine.

**Context:** The first desktop/WebXR candidate needs a secure origin reachable
from Vision Pro on the existing tailnet, using this Apple Silicon workstation.

**Decision:** Run the existing native Go daemon and production web build behind
Tailscale Serve on a dedicated private HTTPS app port, with a separate private
HTTPS port for a local Dex identity provider, persistent isolated PostgreSQL
databases, normal OIDC authorization, and a per-user launch agent. Preserve
existing Serve mappings. Private runtime values, port bindings, and generated
operator credentials stay in ignored `data/local/`. This does not replace the signed Linux/Caddy promotion contract.
Michael confirmed that the remote machine is the eventual home; the local
installation supports headset testing first. Its actual host identifier is in
the private deployment record. Verify its platform before building the promoted
artifact; this decision does not authorize remote activation.

**Consequences:** The headset can use the same web application over an HTTPS
origin without a native visionOS package. The workstation, Docker Desktop, and
Tailscale must remain available. Device acceptance and production promotion
still require their own evidence. At this deployment checkpoint no automatic
Sentry connector was installed; the later independent-publisher decision above
records its separate implementation and current scope.

**References:** `build-deployment.md#local-tailnet-deployment`;
`releases/spatial-workspace.md`.

## 2026-10-13: Shared Spatial Workspace and MiradorXR Technical Reference

**Status:** Accepted for the user-authorized first release.

**Context:** Michael requested an original magical desktop/WebXR workspace and identified the team's tested MiradorXR implementation as the technical reference.

**Decision:** Extend the existing React/TypeScript client and Go/PostgreSQL control plane. Use Three.js, React Three Fiber, and react-three/xr with shared selection and domain data. Use WebGPU on desktop where available and the proven WebGL immersive stage because installed Fiber/XR session code assumes WebGL manager interfaces. Keep all controls on the existing command API. Sentry observations retain their own source state.

**Consequences:** Input, lifecycle, loading, and resource-ownership patterns are reusable. Scene design is original. Desktop graphics and XR rendering have explicit lifecycle boundaries; no WebGPU XR capability is claimed until its actual library combination is validated.

**References:** `releases/spatial-workspace.md`; `tasks/2026-10/zoomable-control-room-plan.md`.

## 2026-07-27: Human Control Plane Mission

**Status:** Accepted

**Context:** The founding specification emphasized awareness and described Agent Room as an operating system. The initial product does not yet own scheduling, isolation, execution, or resource governance.

**Decision:** Position Agent Room as the human control plane for AI workers. The mission combines awareness, judgment, and safe control.

**Consequences:**

- the product must support intervention and approval, not observation alone
- “operating system” becomes a possible long-term architecture rather than a present capability claim
- safety and attribution become core product requirements

**Reference:** `boot.md#Executive-Summary`

## 2026-07-27: Coding-Agent Supervision Is the Initial Wedge

**Status:** Accepted

**Context:** The vision covers coding, research, operations, and large organizations, but an initial market and workflow are required.

**Decision:** Build first for a developer or technical founder supervising approximately two to ten coding agents.

**Consequences:**

- adapters, evidence, task state, and controls prioritize software-development workflows
- broader knowledge-work scenarios remain future extensions
- success is measured on small-team supervisory outcomes before scale claims

**Reference:** `boot.md#Initial-Customer-and-Job`

## 2026-07-27: Attention and Evidence Are Core Domain Concepts

**Status:** Accepted

**Context:** An event feed alone moves log-reading into a new interface and completion claims are not trustworthy without proof.

**Decision:** Model telemetry, semantic events, situations, and attention items separately. Model completion claims and supporting evidence separately from verified completion.

**Consequences:**

- the home experience centers on decisions, not event volume
- reducers and policies must support acknowledgement, ownership, deduplication, and verification
- evidence provenance becomes part of the data model

**Reference:** `boot.md#Attention-Over-Activity`, `boot.md#Evidence-Over-Claims`

## 2026-07-27: Preserve External Authority

**Status:** Accepted

**Context:** Agent Room cannot truthfully replace Git, CI, issue trackers, worker runtimes, or Hermes session storage as the authority for their native facts.

**Decision:** Agent Room is the canonical coordination record. Imported facts retain provenance and external systems remain authoritative for native data.

**Consequences:**

- adapters reconcile instead of copying ownership
- source and native identifiers are required
- Agent Room projections may be rebuilt without rewriting external systems

**Reference:** `memory-bank/systemPatterns.md#Authority-and-Provenance`

## 2026-07-27: Pip Host and Pip Participant Are Distinct Identities

**Status:** Accepted

**Context:** Infrastructure and the persistent Hermes participant require
separate identities even when they are colocated.

**Decision:** Represent them as separate typed entities: `host_agentroom` and `agent_pip`.

**Consequences:**

- infrastructure permissions cannot be confused with participant permissions
- logs, policies, sessions, and deployments remain attributable
- the UI may display the familiar shared name while internal IDs remain unambiguous

**Reference:** `memory-bank/database-schema.md#Initial-Identifier-Examples`

## 2026-07-27: Hermes Integrates Through Documented Surfaces

**Status:** Accepted

**Context:** Hermes provides lifecycle hooks, MCP support, persisted sessions, an API server, a gateway, and webhooks.

**Decision:** Build the Hermes adapter from documented hooks, APIs, MCP, and authenticated webhooks. Do not patch Hermes internals or duplicate its native memory and session authority.

**Consequences:**

- Pip can participate in chat and coordination with explicit permissions
- Hermes and Agent Room upgrade and roll back independently
- the adapter needs reconciliation and version-compatibility tests

**Reference:** `memory-bank/systemPatterns.md#Hermes-and-Pip-Pattern`

## 2026-07-27: Production Runs on host_agentroom Behind Caddy on host_ingress

**Status:** Superseded on 2026-07-28

**Context:** Agent Room needs a production topology with a single intentional
public ingress and a private application host.

**Decision:** Run Agent Room on a dedicated Ubuntu Linux/amd64
`host_agentroom`. Terminate public HTTPS and proxy intentional routes through
Caddy on the independently managed `host_ingress`.

**Consequences:**

- only `host_ingress` is intentionally internet-facing
- public and private route policy must be explicit
- health, WebSocket, authentication, backup, and rollback behavior must be tested across both hosts
- private-upstream availability and edge security are early operational requirements

**Reference:** `memory-bank/build-deployment.md#Topology`

## 2026-07-28: Co-locate Caddy and Agent Room with a Loopback Upstream

**Status:** Accepted

**Context:** The production Caddy instance and Agent Room service run on the
same Ubuntu host. A second TLS boundary, private CA, client certificates, and
firewall policy between two processes on that host added failure modes without
adding a meaningful network trust boundary.

**Decision:** Terminate public HTTPS in Caddy and proxy to Agent Room over HTTP
on `127.0.0.1:8443`. Require Agent Room's application, administration, and
adapter listeners to bind to loopback. Deny private adapter and MCP routes at
Caddy, and trust forwarded client information only from an explicitly
configured loopback proxy.

**Alternatives:**

- Loopback mTLS was rejected because it duplicated Caddy's public TLS work and
  required unnecessary certificate lifecycle management.
- A second ingress host was rejected because the deployed topology is
  co-located and does not need a cross-host upstream.

**Consequences:**

- the Caddy site block is intentionally small
- no application TLS keys, private CA, client certificate, or host firewall
  rule is required for port 8443
- the service fails configuration validation if a listener or trusted proxy is
  not loopback
- deployment automation never edits the independently managed Caddyfile

**Reference:** `memory-bank/tasks/2026-07/280726_production-ingress-simplification.md`

## 2026-07-27: Build Once and Promote

**Status:** Accepted

**Context:** Development and production must differ by configuration, not by untracked builds.

**Decision:** Produce one immutable, checksummed artifact and promote that verified artifact to production on `host_agentroom`.

**Consequences:**

- production builds from uncommitted source are prohibited
- runtime configuration and secrets remain outside the artifact
- deployment records include provenance and checksum
- rollback retains a last-known-good artifact

**Reference:** `memory-bank/build-deployment.md#Build-Once-Promote`

## 2026-07-27: Go Modular Monolith on PostgreSQL

**Status:** Accepted

**Context:** The founding release needs transactional commands, immutable
events, deterministic projections, live browser updates, runtime adapters, and
MCP support without premature distributed-service operations.

**Decision:** Build a hexagonal Go modular monolith backed by PostgreSQL 18.
Use React and TypeScript for the browser client. Keep the domain and application
packages independent of HTTP, PostgreSQL, WebSocket, OIDC, and runtime SDKs.

**Consequences:**

- commands, events, projections, outbox records, and audit records share one
  transactional boundary
- the first deployment scales vertically without a message broker
- adapters and infrastructure remain replaceable ports
- a service split requires measured scaling or isolation evidence

**Reference:** `memory-bank/systemPatterns.md#Layered-Control-Plane-Architecture`

## 2026-07-27: Apple Silicon Development and Ubuntu Intel Production

**Status:** Accepted

**Context:** Development and debugging occur natively on `darwin/arm64`, while
the dedicated production hardware runs Ubuntu Linux on Intel.

**Decision:** Support native `darwin/arm64` development and debugging and
produce an immutable `linux/amd64` production artifact from the same source.
Run architecture-neutral tests on both targets. Run host-hardening and
performance gates on real Ubuntu Intel hardware.

**Consequences:**

- avoid CGO unless a measured requirement justifies it
- multi-architecture differences are explicit test dimensions
- emulated Linux results cannot prove production performance
- the exact checksummed Linux artifact is promoted to `host_agentroom`

**Reference:** `memory-bank/build-deployment.md#Build-Once-Promote`

## 2026-07-27: Native Hardened systemd Production Runtime

**Status:** Accepted

**Context:** The target is dedicated Ubuntu hardware and Agent Room must remain
operationally and permission-wise independent from Hermes.

**Decision:** Install versioned native Agent Room releases under a hardened
`systemd` service and AppArmor policy. Run PostgreSQL and pgBackRest as separate
managed services. Keep Hermes under its own Unix identity and lifecycle.

**Consequences:**

- releases switch through an atomic current-version pointer
- rollback restores the previous verified Agent Room artifact without touching
  Hermes
- Caddy reaches Agent Room only through its loopback HTTP listener
- development may use containers without making them the production runtime

**Reference:** `memory-bank/build-deployment.md#Runtime-Isolation`

## 2026-07-27: Apache License 2.0

**Status:** Accepted

**Context:** Public source distribution needs unambiguous rights for use,
modification, commercial distribution, contributions, and relevant patents.
Release archives also need to preserve dependency license and notice terms.

**Decision:** License Agent Room under Apache License 2.0 with Michael
Sitarzewski as the copyright holder. Treat intentionally submitted
contributions as Apache-2.0 unless explicitly designated otherwise. Ship the
project license, notice, reviewed third-party notices, full runtime dependency
license texts, and SPDX SBOM with release archives.

**Alternatives:**

- MIT was simpler but omitted an explicit patent grant.
- AGPL-3.0 would have imposed network copyleft and reduced permissive adoption.
- Proprietary or source-available terms would not meet the open-source goal.

**Consequences:**

- commercial and private use remain permitted under Apache-2.0 terms
- contributors and users receive an explicit patent grant with termination
- release packaging fails closed when required license material is absent
- dependency licenses remain an audited release input

**Reference:** `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`

## 2026-10-17: GitHub is an independent read-only observation source

**Status:** Approved by Michael's instruction to get the monitor working and merged.

Extend existing typed source observations, delivery and coordination views with
GitHub issues/PRs/reviews/checks. Preserve Sentry identities and independent source
freshness; GitHub facts never accept canonical completion or replace human-owned
fields. Start with explicit outbound GET polling for the private local deployment;
public repository access needs no GitHub credential. Optional protected token
files are explicit. Source credentials receive only source ingestion for mapped
projects. Development PR push/merge authority is separate from deployed monitor
permissions. No automatic executor or new spatial interface is part of this scope.

See [GitHub observations](releases/github-observations.md).
