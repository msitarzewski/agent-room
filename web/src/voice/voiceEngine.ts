import type { PortfolioActivityItem, StreamMessage } from "../api/types";

/**
 * Ambient voice runtime (boot.md "Voice Runtime"): it consumes activity, never
 * owns state, and renders awareness through the browser's own Web Speech
 * voices. No audio or text is sent to a third-party speech service.
 */

export type VoiceMode = "decisions" | "all";
export type VoiceScope = "project" | "all";
/** Escalations bypass the per-agent cooldown; progress chatter does not. */
export type VoicePriority = "escalation" | "progress";
export type EnqueueResult =
  | "queued" | "unsupported" | "disabled" | "duplicate" | "backlog" | "self" | "scope" | "filtered" | "stale" | "cooldown" | "overflow";

export const VOICE_STORAGE_KEY = "agent-room:voice";
export const VOICE_COOLDOWN_MS = 8_000;
export const VOICE_QUEUE_LIMIT = 6;
/** Older activity is backlog, not news; it is never spoken ambiently. */
export const VOICE_MAX_AGE_MS = 5 * 60_000;
export const VOICE_PITCH_RANGE = [0.88, 1.16] as const;
export const VOICE_RATE_RANGE = [0.96, 1.08] as const;
const PITCH_STEP = 0.04;
const RATE_STEP = 0.02;
const PITCH_LEVELS = Math.round((VOICE_PITCH_RANGE[1] - VOICE_PITCH_RANGE[0]) / PITCH_STEP) + 1;
const RATE_LEVELS = Math.round((VOICE_RATE_RANGE[1] - VOICE_RATE_RANGE[0]) / RATE_STEP) + 1;
/** Covers a full stream replay (1,000 events) plus a poll page without evicting what was primed. */
const SEEN_LIMIT = 2_000;
const SPOKEN_TEXT_LIMIT = 220;
/** Browsers occasionally drop an utterance's end event; recover instead of falling silent. */
const WATCHDOG_BASE_MS = 4_000;
const WATCHDOG_PER_CHAR_MS = 110;

const KNOWN_SPEAKERS: Record<string, string> = {
  agent_antigravity: "Antigravity",
  agent_claude: "Claude",
  agent_codex: "Codex",
  agent_hermes: "Hermes",
  agent_opencode: "OpenCode",
  agent_pip: "Pip",
};

/** The core fleet gets reserved, well-separated voice slots so it stays distinct on a two-voice OS. */
const FLEET_SLOTS: Record<string, { voice: number; pitch: number; rate: number; hue: number }> = {
  agent_claude: { voice: 0, pitch: 1, rate: 2, hue: 28 },
  agent_codex: { voice: 1, pitch: 5, rate: 4, hue: 168 },
  agent_antigravity: { voice: 2, pitch: 3, rate: 0, hue: 262 },
  agent_pip: { voice: 3, pitch: 7, rate: 6, hue: 326 },
};

/** Raw source heartbeats and stream lifecycle frames are never spoken. */
const NEVER_SPOKEN = new Set([
  "heartbeat", "project.observed", "agent.observed", "session.observed",
  "stream_connected", "resync_required", "authorization_denied",
]);
const ESCALATION_PREFIXES = ["approval.", "attention.", "coordination_request.", "claim."];
const PROGRESS_TYPES = new Set(["task.created", "task.claimed", "task.transitioned", "evidence.created"]);
const TASK_STATUSES = new Set([
  "inbox", "ready", "working", "review", "completed", "archived", "blocked", "cancelled", "failed", "reopened",
]);
/** macOS ships novelty voices that make narration unintelligible. */
const NOVELTY_VOICE = /^(albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|good news|hysterical|jester|organ|pipe organ|superstar|trinoids|whisper|wobble|zarvox)\b/i;

type ActivityLike = Pick<PortfolioActivityItem, "type" | "status">;
export type VoiceLike = Pick<SpeechSynthesisVoice, "voiceURI" | "name" | "lang" | "localService">;

