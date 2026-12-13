import { describe, expect, it, vi } from "vitest";
import type { PortfolioActivityItem } from "../api/types";
import { fakeSpeech, fakeVoice } from "../test/speech";
import {
  activityFromStream,
  activityKey,
  activityKindLabel,
  agentHue,
  candidateVoices,
  classifyActivity,
  composeSpokenText,
  narrateActivity,
  selectVoiceProfile,
  speakerName,
  VOICE_COOLDOWN_MS,
  VOICE_MAX_AGE_MS,
  VOICE_PITCH_RANGE,
  VOICE_QUEUE_LIMIT,
  VOICE_RATE_RANGE,
  VOICE_STORAGE_KEY,
  VoiceEngine,
} from "./voiceEngine";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const FLEET = ["agent_claude", "agent_codex", "agent_antigravity", "agent_copilot", "agent_opencode", "agent_pip"];

function activity(overrides: Partial<PortfolioActivityItem> = {}): PortfolioActivityItem {
  return {
    id: "activity_1",
    cursor: 1,
    project_id: "project_alpha",
    project_name: "Agent Room",
    type: "chat_message.created",
    subject_type: "chat_message",
    subject_id: "message_1",
    actor_id: "agent_codex",
    occurred_at: new Date(NOW).toISOString(),
    summary: "Ready for review.",
    ...overrides,
  };
}

let sequence = 0;
function next(overrides: Partial<PortfolioActivityItem> = {}): PortfolioActivityItem {
  sequence += 1;
  return activity({ id: `activity_${sequence}`, cursor: sequence, ...overrides });
}

function setup(options: { voices?: SpeechSynthesisVoice[] } = {}) {
  const speech = fakeSpeech(options.voices ?? [fakeVoice("Ava"), fakeVoice("Daniel", "en-GB")]);
  let now = NOW;
  const engine = new VoiceEngine({
    synth: speech.asSynth(),
    createUtterance: speech.createUtterance,
    storage: localStorage,
    now: () => now,
  });
  return {
    engine,
    speech,
    advance: (ms: number) => { now += ms; },
    hints: { activeProjectId: "project_alpha", selfActorId: "human_operator" },
  };
}

/** Enables listening, primes an empty feed, and completes the spoken confirmation so the queue is idle. */
function listening(options: Parameters<typeof setup>[0] = {}) {
  const context = setup(options);
  context.engine.attach();
  context.engine.setEnabled(true);
  context.engine.prime([]);
  context.speech.finish();
  return context;
}

describe("speaker names", () => {
  it("uses friendly names for the fleet and cleans every other actor", () => {
    expect(FLEET.map(speakerName)).toEqual(["Claude", "Codex", "Antigravity", "Copilot", "OpenCode", "Pip"]);
    expect(speakerName("AGENT_CODEX")).toBe("Codex");
    expect(speakerName("agent_open_code")).toBe("Open Code");
    expect(speakerName("human_ada-lovelace")).toBe("Ada Lovelace");
    expect(speakerName("system")).toBe("System");
    expect(speakerName("4f9c2a1b8e7d6c5b4a39")).toBe("A teammate");
    expect(speakerName("  ")).toBe("A teammate");
  });

  it("gives the fleet distinct, stable colors", () => {
    const hues = FLEET.map(agentHue);
    expect(new Set(hues).size).toBe(6);
    expect(agentHue("agent_someone_else")).toBe(agentHue("agent_someone_else"));
    expect(agentHue("agent_someone_else")).toBeGreaterThanOrEqual(0);
    expect(agentHue("agent_someone_else")).toBeLessThan(360);
  });
});

describe("voice profiles", () => {
  const ava = fakeVoice("Ava");
  const daniel = fakeVoice("Daniel", "en-GB");
  const bells = fakeVoice("Bells");
  const amelie = fakeVoice("Amélie", "fr-CA");

  it("keeps the fleet distinct even when the OS offers only two usable voices", () => {
    const profiles = FLEET.map((actorId) => selectVoiceProfile(actorId, [bells, ava, amelie, daniel]));
    expect(new Set(profiles.map((profile) => `${profile.voice?.name}:${profile.pitch}:${profile.rate}`)).size).toBe(6);
    expect(new Set(profiles.map((profile) => profile.pitch)).size).toBe(6);
    expect(profiles.every((profile) => profile.voice === ava || profile.voice === daniel)).toBe(true);
  });

  it("is deterministic and bounded for every actor", () => {
    for (let index = 0; index < 250; index += 1) {
      const actorId = `agent_worker_${index}`;
      const profile = selectVoiceProfile(actorId, [ava, daniel]);
      expect(profile).toEqual(selectVoiceProfile(actorId, [daniel, ava]));
      expect(profile.pitch).toBeGreaterThanOrEqual(VOICE_PITCH_RANGE[0]);
      expect(profile.pitch).toBeLessThanOrEqual(VOICE_PITCH_RANGE[1]);
      expect(profile.rate).toBeGreaterThanOrEqual(VOICE_RATE_RANGE[0]);
      expect(profile.rate).toBeLessThanOrEqual(VOICE_RATE_RANGE[1]);
    }
  });

  it("prefers local English voices, skips robotic Eloquence voices, ranks Premium/Enhanced first, and falls back gracefully", () => {
    const remote = fakeVoice("Google US English", "en-US", false);
    const eloquence = { ...fakeVoice("Eddy (English (US))", "en-US", true), voiceURI: "com.apple.eloquence.en-US.Eddy" } as SpeechSynthesisVoice;
    const premium = { ...fakeVoice("Zoe (Premium)", "en-US", true), voiceURI: "com.apple.voice.premium.en-US.Zoe" } as SpeechSynthesisVoice;
    expect(candidateVoices([remote, ava, daniel, amelie, bells, eloquence])).toEqual([ava, daniel]);
    expect(candidateVoices([ava, eloquence, premium, daniel])).toEqual([premium, ava, daniel]);
    expect(candidateVoices([eloquence])).toEqual([eloquence]);
    expect(candidateVoices([remote, ava, amelie])).toEqual([ava, remote]);
    expect(candidateVoices([amelie, bells])).toEqual([amelie]);
    const silent = selectVoiceProfile("agent_claude", []);
    expect(silent.voice).toBeNull();
    expect(silent.pitch).toBeGreaterThanOrEqual(VOICE_PITCH_RANGE[0]);
  });

  it("honors a per-agent voice override only when that voice exists", () => {
    expect(selectVoiceProfile("agent_codex", [ava, daniel, amelie], amelie.voiceURI).voice).toBe(amelie);
    expect(selectVoiceProfile("agent_codex", [ava, daniel], "urn:voice:missing").voice).toBe(
      selectVoiceProfile("agent_codex", [ava, daniel]).voice,
    );
  });
});

