export type Identifier = string;

export interface Versioned {
  id: Identifier;
  version: number;
  project_id: Identifier;
  created_at: string;
  updated_at: string;
}

export interface Project {
  id: Identifier;
  name: string;
  version: number;
  updated_at: string;
  last_activity_at?: string;
  capabilities: string[];
}

export type PortfolioActivityWindow = "24h" | "7d" | "30d";

export interface PortfolioActivityItem {
  id: Identifier;
  cursor: number;
  project_id: Identifier;
  project_name: string;
  type: string;
  subject_type: string;
  subject_id: Identifier;
  actor_id: Identifier;
  occurred_at: string;
  title?: string;
  summary?: string;
  kind?: string;
  status?: string;
  task_id?: Identifier;
}

export interface PortfolioActivityPage {
  items: PortfolioActivityItem[];
  next_cursor?: number;
  since?: string;
}

export interface PortfolioOverviewPage {
  items: Record<string, ProjectOverview>;
}

export interface SessionEnvelope {
  user: {
    id: Identifier;
    username: string;
    display_name: string;
    capabilities: string[];
  };
  expires_at: string;
  csrf_token: string;
}

export type Presence = "active" | "idle" | "blocked" | "disconnected" | "unknown";
export type RunStatus =
  | "queued"
  | "idle"
  | "running"
  | "working"
  | "paused"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "disconnected";
export type TaskStatus =
  | "inbox"
  | "ready"
  | "working"
  | "review"
  | "completed"
  | "archived"
  | "blocked"
  | "cancelled"
  | "failed"
  | "reopened";

export interface Agent extends Versioned {
  display_name: string;
  kind: string;
  status: Presence;
  capabilities: string[];
  source: Source;
  driver_agent_id?: Identifier;
  parent_session_id?: Identifier;
  observed_at?: string;
  presence_expires_at?: string;
}

export interface Run extends Versioned {
  agent_id: Identifier;
  session_id?: Identifier;
  task_id?: Identifier;
  driver_agent_id?: Identifier;
  parent_session_id?: Identifier;
  status: RunStatus;
  summary?: string;
  control_status?: "pending" | "executing" | "executed" | "failed";
  control_action?: "pause" | "resume" | "cancel" | "message" | "redirect";
  control_error?: string;
  capabilities: string[];
  source: Source;
}

export interface Task extends Versioned {
  title: string;
  description?: string;
  owner_id?: Identifier;
  status: TaskStatus;
  priority: "low" | "normal" | "high" | "critical";
  dependencies: Identifier[];
  budget_id?: Identifier;
  review_state?: "not_requested" | "requested" | "approved" | "rejected";
  approval_state?: "not_required" | "pending" | "approved" | "rejected";
  blocked_reason?: string;
  /** Optional multi-agent wave grouping; empty or absent means the task is not part of a wave. */
  wave_id?: string;
  /** Marks a hard engineering gate whose evidence and approval decide the wave's go/no-go. */
  gate?: boolean;
  source_status?: string;
  source_observed_at?: string;
  source_observation?: {
    external_id: string;
    title: string;
    status: string;
    description?: string;
    external_url?: string;
    dependencies?: string[];
  };
  source: Source;
}

export interface Claim extends Versioned {
  task_id: Identifier;
  agent_id: Identifier;
  status: string;
  review_note?: string;
  reviewer_id?: Identifier;
}

export interface Approval extends Versioned {
  kind: string;
  status: "pending" | "approved" | "rejected";
  resource_type: string;
  resource_id: Identifier;
  requested_by: Identifier;
  decided_by?: Identifier;
  reason: string;
  decision_note?: string;
  decision_at?: string;
  command_digest: string;
  command_version: number;
  expected_target_version: number;
  expires_at: string;
  consumed_at?: string;
  consumed_by?: Identifier;
  context?: Record<string, unknown>;
}

export interface Source {
  system: string;
  external_id?: string;
  external_url?: string;
}

export interface SemanticEvent {
  id: Identifier;
  cursor: number;
  project_id: Identifier;
  type: string;
  subject_type: string;
  subject_id: Identifier;
  actor_id: Identifier;
  command_id?: Identifier;
  correlation_id?: Identifier;
  causation_id?: Identifier;
  occurred_at: string;
  schema_version: number;
  source_system?: string;
  source_event_id?: string;
  source_sequence?: number;
  payload: unknown;
}

export interface AttentionItem extends Versioned {
  kind: string;
  severity: "low" | "normal" | "high" | "critical";
  title: string;
  detail?: string;
  resource_type?: string;
  resource_id?: Identifier;
  status: "open" | "acknowledged" | "resolved";
  owner_id?: Identifier;
  acknowledged_at?: string;
  resolved_at?: string;
}

export interface Evidence extends Versioned {
  scope_type: "project" | "task" | "run";
  task_id?: Identifier;
  run_id?: Identifier;
  kind: string;
  summary: string;
  source: Source;
  digest?: string;
  data?: unknown;
}

export interface Artifact extends Versioned {
  scope_type: "project" | "task" | "run";
  task_id?: Identifier;
  run_id?: Identifier;
  name: string;
  media_type: string;
  uri: string;
  digest?: string;
  source: Source;
}

export interface ChatMessage extends Versioned {
  session_id?: Identifier;
  run_id?: Identifier;
  author_id: Identifier;
  role: string;
  body: string;
  metadata?: unknown;
}

