import type {
  Agent,
  Approval,
  Artifact,
  AttentionItem,
  Budget,
  BriefAcknowledgement,
  ChatMessage,
  Claim,
  CoordinationRequest,
  EventPage,
  Evidence,
  HealthSnapshot,
  Page,
  PageCursor,
  PortfolioActivityPage,
  PortfolioActivityWindow,
  PortfolioOverviewPage,
  Problem,
  Project,
  ProjectBrief,
  ProjectOverview,
  Run,
  SemanticEvent,
  SessionEnvelope,
  Task,
  VoiceConfig,
  WorkSession,
  WorkspaceSnapshot,
} from "./types";

const API_ROOT = "/api/v1";
export const SESSION_EXPIRED_EVENT = "agent-room:session-expired";
let csrfToken: string | null = null;

export function notifySessionExpired() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly problem: Problem;

  constructor(problem: Problem) {
    super(problem.detail ?? problem.title);
    this.name = "ApiError";
    this.status = problem.status;
    this.problem = problem;
  }
}

function idempotencyKey(): string {
  return crypto.randomUUID();
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  headers.set("Accept", "application/json");
  if (init.method && init.method !== "GET" && init.method !== "HEAD" && csrfToken) {
    headers.set("X-CSRF-Token", csrfToken);
  }
  const response = await fetch(`${API_ROOT}${path}`, {
    ...init,
    headers,
    credentials: "include",
  });

  if (!response.ok) {
    let problem: Problem;
    try {
      problem = (await response.json()) as Problem;
    } catch {
      problem = {
        title: response.statusText || "Request failed",
        status: response.status,
      };
    }
    if (response.status === 401 && path !== "/auth/session") {
      notifySessionExpired();
    }
    throw new ApiError({ ...problem, status: response.status });
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

function projectQuery(projectId: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ project_id: projectId, ...extra });
  return `?${params.toString()}`;
}

function collectionQuery(projectId: string, cursor?: PageCursor): string {
  return projectQuery(projectId, cursor === undefined ? {} : { cursor: String(cursor) });
}

function mutate<T>(
  path: string,
  body: unknown,
  version?: number,
  projectId?: string,
  method: "POST" | "PATCH" | "DELETE" = "POST",
): Promise<T> {
  const headers: Record<string, string> = { "Idempotency-Key": idempotencyKey() };
  if (version !== undefined) headers["If-Match"] = String(version);
  const target = projectId ? `${path}${projectQuery(projectId)}` : path;
  return request<T>(target, { method, headers, body: JSON.stringify(body) });
}