export function hashActor(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function speakerName(actorId: string): string {
  const id = actorId.trim();
  const known = KNOWN_SPEAKERS[id.toLowerCase()];
  if (known) return known;
  const cleaned = id.replace(/^(agent|human|user|service)[_:.-]+/i, "").replace(/[_.:-]+/g, " ").trim();
  if (!/[a-z]/i.test(cleaned) || /^[0-9a-f]{16,}$/i.test(cleaned.replace(/\s+/g, ""))) return "A teammate";
  return cleaned.split(/\s+/).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

export function agentHue(actorId: string): number {
  return FLEET_SLOTS[actorId.toLowerCase()]?.hue ?? hashActor(actorId) % 360;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Prefer local English voices (offline, stable); fall back to any English voice, then any voice. */
export function candidateVoices<T extends VoiceLike>(voices: readonly T[]): T[] {
  const usable = voices.filter((voice) => !NOVELTY_VOICE.test(voice.name));
  const english = usable.filter((voice) => /^en(?:[-_]|$)/i.test(voice.lang));
  const pool = english.length > 0 ? english : usable;
  const local = pool.filter((voice) => voice.localService);
  const chosen = local.length >= 2 ? local : pool;
  return [...chosen].sort((a, b) => a.voiceURI.localeCompare(b.voiceURI));
}

export interface VoiceProfile<T extends VoiceLike = SpeechSynthesisVoice> {
  voice: T | null;
  pitch: number;
  rate: number;
}

export function selectVoiceProfile<T extends VoiceLike>(
  actorId: string,
  voices: readonly T[],
  overrideURI?: string,
): VoiceProfile<T> {
  const hash = hashActor(actorId);
  const slot = FLEET_SLOTS[actorId.toLowerCase()];
  const seed = slot ?? { voice: hash, pitch: (hash >>> 8) % PITCH_LEVELS, rate: (hash >>> 16) % RATE_LEVELS };
  const candidates = candidateVoices(voices);
  const override = overrideURI ? voices.find((voice) => voice.voiceURI === overrideURI) : undefined;
  return {
    voice: override ?? candidates[seed.voice % Math.max(candidates.length, 1)] ?? null,
    pitch: round2(VOICE_PITCH_RANGE[0] + seed.pitch * PITCH_STEP),
    rate: round2(VOICE_RATE_RANGE[0] + seed.rate * RATE_STEP),
  };
}

export function transitionStatus(item: ActivityLike): string | null {
  if (item.type === "task.transitioned") return item.status || null;
  if (!item.type.startsWith("task.")) return null;
  const status = item.type.slice("task.".length);
  return TASK_STATUSES.has(status) ? status : null;
}

export function classifyActivity(item: ActivityLike, mode: VoiceMode): VoicePriority | null {
  const { type } = item;
  if (!type || NEVER_SPOKEN.has(type) || type.endsWith(".observed")) return null;
  if (type === "chat_message.created" || type === "task.review_requested") return "escalation";
  if (ESCALATION_PREFIXES.some((prefix) => type.startsWith(prefix))) return "escalation";
  const status = transitionStatus(item);
  if (status === "review" || status === "blocked") return "escalation";
  if (mode !== "all") return null;
  return PROGRESS_TYPES.has(type) || status !== null ? "progress" : null;
}

export function activityKindLabel(item: Pick<PortfolioActivityItem, "type" | "kind" | "status">): string {
  if (item.type === "evidence.created") return item.kind ? `evidence · ${item.kind}` : "evidence";
  if (item.type === "chat_message.created") return "chat";
  if (item.type === "task.created") return "task created";
  if (item.type === "task.claimed") return "task claimed";
  if (item.type === "task.observed") return "source task";
  if (item.type === "task.review_requested") return "review requested";
  const status = transitionStatus(item);
  if (status) return `task → ${status}`;
  if (item.type === "task.transitioned") return "task transition";
  if (item.type.startsWith("coordination_request.")) return item.kind ? `request · ${item.kind}` : "request";
  if (item.type.startsWith("approval.")) return "approval";
  if (item.type.startsWith("claim.")) return "review";
  return item.type.replace(/[._]/g, " ");
}

function words(value: string): string {
  return value.replace(/[_-]+/g, " ").trim();
}

function clip(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function withSubject(verb: string, subject: string): string {
  return subject ? `${verb}: ${subject}` : verb;
}

export interface Narration {
  speaker: string;
  predicate: string;
  sentence: string;
}

/** One plain-language line describing what an actor did, shared by narrated cards and speech. */
export function narrateActivity(item: PortfolioActivityItem, speaker = speakerName(item.actor_id)): Narration {
  const title = clip(item.title);
  const summary = clip(item.summary);
  const subject = title || summary;
  const dot = item.type.indexOf(".");
  const resource = dot < 0 ? item.type : item.type.slice(0, dot);
  const action = dot < 0 ? "" : item.type.slice(dot + 1);
  const status = transitionStatus(item);
  let predicate: string;
  if (item.type === "chat_message.created") {
    predicate = withSubject("said", summary);
  } else if (status) {
    predicate = `moved ${title || "a task"} to ${words(status)}`;
  } else if (item.type === "task.transitioned") {
    predicate = `updated ${title || "a task"}`;
  } else if (item.type === "task.review_requested") {
    predicate = `requested review of ${title || "a task"}`;
  } else if (item.type === "task.created") {
    predicate = title ? `created task ${title}` : "created a task";
  } else if (item.type === "task.claimed") {
    predicate = `claimed ${title || "a task"}`;
  } else if (item.type === "evidence.created") {
    predicate = withSubject(`posted ${item.kind ? `${words(item.kind)} ` : ""}evidence`, summary || title);
  } else if (resource === "approval") {
    const verbs: Record<string, string> = {
      created: "requested approval", requested: "requested approval", pending: "requested approval",
      approved: "granted approval", rejected: "rejected approval", consumed: "used an approval",
    };
    predicate = withSubject(verbs[action] ?? `${words(action)} an approval`, summary || title);
  } else if (resource === "attention") {
    const verbs: Record<string, string> = { created: "raised attention", acknowledged: "acknowledged", resolved: "resolved" };
    predicate = withSubject(verbs[action] ?? `${words(action)} attention`, title || summary);
  } else if (resource === "coordination_request") {
    const asks: Record<string, string> = { handoff: "requested a handoff" };
    const kind = item.kind ? words(item.kind) : "help";
    const verbs: Record<string, string> = {
      created: asks[kind] ?? `asked for ${kind}`, responded: "responded to a request",
      resolved: "resolved a request", cancelled: "cancelled a request",
    };
    predicate = withSubject(verbs[action] ?? `${words(action)} a request`, title || summary);
  } else if (resource === "claim") {
    const verbs: Record<string, string> = {
      created: "claimed completion", accepted: "accepted a completion claim", rejected: "rejected a completion claim",
    };
    predicate = withSubject(verbs[action] ?? `${words(action)} a claim`, title || summary);
  } else {
    predicate = withSubject(`reported ${activityKindLabel(item)}`, subject);
  }
  return { speaker, predicate, sentence: `${speaker} ${predicate}` };
}

function speakable(value: string): string {
  const clean = value
    .replace(/https?:\/\/\S+/gi, "link")
    .replace(/[`*_#>|~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length <= SPOKEN_TEXT_LIMIT ? clean : `${clean.slice(0, SPOKEN_TEXT_LIMIT - 1).trimEnd()}…`;
}

function sentence(value: string): string {
  return /[.!?…:]$/.test(value) ? value : `${value}.`;
}

/** "Codex in Agent Room: …" for chat, "Claude moved Wave 3 API gate to review." for work. */
export function composeSpokenText(item: PortfolioActivityItem, options: { includeProject?: boolean } = {}): string {
  const narration = narrateActivity(item);
  const project = clip(item.project_name) || item.project_id;
  if (item.type === "chat_message.created") {
    return sentence(speakable(`${narration.speaker} in ${project}: ${clip(item.summary) || "sent an empty message"}`));
  }
  const line = speakable(narration.sentence);
  return sentence(options.includeProject ? `In ${project}, ${line}` : line);
}

function readString(record: Record<string, unknown> | undefined, key: string): string {
  const value = record?.[key];
  return typeof value === "string" ? value : "";
}

function firstNonEmpty(...values: string[]): string {
  return values.find((value) => value.trim() !== "") ?? "";
}

function truncate(value: string, limit: number): string {
  const clean = value.trim().split(/\s+/).join(" ");
  const runes = [...clean];
  return runes.length <= limit ? clean : `${runes.slice(0, limit - 1).join("").trim()}…`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Mirrors the server's portfolio activity summarizer so live frames and polled items read the same. */
export function activityFromStream(message: StreamMessage, projectName: string): PortfolioActivityItem | null {
  const event = asRecord(message.data);
  const type = readString(event, "type");
  const id = readString(event, "id");
  if (!event || !type || !id) return null;
  const projectId = readString(event, "project_id") || message.project_id || "";
  const payload = asRecord(event.payload);
  const resource = asRecord(payload?.resource);
  const field = (key: string) => readString(payload, key);
  const resourceField = (key: string) => readString(resource, key);
  const summary = firstNonEmpty(
    resourceField("summary"), resourceField("body"), resourceField("reason"), resourceField("detail"), resourceField("description"),
    field("summary"), field("body"), field("reason"), field("detail"), field("description"),
  );
  const subjectType = readString(event, "subject_type");
  const subjectId = readString(event, "subject_id");
  const taskId = firstNonEmpty(resourceField("task_id"), field("task_id"), subjectType === "task" ? subjectId : "");
  const item: PortfolioActivityItem = {
    id,
    cursor: typeof event.cursor === "number" ? event.cursor : message.cursor,
    project_id: projectId,
    project_name: projectName || projectId,
    type,
    subject_type: subjectType,
    subject_id: subjectId,
    actor_id: readString(event, "actor_id"),
    occurred_at: readString(event, "occurred_at") || message.occurred_at,
  };
  const title = truncate(firstNonEmpty(resourceField("title"), field("title")), 160);
  const kind = firstNonEmpty(resourceField("kind"), field("kind"));
  const status = firstNonEmpty(resourceField("status"), field("status"));
  if (title) item.title = title;
  if (summary) item.summary = truncate(summary, 280);
  if (kind) item.kind = kind;
  if (status) item.status = status;
  if (taskId) item.task_id = taskId;
  return item;
}

export function activityKey(item: Pick<PortfolioActivityItem, "id" | "project_id" | "cursor">): string {
  return item.id || `${item.project_id}:${item.cursor}`;
}

export interface VoiceUtterance {
  key: string;
  projectId: string | null;
  actorId: string;
  speaker: string;
  text: string;
  priority: VoicePriority;
}

export interface VoiceSnapshot {
  supported: boolean;
  enabled: boolean;
  mode: VoiceMode;
  scope: VoiceScope;
  speaking: VoiceUtterance | null;
  queued: number;
  voices: VoiceLike[];
  overrides: Record<string, string>;
}

export interface VoiceContextHints {
  activeProjectId?: string | null;
  selfActorId?: string | null;
}

export interface VoiceEngineOptions {
  /** Omit to use the browser's speech synthesis; pass null to model a browser without it. */
  synth?: SpeechSynthesis | null;
  createUtterance?: (text: string) => SpeechSynthesisUtterance;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  now?: () => number;
}

interface StoredPreferences {
  mode: VoiceMode;
  scope: VoiceScope;
  overrides: Record<string, string>;
}

function readPreferences(storage: Pick<Storage, "getItem"> | null): StoredPreferences {
  const defaults: StoredPreferences = { mode: "decisions", scope: "project", overrides: {} };
  const raw = storage?.getItem(VOICE_STORAGE_KEY);
  if (!raw) return defaults;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaults;
  }
  const record = asRecord(parsed);
  const overrides = asRecord(record?.overrides) ?? {};
  return {
    mode: record?.mode === "all" ? "all" : "decisions",
    scope: record?.scope === "all" ? "all" : "project",
    overrides: Object.fromEntries(Object.entries(overrides).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
  };
}

function browserSynth(): SpeechSynthesis | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window) || !window.speechSynthesis) return null;
  return typeof globalThis.SpeechSynthesisUtterance === "function" ? window.speechSynthesis : null;
}

function browserStorage(): Storage | null {
  return typeof window === "undefined" ? null : window.localStorage;
}

export class VoiceEngine {
  private readonly synth: SpeechSynthesis | null;
  private readonly createUtterance: (text: string) => SpeechSynthesisUtterance;
  private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;
  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();
  private readonly seen = new Set<string>();
  private readonly seenOrder: string[] = [];
  private readonly lastAccepted = new Map<string, number>();
  private queue: VoiceUtterance[] = [];
  private current: { entry: VoiceUtterance; utterance: SpeechSynthesisUtterance } | null = null;
  private voices: SpeechSynthesisVoice[] = [];
  private enabled = false;
  /** Until the first feed snapshot arrives, everything seen is backlog. */
  private primed = false;
  /** Event cursors are one global sequence; anything at or below this existed before listening began. */
  private primedThrough = 0;
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private mode: VoiceMode;
  private scope: VoiceScope;
  private overrides: Record<string, string>;
  private attached = false;
  private snapshot: VoiceSnapshot;

  constructor(options: VoiceEngineOptions = {}) {
    this.synth = options.synth === undefined ? browserSynth() : options.synth;
    this.createUtterance = options.createUtterance ?? ((text) => new SpeechSynthesisUtterance(text));
    this.storage = options.storage === undefined ? browserStorage() : options.storage;
    this.now = options.now ?? (() => Date.now());
    const preferences = readPreferences(this.storage);
    this.mode = preferences.mode;
    this.scope = preferences.scope;
    this.overrides = preferences.overrides;
    this.snapshot = this.buildSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): VoiceSnapshot => this.snapshot;

  /** Start following the OS voice list; voices load asynchronously in Chromium. */
  attach = (): void => {
    if (!this.synth || this.attached) return;
    this.attached = true;
    this.synth.addEventListener("voiceschanged", this.refreshVoices);
    this.refreshVoices();
  };

  /** Silence and release browser resources when the signed-in shell unmounts. */
  detach = (): void => {
    if (!this.synth || !this.attached) return;
    this.attached = false;
    this.synth.removeEventListener("voiceschanged", this.refreshVoices);
    this.stop();
  };

  setEnabled = (enabled: boolean): void => {
    if (!this.synth || enabled === this.enabled) return;
    this.enabled = enabled;
    if (enabled) {
      this.primed = false;
      // Speaking inside the click gesture unlocks synthesis in Safari and visionOS.
      this.interrupt({ key: `system:${this.now()}`, projectId: null, actorId: "system", speaker: "Agent Room", text: "Ambient voice on.", priority: "escalation" });
      return;
    }
    this.stop();
  };

  setMode = (mode: VoiceMode): void => {
    if (mode === this.mode) return;
    this.mode = mode;
    if (mode === "decisions") this.queue = this.queue.filter((entry) => entry.priority === "escalation");
    this.persist();
  };

  setScope = (scope: VoiceScope, activeProjectId?: string | null): void => {
    if (scope === this.scope) return;
    this.scope = scope;
    if (scope === "project") this.queue = this.queue.filter((entry) => entry.projectId === activeProjectId);
    this.persist();
  };

  setVoiceOverride = (actorId: string, voiceURI: string | null): void => {
    const next = { ...this.overrides };
    if (voiceURI) next[actorId] = voiceURI;
    else delete next[actorId];
    this.overrides = next;
    this.persist();
  };

  /** A new feed scope (project or all projects) is starting; hold live frames until it is primed. */
  beginPriming = (): void => {
    this.primed = false;
  };

  /** Mark existing activity as already heard, so enabling voice never replays a backlog. */
  prime = (items: readonly PortfolioActivityItem[]): void => {
    items.forEach((item) => {
      this.remember(activityKey(item));
      this.primedThrough = Math.max(this.primedThrough, item.cursor);
    });
    this.primed = true;
  };

  enqueue = (item: PortfolioActivityItem, hints: VoiceContextHints = {}): EnqueueResult => {
    if (!this.synth) return "unsupported";
    if (!this.enabled) return "disabled";
    const key = activityKey(item);
    if (this.seen.has(key)) return "duplicate";
    this.remember(key);
    if (!this.primed) {
      this.primedThrough = Math.max(this.primedThrough, item.cursor);
      return "backlog";
    }
    if (item.cursor > 0 && item.cursor <= this.primedThrough) return "backlog";
    if (hints.selfActorId && item.actor_id === hints.selfActorId) return "self";
    if (this.scope === "project" && item.project_id !== hints.activeProjectId) return "scope";
    const priority = classifyActivity(item, this.mode);
    if (!priority) return "filtered";
    const now = this.now();
    const occurred = Date.parse(item.occurred_at);
    if (Number.isFinite(occurred) && now - occurred > VOICE_MAX_AGE_MS) return "stale";
    const last = this.lastAccepted.get(item.actor_id);
    if (priority === "progress" && last !== undefined && now - last < VOICE_COOLDOWN_MS) return "cooldown";
    const entry = this.entryFor(item, priority, hints);
    this.queue.push(entry);
    while (this.queue.length > VOICE_QUEUE_LIMIT) {
      const progress = this.queue.findIndex((queued) => queued.priority === "progress");
      this.queue.splice(progress >= 0 ? progress : 0, 1);
    }
    if (!this.queue.includes(entry)) return "overflow";
    this.lastAccepted.set(item.actor_id, now);
    if (!this.current) this.playNext();
    else this.emit();
    return "queued";
  };

  /** Manual replay: works on click even while ambient listening is off. */
  speakNow = (item: PortfolioActivityItem, hints: VoiceContextHints = {}): boolean => {
    if (!this.synth) return false;
    this.remember(activityKey(item));
    this.interrupt(this.entryFor(item, "escalation", hints));
    return true;
  };

  testVoice = (actorId: string): boolean => {
    if (!this.synth) return false;
    const speaker = speakerName(actorId);
    this.interrupt({ key: `test:${actorId}:${this.now()}`, projectId: null, actorId, speaker, text: `This is ${speaker}, speaking in Agent Room.`, priority: "escalation" });
    return true;
  };

  skip = (): void => {
    if (!this.current) return;
    this.release();
    this.playNext();
  };

  stop = (): void => {
    this.queue = [];
    if (this.current) this.release();
    this.emit();
  };

  private refreshVoices = (): void => {
    if (!this.synth) return;
    this.voices = this.synth.getVoices();
    this.emit();
  };

  private entryFor(item: PortfolioActivityItem, priority: VoicePriority, hints: VoiceContextHints): VoiceUtterance {
    const includeProject = this.scope === "all" || item.project_id !== hints.activeProjectId;
    return {
      key: activityKey(item),
      projectId: item.project_id,
      actorId: item.actor_id,
      speaker: speakerName(item.actor_id),
      text: composeSpokenText(item, { includeProject }),
      priority,
    };
  }

  /** Abandon the current utterance; a late end event from it is ignored by identity. */
  private release(): void {
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
    this.current = null;
    this.synth?.cancel();
  }

  private interrupt(entry: VoiceUtterance): void {
    if (this.current) this.release();
    this.play(entry);
  }

  private playNext(): void {
    const next = this.queue.shift();
    if (next) this.play(next);
    else this.emit();
  }

  private play(entry: VoiceUtterance): void {
    if (!this.synth) return;
    const utterance = this.createUtterance(entry.text);
    if (entry.actorId === "system") {
      utterance.pitch = 1;
      utterance.rate = 1;
    } else {
      const profile = selectVoiceProfile(entry.actorId, this.voices, this.overrides[entry.actorId]);
      utterance.pitch = profile.pitch;
      utterance.rate = profile.rate;
      if (profile.voice) {
        utterance.voice = profile.voice;
        utterance.lang = profile.voice.lang;
      }
    }
    const finish = () => {
      if (this.current?.utterance !== utterance) return;
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
      this.current = null;
      this.playNext();
    };
    utterance.onend = finish;
    utterance.onerror = finish;
    // Holding the utterance also keeps Chromium from collecting it before onend fires.
    this.current = { entry, utterance };
    this.watchdog = setTimeout(() => {
      if (this.current?.utterance !== utterance) return;
      this.release();
      this.playNext();
    }, WATCHDOG_BASE_MS + entry.text.length * WATCHDOG_PER_CHAR_MS);
    this.synth.speak(utterance);
    this.emit();
  }

  private remember(key: string): void {
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.seenOrder.push(key);
    while (this.seenOrder.length > SEEN_LIMIT) {
      const oldest = this.seenOrder.shift();
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }

  private persist(): void {
    this.storage?.setItem(VOICE_STORAGE_KEY, JSON.stringify({ mode: this.mode, scope: this.scope, overrides: this.overrides }));
    this.emit();
  }

  private buildSnapshot(): VoiceSnapshot {
    return {
      supported: this.synth !== null,
      enabled: this.enabled,
      mode: this.mode,
      scope: this.scope,
      speaking: this.current?.entry ?? null,
      queued: this.queue.length,
      voices: this.voices.map(({ voiceURI, name, lang, localService }) => ({ voiceURI, name, lang, localService })),
      overrides: this.overrides,
    };
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    this.listeners.forEach((listener) => listener());
  }
}
