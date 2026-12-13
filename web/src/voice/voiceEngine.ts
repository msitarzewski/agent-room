import type { PortfolioActivityItem, StreamMessage, VoiceConfig } from "../api/types";

/**
 * Ambient voice runtime (boot.md "Voice Runtime"): it consumes activity, never
 * owns state, and renders awareness through either an optional server-side
 * OpenAI-compatible neural TTS backend or the browser's own Web Speech voices.
 */

export type VoiceMode = "decisions" | "all";
export type VoiceScope = "project" | "all";
export type VoiceEnginePreference = "auto" | "browser";
export type ActiveVoiceEngine = "neural" | "browser" | "none";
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
  agent_copilot: "Copilot",
  agent_hermes: "Hermes",
  agent_opencode: "OpenCode",
  agent_pip: "Pip",
};

export const FLEET_ACTORS = [
  "agent_claude",
  "agent_codex",
  "agent_antigravity",
  "agent_copilot",
  "agent_opencode",
  "agent_pip",
] as const;

/** The core fleet gets reserved, well-separated voice slots so it stays distinct on a two-voice OS. */
const FLEET_SLOTS: Record<string, { voice: number; pitch: number; rate: number; hue: number }> = {
  agent_claude: { voice: 0, pitch: 1, rate: 2, hue: 28 },
  agent_codex: { voice: 1, pitch: 5, rate: 4, hue: 168 },
  agent_antigravity: { voice: 2, pitch: 3, rate: 0, hue: 262 },
  agent_copilot: { voice: 4, pitch: 2, rate: 3, hue: 204 },
  agent_opencode: { voice: 5, pitch: 4, rate: 1, hue: 120 },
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
/** macOS ships novelty and legacy Eloquence voices that sound robotic or unintelligible. */
const NOVELTY_VOICE = /^(albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|good news|hysterical|jester|organ|pipe organ|superstar|trinoids|whisper|wobble|zarvox)\b/i;
const ELOQUENCE_URI = /eloquence/i;
const ELOQUENCE_NAME = /^(eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley)\b/i;
const HIGH_QUALITY_VOICE = /\b(premium|enhanced|siri|neural|natural)\b/i;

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

function isEloquence(voice: VoiceLike): boolean {
  return ELOQUENCE_URI.test(voice.voiceURI) || ELOQUENCE_NAME.test(voice.name);
}

function voiceQualityRank(voice: VoiceLike): number {
  if (HIGH_QUALITY_VOICE.test(voice.name) || HIGH_QUALITY_VOICE.test(voice.voiceURI)) return 0;
  return voice.localService ? 1 : 2;
}

/** Prefer local non-Eloquence English voices (ranking Premium/Enhanced first); fall back gracefully. */
export function candidateVoices<T extends VoiceLike>(voices: readonly T[]): T[] {
  const usable = voices.filter((voice) => !NOVELTY_VOICE.test(voice.name));
  const english = usable.filter((voice) => /^en(?:[-_]|$)/i.test(voice.lang));
  const langPool = english.length > 0 ? english : usable;
  const nonEloquence = langPool.filter((voice) => !isEloquence(voice));
  const pool = nonEloquence.length > 0 ? nonEloquence : langPool;
  const local = pool.filter((voice) => voice.localService);
  const chosen = local.length >= 2 ? local : pool;
  return [...chosen].sort((a, b) => voiceQualityRank(a) - voiceQualityRank(b) || a.voiceURI.localeCompare(b.voiceURI));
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

const SPOKEN_UNIT_TOKEN = /^\d+(?:ms|sec|secs|min|mins|hr|hrs|kb|mb|gb|tb|kib|mib|gib|tib|hz|khz|mhz|ghz|kbps|mbps|px|rem|em|fps|dpi|p|k|m|b|x)$/i;

function isOpaqueIdToken(token: string, inParens: boolean): boolean {
  if (token.length < 5 || !/\d/.test(token)) return false;
  if (SPOKEN_UNIT_TOKEN.test(token)) return false;
  // Pure 5+ digit machine numbers (cursors, numeric commit prefixes, PIDs); keeps 4-digit years/ports.
  if (/^\d+$/.test(token)) return true;
  // 5+ char hex hashes/SHAs containing at least one digit and one hex letter (never matches English words).
  if (/^[0-9a-f]+$/i.test(token) && /[a-f]/i.test(token)) return true;
  // Inside parens or brackets, any 5+ char alphanumeric code with a digit (e.g. tab IDs like wqsp5, wna45) is an ID.
  if (inParens) return true;
  // Count letter<->digit transitions to catch opaque base36/base62 IDs (wp4a4, wd25r, DUwO0CIm) without eating python3/node22/gpt4o.
  let transitions = 0;
  let digits = 0;
  let prevDigit = /\d/.test(token[0] ?? "");
  if (prevDigit) digits += 1;
  for (let i = 1; i < token.length; i += 1) {
    const isDigit = /\d/.test(token[i] ?? "");
    if (isDigit) digits += 1;
    if (isDigit !== prevDigit) {
      transitions += 1;
      prevDigit = isDigit;
    }
  }
  return (token.length >= 7 && transitions >= 2) || transitions >= 3 || (transitions >= 2 && digits >= 2);
}

function stripTokenIds(segment: string, inParens: boolean): string {
  // Drop optional metadata glue ("cursor", "rev", "commit", "as", "at") directly before an opaque ID token.
  return segment.replace(
    /(?:(?:\b(?:as|at|in)\s+)?\b(?:cursor|rev|revision|sha|hash|commit|id|tab)\s+|\b(?:as|at)\s+)?\b([A-Za-z0-9]{5,})\b/gi,
    (match, token: string) => {
      if (!isOpaqueIdToken(token, inParens)) return match;
      return "";
    },
  );
}

function stripMachineIds(value: string): string {
  const withoutStructured = value
    // Full UUIDs and 3+ segment hex IDs.
    .replace(/\b(?:(?:as|at|in)\s+)?(?:(?:cursor|rev|revision|sha|hash|commit|id)\s+)?[0-9a-f]{4,}(?:-[0-9a-f]{4,}){2,}\b/gi, "")
    // Explicit hash digests and 0x hex literals.
    .replace(/\b(?:sha(?:1|256|384|512)|md5|blake2b?):[0-9a-f]{5,}\b/gi, "")
    .replace(/\b0x[0-9a-f]{4,}\b/gi, "")
    // Prefixed machine IDs such as sentry-39efe9ae..., task_a1b2c3d4, run-019283ab.
    .replace(/\b(?:(?:as|at|in|for)\s+)?(?:sentry|task|run|session|req|request|approval|claim|evidence|event|project|msg|chat|commit|rev|sha|cursor|tab|worker|job|id)[-_:#=]+(?=[a-z0-9]*\d)[a-z0-9]{5,}\b/gi, "")
    .replace(/\b[a-z]+[-_](?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{5,}\b/gi, "")
    // Strip opaque IDs inside (...) and [...] first, then collapse empty/dangling wrappers.
    .replace(/\(([^()]*)\)/g, (_, inner: string) => {
      const cleaned = stripTokenIds(inner, true)
        .replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/g, "")
        .replace(/\s*,\s*,+/g, ", ")
        .trim();
      return cleaned ? `(${cleaned})` : "";
    })
    .replace(/\[([^[\]]*)\]/g, (_, inner: string) => {
      const cleaned = stripTokenIds(inner, true)
        .replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/g, "")
        .replace(/\s*,\s*,+/g, ", ")
        .trim();
      return cleaned ? `[${cleaned}]` : "";
    });
  return stripTokenIds(withoutStructured, false);
}

function speakable(value: string): string {
  const clean = stripMachineIds(
    value
      // Unwrap markdown links [label](url) to just their spoken label before stripping bare URLs.
      .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gi, "$1")
      .replace(/https?:\/\/\S+/gi, "link")
      // Unwrap inline code ticks so hashed/ID code spans are caught by machine-ID stripping.
      .replace(/`/g, "")
      // Collapse deep slash/backslash/:: code paths to their readable tail segment.
      .replace(/(?:[A-Za-z0-9_.-]*(?:\\|::|\/)){2,}([A-Za-z0-9_.-]+)/g, "$1"),
  )
    // Split long CamelCase identifiers (3+ humps) into natural words.
    .replace(/\b[A-Z][a-z]+(?:[A-Z][a-z]+){2,}\b/g, (token) => token.replace(/([a-z])([A-Z])/g, "$1 $2"))
    // Hyphenate compound agent names that neural TTS models otherwise mispronounce.
    .replace(/\bcopilot\b/gi, "Co-pilot")
    .replace(/[*_#>|~]+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/([,;:])\s*\./g, ".")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= SPOKEN_TEXT_LIMIT) return clean;
  const sliced = clean.slice(0, SPOKEN_TEXT_LIMIT - 1);
  const lastSpace = sliced.lastIndexOf(" ");
  const bounded = lastSpace > SPOKEN_TEXT_LIMIT * 0.6 ? sliced.slice(0, lastSpace) : sliced;
  return `${bounded.trimEnd()}…`;
}

function sentence(value: string): string {
  return /[.!?…:]$/.test(value) ? value : `${value}.`;
}

/** "Codex in Agent Room: …" for chat, "Claude moved Wave 3 API gate to review." for work. */
export function composeSpokenText(item: PortfolioActivityItem, options: { includeProject?: boolean } = {}): string {
  const narration = narrateActivity(item);
  const project = speakable(clip(item.project_name) || item.project_id);
  if (item.type === "chat_message.created") {
    const raw = clip(item.summary);
    const body = raw ? (speakable(raw) || "sent an update") : "sent an empty message";
    const prefix = project ? `${narration.speaker} in ${project}` : narration.speaker;
    return sentence(speakable(`${prefix}: ${body}`));
  }
  const line = speakable(narration.sentence);
  return sentence(speakable(options.includeProject && project ? `In ${project}, ${line}` : line));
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
  enginePreference: VoiceEnginePreference;
  activeEngine: ActiveVoiceEngine;
  serverConfig: VoiceConfig;
  speaking: VoiceUtterance | null;
  queued: number;
  queuePreview: readonly VoiceUtterance[];
  voices: VoiceLike[];
  overrides: Record<string, string>;
  serverOverrides: Record<string, string>;
  audioLocked: boolean;
  lastError: string | null;
}

export interface VoiceContextHints {
  activeProjectId?: string | null;
  selfActorId?: string | null;
}

export type RemoteSpeakFn = (
  input: { text: string; actorId: string; voice?: string; speed?: number },
  signal: AbortSignal,
) => Promise<ArrayBuffer>;

export type AudioBufferPlayerFn = (buffer: ArrayBuffer, signal: AbortSignal) => Promise<void>;

export interface VoiceEngineOptions {
  /** Omit to use the browser's speech synthesis; pass null to model a browser without it. */
  synth?: SpeechSynthesis | null;
  createUtterance?: (text: string) => SpeechSynthesisUtterance;
  speakRemote?: RemoteSpeakFn | null;
  playAudioBuffer?: AudioBufferPlayerFn | null;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  now?: () => number;
}

interface StoredPreferences {
  enabled: boolean;
  mode: VoiceMode;
  scope: VoiceScope;
  enginePreference: VoiceEnginePreference;
  overrides: Record<string, string>;
  serverOverrides: Record<string, string>;
}

const DISABLED_SERVER_CONFIG: VoiceConfig = { enabled: false, voices: [], format: "" };

function readStringMap(raw: unknown): Record<string, string> {
  const record = asRecord(raw) ?? {};
  return Object.fromEntries(Object.entries(record).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function readPreferences(storage: Pick<Storage, "getItem"> | null): StoredPreferences {
  const defaults: StoredPreferences = {
    enabled: false,
    mode: "decisions",
    scope: "all",
    enginePreference: "auto",
    overrides: {},
    serverOverrides: {},
  };
  const raw = storage?.getItem(VOICE_STORAGE_KEY);
  if (!raw) return defaults;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaults;
  }
  const record = asRecord(parsed);
  return {
    enabled: record?.enabled === true,
    mode: record?.mode === "all" ? "all" : "decisions",
    scope: record?.scope === "project" ? "project" : "all",
    enginePreference: record?.enginePreference === "browser" ? "browser" : "auto",
    overrides: readStringMap(record?.overrides),
    serverOverrides: readStringMap(record?.serverOverrides),
  };
}

function browserSynth(): SpeechSynthesis | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window) || !window.speechSynthesis) return null;
  return typeof globalThis.SpeechSynthesisUtterance === "function" ? window.speechSynthesis : null;
}

function browserAudioContextCtor(): (new () => AudioContext) | null {
  if (typeof window === "undefined") return null;
  const ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: new () => AudioContext }).webkitAudioContext;
  return typeof ctor === "function" ? ctor : null;
}

function browserStorage(): Storage | null {
  return typeof window === "undefined" ? null : window.localStorage;
}

interface ActivePlayback {
  entry: VoiceUtterance;
  utterance?: SpeechSynthesisUtterance;
  abort?: AbortController;
}

export class VoiceEngine {
  private readonly synth: SpeechSynthesis | null;
  private readonly createUtterance: (text: string) => SpeechSynthesisUtterance;
  private readonly speakRemote: RemoteSpeakFn | null;
  private readonly customAudioPlayer: AudioBufferPlayerFn | null;
  private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;
  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();
  private readonly seen = new Set<string>();
  private readonly seenOrder: string[] = [];
  private readonly lastAccepted = new Map<string, number>();
  private queue: VoiceUtterance[] = [];
  private current: ActivePlayback | null = null;
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private freqBins: Uint8Array<ArrayBuffer> | null = null;
  private audioPlaying = false;
  private voices: SpeechSynthesisVoice[] = [];
  private serverConfig: VoiceConfig = DISABLED_SERVER_CONFIG;
  private desiredEnabled: boolean;
  private enabled: boolean;
  /** Until the first feed snapshot arrives, everything seen is backlog. */
  private primed = false;
  /** Event cursors are one global sequence; anything at or below this existed before listening began. */
  private primedThrough = 0;
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private mode: VoiceMode;
  private scope: VoiceScope;
  private enginePreference: VoiceEnginePreference;
  private overrides: Record<string, string>;
  private serverOverrides: Record<string, string>;
  private audioLocked = false;
  private lastError: string | null = null;
  private attached = false;
  private gestureArmed = false;
  private snapshot: VoiceSnapshot;

  constructor(options: VoiceEngineOptions = {}) {
    this.synth = options.synth === undefined ? browserSynth() : options.synth;
    this.createUtterance = options.createUtterance ?? ((text) => new SpeechSynthesisUtterance(text));
    this.speakRemote = options.speakRemote ?? null;
    this.customAudioPlayer = options.playAudioBuffer ?? null;
    this.storage = options.storage === undefined ? browserStorage() : options.storage;
    this.now = options.now ?? (() => Date.now());
    const preferences = readPreferences(this.storage);
    this.desiredEnabled = preferences.enabled;
    this.mode = preferences.mode;
    this.scope = preferences.scope;
    this.enginePreference = preferences.enginePreference;
    this.overrides = preferences.overrides;
    this.serverOverrides = preferences.serverOverrides;
    this.enabled = this.isSupported() && this.desiredEnabled;
    this.snapshot = this.buildSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): VoiceSnapshot => this.snapshot;

  /** Start following the OS voice list and unlock audio on the first gesture if restored enabled. */
  attach = (): void => {
    if (this.attached) return;
    this.attached = true;
    if (this.synth) {
      this.synth.addEventListener("voiceschanged", this.refreshVoices);
      this.refreshVoices();
    }
    if (this.desiredEnabled) {
      this.armGestureUnlock();
    }
  };

  /** Silence and release browser resources when the signed-in shell unmounts. */
  detach = (): void => {
    if (!this.attached) return;
    this.attached = false;
    this.disarmGestureUnlock();
    if (this.synth) {
      this.synth.removeEventListener("voiceschanged", this.refreshVoices);
    }
    this.stop();
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
  };

  setServerConfig = (config: VoiceConfig): void => {
    const next: VoiceConfig = config.enabled
      ? { enabled: true, voices: [...config.voices], format: config.format }
      : DISABLED_SERVER_CONFIG;
    const same = next.enabled === this.serverConfig.enabled &&
      next.format === this.serverConfig.format &&
      next.voices.length === this.serverConfig.voices.length &&
      next.voices.every((voice, index) => voice === this.serverConfig.voices[index]);
    if (same) return;
    this.serverConfig = next;
    const restoredEnabled = this.isSupported() && this.desiredEnabled;
    if (restoredEnabled && !this.enabled) {
      this.enabled = true;
      this.primed = false;
      if (this.attached) this.armGestureUnlock();
    } else if (!this.isSupported() && this.enabled) {
      this.enabled = false;
      this.stop();
      return;
    }
    this.emit();
  };

  setEnginePreference = (preference: VoiceEnginePreference): void => {
    if (preference === this.enginePreference) return;
    this.enginePreference = preference;
    this.lastError = null;
    this.persist();
  };

  setEnabled = (enabled: boolean): void => {
    if (!this.isSupported() || enabled === this.enabled) return;
    this.desiredEnabled = enabled;
    this.enabled = enabled;
    this.lastError = null;
    if (enabled) {
      this.primed = false;
      this.disarmGestureUnlock();
      this.unlockAudio();
      this.writeStorage();
      // Speaking inside the click gesture unlocks synthesis in Safari and visionOS.
      this.interrupt({ key: `system:${this.now()}`, projectId: null, actorId: "system", speaker: "Agent Room", text: "Ambient voice on.", priority: "escalation" });
      return;
    }
    this.disarmGestureUnlock();
    this.writeStorage();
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

  setServerVoiceOverride = (actorId: string, voice: string | null): void => {
    const next = { ...this.serverOverrides };
    if (voice) next[actorId] = voice;
    else delete next[actorId];
    this.serverOverrides = next;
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
    if (!this.isSupported()) return "unsupported";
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
    if (!this.isSupported()) return false;
    this.unlockAudio();
    this.lastError = null;
    this.remember(activityKey(item));
    this.interrupt(this.entryFor(item, "escalation", hints));
    return true;
  };

  testVoice = (actorId: string): boolean => {
    if (!this.isSupported()) return false;
    this.unlockAudio();
    this.lastError = null;
    const speaker = speakerName(actorId);
    this.interrupt({
      key: `test:${actorId}:${this.now()}`,
      projectId: null,
      actorId,
      speaker,
      text: speakable(`This is ${speaker}, speaking in Agent Room.`),
      priority: "escalation",
    });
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

  /**
   * Sample normalized [0..1] amplitude bars for the active voice visualizer.
   * Uses live Web Audio FFT levels when Phonon neural audio is playing, with
   * a smooth organic fallback wave during browser speech or synthesis fetch.
   */
  getAudioLevels = (bars: number): number[] => {
    const count = Math.max(1, Math.min(64, Math.floor(bars)));
    const levels = new Array<number>(count);
    if (this.audioPlaying && this.analyser && this.freqBins) {
      this.analyser.getByteFrequencyData(this.freqBins);
      // Human speech energy concentrates in the lower/mid FFT bins.
      const usable = Math.max(1, Math.min(this.freqBins.length, 24));
      for (let i = 0; i < count; i += 1) {
        // Mirror around center for a balanced, organic voice-stage silhouette.
        const dist = Math.abs((i + 0.5) / count - 0.5) * 2;
        const binIndex = Math.min(usable - 1, Math.floor(dist * (usable - 1)));
        const raw = (this.freqBins[binIndex] ?? 0) / 255;
        const shape = 1 - dist * 0.35;
        levels[i] = Math.min(1, Math.max(0.08, raw * shape * 1.15 + 0.06));
      }
      return levels;
    }
    const t = this.now() / 1000;
    if (this.current) {
      for (let i = 0; i < count; i += 1) {
        const pos = (i + 0.5) / count;
        const envelope = Math.sin(pos * Math.PI);
        const wave = 0.5 + 0.32 * Math.sin(t * 7.5 + i * 0.65) + 0.18 * Math.cos(t * 11.3 - i * 1.1);
        levels[i] = Math.min(1, Math.max(0.1, envelope * wave));
      }
      return levels;
    }
    if (this.enabled) {
      for (let i = 0; i < count; i += 1) {
        const pos = (i + 0.5) / count;
        const envelope = Math.sin(pos * Math.PI);
        levels[i] = 0.07 + 0.07 * envelope * (0.5 + 0.5 * Math.sin(t * 1.8 + i * 0.35));
      }
      return levels;
    }
    levels.fill(0.06);
    return levels;
  };

  private isSupported(): boolean {
    return this.activeEngine() !== "none";
  }

  private canUseNeural(): boolean {
    return this.serverConfig.enabled && this.speakRemote !== null && (this.customAudioPlayer !== null || browserAudioContextCtor() !== null);
  }

  private activeEngine(): ActiveVoiceEngine {
    if (this.enginePreference === "auto" && this.canUseNeural()) return "neural";
    if (this.synth !== null) return "browser";
    if (this.canUseNeural()) return "neural";
    return "none";
  }

  unlockAudio = (): void => {
    if (this.customAudioPlayer) return;
    const Ctor = browserAudioContextCtor();
    if (!Ctor) return;
    try {
      if (!this.audioContext) this.audioContext = new Ctor();
      const ctx = this.audioContext;
      // Starting a 1-sample silent buffer inside a click/key gesture reliably unlocks WebKit/Safari.
      try {
        const silent = ctx.createBuffer(1, 1, 22_050);
        const src = ctx.createBufferSource();
        src.buffer = silent;
        src.connect(ctx.destination);
        src.start(0);
      } catch {
        // Ignore silent-buffer unlock errors on stripped AudioContext mocks.
      }
      if (ctx.state === "running") {
        this.clearAudioLocked();
        return;
      }
      if (ctx.state === "suspended") {
        void ctx.resume().then(() => {
          if (this.audioContext === ctx && ctx.state === "running") {
            this.clearAudioLocked();
          }
        }).catch(() => {});
      }
    } catch {
      // Ignore AudioContext init failures; playback will fall back to browser speech if available.
    }
  };

  private clearAudioLocked(): void {
    this.disarmGestureUnlock();
    if (this.audioLocked) {
      this.audioLocked = false;
      this.emit();
    }
  }

  private playDecodedAudio = async (buffer: ArrayBuffer, signal: AbortSignal): Promise<void> => {
    if (this.customAudioPlayer) {
      await this.customAudioPlayer(buffer, signal);
      return;
    }
    const Ctor = browserAudioContextCtor();
    if (!Ctor) throw new Error("Web Audio is unavailable");
    if (!this.audioContext) this.audioContext = new Ctor();
    const ctx = this.audioContext;
    const isRunning = () => ctx.state === "running";
    if (ctx.state === "suspended") {
      if (!this.audioLocked) {
        this.audioLocked = true;
        this.armGestureUnlock();
        this.emit();
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted || isRunning()) {
          resolve();
          return;
        }
        const finish = () => {
          signal.removeEventListener("abort", finish);
          ctx.removeEventListener?.("statechange", onStateChange);
          resolve();
        };
        const onStateChange = () => {
          if (isRunning()) finish();
        };
        signal.addEventListener("abort", finish, { once: true });
        ctx.addEventListener?.("statechange", onStateChange);
        void ctx.resume().then(() => {
          if (isRunning()) finish();
        }).catch(() => {});
      });
      if (signal.aborted) return;
      if (isRunning()) this.clearAudioLocked();
    }
    if (signal.aborted) return;
    const decoded = await ctx.decodeAudioData(buffer.slice(0));
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const source = ctx.createBufferSource();
      source.buffer = decoded;
      if (typeof ctx.createAnalyser === "function") {
        if (!this.analyser) {
          this.analyser = ctx.createAnalyser();
          this.analyser.fftSize = 64;
          this.analyser.smoothingTimeConstant = 0.72;
          this.analyser.connect(ctx.destination);
          this.freqBins = new Uint8Array(new ArrayBuffer(this.analyser.frequencyBinCount));
        }
        source.connect(this.analyser);
      } else {
        source.connect(ctx.destination);
      }
      this.audioPlaying = true;
      const cleanup = () => {
        this.audioPlaying = false;
        signal.removeEventListener("abort", onAbort);
        source.onended = null;
        resolve();
      };
      const onAbort = () => {
        try {
          source.stop();
        } catch {
          // Already stopped.
        }
        cleanup();
      };
      source.onended = cleanup;
      signal.addEventListener("abort", onAbort, { once: true });
      source.start(0);
    });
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

  /** Abandon the current utterance; late end events from it are ignored by identity. */
  private release(): void {
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
    const previous = this.current;
    this.current = null;
    previous?.abort?.abort();
    if (previous?.utterance) {
      this.synth?.cancel();
    }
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
    if (this.activeEngine() === "neural") {
      this.playNeural(entry);
      return;
    }
    this.playBrowser(entry);
  }

  private playNeural(entry: VoiceUtterance): void {
    if (!this.speakRemote) {
      this.playBrowser(entry);
      return;
    }
    const abort = new AbortController();
    const playback: ActivePlayback = { entry, abort };
    this.current = playback;
    this.emit();
    const override = this.serverOverrides[entry.actorId];
    const requestedVoice = override && this.serverConfig.voices.includes(override) ? override : undefined;
    void (async () => {
      try {
        const audio = await this.speakRemote!(
          { text: entry.text, actorId: entry.actorId, voice: requestedVoice },
          abort.signal,
        );
        if (abort.signal.aborted || this.current !== playback) return;
        await this.playDecodedAudio(audio, abort.signal);
        if (abort.signal.aborted || this.current !== playback) return;
        this.lastError = null;
        this.current = null;
        this.playNext();
      } catch (caught) {
        if (abort.signal.aborted || this.current !== playback) return;
        this.current = null;
        const message = caught instanceof Error ? caught.message : "Neural voice playback failed";
        if (this.synth) {
          this.lastError = `Neural voice unavailable (${message}); fell back to browser voice.`;
          this.playBrowser(entry);
          return;
        }
        this.lastError = message;
        this.playNext();
      }
    })();
  }

  private playBrowser(entry: VoiceUtterance): void {
    if (!this.synth) {
      this.emit();
      return;
    }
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
    utterance.onerror = (event: SpeechSynthesisErrorEvent) => {
      if (this.current?.utterance !== utterance) return;
      const code = typeof event?.error === "string" ? event.error : "";
      if (code && code !== "interrupted" && code !== "canceled") {
        this.lastError = `Browser speech error: ${code}`;
      }
      finish();
    };
    // Holding the utterance also keeps Chromium from collecting it before onend fires.
    this.current = { entry, utterance };
    this.watchdog = setTimeout(() => {
      if (this.current?.utterance !== utterance) return;
      this.release();
      this.playNext();
    }, WATCHDOG_BASE_MS + entry.text.length * WATCHDOG_PER_CHAR_MS);
    if (this.synth.paused) {
      this.synth.resume();
    }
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

  private onFirstGesture = (): void => {
    this.unlockAudio();
  };

  private armGestureUnlock(): void {
    if (this.gestureArmed || typeof window === "undefined") return;
    this.gestureArmed = true;
    window.addEventListener("pointerdown", this.onFirstGesture, { passive: true });
    window.addEventListener("keydown", this.onFirstGesture, { passive: true });
  }

  private disarmGestureUnlock(): void {
    if (!this.gestureArmed || typeof window === "undefined") return;
    this.gestureArmed = false;
    window.removeEventListener("pointerdown", this.onFirstGesture);
    window.removeEventListener("keydown", this.onFirstGesture);
  }

  private writeStorage(): void {
    this.storage?.setItem(
      VOICE_STORAGE_KEY,
      JSON.stringify({
        enabled: this.desiredEnabled,
        mode: this.mode,
        scope: this.scope,
        enginePreference: this.enginePreference,
        overrides: this.overrides,
        serverOverrides: this.serverOverrides,
      }),
    );
  }

  private persist(): void {
    this.writeStorage();
    this.emit();
  }

  private buildSnapshot(): VoiceSnapshot {
    return {
      supported: this.isSupported(),
      enabled: this.enabled,
      mode: this.mode,
      scope: this.scope,
      enginePreference: this.enginePreference,
      activeEngine: this.activeEngine(),
      serverConfig: this.serverConfig,
      speaking: this.current?.entry ?? null,
      queued: this.queue.length,
      queuePreview: this.queue.slice(),
      voices: this.voices.map(({ voiceURI, name, lang, localService }) => ({ voiceURI, name, lang, localService })),
      overrides: this.overrides,
      serverOverrides: this.serverOverrides,
      audioLocked: this.audioLocked,
      lastError: this.lastError,
    };
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    this.listeners.forEach((listener) => listener());
  }
}