describe("priority filter", () => {
  const decisions: Array<[string, string | undefined]> = [
    ["chat_message.created", undefined],
    ["approval.requested", undefined],
    ["approval.approved", undefined],
    ["attention.created", undefined],
    ["coordination_request.created", undefined],
    ["claim.created", undefined],
    ["task.review", undefined],
    ["task.blocked", undefined],
    ["task.review_requested", undefined],
    ["task.transitioned", "review"],
    ["task.transitioned", "blocked"],
  ];
  const progress: Array<[string, string | undefined]> = [
    ["task.created", undefined],
    ["task.claimed", undefined],
    ["task.working", undefined],
    ["task.transitioned", "working"],
    ["evidence.created", undefined],
  ];
  const never = ["heartbeat", "project.observed", "agent.observed", "session.observed", "task.observed", "run.observed", "stream_connected", "resync_required", "run.created", ""];

  it("speaks chat and decisions by default", () => {
    for (const [type, status] of decisions) expect(classifyActivity({ type, status }, "decisions"), type).toBe("escalation");
    for (const [type, status] of progress) expect(classifyActivity({ type, status }, "decisions"), type).toBeNull();
  });

  it("adds progress only in all-progress mode and never speaks heartbeats", () => {
    for (const [type, status] of decisions) expect(classifyActivity({ type, status }, "all"), type).toBe("escalation");
    for (const [type, status] of progress) expect(classifyActivity({ type, status }, "all"), type).toBe("progress");
    for (const type of never) {
      expect(classifyActivity({ type }, "decisions"), type).toBeNull();
      expect(classifyActivity({ type }, "all"), type).toBeNull();
    }
  });
});