export const api = {
  setCsrfToken: (token: string | null) => {
    csrfToken = token;
  },
  session: () => request<SessionEnvelope>("/auth/session"),
  loginUrl: (returnTo = "/") =>
    `${API_ROOT}/auth/login?${new URLSearchParams({ return_to: returnTo }).toString()}`,
  logout: () => request<void>("/auth/logout", { method: "POST" }),
  projects: async () => {
    const value = await request<Page<Project> | null>("/projects");
    return {
      ...(value ?? {}),
      items: Array.isArray(value?.items) ? value.items : [],
    };
  },
  portfolioActivity: async (
    window: PortfolioActivityWindow = "7d",
    limit = 40,
    signal?: AbortSignal,
    projectId?: string,
    cursor?: number,
  ) => {
    const params = new URLSearchParams({ window, limit: String(limit) });
    if (projectId) params.set("project_id", projectId);
    if (cursor !== undefined) params.set("cursor", String(cursor));
    const value = await request<PortfolioActivityPage | null>(`/portfolio/activity?${params.toString()}`, { signal });
    return {
      ...(value ?? {}),
      items: Array.isArray(value?.items) ? value.items : [],
    };
  },
  portfolioOverviews: async (signal?: AbortSignal) => {
    const value = await request<PortfolioOverviewPage | null>("/portfolio/overviews", { signal });
    const items = value && typeof value.items === "object" && value.items !== null && !Array.isArray(value.items)
      ? value.items
      : {};
    return { items };
  },
  overview: (projectId: string, signal?: AbortSignal) =>
    request<ProjectOverview>(`/overview${projectQuery(projectId)}`, { signal }),
  workspace: (projectId: string, signal?: AbortSignal) =>
    request<WorkspaceSnapshot>(`/workspace${projectQuery(projectId)}`, { signal }),
  agents: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<Agent>>(`/agents${collectionQuery(projectId, cursor)}`, { signal }),
  runs: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<Run>>(`/runs${collectionQuery(projectId, cursor)}`, { signal }),
  tasks: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<Task>>(`/tasks${collectionQuery(projectId, cursor)}`, { signal }),
  events: (projectId: string, after?: number, signal?: AbortSignal) =>
    request<Page<SemanticEvent>>(
      `/events${collectionQuery(projectId, after)}`,
      { signal },
    ),
  timeline: (projectId: string, requestPage: {
    limit: number; before?: PageCursor; query: string; eventType: string; includeTypes: boolean;
  }, signal: AbortSignal) => {
    const { limit, before, query, eventType, includeTypes } = requestPage;
    const params: Record<string, string> = { order: "desc", limit: String(limit) };
    if (before !== undefined) params.cursor = String(before);
    if (query) params.q = query;
    if (eventType) params.event_type = eventType;
    if (includeTypes) params.include_types = "true";
    return request<EventPage>(`/events${projectQuery(projectId, params)}`, { signal });
  },
  attention: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<AttentionItem>>(`/attention${collectionQuery(projectId, cursor)}`, { signal }),
  evidence: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<Evidence>>(`/evidence${collectionQuery(projectId, cursor)}`, { signal }),
  artifacts: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<Artifact>>(`/artifacts${collectionQuery(projectId, cursor)}`, { signal }),
  messages: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<ChatMessage>>(`/chat/messages${collectionQuery(projectId, cursor)}`, { signal }),
  budgets: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<Budget>>(`/budgets${collectionQuery(projectId, cursor)}`, { signal }),
  health: (projectId: string, signal?: AbortSignal) =>
    request<HealthSnapshot>(`/health/components${projectQuery(projectId)}`, { signal }),
  sessions: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<WorkSession>>(`/sessions${collectionQuery(projectId, cursor)}`, { signal }),
  claims: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<Claim>>(`/claims${collectionQuery(projectId, cursor)}`, { signal }),
  coordinationRequests: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<CoordinationRequest>>(`/requests${collectionQuery(projectId, cursor)}`, { signal }),
  respondToRequest: (item: CoordinationRequest, body: string) =>
    mutate<CoordinationRequest>(`/requests/${encodeURIComponent(item.id)}/respond`, { body }, item.version, item.project_id),
  closeRequest: (item: CoordinationRequest, action: "resolve" | "cancel", note: string) =>
    mutate<CoordinationRequest>(`/requests/${encodeURIComponent(item.id)}/${action}`, { note }, item.version, item.project_id),
  approvals: (projectId: string, signal?: AbortSignal, cursor?: PageCursor) =>
    request<Page<Approval>>(`/approvals${collectionQuery(projectId, cursor)}`, { signal }),
  brief: async (projectId: string, after = 0, signal?: AbortSignal) => {
    const value = await request<
      Omit<ProjectBrief, "event_counts" | "events" | "open_attention" | "pending_approvals" | "recommended_actions"> &
      Partial<Pick<ProjectBrief, "event_counts" | "events" | "open_attention" | "pending_approvals" | "recommended_actions">>
    >(
      `/brief${projectQuery(projectId, after > 0 ? { after: String(after) } : {})}`,
      { signal },
    );
    return {
      ...value,
      event_counts: value.event_counts ?? {},
      events: value.events ?? [],
      open_attention: value.open_attention ?? [],
      pending_approvals: value.pending_approvals ?? [],
      recommended_actions: value.recommended_actions ?? [],
    };
  },
  acknowledgeBrief: (projectId: string, expectedCursor: number, throughCursor: number) =>
    mutate<BriefAcknowledgement>(
      "/brief/acknowledge",
      { expected_cursor: expectedCursor, through_cursor: throughCursor },
      undefined,
      projectId,
    ),
  requestRunApproval: (run: Run, action: string, message = "", expiresInSeconds = 900) =>
    mutate<Approval>(
      "/approvals",
      {
        run_id: run.id,
        action,
        message,
        expected_target_version: run.version,
        expires_in_seconds: expiresInSeconds,
      },
      undefined,
      run.project_id,
    ),
  attentionAction: (item: AttentionItem, action: "acknowledge" | "resolve") =>
    mutate<AttentionItem>(`/attention/${encodeURIComponent(item.id)}/${action}`, {}, item.version, item.project_id),
  runAction: (run: Run, action: string, message?: string, approvalId?: string) =>
    mutate<Run>(
      `/runs/${encodeURIComponent(run.id)}/actions`,
      { action, ...(message ? { message } : {}), ...(approvalId ? { approval_id: approvalId } : {}) },
      run.version,
      run.project_id,
    ),
  transitionTask: (task: Task, status: string, reason?: string) =>
    mutate<Task>(
      `/tasks/${encodeURIComponent(task.id)}/transition`,
      { status, ...(reason ? { reason } : {}) },
      task.version,
      task.project_id,
    ),
  reviewClaim: (claim: Claim, decision: "accepted" | "rejected") => {
    return mutate<Claim>(
      `/claims/${encodeURIComponent(claim.id)}/review`,
      { decision },
      claim.version,
      claim.project_id,
    );
  },
  decideApproval: (approval: Approval, decision: "approved" | "rejected", note?: string) =>
    mutate<Approval>(
      `/approvals/${encodeURIComponent(approval.id)}/decision`,
      { decision, ...(note ? { note } : {}) },
      approval.version,
      approval.project_id,
    ),
  sendMessage: (projectId: string, body: string) =>
    mutate<ChatMessage>("/chat/messages", { body }, undefined, projectId),
  voiceConfig: (signal?: AbortSignal) =>
    request<VoiceConfig>("/voice/config", { signal }),
  speakVoice: async (
    payload: { text: string; actor_id?: string; voice?: string; speed?: number },
    signal?: AbortSignal,
  ): Promise<ArrayBuffer> => {
    const headers = new Headers({
      "Content-Type": "application/json",
      Accept: "audio/mpeg, audio/wav, audio/ogg, audio/*, application/octet-stream",
    });
    if (csrfToken) {
      headers.set("X-CSRF-Token", csrfToken);
    }
    const response = await fetch(`${API_ROOT}/voice/speak`, {
      method: "POST",
      headers,
      credentials: "include",
      body: JSON.stringify(payload),
      signal,
    });
    if (!response.ok) {
      let problem: Problem;
      try {
        problem = (await response.json()) as Problem;
      } catch {
        problem = { title: response.statusText || "Request failed", status: response.status };
      }
      if (response.status === 401) {
        notifySessionExpired();
      }
      throw new ApiError({ ...problem, status: response.status });
    }
    return response.arrayBuffer();
  },
};
