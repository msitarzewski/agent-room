# 271226_neural-voice-and-activity-stage

## Objective
Make fleet updates easier to hear and monitor across projects, and give coding agents a repeatable local installation procedure.

## Outcome
PRs #22–#33 merged December 10–13. The December 27 review checked `main` at **`6d75d8c`**. The [previous record](081226_portfolio-waves-and-ambient-voice.md) documents live verification of `4d72c48`. Deployment of the later changes remains unverified here.

## Changes

### PRs #22–#24 — Release history, neural TTS and fleet voices
- **#22 (`25245a2`)** recorded PRs #14–#21 and the Milestone 8 and 9 promotion.
- **#23 (`657b952`)** added authenticated `GET /api/v1/voice/config` and `POST /api/v1/voice/speak` (`internal/httpapi/server.go:116-117`). Set `AGENTROOM_TTS_URL` to an OpenAI-compatible `/v1/audio/speech` endpoint. Provider keys stay on the server. Browser Web Speech remains available without a key.
- **#24 (`f3d8e86`)** added Copilot to the runtime allowlist and surfaced Copilot and OpenCode in **Fleet voices**. Listen now persists across reloads. The upstream speech timeout increased to 45 seconds (`internal/domain/models.go:243`, `web/src/voice/voiceEngine.ts:46-52`, `internal/httpapi/voice.go:22`).

### PRs #25–#28 — Audio recovery and spoken chat
- **#25 (`9d4f880`)** restored audio on the first gesture after reload, with **Unmute audio** when needed. MCP asks for one or two spoken sentences in chat and technical details in evidence (`web/src/voice/voiceEngine.ts:608-617`, `internal/httpapi/mcp.go:17`).
- **#26 (`8380271`)** and **#27 (`1f5bbfb`)** pronounce Copilot as “Co-pilot” and strip hashes, UUIDs, opaque machine IDs and bare URLs from speech. Full messages remain readable in chat (`web/src/voice/voiceEngine.ts:269-366`).
- **#28 (`00d4023`)** added `AGENTROOM_TTS_PRONUNCIATIONS`. The server applies comma-separated `term=spoken` mappings once, case-insensitively, before synthesis (`internal/config/config.go:278-280`, `internal/httpapi/voice.go:163-226`).

### PRs #29–#32 — Activity and Stage view
- **#29 (`a42d7d6`)** added mode-aware Portfolio navigation and `/activity`. Stream updates refresh cross-project charts for 24 hours, 7 days or 30 days. The waveform uses Web Audio frequency data during neural playback and a visual fallback for browser speech (`web/src/components/AppShell.tsx:16-23`, `web/src/pages/ActivityPage.tsx:125-159`, `web/src/voice/voiceEngine.ts:802-803`).
- **#30 (`6e8911a`)** introduced Stage view. **#31 (`8135fc8`)** kept it inside the browser window and fixed clipped chart labels. **#32 (`8b9ba90`)** focused both views on telemetry and the voice waveform. Open `/activity?stage=1` and press **Esc** or **Exit stage** to return (`web/src/pages/ActivityPage.tsx:78-123`, `web/src/pages/ActivityPage.tsx:557-601`).

### PR #33 — Agent Installation Runbook
- **#33 (`6d75d8c`)** added the [Agent Installation Runbook](../../../README.md#install-with-your-coding-agent) covering prerequisites, loopback services, build and bootstrap, optional neural speech, least-privilege MCP setup, health checks and handoff.

## Follow-ups in progress on December 27
- **Signed webhooks, Hermes pilot (`3881d8af`)** — Deliver a minimal signed notification for a directed `coordination_request.created` through the transactional outbox. The receiver must verify freshness and signature, deduplicate deliveries and recheck authorization and current work over MCP. One valid request should yield one acknowledgement, even after retries. Human approvals remain unchanged.
- **Portfolio and voice (`5045cbe5`)** — Verify batched portfolio overviews and voice recovery separately. Neither follow-up is part of `6d75d8c`.

## References
- [Voice setup and controls](../../../README.md#ambient-voice-neural-tts--narrated-room)
- [Multi-agent waves checklist](../../releases/multi-agent-waves.md)