describe("narration", () => {
  it("composes crisp spoken phrasing for chat and work", () => {
    expect(composeSpokenText(activity())).toBe("Codex in Agent Room: Ready for review.");
    const review = activity({ type: "task.review", actor_id: "agent_claude", title: "Wave 3 API gate", status: "review" });
    expect(composeSpokenText(review)).toBe("Claude moved Wave 3 API gate to review.");
    expect(composeSpokenText(review, { includeProject: true })).toBe("In Agent Room, Claude moved Wave 3 API gate to review.");
    expect(composeSpokenText(activity({ type: "task.transitioned", actor_id: "agent_claude", title: "Wave 3 API gate", status: "blocked" })))
      .toBe("Claude moved Wave 3 API gate to blocked.");
    expect(composeSpokenText(activity({ type: "evidence.created", kind: "test_result", summary: "All 145 API tests pass" })))
      .toBe("Codex posted test result evidence: All 145 API tests pass.");
    expect(composeSpokenText(activity({ type: "approval.requested", actor_id: "agent_claude", summary: "Go/no-go for wave 3", title: undefined })))
      .toBe("Claude requested approval: Go/no-go for wave 3.");
    expect(composeSpokenText(activity({ type: "coordination_request.created", actor_id: "agent_pip", kind: "handoff", title: "Release notes", summary: undefined })))
      .toBe("Pip requested a handoff: Release notes.");
    expect(composeSpokenText(activity({ type: "chat_message.created", summary: "" }))).toBe("Codex in Agent Room: sent an empty message.");
  });

  it("narrates every coordination resource in plain language", () => {
    const phrase = (overrides: Partial<PortfolioActivityItem>) => narrateActivity(activity({ summary: undefined, ...overrides })).sentence;
    expect(phrase({ type: "task.created", title: "Ship voice" })).toBe("Codex created task Ship voice");
    expect(phrase({ type: "task.created" })).toBe("Codex created a task");
    expect(phrase({ type: "task.claimed", title: "Ship voice" })).toBe("Codex claimed Ship voice");
    expect(phrase({ type: "task.transitioned" })).toBe("Codex updated a task");
    expect(phrase({ type: "task.review_requested", title: "Ship voice" })).toBe("Codex requested review of Ship voice");
    expect(phrase({ type: "evidence.created" })).toBe("Codex posted evidence");
    expect(phrase({ type: "approval.consumed" })).toBe("Codex used an approval");
    expect(phrase({ type: "approval.expired" })).toBe("Codex expired an approval");
    expect(phrase({ type: "attention.created", title: "Gate stalled" })).toBe("Codex raised attention: Gate stalled");
    expect(phrase({ type: "attention.resolved", title: "Gate stalled" })).toBe("Codex resolved: Gate stalled");
    expect(phrase({ type: "attention.escalated" })).toBe("Codex escalated attention");
    expect(phrase({ type: "coordination_request.created", title: "Need context" })).toBe("Codex asked for help: Need context");
    expect(phrase({ type: "coordination_request.responded" })).toBe("Codex responded to a request");
    expect(phrase({ type: "coordination_request.reopened" })).toBe("Codex reopened a request");
    expect(phrase({ type: "claim.accepted" })).toBe("Codex accepted a completion claim");
    expect(phrase({ type: "claim.withdrawn" })).toBe("Codex withdrawn a claim");
    expect(phrase({ type: "run.working", title: "Build" })).toBe("Codex reported run working: Build");
    expect(phrase({ type: "budget" })).toBe("Codex reported budget");
  });

  it("makes untrusted text speakable and bounded", () => {
    const text = composeSpokenText(activity({ summary: "**Done** — see https://example.test/run/42 and `make test`" }));
    expect(text).toBe("Codex in Agent Room: Done — see link and make test.");
    const technical = composeSpokenText(activity({
      summary: "Updated [policy doc](https://example.test/p) (1089234) for App\\Services\\Billing\\CreativeMediaApproval in /var/www/app/config.go",
    }));
    expect(technical).toBe("Codex in Agent Room: Updated policy doc for Creative Media Approval in config.go.");
    const long = composeSpokenText(activity({ summary: "word ".repeat(120) }));
    expect(long.length).toBeLessThanOrEqual(220);
    expect(long.endsWith("…")).toBe(true);
    expect(composeSpokenText(activity({ project_name: "", summary: "Hi" }))).toBe("Codex in project alpha: Hi.");
    expect(composeSpokenText(activity({ actor_id: "agent_copilot", summary: "Copilot finished the check" })))
      .toBe("Co-pilot in Agent Room: Co-pilot finished the check.");
  });

  it("strips commit hashes, UUIDs, long numeric IDs, and opaque codes while keeping real words and units", () => {
    expect(composeSpokenText(activity({
      summary: "All 5 fixes committed (1f65404), now in final re-check",
    }))).toBe("Codex in Agent Room: All 5 fixes committed, now in final re-check.");
    expect(composeSpokenText(activity({
      summary: "Merged PR #26 as 8380271dd11a945f700676e8e4132fe60e156270 (cursor 1090556)",
    }))).toBe("Codex in Agent Room: Merged PR 26.");
    expect(composeSpokenText(activity({
      summary: "Updated task 1aa9e741-b025-4ba4-ba00-2a8fc4ec94f0 for sentry-39efe9ae4a41150ac79a4c8c — 201 tests pass",
    }))).toBe("Codex in Agent Room: Updated task — 201 tests pass.");
    expect(composeSpokenText(activity({
      summary: "Lane 2 (wqsp5, Runtime) checked wp4a4 and `task_a1b2c` [9d4f880] with 200ms latency, 448MiB RAM, python3 on port 8880 in 2026",
    }))).toBe("Codex in Agent Room: Lane 2 (Runtime) checked and with 200ms latency, 448MiB RAM, python3 on port 8880 in 2026.");
    expect(composeSpokenText(activity({
      summary: "Digest sha256:09502dd92f6ac2381 and 0xdeadbeef verified on 50,000 rows",
    }))).toBe("Codex in Agent Room: Digest and verified on 50,000 rows.");
    expect(composeSpokenText(activity({
      project_name: "",
      project_id: "sentry-39efe9ae4a41150ac79a4c8c",
      summary: "9d4f880",
    }))).toBe("Codex: sent an update.");
  });

  it("labels activity kinds for narrated cards", () => {
    expect(activityKindLabel({ type: "task.working" })).toBe("task → working");
    expect(activityKindLabel({ type: "task.transitioned", status: "review" })).toBe("task → review");
    expect(activityKindLabel({ type: "task.transitioned" })).toBe("task transition");
    expect(activityKindLabel({ type: "task.review_requested" })).toBe("review requested");
    expect(activityKindLabel({ type: "task.created" })).toBe("task created");
    expect(activityKindLabel({ type: "task.claimed" })).toBe("task claimed");
    expect(activityKindLabel({ type: "task.observed" })).toBe("source task");
    expect(activityKindLabel({ type: "evidence.created", kind: "test_result" })).toBe("evidence · test_result");
    expect(activityKindLabel({ type: "evidence.created" })).toBe("evidence");
    expect(activityKindLabel({ type: "chat_message.created" })).toBe("chat");
    expect(activityKindLabel({ type: "coordination_request.created", kind: "review" })).toBe("request · review");
    expect(activityKindLabel({ type: "coordination_request.created" })).toBe("request");
    expect(activityKindLabel({ type: "approval.requested" })).toBe("approval");
    expect(activityKindLabel({ type: "claim.created" })).toBe("review");
    expect(activityKindLabel({ type: "run.created" })).toBe("run created");
  });
});