export interface Budget extends Versioned {
  name: string;
  scope_type: string;
  scope_id: Identifier;
  enforcement_mode: string;
  status: string;
  token_limit?: number;
  token_used?: number;
  cost_limit_cents?: number;
  cost_used_cents?: number;
  time_limit_seconds?: number;
  time_used_seconds?: number;
  concurrent_limit?: number;
  concurrent_used?: number;
}

export type ComponentStatus = "ok" | "degraded";

export interface HealthSnapshot {
  schema: { status: ComponentStatus; migrations: number };
  event_outbox: { status: ComponentStatus; pending: number; oldest_seconds: number };
  control_outbox: { status: ComponentStatus; pending: number };
  adapters: { status: ComponentStatus; last_seen: Record<string, string> };
  artifacts: { status: ComponentStatus };
  oidc: { status: ComponentStatus; configured: boolean };
  realtime: { status: ComponentStatus };
  service_tokens?: {
    status: ComponentStatus;
    active: number;
    expiring_within_14d: number;
    expired: number;
  };
  checked_at: string;
}

export interface ProjectBrief {
  project_id: Identifier;
  from_cursor: number;
  through_cursor: number;
  reviewed_cursor: number;
  event_counts: Record<string, number>;
  events: SemanticEvent[];
  open_attention: AttentionItem[];
  pending_approvals: Approval[];
  recommended_actions: string[];
  generated_at: string;
}

export interface BriefAcknowledgement {
  reviewed_cursor: number;
  replayed: boolean;
}

export interface WorkSession extends Versioned {
  agent_id: Identifier;
  status: string;
  driver_agent_id?: Identifier;
  parent_session_id?: Identifier;
  external_ref?: string;
  conversation_ref?: string;
  source: Source;
  last_reconciled_at?: string;
}

export interface Page<T> {
  items: T[];
  next_cursor?: string | number | null;
}

export interface EventPage extends Page<SemanticEvent> {
  event_types?: string[];
}

export type PageCursor = string | number;

export interface ProjectOverview {
  project_id: Identifier;
  counts: Record<string, number>;
  event_cursor: number;
  generated_at: string;
  sources?: SourceFreshness[];
  coordination?: CoordinationSummary;
}

export interface CoordinationRecipient { type: "agent" | "human"; id: string }
export interface CoordinationRequest extends Versioned {
  kind: "help" | "context" | "handoff" | "review";
  title: string;
  body: string;
  owner_id: string;
  owner_type: "agent" | "human";
  recipient: CoordinationRecipient;
  task_id?: string;
  evidence_ids: string[];
  status: "open" | "responded" | "resolved" | "cancelled";
  escalation_reason?: string;
  response?: { actor_id: string; body: string; evidence_ids: string[]; responded_at: string };
  resolution?: { actor_id: string; note: string; closed_at: string };
}
export interface CoordinationItem {
  kind: "run" | "agent" | "task" | "blocker" | "request" | "review" | "human_approval" | "attention";
  resource_type: string;
  id: string;
  title: string;
  status: string;
  updated_at: string;
  owner_id?: string;
  owner_name?: string;
  recipient?: CoordinationRecipient;
  recipient_name?: string;
  request_kind?: CoordinationRequest["kind"];
  detail?: string;
  task_id?: string;
  target_type?: string;
  target_id?: string;
  evidence_ids?: string[];
  source_system?: string;
  human_escalation: boolean;
}
export interface CoordinationSummary {
  counts: {
    running_work: number; agent_presence: number; unfinished_tasks: number; source_unfinished_tasks?: number;
    blocked_tasks: number; canonical_blocked_tasks: number; source_blocked_tasks: number;
    requests: number; reviews: number; human_escalations: number; human_approvals: number;
    open_attention?: number;
  };
  items: CoordinationItem[];
  truncated: boolean;
  complete: boolean;
}

export interface ProjectSourceObservation {
  external_id: string;
  name: string;
  path: string;
  status: string;
  reason?: string;
  collected_at: string;
  scan_status: "complete" | "partial" | "unreadable";
  task_count: number;
  scan_error?: string;
}

export interface SourceFreshness {
  system: string;
  /** Compatibility alias for Agent Room receipt time; never a collection timestamp. */
  last_seen: string;
  last_received_at?: string;
  last_collected_at?: string | null;
  last_successful_collection_at?: string | null;
  scan_status?: "complete" | "partial" | "unreadable" | null;
  project_observation?: ProjectSourceObservation;
}

export interface WorkspaceSnapshot {
  project_id: Identifier;
  cursor: number;
  generated_at: string;
  resources: {
    tasks: Task[];
    agents: Agent[];
    runs: Run[];
    attention: AttentionItem[];
    evidence: Evidence[];
    artifacts: Artifact[];
    claims: Claim[];
    approvals: Approval[];
    requests?: CoordinationRequest[];
  };
  sources: SourceFreshness[];
}

export interface Problem {
  type?: string;
  title: string;
  status: number;
  detail?: string;
  code?: string;
  field_errors?: Record<string, string>;
}

export type StreamStatus = "connecting" | "connected" | "reconnecting" | "disconnected" | "error";

export interface StreamMessage<T = unknown> {
  project_id?: Identifier;
  cursor: number;
  type: string;
  occurred_at: string;
  data?: T;
}

export interface VoiceConfig {
  enabled: boolean;
  voices: string[];
  format: string;
}