describe("live stream frames", () => {
  it("summarizes domain events like the portfolio feed", () => {
    const item = activityFromStream({
      project_id: "project_alpha",
      cursor: 91,
      type: "task.review",
      occurred_at: "2026-12-07T12:00:00Z",
      data: {
        id: "event_91", cursor: 91, project_id: "project_alpha", type: "task.review", subject_type: "task", subject_id: "task_9",
        actor_id: "agent_claude", occurred_at: "2026-12-07T12:00:00Z",
        payload: { command_type: "transition.task", resource: { title: `Wave 3 API gate ${"x".repeat(200)}`, status: "review", description: "Contract" } },
      },
    }, "Agent Room");
    expect(item).toMatchObject({
      id: "event_91", cursor: 91, project_name: "Agent Room", type: "task.review", actor_id: "agent_claude",
      status: "review", task_id: "task_9", summary: "Contract",
    });
    expect(item?.title?.length).toBe(160);
    expect(item?.title?.endsWith("…")).toBe(true);

    const chat = activityFromStream({
      project_id: "project_alpha", cursor: 92, type: "chat_message.created", occurred_at: "2026-12-07T12:00:01Z",
      data: { id: "event_92", type: "chat_message.created", actor_id: "agent_codex", payload: { resource: { body: "  Lane   2 is green " } } },
    }, "");
    expect(chat).toMatchObject({ project_id: "project_alpha", project_name: "project_alpha", cursor: 92, occurred_at: "2026-12-07T12:00:01Z", summary: "Lane 2 is green" });

    const ingested = activityFromStream({
      cursor: 93, type: "evidence.created", occurred_at: "2026-12-07T12:00:02Z",
      data: { id: "event_93", type: "evidence.created", project_id: "project_beta", payload: { kind: "test_result", summary: "Green", task_id: "task_2" } },
    }, "Beta");
    expect(ingested).toMatchObject({ project_id: "project_beta", kind: "test_result", summary: "Green", task_id: "task_2" });
  });

  it("ignores lifecycle frames that are not events", () => {
    expect(activityFromStream({ cursor: 0, type: "resync_required", occurred_at: "2026-12-07T12:00:00Z", data: { reason: "replay_limit" } }, "")).toBeNull();
    expect(activityFromStream({ cursor: 0, type: "stream_connected", occurred_at: "2026-12-07T12:00:00Z" }, "")).toBeNull();
    expect(activityFromStream({ cursor: 0, type: "task.review", occurred_at: "2026-12-07T12:00:00Z", data: ["not", "an", "event"] }, "")).toBeNull();
  });

  it("keys activity by id, falling back to project cursor", () => {
    expect(activityKey(activity())).toBe("activity_1");
    expect(activityKey(activity({ id: "" }))).toBe("project_alpha:1");
  });
});

describe("VoiceEngine", () => {
  it("degrades cleanly where speech synthesis is missing", () => {
    for (const engine of [new VoiceEngine({ synth: null, storage: null }), new VoiceEngine()]) {
      engine.attach();
      engine.setEnabled(true);
      expect(engine.getSnapshot()).toMatchObject({ supported: false, enabled: false, speaking: null });
      expect(engine.enqueue(activity())).toBe("unsupported");
      expect(engine.speakNow(activity())).toBe(false);
      expect(engine.testVoice("agent_claude")).toBe(false);
      engine.skip();
      engine.stop();
      engine.detach();
    }
  });

  it("is off by default, defaults to all-projects scope, and confirms aloud when switched on", () => {
    const { engine, speech, hints } = setup();
    expect(engine.getSnapshot()).toMatchObject({ supported: true, enabled: false, mode: "decisions", scope: "all", enginePreference: "auto", activeEngine: "browser" });
    expect(engine.enqueue(next(), hints)).toBe("disabled");
    engine.setEnabled(true);
    engine.setEnabled(true);
    expect(speech.texts()).toEqual(["Ambient voice on."]);
    expect(speech.last()).toMatchObject({ pitch: 1, rate: 1 });
    expect(engine.getSnapshot()).toMatchObject({ enabled: true, speaking: { speaker: "Agent Room" } });
    engine.setEnabled(false);
    expect(speech.synth.cancel).toHaveBeenCalled();
    expect(engine.getSnapshot()).toMatchObject({ enabled: false, speaking: null, queued: 0 });
  });

  it("speaks queued items in order with each agent's voice profile", () => {
    const { engine, speech, hints } = listening();
    const voices = speech.synth.getVoices();
    expect(engine.enqueue(next({ actor_id: "agent_claude", type: "task.review", title: "Wave 3 API gate" }), hints)).toBe("queued");
    expect(engine.enqueue(next({ summary: "On it." }), hints)).toBe("queued");
    expect(engine.getSnapshot()).toMatchObject({ queued: 1, speaking: { actorId: "agent_claude" } });
    const claude = speech.last();
    const expected = selectVoiceProfile("agent_claude", voices);
    expect(claude).toMatchObject({ text: "In Agent Room, Claude moved Wave 3 API gate to review.", pitch: expected.pitch, rate: expected.rate, voice: expected.voice, lang: expected.voice?.lang });
    speech.finish();
    expect(speech.last()?.text).toBe("Codex in Agent Room: On it.");
    speech.finish();
    expect(engine.getSnapshot()).toMatchObject({ speaking: null, queued: 0 });
  });

  it("deduplicates by id and never replays primed backlog", () => {
    const { engine, hints } = listening();
    const item = next();
    expect(engine.enqueue(item, hints)).toBe("queued");
    expect(engine.enqueue({ ...item }, hints)).toBe("duplicate");
    const backlog = [next(), next()];
    engine.prime(backlog);
    expect(backlog.map((entry) => engine.enqueue(entry, hints))).toEqual(["duplicate", "duplicate"]);
  });

  it("treats activity before the first feed snapshot, or at or below its cursors, as backlog", () => {
    const { engine, speech, hints } = setup();
    engine.setEnabled(true);
    speech.finish();
    const base = sequence + 100;
    expect(engine.enqueue(activity({ id: "replayed", cursor: base + 5 }), hints)).toBe("backlog");
    engine.prime([activity({ id: "primed", cursor: base + 10 })]);
    expect(engine.enqueue(activity({ id: "late_replay", cursor: base + 8 }), hints)).toBe("backlog");
    expect(engine.enqueue(activity({ id: "primed", cursor: base + 10 }), hints)).toBe("duplicate");
    expect(engine.enqueue(activity({ id: "live", cursor: base + 11 }), hints)).toBe("queued");
    engine.beginPriming();
    expect(engine.enqueue(activity({ id: "switching", cursor: base + 12 }), hints)).toBe("backlog");
    engine.prime([]);
    expect(engine.enqueue(activity({ id: "after_switch", cursor: base + 13 }), hints)).toBe("queued");
    engine.setEnabled(false);
    engine.setEnabled(true);
    expect(engine.enqueue(activity({ id: "re_enabled", cursor: base + 14 }), hints)).toBe("backlog");
    sequence = base + 20;
  });

  it("survives a full stream replay without forgetting what it primed", () => {
    const { engine, hints } = listening();
    const base = sequence + 2_000;
    const primed = Array.from({ length: 20 }, (_, index) => activity({ id: `poll_${index}`, cursor: base + 1_000 + index }));
    engine.prime(primed);
    for (let index = 0; index < 1_000; index += 1) {
      expect(engine.enqueue(activity({ id: `replay_${index}`, cursor: base + index }), hints)).toBe("backlog");
    }
    expect(primed.map((item) => engine.enqueue(item, hints))).toEqual(primed.map(() => "duplicate"));
    sequence = base + 1_100;
  });

  it("recovers when the browser never reports the end of an utterance", () => {
    vi.useFakeTimers();
    try {
      const { engine, speech, hints } = listening();
      engine.enqueue(next({ summary: "first" }), hints);
      engine.enqueue(next({ summary: "second" }), hints);
      // "Codex in Agent Room: first." gets 4s plus 110ms per character, about 7s, before recovery.
      vi.advanceTimersByTime(6_000);
      expect(speech.last()?.text).toBe("Codex in Agent Room: first.");
      expect(speech.synth.cancel).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_500);
      expect(speech.synth.cancel).toHaveBeenCalledTimes(1);
      expect(speech.last()?.text).toBe("Codex in Agent Room: second.");
      speech.finish();
      vi.advanceTimersByTime(60_000);
      expect(speech.synth.cancel).toHaveBeenCalledTimes(1);
      expect(engine.getSnapshot().speaking).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports progress that cannot fit the queue without spending its cooldown", () => {
    const { engine, speech, hints } = listening();
    engine.setMode("all");
    engine.enqueue(next({ summary: "speaking" }), hints);
    for (let index = 0; index < VOICE_QUEUE_LIMIT; index += 1) engine.enqueue(next({ actor_id: `agent_${index}` }), hints);
    expect(engine.enqueue(next({ type: "task.claimed", actor_id: "agent_busy" }), hints)).toBe("overflow");
    expect(engine.getSnapshot().queued).toBe(VOICE_QUEUE_LIMIT);
    speech.finish();
    expect(engine.enqueue(next({ type: "task.claimed", actor_id: "agent_busy" }), hints)).toBe("queued");
  });

  it("drops queued updates from other projects when narrowing to this project", () => {
    const { engine, hints } = listening();
    engine.setScope("all");
    engine.enqueue(next({ summary: "speaking" }), hints);
    engine.enqueue(next({ project_id: "project_beta", project_name: "Beta Lab" }), hints);
    engine.enqueue(next({ actor_id: "agent_claude" }), hints);
    expect(engine.getSnapshot().queued).toBe(2);
    engine.setScope("project", "project_alpha");
    expect(engine.getSnapshot().queued).toBe(1);
  });

  it("skips the operator's own messages, other projects in project scope, and stale backlog", () => {
    const { engine, speech, hints } = listening();
    engine.setScope("project", "project_alpha");
    expect(engine.enqueue(next({ actor_id: "human_operator" }), hints)).toBe("self");
    expect(engine.enqueue(next({ project_id: "project_beta", project_name: "Beta Lab" }), hints)).toBe("scope");
    expect(engine.enqueue(next({ occurred_at: new Date(NOW - VOICE_MAX_AGE_MS - 1).toISOString() }), hints)).toBe("stale");
    expect(engine.enqueue(next({ type: "agent.observed" }), hints)).toBe("filtered");
    expect(engine.enqueue(next({ type: "task.working" }), hints)).toBe("filtered");
    engine.setScope("all");
    expect(engine.enqueue(next({ project_id: "project_beta", project_name: "Beta Lab", summary: "Hello" }), hints)).toBe("queued");
    expect(speech.last()?.text).toBe("Codex in Beta Lab: Hello.");
    speech.finish();
    expect(engine.enqueue(next({ type: "task.review", actor_id: "agent_claude", title: "Gate" }), hints)).toBe("queued");
    expect(speech.last()?.text).toBe("In Agent Room, Claude moved Gate to review.");
  });

  it("holds progress chatter to one update per agent every 8 seconds while escalations pass", () => {
    const { engine, hints, advance } = listening();
    engine.setMode("all");
    expect(engine.enqueue(next({ type: "task.claimed", title: "A" }), hints)).toBe("queued");
    advance(3_000);
    expect(engine.enqueue(next({ type: "task.working", title: "A" }), hints)).toBe("cooldown");
    expect(engine.enqueue(next({ type: "chat_message.created" }), hints)).toBe("queued");
    expect(engine.enqueue(next({ type: "evidence.created", actor_id: "agent_claude" }), hints)).toBe("queued");
    advance(VOICE_COOLDOWN_MS - 1);
    expect(engine.enqueue(next({ type: "evidence.created" }), hints)).toBe("cooldown");
    advance(1);
    expect(engine.enqueue(next({ type: "evidence.created" }), hints)).toBe("queued");
  });

  it("caps the queue at six, dropping stale progress before escalations", () => {
    const { engine, speech, hints } = listening();
    engine.setMode("all");
    engine.enqueue(next({ summary: "now speaking" }), hints);
    engine.enqueue(next({ type: "task.claimed", actor_id: "agent_pip", title: "Old progress" }), hints);
    for (let index = 1; index <= VOICE_QUEUE_LIMIT + 1; index += 1) {
      engine.enqueue(next({ actor_id: `agent_${index}`, summary: `message ${index}` }), hints);
    }
    expect(engine.getSnapshot().queued).toBe(VOICE_QUEUE_LIMIT);
    for (let index = 0; index < VOICE_QUEUE_LIMIT; index += 1) speech.finish();
    expect(speech.texts().slice(-VOICE_QUEUE_LIMIT)).toEqual(
      Array.from({ length: VOICE_QUEUE_LIMIT }, (_, index) => `${speakerName(`agent_${index + 2}`)} in Agent Room: message ${index + 2}.`),
    );
    expect(speech.texts().join(" ")).not.toContain("Old progress");
  });

  it("drops queued progress when narrowing back to chat and decisions", () => {
    const { engine, hints } = listening();
    engine.setMode("all");
    engine.enqueue(next(), hints);
    engine.enqueue(next({ type: "task.claimed", actor_id: "agent_pip" }), hints);
    engine.enqueue(next({ actor_id: "agent_claude" }), hints);
    expect(engine.getSnapshot().queued).toBe(2);
    engine.setMode("all");
    engine.setMode("decisions");
    expect(engine.getSnapshot().queued).toBe(1);
  });

  it("replays on demand even while ambient listening is off, interrupting current speech", () => {
    const { engine, speech, hints } = setup();
    expect(engine.speakNow(activity({ summary: "First" }), hints)).toBe(true);
    const first = speech.last();
    expect(engine.getSnapshot().enabled).toBe(false);
    expect(engine.testVoice("agent_pip")).toBe(true);
    expect(speech.synth.cancel).toHaveBeenCalledTimes(1);
    expect(speech.last()?.text).toBe("This is Pip, speaking in Agent Room.");
    first?.onend?.();
    first?.onerror?.();
    expect(engine.getSnapshot().speaking?.actorId).toBe("agent_pip");
    expect(engine.testVoice("agent_copilot")).toBe(true);
    expect(speech.last()?.text).toBe("This is Co-pilot, speaking in Agent Room.");
    expect(engine.getSnapshot().speaking).toMatchObject({ actorId: "agent_copilot", speaker: "Copilot" });
    speech.last()?.onerror?.();
    expect(engine.getSnapshot().speaking).toBeNull();
  });

  it("skips to the next update and stops everything on demand", () => {
    const { engine, speech, hints } = listening();
    engine.enqueue(next({ summary: "one" }), hints);
    engine.enqueue(next({ summary: "two" }), hints);
    engine.enqueue(next({ summary: "three" }), hints);
    engine.skip();
    expect(speech.last()?.text).toBe("Codex in Agent Room: two.");
    engine.stop();
    expect(engine.getSnapshot()).toMatchObject({ speaking: null, queued: 0, enabled: true });
    engine.skip();
    expect(speech.texts()).toHaveLength(3);
  });

  it("remembers listen mode, priority mode, scope, engine preference, and voice overrides across reloads", () => {
    const first = setup();
    first.engine.setEnabled(true);
    first.engine.setMode("all");
    first.engine.setScope("project", "project_alpha");
    first.engine.setEnginePreference("browser");
    first.engine.setVoiceOverride("agent_codex", "urn:voice:Daniel");
    first.engine.setVoiceOverride("agent_pip", "urn:voice:Ava");
    first.engine.setVoiceOverride("agent_pip", null);
    first.engine.setServerVoiceOverride("agent_claude", "coral");
    first.engine.setServerVoiceOverride("agent_pip", "sage");
    first.engine.setServerVoiceOverride("agent_pip", null);
    expect(JSON.parse(localStorage.getItem(VOICE_STORAGE_KEY) ?? "{}")).toEqual({
      enabled: true,
      mode: "all",
      scope: "project",
      enginePreference: "browser",
      overrides: { agent_codex: "urn:voice:Daniel" },
      serverOverrides: { agent_claude: "coral" },
    });
    const second = setup();
    // Restored enabled stays armed without blasting a spoken confirmation on page reload.
    expect(second.engine.getSnapshot()).toMatchObject({
      enabled: true,
      mode: "all",
      scope: "project",
      enginePreference: "browser",
      overrides: { agent_codex: "urn:voice:Daniel" },
      serverOverrides: { agent_claude: "coral" },
    });
    expect(second.speech.spoken).toHaveLength(0);
    second.engine.attach();
    window.dispatchEvent(new Event("pointerdown"));
    second.engine.speakNow(activity());
    expect(second.speech.last()?.voice?.name).toBe("Daniel");
    second.engine.setEnabled(false);
    expect(JSON.parse(localStorage.getItem(VOICE_STORAGE_KEY) ?? "{}")).toMatchObject({ enabled: false });
    second.engine.detach();

    localStorage.setItem(VOICE_STORAGE_KEY, "{not json");
    expect(setup().engine.getSnapshot()).toMatchObject({ enabled: false, mode: "decisions", scope: "all", enginePreference: "auto", overrides: {}, serverOverrides: {} });
    localStorage.setItem(VOICE_STORAGE_KEY, JSON.stringify({ enabled: "yes", mode: "loud", scope: 3, enginePreference: "warp", overrides: { agent_pip: 7 } }));
    expect(setup().engine.getSnapshot()).toMatchObject({ enabled: false, mode: "decisions", scope: "all", enginePreference: "auto", overrides: {}, serverOverrides: {} });
  });

  it("uses server neural TTS when configured, supports skip/abort, and falls back to browser speech on error", async () => {
    const speech = fakeSpeech([fakeVoice("Ava"), fakeVoice("Daniel", "en-GB")]);
    const remoteCalls: Array<{ text: string; actorId: string; voice?: string }> = [];
    const playCalls: Array<{ bytes: number; aborted: boolean }> = [];
    const releasers: Array<() => void> = [];
    const speakRemote = vi.fn((input: { text: string; actorId: string; voice?: string }, signal: AbortSignal) => {
      remoteCalls.push(input);
      if (input.text.includes("FAILREMOTE")) return Promise.reject(new Error("Provider offline"));
      if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
      return Promise.resolve(new Uint8Array([1, 2, 3, 4]).buffer);
    });
    const playAudioBuffer = vi.fn((buffer: ArrayBuffer, signal: AbortSignal) => new Promise<void>((resolve) => {
      const record = { bytes: buffer.byteLength, aborted: false };
      playCalls.push(record);
      signal.addEventListener("abort", () => {
        record.aborted = true;
        resolve();
      }, { once: true });
      releasers.push(resolve);
    }));
    const engine = new VoiceEngine({
      synth: speech.asSynth(),
      createUtterance: speech.createUtterance,
      speakRemote,
      playAudioBuffer,
      storage: localStorage,
      now: () => NOW,
    });
    engine.attach();
    engine.setServerConfig({ enabled: true, voices: ["coral", "ash", "nova"], format: "mp3" });
    engine.setServerConfig({ enabled: true, voices: ["coral", "ash", "nova"], format: "mp3" });
    engine.setServerVoiceOverride("agent_claude", "coral");
    expect(engine.getSnapshot()).toMatchObject({ supported: true, activeEngine: "neural", serverConfig: { enabled: true, format: "mp3" } });

    engine.testVoice("agent_claude");
    await vi.waitFor(() => expect(playCalls).toHaveLength(1));
    expect(remoteCalls[0]).toEqual({ text: "This is Claude, speaking in Agent Room.", actorId: "agent_claude", voice: "coral" });
    expect(speech.spoken).toHaveLength(0);

    // Skipping aborts active neural playback cleanly.
    engine.skip();
    expect(playCalls[0]?.aborted).toBe(true);
    expect(engine.getSnapshot().speaking).toBeNull();

    // Upstream failure falls back seamlessly to browser speech and surfaces lastError.
    engine.speakNow(activity({ summary: "FAILREMOTE check" }));
    await vi.waitFor(() => expect(speech.spoken).toHaveLength(1));
    expect(engine.getSnapshot().lastError).toContain("Provider offline");
    speech.finish();

    // Switching to browser preference bypasses server TTS.
    engine.setEnginePreference("browser");
    expect(engine.getSnapshot().activeEngine).toBe("browser");
    engine.testVoice("agent_codex");
    expect(remoteCalls).toHaveLength(2);
    expect(speech.last()?.text).toBe("This is Codex, speaking in Agent Room.");
    speech.finish();

    // Neural works even when browser speechSynthesis is absent.
    const serverOnly = new VoiceEngine({ synth: null, speakRemote, playAudioBuffer, storage: null, now: () => NOW });
    expect(serverOnly.getSnapshot().supported).toBe(false);
    serverOnly.setServerConfig({ enabled: true, voices: ["nova"], format: "mp3" });
    expect(serverOnly.getSnapshot()).toMatchObject({ supported: true, activeEngine: "neural" });
    serverOnly.testVoice("agent_antigravity");
    await vi.waitFor(() => expect(playCalls).toHaveLength(2));
    releasers.pop()?.();
    await vi.waitFor(() => expect(serverOnly.getSnapshot().speaking).toBeNull());
  });

  it("resumes paused browser synthesis and surfaces non-cancellation speech errors", () => {
    const speech = fakeSpeech([fakeVoice("Ava")]);
    const resume = vi.fn();
    const synth = Object.assign(speech.asSynth(), { paused: true, resume });
    const engine = new VoiceEngine({
      synth,
      createUtterance: speech.createUtterance,
      storage: null,
      now: () => NOW,
    });
    engine.attach();
    engine.testVoice("agent_claude");
    expect(resume).toHaveBeenCalledTimes(1);
    const errCallback = speech.last()?.onerror as unknown as ((e: { error: string }) => void) | null;
    errCallback?.({ error: "not-allowed" });
    expect(engine.getSnapshot().lastError).toBe("Browser speech error: not-allowed");
  });

  it("surfaces audioLocked when Web Audio is suspended after reload and resumes playback on unlockAudio", async () => {
    const listeners = new Set<() => void>();
    let playedBuffers = 0;
    let resolveResume: (() => void) | null = null;
    class SuspendedAudioContext {
      state: AudioContextState = "suspended";
      destination = {} as AudioDestinationNode;
      addEventListener(_type: string, cb: () => void) { listeners.add(cb); }
      removeEventListener(_type: string, cb: () => void) { listeners.delete(cb); }
      resume = vi.fn(() => new Promise<void>((resolve) => {
        if (this.state === "running") {
          resolve();
          return;
        }
        resolveResume = () => {
          this.state = "running";
          listeners.forEach((cb) => cb());
          resolve();
        };
      }));
      createBuffer = vi.fn(() => ({}) as AudioBuffer);
      decodeAudioData = vi.fn(() => Promise.resolve({ duration: 1 } as AudioBuffer));
      createBufferSource = vi.fn(() => {
        const src = {
          buffer: null as AudioBuffer | null,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          start: vi.fn(() => {
            if (src.buffer && "duration" in src.buffer) {
              playedBuffers += 1;
              queueMicrotask(() => src.onended?.());
            }
          }),
          stop: vi.fn(),
        };
        return src as unknown as AudioBufferSourceNode;
      });
      close = vi.fn(() => Promise.resolve());
    }
    const previousAudioContext = window.AudioContext;
    Object.defineProperty(window, "AudioContext", { value: SuspendedAudioContext, configurable: true, writable: true });
    try {
      const speakRemote = vi.fn(() => Promise.resolve(new Uint8Array([1, 2, 3, 4]).buffer));
      const engine = new VoiceEngine({ synth: null, speakRemote, storage: null, now: () => NOW });
      engine.setServerConfig({ enabled: true, voices: ["af_heart"], format: "mp3" });
      engine.attach();
      engine.setEnabled(true);
      await vi.waitFor(() => expect(engine.getSnapshot().audioLocked).toBe(true));
      expect(playedBuffers).toBe(0);
      // User clicks Unmute audio (or anywhere on page) -> resumes suspended context & plays waiting audio!
      const unlock = resolveResume as (() => void) | null;
      unlock?.();
      await vi.waitFor(() => expect(engine.getSnapshot().audioLocked).toBe(false));
      await vi.waitFor(() => expect(playedBuffers).toBe(1));
      engine.detach();
    } finally {
      Object.defineProperty(window, "AudioContext", { value: previousAudioContext, configurable: true, writable: true });
    }
  });

  it("exposes live queue preview and audio levels from AnalyserNode, synthetic speech, and idle states", async () => {
    const { engine, speech, hints } = listening();
    // Idle listening returns gentle non-zero levels; muted returns flat 0.06 baseline.
    const idleLevels = engine.getAudioLevels(8);
    expect(idleLevels).toHaveLength(8);
    expect(idleLevels.every((v) => v >= 0.06 && v <= 0.2)).toBe(true);

    expect(engine.enqueue(next({ actor_id: "agent_claude", summary: "First update" }), hints)).toBe("queued");
    expect(engine.enqueue(next({ actor_id: "agent_codex", summary: "Second update" }), hints)).toBe("queued");
    expect(engine.getSnapshot().queuePreview).toHaveLength(1);
    expect(engine.getSnapshot().queuePreview[0]).toMatchObject({ speaker: "Codex", text: "Codex in Agent Room: Second update." });

    const synthLevels = engine.getAudioLevels(8);
    expect(synthLevels.some((v) => v > 0.15)).toBe(true);
    speech.finish();
    expect(engine.getSnapshot().queuePreview).toHaveLength(0);
    speech.finish();
    engine.setEnabled(false);
    expect(engine.getAudioLevels(4)).toEqual([0.06, 0.06, 0.06, 0.06]);

    // Neural Web Audio AnalyserNode FFT sampling.
    let finishBuffer: (() => void) | null = null;
    class AnalyserAudioContext {
      state: AudioContextState = "running";
      destination = {} as AudioDestinationNode;
      createBuffer = vi.fn(() => ({}) as AudioBuffer);
      decodeAudioData = vi.fn(() => Promise.resolve({ duration: 1 } as AudioBuffer));
      createAnalyser = vi.fn(() => ({
        fftSize: 64,
        smoothingTimeConstant: 0.72,
        frequencyBinCount: 32,
        connect: vi.fn(),
        getByteFrequencyData: vi.fn((out: Uint8Array) => {
          out.fill(200);
        }),
      }) as unknown as AnalyserNode);
      createBufferSource = vi.fn(() => {
        const src = {
          buffer: null as AudioBuffer | null,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          start: vi.fn(() => {
            if (src.buffer && "duration" in src.buffer) {
              finishBuffer = () => src.onended?.();
            }
          }),
          stop: vi.fn(),
        };
        return src as unknown as AudioBufferSourceNode;
      });
    }
    const previousAudioContext = window.AudioContext;
    Object.defineProperty(window, "AudioContext", { value: AnalyserAudioContext, configurable: true, writable: true });
    try {
      const speakRemote = vi.fn(() => Promise.resolve(new Uint8Array([1, 2, 3, 4]).buffer));
      const neural = new VoiceEngine({ synth: null, speakRemote, storage: null, now: () => NOW });
      neural.setServerConfig({ enabled: true, voices: ["Harper"], format: "mp3" });
      neural.setEnabled(true);
      await vi.waitFor(() => expect(finishBuffer).not.toBeNull());
      const fftLevels = neural.getAudioLevels(8);
      expect(fftLevels).toHaveLength(8);
      expect(fftLevels.every((v) => v >= 0.5 && v <= 1)).toBe(true);
      const done = finishBuffer as (() => void) | null;
      done?.();
      await vi.waitFor(() => expect(neural.getSnapshot().speaking).toBeNull());
    } finally {
      Object.defineProperty(window, "AudioContext", { value: previousAudioContext, configurable: true, writable: true });
    }
  });

  it("follows the OS voice list and releases it on detach", () => {
    const { engine, speech } = setup({ voices: [] });
    const updates: number[] = [];
    const unsubscribe = engine.subscribe(() => updates.push(engine.getSnapshot().voices.length));
    engine.attach();
    engine.attach();
    expect(speech.synth.addEventListener).toHaveBeenCalledTimes(1);
    speech.setVoices([fakeVoice("Ava"), fakeVoice("Daniel", "en-GB")]);
    expect(engine.getSnapshot().voices).toEqual([
      { voiceURI: "urn:voice:Ava", name: "Ava", lang: "en-US", localService: true },
      { voiceURI: "urn:voice:Daniel", name: "Daniel", lang: "en-GB", localService: true },
    ]);
    unsubscribe();
    engine.setEnabled(true);
    engine.detach();
    engine.detach();
    expect(speech.synth.removeEventListener).toHaveBeenCalledTimes(1);
    expect(speech.listeners.size).toBe(0);
    expect(engine.getSnapshot().speaking).toBeNull();
    expect(updates).toEqual([0, 2]);
  });
});
