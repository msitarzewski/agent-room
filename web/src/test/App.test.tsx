import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { vi } from "vitest";
import { App } from "../App";
import { AuthProvider, safeLoginReturnTo } from "../auth/AuthContext";
import { api, ApiError } from "../api/client";
import type { PortfolioActivityItem, Project, ProjectBrief, SemanticEvent } from "../api/types";
import { STREAM_EVENT, STREAM_REFRESH_DELAY } from "../stream/StreamContext";
import { VOICE_CONFIG_RETRY_DELAYS, VOICE_POLL_INTERVAL } from "../voice/VoiceContext";
import { VOICE_STORAGE_KEY } from "../voice/voiceEngine";
import { installSpeech } from "./speech";
import {
  artifact,
  approval,
  attention,
  authenticatedSession,
  budget,
  endpointItems,
  health,
  pipMessage,
  projectBrief,
  roomActivity,
  run,
  semanticEvent,
  task,
} from "./fixtures";

interface FetchOptions {
  empty?: boolean;
  deniedPath?: string;
  errorPath?: string;
  authenticated?: boolean;
  degradedHealth?: boolean;
  healthSnapshot?: typeof health;
  nullProjects?: boolean;
  brief?: ProjectBrief;
  projects?: Project[];
  events?: SemanticEvent[];
  portfolioActivity?: PortfolioActivityItem[];
}

interface ControlledSocket {
  readyState: number;
  emitOpen: () => void;
  emitMessage: (data: unknown) => void;
  emitClose: (code?: number) => void;
}

function sockets(): ControlledSocket[] {
  return (globalThis as typeof globalThis & { __testSockets: ControlledSocket[] }).__testSockets;
}

function mockApi(options: FetchOptions = {}) {
  const calls: Array<{ url: string; params: URLSearchParams; init?: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, window.location.origin);
    calls.push({ url: url.pathname, params: url.searchParams, init });
    if (url.pathname === "/api/v1/auth/session") {
      if (options.authenticated === false) {
        return Promise.resolve(Response.json({ title: "Unauthorized", status: 401 }, { status: 401 }));
      }
      return Promise.resolve(Response.json(authenticatedSession));
    }
    if (url.pathname === options.deniedPath) {
      return Promise.resolve(Response.json({ title: "Forbidden", status: 403 }, { status: 403 }));
    }
    if (url.pathname === options.errorPath) {
      return Promise.resolve(Response.json({ title: "Unavailable", detail: "Adapter is offline.", status: 503 }, { status: 503 }));
    }
    if (url.pathname === "/api/v1/brief/acknowledge" && init?.method === "POST") {
      if (typeof init.body !== "string") throw new Error("Expected a JSON review command.");
      const command = JSON.parse(init.body) as { through_cursor: number };
      return Promise.resolve(Response.json({ reviewed_cursor: command.through_cursor, replayed: false }));
    }
    if (url.pathname === "/api/v1/projects" && options.nullProjects) {
      return Promise.resolve(Response.json({ items: null }));
    }
    if (url.pathname === "/api/v1/projects" && options.projects) {
      return Promise.resolve(Response.json({ items: options.projects }));
    }
    if (url.pathname === "/api/v1/voice/config") {
      return Promise.resolve(Response.json({ enabled: false, voices: [], format: "" }));
    }
    if (url.pathname === "/api/v1/portfolio/activity") {
      const scopedProject = url.searchParams.get("project_id");
      const items = options.empty ? [] : (options.portfolioActivity ?? roomActivity);
      return Promise.resolve(Response.json({
        items: scopedProject ? items.filter((item) => item.project_id === scopedProject) : items,
        since: semanticEvent.occurred_at,
      }));
    }
    if (url.pathname === "/api/v1/portfolio/overviews") {
      const targetProjects = options.projects ?? [{ id: "project_alpha", name: "Agent Room", version: 1, updated_at: semanticEvent.occurred_at, capabilities: ["*"] }];
      const items = Object.fromEntries(
        targetProjects.map((project) => [
          project.id,
          { project_id: project.id, counts: { task: 1 }, event_cursor: semanticEvent.cursor, generated_at: semanticEvent.occurred_at, sources: [] },
        ]),
      );
      return Promise.resolve(Response.json({ items }));
    }
    if (url.pathname === "/api/v1/events") {
      const query = url.searchParams.get("q")?.toLowerCase() ?? "";
      const cursor = url.searchParams.get("cursor");
      const eventType = url.searchParams.get("event_type");
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const events = options.empty ? [] : options.events ?? [semanticEvent];
      const projectEvents = events.filter((event) => event.project_id === url.searchParams.get("project_id"));
      // The fixture timestamps use UTC. Padding the fraction preserves microseconds and equal instants.
      const timestamp = (value: string) => value.slice(0, 19) + value.slice(20, -1).padEnd(6, "0");
      const ordered = projectEvents.sort((a, b) => timestamp(b.occurred_at).localeCompare(timestamp(a.occurred_at)) || b.cursor - a.cursor);
      const start = cursor === null ? 0 : ordered.findIndex((event) => String(event.cursor) === cursor) + 1;
      const matches = ordered.slice(start).filter((event) => (!eventType || event.type === eventType) &&
        [event.type, event.subject_type, event.subject_id, event.actor_id].some((field) => field.toLowerCase().includes(query)));
      const items = matches.slice(0, limit);
      const event_types = url.searchParams.get("include_types") === "true"
        ? [...new Set(projectEvents.map((event) => event.type))].sort() : undefined;
      return Promise.resolve(Response.json({ items, next_cursor: matches.length > limit ? items.at(-1)?.cursor : null, event_types }));
    }
    if (init?.method === "POST") {
      return Promise.resolve(Response.json({ id: "updated", version: 2, project_id: "project_alpha", updated_at: new Date().toISOString() }));
    }
    if (url.pathname === "/api/v1/health/components") {
      return Promise.resolve(Response.json(
        options.healthSnapshot ?? (options.degradedHealth
          ? { ...health, artifacts: { status: "error" } }
          : health),
      ));
    }
    if (url.pathname === "/api/v1/brief") {
      return Promise.resolve(Response.json(options.brief ?? projectBrief));
    }
    if (url.pathname === "/api/v1/overview") {
      const id = url.searchParams.get("project_id") ?? "project_alpha";
      return Promise.resolve(Response.json({
        project_id: id,
        counts: { task: 1, attention: 1 },
        event_cursor: 42,
        generated_at: semanticEvent.occurred_at,
        sources: [],
        coordination: {
          complete: true,
          truncated: false,
          counts: { running_work: 0, agent_presence: 0, unfinished_tasks: 1, blocked_tasks: 0, canonical_blocked_tasks: 0, source_blocked_tasks: 0, requests: 0, reviews: 0, human_escalations: 0, human_approvals: 0 },
          items: [],
        },
      }));
    }
    if (url.pathname === "/api/v1/workspace") {
      const id = url.searchParams.get("project_id") ?? "project_alpha";
      return Promise.resolve(Response.json({
        project_id: id,
        cursor: 42,
        generated_at: semanticEvent.occurred_at,
        resources: { tasks: [], agents: [], runs: [], attention: [], evidence: [], artifacts: [], claims: [], approvals: [], requests: [] },
        sources: [],
      }));
    }
    const items = options.empty ? [] : (endpointItems[url.pathname] ?? []);
    return Promise.resolve(Response.json({ items, next_cursor: null }));
  }));
  return calls;
}

async function renderPath(path: string, options: FetchOptions = {}) {
  localStorage.setItem("agent-room:project", "project_alpha");
  window.history.pushState({}, "", path);
  const calls = mockApi(options);
  const result = render(<AuthProvider><App /></AuthProvider>);
  await waitFor(() => expect(screen.queryByText("Opening Agent Room")).not.toBeInTheDocument());
  return { ...result, calls };
}

// Sparse cursors reflect writes for other projects in the same event log.
function timelineHistory(count: number): SemanticEvent[] {
  const latest = Date.parse(semanticEvent.occurred_at);
  return Array.from({ length: count }, (_, index) => ({
    ...semanticEvent, id: `event_${index + 1}`, cursor: (index + 1) * 3, subject_id: `task_${index + 1}`,
    occurred_at: new Date(latest - (count - 1 - index) * 1_000).toISOString(),
  }));
}

describe("Agent Room application", () => {
  it("offers only the production OIDC sign-in flow and is accessible", async () => {
    const { container } = await renderPath("/", { authenticated: false });
    expect(screen.getByRole("heading", { name: "The work continues. The room remembers." })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enter quietly" })).toBeInTheDocument();
    expect(screen.getByText("If you are expected, the door already knows.")).toBeInTheDocument();
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
    expect((await axe(container)).violations).toEqual([]);
  });

  it("preserves the legacy login route without disclosing the identity provider", async () => {
    await renderPath("/login", { authenticated: false });
    expect(screen.getByRole("heading", {
      name: "The work continues. The room remembers.",
    })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/login");
    expect(document.body).not.toHaveTextContent(/identity provider|network membership|authorization code/i);
  });

  it("preserves an unauthenticated protected destination while presenting the public threshold", async () => {
    await renderPath("/workspace?project=project_alpha&task=task_1", { authenticated: false });
    expect(await screen.findByRole("heading", {
      name: "The work continues. The room remembers.",
    })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/workspace");
    expect(window.location.search).toBe("?project=project_alpha&task=task_1");
    const loginUrl = vi.spyOn(api, "loginUrl").mockReturnValue("#oidc-start");
    await userEvent.setup().click(screen.getByRole("button", { name: "Enter quietly" }));
    expect(loginUrl).toHaveBeenCalledWith("/workspace?project=project_alpha&task=task_1");
  });

  it("defaults root and legacy login entry to the root without a login loop", async () => {
    const loginUrl = vi.spyOn(api, "loginUrl").mockReturnValue("#oidc-start");
    const first = await renderPath("/", { authenticated: false });
    await userEvent.setup().click(screen.getByRole("button", { name: "Enter quietly" }));
    expect(loginUrl).toHaveBeenLastCalledWith("/");
    first.unmount();
    await renderPath("/login?provider=ignored", { authenticated: false });
    await userEvent.setup().click(screen.getByRole("button", { name: "Enter quietly" }));
    expect(loginUrl).toHaveBeenLastCalledWith("/");
  });

  it("preserves local query/fragment context and rejects unsafe or looping OIDC destinations", () => {
    expect(safeLoginReturnTo("/workspace?project=alpha&task=task_1#evidence")).toBe("/workspace?project=alpha&task=task_1#evidence");
    for (const target of ["", "https://outside.example/path", "//outside.example", "/\\outside.example", "/%2f%2foutside.example", "/%5coutside.example", "/login", "/safe/../login?again=yes", "/api/v1/auth/login", "/bad%escape", "/\noutside.example"]) {
      expect(safeLoginReturnTo(target), target).toBe("/");
    }
  });

  it("keeps a first login without project membership usable", async () => {
    await renderPath("/", { nullProjects: true });
    expect(await screen.findByRole("heading", { name: "What needs you now" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "No authorized projects" })).toBeInTheDocument();
    expect(screen.getByLabelText("Project")).toBeDisabled();
    expect(screen.queryByRole("heading", { name: "Agent Room is unreachable" })).not.toBeInTheDocument();
  });

  it("renders the attention inbox, capability-gated actions, and CSRF mutation", async () => {
    const user = userEvent.setup();
    const { container, calls } = await renderPath("/");
    expect(await screen.findByRole("heading", { name: "What needs you now" })).toBeInTheDocument();
    expect(screen.getByText("Review authentication evidence")).toBeInTheDocument();
    expect(screen.getByText("Project coordination update")).toBeInTheDocument();
    expect(screen.getByText(/work events? · .* source checks? · .* task reports?/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Mark changes reviewed" }));
    await screen.findByText(/Changes through event 42 were marked reviewed/);
    const briefAck = calls.find((call) => call.url === "/api/v1/brief/acknowledge");
    expect(briefAck?.init?.body).toBe(JSON.stringify({ expected_cursor: 40, through_cursor: 42 }));
    expect(localStorage.getItem("agent-room:brief-cursor:project_alpha")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Acknowledge" }));
    await screen.findByText(/was acknowledged/);
    const mutation = calls.find((call) =>
      call.url === `/api/v1/attention/${attention.id}/acknowledge` && call.init?.method === "POST"
    );
    expect(new Headers(mutation?.init?.headers).get("X-CSRF-Token")).toBe("test-csrf");
    expect(new Headers(mutation?.init?.headers).get("If-Match")).toBe("1");
    expect((await axe(container)).violations).toEqual([]);
  });

  it("separates routine source checks and task reports from work events without changing review cursors", async () => {
    const brief = { ...projectBrief, through_cursor: 51, event_counts: { "project.observed": 7, "task.observed": 3, "review.requested": 1 } };
    const { calls } = await renderPath("/", { brief });
    expect(await screen.findByText("1 work event · 7 source checks · 3 task reports")).toBeInTheDocument();
    expect(screen.getByText("project.observed")).toBeInTheDocument();
    expect(screen.getByText("task.observed")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Mark changes reviewed" }));
    await screen.findByText(/Changes through event 51 were marked reviewed/);
    expect(calls.find((call) => call.url === "/api/v1/brief/acknowledge")?.init?.body).toBe(JSON.stringify({ expected_cursor: 40, through_cursor: 51 }));
  });

  it("clearly labels quiet routine-only monitoring briefs", async () => {
    const brief = { ...projectBrief, through_cursor: 48, event_counts: { "project.observed": 5 } };
    await renderPath("/", { brief });
    expect(await screen.findByText("0 work events · 5 source checks · 0 task reports")).toBeInTheDocument();
    expect(screen.getByText(/Routine monitoring only/)).toBeInTheDocument();
  });

  it("shows real run controls only when capabilities advertise them", async () => {
    const user = userEvent.setup();
    const { calls } = await renderPath("/workers");
    expect(await screen.findByRole("heading", { name: "Workers & runs" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Pause" }));
    await screen.findByText(/pause command accepted/);
    await user.click(screen.getByRole("button", { name: "Message" }));
    await user.type(screen.getByLabelText("Message for the next safe turn"), "Report the failing check.");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText(/message command accepted/);
    await user.click(screen.getByRole("button", { name: "Redirect" }));
    await user.type(screen.getByLabelText("New direction for this run"), "Focus on the root cause.");
    await user.click(screen.getByRole("button", { name: "Send redirect" }));
    await screen.findByText(/redirect command accepted/);
    await user.click(screen.getByRole("button", { name: "Cancel run" }));
    expect(screen.getByText(/Cancel Build secure session flow/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Submit approved cancellation" }));
    await screen.findByText(/cancel command accepted/);
    expect(screen.queryByText(/Cancel Build secure session flow/)).not.toBeInTheDocument();
    expect(calls.filter((call) => call.url.includes("/runs/run_1/actions")).length).toBe(4);
    expect(calls.filter((call) => call.url.includes("/runs/run_1/actions")).at(-1)?.init?.body)
      .toBe(JSON.stringify({ action: "cancel", approval_id: "approval_cancel_run_1" }));
  });

  it("requests approval instead of executing an unapproved cancellation", async () => {
    const previous = endpointItems["/api/v1/approvals"];
    endpointItems["/api/v1/approvals"] = [];
    const user = userEvent.setup();
    const { calls } = await renderPath("/workers");
    await user.click(await screen.findByRole("button", { name: "Request cancellation approval" }));
    await screen.findByText(/Cancellation approval requested/);
    expect(calls.some((call) => call.url === "/api/v1/approvals" && call.init?.method === "POST")).toBe(true);
    expect(calls.some((call) =>
      call.url.includes("/runs/run_1/actions") &&
      typeof call.init?.body === "string" &&
      call.init.body.includes("cancel"),
    )).toBe(false);
    endpointItems["/api/v1/approvals"] = previous ?? [];
  });

  it("rejects an approved cancellation bound to a stale run version", async () => {
    const previous = endpointItems["/api/v1/approvals"];
    endpointItems["/api/v1/approvals"] = [{ ...approval, expected_target_version: run.version + 1 }];
    const user = userEvent.setup();
    const { calls } = await renderPath("/workers");

    expect(await screen.findByRole("button", { name: "Request cancellation approval" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel run" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Request cancellation approval" }));
    const request = calls.find((call) => call.url === "/api/v1/approvals" && call.init?.method === "POST");
    expect(request?.init?.body).toContain(`"expected_target_version":${run.version}`);
    endpointItems["/api/v1/approvals"] = previous ?? [];
  });

  it("orders driven workers under their driver and shows driver lineage on workers and sessions", async () => {
    const previousAgents = endpointItems["/api/v1/agents"];
    const previousRuns = endpointItems["/api/v1/runs"];
    const previousSessions = endpointItems["/api/v1/sessions"];
    const baseAgent = (previousAgents?.[0] ?? {
      id: "agent_base",
      version: 1,
      project_id: "project_alpha",
      created_at: run.created_at,
      updated_at: run.updated_at,
      capabilities: [],
    }) as Record<string, unknown>;
    endpointItems["/api/v1/agents"] = [
      { ...baseAgent, id: "agent_opus", display_name: "Opus", kind: "claude", status: "active", driver_agent_id: "agent_agy", source: { system: "claude" } },
      { ...baseAgent, id: "agent_agy", display_name: "Antigravity", kind: "antigravity", status: "active", source: { system: "antigravity" } },
      { ...baseAgent, id: "agent_codex", display_name: "Codex", kind: "codex", status: "active", driver_agent_id: "agent_agy", source: { system: "codex" } },
    ];
    endpointItems["/api/v1/runs"] = [
      { ...run, id: "run_driven", agent_id: "agent_opus", driver_agent_id: "agent_agy", summary: "Wave 3 audit" },
    ];
    endpointItems["/api/v1/sessions"] = [
      {
        id: "sess_driven",
        version: 1,
        project_id: "project_alpha",
        created_at: run.created_at,
        updated_at: run.updated_at,
        agent_id: "agent_opus",
        status: "active",
        driver_agent_id: "agent_agy",
        parent_session_id: "phase-1",
        source: { system: "claude", external_id: "claude-1" },
      },
    ];
    try {
      const first = await renderPath("/workers");
      const headings = (await screen.findAllByRole("heading", { level: 3 }))
        .map((node) => node.textContent)
        .filter((text) => text === "Antigravity" || text === "Opus" || text === "Codex");
      expect(headings).toEqual(["Antigravity", "Opus", "Codex"]);
      expect(screen.getAllByText(/driven by Antigravity/i).length).toBeGreaterThanOrEqual(2);
      first.unmount();

      await renderPath("/sessions");
      expect(await screen.findByText("agent_agy")).toBeInTheDocument();
      expect(screen.getByText("phase-1")).toBeInTheDocument();
    } finally {
      endpointItems["/api/v1/agents"] = previousAgents ?? [];
      endpointItems["/api/v1/runs"] = previousRuns ?? [];
      endpointItems["/api/v1/sessions"] = previousSessions ?? [];
    }
  });

  it("reviews a completion claim with the canonical decision value", async () => {
    const user = userEvent.setup();
    const { calls } = await renderPath("/tasks");
    expect(await screen.findByRole("heading", { name: "Tasks & review" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Approve evidence" }));
    await screen.findByText(/was approved/);
    const review = calls.find((call) => call.url.includes("/claims/"));
    expect(review?.init?.body).toBe(JSON.stringify({ decision: "accepted" }));
    await user.click(screen.getByRole("button", { name: "Reject claim" }));
    expect(calls.filter((call) => call.url.includes("/claims/")).at(-1)?.init?.body).toBe(JSON.stringify({ decision: "rejected" }));
  });

  it("confirms blocked transitions with a durable reason", async () => {
    const user = userEvent.setup();
    const { calls } = await renderPath("/tasks");
    await screen.findByText("Build secure session flow");
    await user.click(screen.getByRole("button", { name: "Move to blocked" }));
    expect(screen.getByRole("alertdialog", { name: /Why is Build secure session flow blocked/ })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Blocking reason"), "Waiting for operator approval.");
    await user.click(screen.getByRole("button", { name: "Confirm blocked state" }));
    await screen.findByText(/was blocked/);
    const transition = calls.find((call) => call.url.includes("/tasks/task_1/transition"));
    expect(transition?.init?.body).toBe(JSON.stringify({ status: "blocked", reason: "Waiting for operator approval." }));
  });

  it("separates done-at-source inbox tasks from active work without changing canonical status", async () => {
    const previous = endpointItems["/api/v1/tasks"];
    endpointItems["/api/v1/tasks"] = [
      task,
      {
        ...task,
        id: "task_sentry_done",
        title: "Merged Sentry release checklist",
        status: "inbox",
        source: { system: "sentry", external_id: "release-1" },
        source_status: "Done",
      },
      {
        ...task,
        id: "task_github_merged",
        title: "PR #10 privacy cleanup",
        status: "inbox",
        source: { system: "github", external_id: "repo:1:pull:10" },
        source_status: "merged",
      },
      {
        ...task,
        id: "task_sentry_open",
        title: "Active Sentry task",
        status: "inbox",
        source: { system: "sentry", external_id: "open-1" },
        source_status: "Working",
      },
    ];
    try {
      const user = userEvent.setup();
      const { container } = await renderPath("/tasks");
      expect(await screen.findByText("Build secure session flow")).toBeInTheDocument();
      expect(screen.getByText("Active Sentry task")).toBeInTheDocument();
      expect(screen.queryByText("Merged Sentry release checklist")).not.toBeInTheDocument();
      expect(screen.queryByText("PR #10 privacy cleanup")).not.toBeInTheDocument();
      expect(screen.getByText(/2 inbox tasks are marked done or merged at their sources/)).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Review done at source" }));
      expect(screen.getByText("Merged Sentry release checklist")).toBeInTheDocument();
      expect(screen.getByText("PR #10 privacy cleanup")).toBeInTheDocument();
      expect(screen.queryByText("Active Sentry task")).not.toBeInTheDocument();
      expect(screen.getByText("Done")).toBeInTheDocument();
      expect(screen.getByText("merged")).toBeInTheDocument();
      expect((await axe(container)).violations).toEqual([]);
    } finally {
      endpointItems["/api/v1/tasks"] = previous ?? [];
    }
  });

  it("rolls up waves with hard-gate evidence, pending go/no-go approvals, and a wave filter", async () => {
    const previous = {
      tasks: endpointItems["/api/v1/tasks"],
      evidence: endpointItems["/api/v1/evidence"],
      approvals: endpointItems["/api/v1/approvals"],
    };
    const waveTask = (id: string, overrides: Record<string, unknown>) => ({ ...task, id, review_state: undefined, approval_state: undefined, ...overrides });
    const pendingApproval = (id: string, overrides: Record<string, unknown>) => ({ ...approval, id, status: "pending", context: undefined, ...overrides });
    endpointItems["/api/v1/tasks"] = [
      task,
      waveTask("task_api_gate", { title: "API contract gate", wave_id: "wave-3", gate: true, status: "working", owner_id: "agent_codex", updated_at: "2026-07-27T13:00:00Z" }),
      waveTask("task_ui_lane", { title: "Rollup UI lane", wave_id: "wave-3", status: "review", owner_id: "agent_claude", updated_at: "2026-07-27T12:30:00Z" }),
      waveTask("task_docs_lane", { title: "Cockpit docs lane", wave_id: "wave-3", status: "blocked", blocked_reason: "Waiting for the contract.", updated_at: "2026-07-27T12:10:00Z" }),
      waveTask("task_w2_gate", { title: "Release smoke gate", wave_id: "wave-2", gate: true, status: "completed", owner_id: undefined, updated_at: "2026-07-26T09:00:00Z" }),
    ];
    endpointItems["/api/v1/evidence"] = [
      { ...(previous.evidence?.[0] as object), id: "evidence_gate_1", task_id: "task_api_gate", run_id: undefined, summary: "Contract tests" },
      { ...(previous.evidence?.[0] as object), id: "evidence_gate_2", task_id: "task_api_gate", run_id: undefined, summary: "Coverage report" },
      { ...(previous.evidence?.[0] as object), id: "evidence_w2", task_id: "task_w2_gate", run_id: undefined, summary: "Smoke run" },
      ...(previous.evidence ?? []),
    ];
    endpointItems["/api/v1/approvals"] = [
      approval,
      pendingApproval("approval_api_gate", { kind: "task_gate", resource_type: "task", resource_id: "task_api_gate", reason: "Ship the wave 3 API contract." }),
      pendingApproval("approval_project_go", { kind: "project_gate", resource_type: "project", resource_id: "project_alpha", reason: "Release the milestone." }),
      pendingApproval("approval_outside", { kind: "task_gate", resource_type: "task", resource_id: task.id, reason: "Unrelated to any wave." }),
    ];
    try {
      const user = userEvent.setup();
      const { container } = await renderPath("/tasks");
      const rollup = within(await screen.findByRole("region", { name: "Waves & hard gates" }));
      expect(rollup.getAllByRole("heading", { level: 3 }).map((node) => node.textContent)).toEqual(["wave-3", "wave-2"]);

      const current = within(rollup.getByRole("article", { name: "wave-3" }));
      const lanes = within(current.getByLabelText("Lane status for wave-3"));
      expect(lanes.getByText("Working").parentElement).toHaveTextContent("Working1");
      expect(lanes.getByText("Review").parentElement).toHaveTextContent("Review1");
      expect(lanes.getByText("Blocked").parentElement).toHaveTextContent("Blocked1");
      expect(lanes.getByText("Completed").parentElement).toHaveTextContent("Completed0");
      expect(lanes.getByText("Lanes").parentElement).toHaveTextContent("Lanes3");
      const gates = within(current.getByRole("list", { name: "Hard gates in wave-3" }));
      expect(gates.getByText("API contract gate")).toBeInTheDocument();
      expect(gates.getByText("Owner agent_codex · 2 linked evidence records")).toBeInTheDocument();
      expect(gates.queryByText("Rollup UI lane")).not.toBeInTheDocument();
      expect(current.getByText("Go/no-go pending · 2 approvals")).toBeInTheDocument();
      expect(current.getByText("API contract gate · task_gate")).toBeInTheDocument();
      expect(current.getByText("Project gate · project_gate")).toBeInTheDocument();
      expect(current.queryByText("Unrelated to any wave.")).not.toBeInTheDocument();
      expect(current.getByRole("link", { name: "Review in Approvals" })).toHaveAttribute("href", "/approvals");

      const previousWave = within(rollup.getByRole("article", { name: "wave-2" }));
      expect(previousWave.getByText("Owner unassigned · 1 linked evidence record")).toBeInTheDocument();
      expect(previousWave.getByText("Go/no-go pending · 1 approval")).toBeInTheDocument();
      expect(previousWave.queryByText("API contract gate · task_gate")).not.toBeInTheDocument();

      const board = () => container.querySelector<HTMLElement>(".task-board")!;
      expect(within(board()).getAllByText("Wave: wave-3")).toHaveLength(3);
      expect(within(board()).getAllByText("Hard gate")).toHaveLength(1);
      expect(within(board()).getByText("Build secure session flow")).toBeInTheDocument();
      expect(within(board()).queryByText("Release smoke gate")).not.toBeInTheDocument();
      expect((await axe(container)).violations).toEqual([]);

      await user.click(current.getByRole("button", { name: "Filter to wave wave-3" }));
      expect(screen.getByText("Showing wave wave-3")).toBeInTheDocument();
      expect(within(board()).queryByText("Build secure session flow")).not.toBeInTheDocument();
      expect(within(board()).getByRole("heading", { name: "API contract gate" })).toBeInTheDocument();
      expect(within(board()).getByRole("heading", { name: "Rollup UI lane" })).toBeInTheDocument();
      expect(within(board()).getByRole("heading", { name: "Cockpit docs lane" })).toBeInTheDocument();
      await user.selectOptions(screen.getByLabelText("Status"), "all");
      expect(within(board()).queryByText("Release smoke gate")).not.toBeInTheDocument();
      await user.click(current.getByRole("button", { name: "All waves" }));
      expect(within(board()).getByText("Build secure session flow")).toBeInTheDocument();
      expect(within(board()).getByText("Release smoke gate")).toBeInTheDocument();
      expect(screen.getByText("2 waves")).toBeInTheDocument();
    } finally {
      endpointItems["/api/v1/tasks"] = previous.tasks ?? [];
      endpointItems["/api/v1/evidence"] = previous.evidence ?? [];
      endpointItems["/api/v1/approvals"] = previous.approvals ?? [];
    }
  });

  it("omits the wave rollup without waves and flags unavailable gate approvals honestly", async () => {
    const first = await renderPath("/tasks");
    expect(await screen.findByText("Build secure session flow")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Waves & hard gates" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Wave:/)).not.toBeInTheDocument();
    first.unmount();

    const previous = endpointItems["/api/v1/tasks"];
    endpointItems["/api/v1/tasks"] = [{ ...task, wave_id: "wave-9", gate: true }];
    try {
      await renderPath("/tasks", { deniedPath: "/api/v1/approvals" });
      const rollup = within(await screen.findByRole("region", { name: "Waves & hard gates" }));
      expect(await rollup.findByText(/Gate evidence or approvals are unavailable for your role/)).toBeInTheDocument();
      expect(rollup.queryByText(/Go\/no-go pending/)).not.toBeInTheDocument();
    } finally {
      endpointItems["/api/v1/tasks"] = previous ?? [];
    }
  });

  it("reviews the exact approval target before deciding", async () => {
    const previous = endpointItems["/api/v1/approvals"];
    endpointItems["/api/v1/approvals"] = [{ ...approval, status: "pending" }];
    const user = userEvent.setup();
    const { calls } = await renderPath("/approvals");
    await user.click(await screen.findByRole("button", { name: "Review to approve" }));
    expect(screen.getByRole("alertdialog", { name: "Approve exact action?" })).toHaveTextContent("run:run_1");
    await user.type(screen.getByLabelText("Decision note"), "Target and digest verified.");
    await user.click(screen.getByRole("button", { name: "Confirm approval" }));
    await screen.findByText(/was approved/);
    const mutation = calls.find((call) => call.url.includes("/approvals/approval_cancel_run_1/decision"));
    expect(mutation?.init?.body).toBe(JSON.stringify({ decision: "approved", note: "Target and digest verified." }));
    endpointItems["/api/v1/approvals"] = previous ?? [];
  });

  it.each([
    ["/timeline", "Timeline", "task · task_1"],
    ["/approvals", "Approvals", "cancel · run_1"],
    ["/evidence", "Evidence & artifacts", "Authentication test report"],
    ["/chat", "Chat", "Pip"],
    ["/budgets", "Costs & budgets", "Daily token budget"],
    ["/health", "Health & connectivity", "PostgreSQL"],
    ["/sessions", "Active sessions", "Agent Room release"],
  ])("renders %s with live API data", async (path, heading, content) => {
    await renderPath(path);
    expect(await screen.findByRole("heading", { name: heading })).toBeInTheDocument();
    expect((await screen.findAllByText(content)).length).toBeGreaterThan(0);
  });

  it("surfaces degraded health without exposing private diagnostics", async () => {
    await renderPath("/health", { degradedHealth: true });
    expect(await screen.findByText("1 components need attention")).toBeInTheDocument();
    expect(screen.getByText("Artifact store")).toBeInTheDocument();
    expect(screen.getByText("Content store check failed")).toBeInTheDocument();
    expect(screen.getByText("Service tokens")).toBeInTheDocument();
    expect(screen.getByText("2 active · 0 expiring within 14d · 0 expired")).toBeInTheDocument();
  });

  it("flags expiring or expired service tokens on the health page", async () => {
    await renderPath("/health", {
      healthSnapshot: {
        ...health,
        service_tokens: { status: "degraded", active: 2, expiring_within_14d: 1, expired: 0 },
      },
    });
    expect(await screen.findByText("1 components need attention")).toBeInTheDocument();
    expect(screen.getByText("2 active · 1 expiring within 14d · 0 expired")).toBeInTheDocument();
  });

  it("posts chat as a message without exposing a command control", async () => {
    const user = userEvent.setup();
    const { calls } = await renderPath("/chat");
    await screen.findByText("I found one review that needs your attention.");
    await user.type(screen.getByLabelText("Message this project"), "Please summarize the evidence.");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Message posted.");
    const post = calls.find((call) => call.url === "/api/v1/chat/messages" && call.init?.method === "POST");
    expect(post?.init?.body).toContain("Please summarize");
    expect(screen.queryByRole("button", { name: /execute/i })).not.toBeInTheDocument();
  });

  it("renders the empty state without production sample data", async () => {
    await renderPath("/", { empty: true });
    expect(await screen.findByText("The room is quiet")).toBeInTheDocument();
    expect(screen.queryByText("Review authentication evidence")).not.toBeInTheDocument();
  });

  it("renders denied and operational error states with a recovery action", async () => {
    const user = userEvent.setup();
    await renderPath("/health", { deniedPath: "/api/v1/health/components" });
    expect(await screen.findByText("Access denied")).toBeInTheDocument();
    cleanup();
    await renderPath("/timeline", { errorPath: "/api/v1/events" });
    expect(await screen.findByText("Adapter is offline.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
  });

  it("supports keyboard navigation with a skip link and project selector", async () => {
    const user = userEvent.setup();
    await renderPath("/");
    await screen.findByRole("heading", { name: "What needs you now" });
    await user.tab();
    expect(screen.getByRole("link", { name: "Skip to content" })).toHaveFocus();
    expect(screen.getByLabelText("Project")).toHaveValue("project_alpha");
    expect(within(screen.getByRole("navigation", { name: "Primary navigation" })).getByRole("link", { name: /Attention/ })).toBeInTheDocument();
  });

  it("handles stream open, event cursor refresh, parse error, and reconnect state", async () => {
    await renderPath("/");
    await screen.findByRole("heading", { name: "What needs you now" });
    const socket = sockets().at(-1);
    expect(socket).toBeDefined();
    act(() => socket?.emitOpen());
    await screen.findByText("connected");
    act(() => socket?.emitMessage({
      cursor: 42,
      type: "task.updated",
      occurred_at: "2026-07-27T12:01:00Z",
      data: {},
    }));
    await screen.findByText(/Last project activity/);
    const activity = screen.getByText(/Last project activity/);
    expect(activity.querySelector("time")).toHaveAttribute("datetime", "2026-07-27T12:01:00Z");
    expect(screen.getByText(/Connection opened/).querySelector("time")).toBeInTheDocument();
    act(() => socket?.emitMessage({
      cursor: 43,
      type: "heartbeat",
      occurred_at: "2026-07-27T12:01:01Z",
    }));
    expect(screen.getByText(/Last message received/).querySelector("time")).toBeInTheDocument();
    expect(activity.querySelector("time")).toHaveAttribute("datetime", "2026-07-27T12:01:00Z");
    act(() => socket?.emitMessage({
      cursor: 44,
      type: "resync_required",
      occurred_at: "2026-07-27T12:01:02Z",
    }));
    act(() => socket?.emitClose());
    await screen.findByText("reconnecting");
  });

  it("revokes the session and closes the project stream on logout", async () => {
    const user = userEvent.setup();
    await renderPath("/");
    await screen.findByRole("heading", { name: "What needs you now" });
    const socket = sockets().at(-1);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByRole("heading", { name: "The work continues. The room remembers." });
    expect(socket?.readyState).toBe(WebSocket.CLOSED);
  });

  it("renders untrusted chat payload as inert text", async () => {
    const user = userEvent.setup();
    const hostile = '<img src=x onerror="window.__pwned=true"><script>alert(1)</script>';
    const previous = endpointItems["/api/v1/chat/messages"];
    endpointItems["/api/v1/chat/messages"] = [{
      ...(previous?.[0] as object),
      id: "message_xss",
      body: hostile,
    }];
    const activity = roomActivity.map((item) => item.id === "activity_pip_chat" ? { ...item, summary: hostile } : item.id === "activity_review" ? { ...item, title: hostile } : item);
    await renderPath("/chat", { portfolioActivity: activity });
    expect((await screen.findAllByText(/<img src=x/)).length).toBe(2);
    expect(document.querySelector(".chat-log img, .chat-log script")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Chat only" }));
    expect(await screen.findByText(/<img src=x/)).toBeInTheDocument();
    expect(document.querySelector(".chat-message img")).toBeNull();
    expect(document.querySelector(".chat-message script")).toBeNull();
    await user.click(screen.getByRole("button", { name: "All projects" }));
    const portfolioChat = await screen.findByRole("region", { name: "Room messages" });
    expect(await within(portfolioChat).findByText(/<img src=x/)).toBeInTheDocument();
    expect(document.querySelector(".chat-log img, .chat-log script")).toBeNull();
    endpointItems["/api/v1/chat/messages"] = previous ?? [];
  });

  it("keeps full project chat bodies and leaves raw runtime telemetry out of the room", async () => {
    const user = userEvent.setup();
    const previous = endpointItems["/api/v1/chat/messages"];
    const longBody = `Release checklist:\n- migrate the schema\n- verify the gate\n${"Detail. ".repeat(60)}End of note.`;
    endpointItems["/api/v1/chat/messages"] = [{ ...pipMessage, id: "message_long", author_id: "agent_codex", body: longBody }];
    const telemetry = (id: string, type: string, cursor: number): PortfolioActivityItem => ({
      ...roomActivity[1]!, id, cursor, type, subject_type: "run", subject_id: "run_1", kind: undefined, summary: `Codex ${type}`,
    });
    const feed = [telemetry("activity_run_progress", "run.progressed", 60), telemetry("activity_evidence_observed", "evidence.observed", 59), ...roomActivity];
    try {
      const { container } = await renderPath("/chat", { portfolioActivity: feed });
      const room = await screen.findByRole("region", { name: "Room conversation and narrated work" });
      const bubble = await within(room).findByText((_, element) => element?.tagName === "P" && element.textContent === longBody);
      expect(bubble.closest(".chat-message")).toHaveTextContent("assistant");
      expect(room.textContent).not.toMatch(/run\.progressed|evidence\.observed/);
      expect(container.querySelectorAll(".room-work")).toHaveLength(2);

      await user.click(screen.getByRole("button", { name: "All projects" }));
      const portfolioRoom = await screen.findByRole("region", { name: "Room conversation and narrated work" });
      await within(portfolioRoom).findByText("Beta lane is green; handing off the release notes.");
      expect(portfolioRoom.textContent).not.toMatch(/run\.progressed|evidence\.observed/);
      expect(container.querySelectorAll(".room-work")).toHaveLength(2);
    } finally {
      endpointItems["/api/v1/chat/messages"] = previous ?? [];
    }
  });

  it("renders resolved, read-only, degraded, exhausted, and untrusted edge states honestly", async () => {
    endpointItems["/api/v1/attention"] = [{
      ...attention,
      status: "resolved",
      owner_id: undefined,
    }];
    await renderPath("/");
    expect(await screen.findByText("Unassigned")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Acknowledge" })).not.toBeInTheDocument();
    cleanup();
    endpointItems["/api/v1/attention"] = [attention];

    endpointItems["/api/v1/runs"] = [{ ...run, status: "paused", capabilities: ["run:resume"] }];
    await renderPath("/workers");
    expect(await screen.findByRole("button", { name: "Resume" })).toBeInTheDocument();
    cleanup();
    endpointItems["/api/v1/runs"] = [run];

    endpointItems["/api/v1/tasks"] = [{
      ...task,
      status: "blocked",
      description: undefined,
      blocked_reason: "Waiting for a policy decision.",
    }];
    const projects = endpointItems["/api/v1/projects"];
    endpointItems["/api/v1/projects"] = [{ ...(projects?.[0] as object), capabilities: [] }];
    await renderPath("/tasks");
    expect(await screen.findByText(/Waiting for a policy decision/)).toBeInTheDocument();
    expect(screen.getByText("Read-only for your role.")).toBeInTheDocument();
    cleanup();
    endpointItems["/api/v1/tasks"] = [task];
    endpointItems["/api/v1/projects"] = projects ?? [];

    endpointItems["/api/v1/artifacts"] = [{ ...artifact, uri: "https://untrusted.example/artifact" }];
    await renderPath("/evidence");
    const download = await screen.findByRole("link", { name: "Download verified artifact" });
    expect(download).toHaveAttribute("href", "/api/v1/artifacts/artifact_1/content?project_id=project_alpha");
    expect(download).not.toHaveAttribute("href", expect.stringContaining("untrusted.example"));
    cleanup();
    endpointItems["/api/v1/artifacts"] = [artifact];

    endpointItems["/api/v1/budgets"] = [{
      ...budget,
      token_limit: 0,
      token_used: 0,
      cost_limit_cents: 10_000,
      cost_used_cents: 9_000,
      time_limit_seconds: 100,
      time_used_seconds: 100,
    }];
    await renderPath("/budgets");
    expect(await screen.findByText("0% consumed")).toBeInTheDocument();
    expect(screen.getByText("exhausted")).toBeInTheDocument();
    cleanup();
    endpointItems["/api/v1/budgets"] = [budget];

    health.artifacts.status = "degraded";
    await renderPath("/health");
    expect(await screen.findByText("1 components need attention")).toBeInTheDocument();
    expect(screen.getByText("Content store check failed")).toBeInTheDocument();
    health.artifacts.status = "ok";
  });

  it("filters timeline and worker results without losing the live source data", async () => {
    const user = userEvent.setup();
    await renderPath("/timeline");
    await screen.findByText("task · task_1");
    await user.type(screen.getByLabelText("Filter events"), "no such event");
    expect(await screen.findByText("No events match your filters.")).toBeInTheDocument();
    cleanup();
    await renderPath("/workers");
    await screen.findByText("Build secure session flow");
    await user.selectOptions(screen.getByLabelText("Run state"), "failed");
    expect(screen.getByText("No runs match this filter.")).toBeInTheDocument();
  });

  it("opens a 9,110-event timeline in one request and navigates split pages by cursor", async () => {
    const user = userEvent.setup();
    const events = timelineHistory(9110);
    // A late delivery has the largest cursor but the oldest occurrence.
    events[0] = { ...events[0]!, cursor: 40_000, type: "task.observed" };
    // Both sides of the page boundary share the same occurrence time.
    events[9059] = { ...events[9059]!, occurred_at: events[9060]!.occurred_at };
    const { calls } = await renderPath("/timeline", { events });
    const requests = () => calls.filter((call) => call.url === "/api/v1/events");
    const pager = () => within(screen.getByRole("navigation", { name: "Timeline pages" }));
    // The server asks a fresh socket to resync when its replay would exceed 1,000 events.
    const socket = sockets().at(-1)!;
    vi.useFakeTimers();
    try {
      await act(async () => {
        socket.emitOpen();
        socket.emitMessage({ type: "resync_required", data: { reason: "replay_limit" } });
        await vi.advanceTimersByTimeAsync(STREAM_REFRESH_DELAY + 1);
      });
    } finally {
      vi.useRealTimers();
    }
    await screen.findByText("task · task_9110");
    expect(requests()).toHaveLength(1);
    expect(Object.fromEntries(requests()[0]!.params)).toMatchObject({
      project_id: "project_alpha", limit: "50", order: "desc", include_types: "true",
    });
    expect(requests()[0]!.params.has("cursor")).toBe(false);
    expect(requests()[0]!.params.has("event_type")).toBe(false);
    const types = screen.getByRole("combobox", { name: "Event type" });
    expect(within(types).getByRole("option", { name: "All event types", selected: true })).toBeInTheDocument();
    expect(within(types).getByRole("option", { name: "task.observed" })).toBeInTheDocument();
    const items = within(screen.getByRole("list", { name: "Event timeline" })).getAllByRole("listitem");
    expect(items).toHaveLength(50);
    expect(items[0]).toHaveTextContent("task · task_9110");
    expect(items.at(-1)).toHaveTextContent("task · task_9061");
    expect(pager().getByRole("button", { name: "Newer" })).toBeDisabled();

    await user.click(pager().getByRole("button", { name: "Older" }));
    await screen.findByText("task · task_9060");
    expect(screen.queryByText("task · task_9061")).not.toBeInTheDocument();
    expect(requests()).toHaveLength(2);
    expect(requests()[1]!.params.get("cursor")).toBe(String(9061 * 3));
    expect(requests()[1]!.params.has("include_types")).toBe(false);

    await user.click(pager().getByRole("button", { name: "Newer" }));
    await screen.findByText("task · task_9110");
    expect(pager().getByRole("button", { name: "Newer" })).toBeDisabled();
    expect(screen.queryByText("task · task_9060")).not.toBeInTheDocument();
  });

  it("combines exact event type and text across history, and resets filters and pages on project change", async () => {
    const user = userEvent.setup();
    const events = timelineHistory(120);
    for (const event of events.slice(0, 60)) event.type = "task.observed";
    events[0] = { ...events[0]!, subject_id: "archived-approval" };
    events[1] = { ...events[1]!, type: "task.observed.extra", subject_id: "archived-approval-other-type" };
    events.push({ ...semanticEvent, project_id: "project_beta", id: "beta-event", type: "run.started", subject_id: "beta-subject", cursor: 2047 });
    const projects = ["alpha", "beta"].map((suffix) => ({
      id: `project_${suffix}`, name: suffix, version: 1, updated_at: semanticEvent.occurred_at, capabilities: ["*"],
    }));
    const { calls } = await renderPath("/timeline", { events, projects });
    await screen.findByText("task · task_120");
    await user.click(screen.getByRole("button", { name: "Older" }));
    await screen.findByText("task · task_70");
    const typeMenu = () => screen.getByRole("combobox", { name: "Event type" });
    await user.selectOptions(typeMenu(), "task.observed");
    await screen.findByText("task · task_60");
    expect(screen.getByRole("button", { name: "Newer" })).toBeDisabled();
    expect(within(typeMenu()).getByRole("option", { name: "task.observed.extra" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Filter events"), "archived-approval");
    expect(await screen.findByText("task · archived-approval")).toBeInTheDocument();
    const searchRequest = calls.filter((call) => call.url === "/api/v1/events").at(-1)!;
    expect(searchRequest.params.get("q")).toBe("archived-approval");
    expect(searchRequest.params.get("event_type")).toBe("task.observed");
    expect(searchRequest.params.has("cursor")).toBe(false);
    expect(screen.queryByText("task · archived-approval-other-type")).not.toBeInTheDocument();
    expect(screen.queryByText("task · task_60")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Older" })).toBeDisabled();

    await user.clear(screen.getByLabelText("Filter events"));
    await screen.findByText("task · task_60");
    await user.click(screen.getByRole("button", { name: "Older" }));
    await screen.findByText("task · archived-approval");
    await user.selectOptions(screen.getByLabelText("Project"), "project_beta");
    expect(await screen.findByText("task · beta-subject")).toBeInTheDocument();
    expect(screen.queryByText("task · archived-approval")).not.toBeInTheDocument();
    const betaRequests = calls.filter((call) => call.url === "/api/v1/events" && call.params.get("project_id") === "project_beta");
    expect(betaRequests).toHaveLength(1);
    expect(betaRequests[0]!.params.has("cursor")).toBe(false);
    expect(betaRequests[0]!.params.get("include_types")).toBe("true");
    expect(betaRequests[0]!.params.has("event_type")).toBe(false);
    expect(within(typeMenu()).getByRole("option", { name: "All event types", selected: true })).toBeInTheDocument();
    expect(within(typeMenu()).getByRole("option", { name: "run.started" })).toBeInTheDocument();
    expect(within(typeMenu()).queryByRole("option", { name: "task.observed" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Newer" })).toBeDisabled();
  });

  it("keeps an older timeline page stable during live activity and hides it on revocation", async () => {
    const user = userEvent.setup();
    const events = timelineHistory(51);
    const { calls } = await renderPath("/timeline", { events });
    await screen.findByText("task · task_51");
    await user.click(screen.getByRole("button", { name: "Older" }));
    await screen.findByText("task · task_1");
    const fetched = calls.filter((call) => call.url === "/api/v1/events").length;
    const socket = sockets().at(-1)!;
    vi.useFakeTimers();
    try {
      await act(async () => {
        socket.emitMessage({ type: "task.updated", cursor: 155, occurred_at: semanticEvent.occurred_at });
        await vi.advanceTimersByTimeAsync(STREAM_REFRESH_DELAY + 1);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(screen.getByText("task · task_1")).toBeInTheDocument();
    expect(calls.filter((call) => call.url === "/api/v1/events")).toHaveLength(fetched);
    act(() => socket.emitClose(4403));
    expect(await screen.findByText("Access denied")).toBeInTheDocument();
    expect(screen.queryByText("task · task_1")).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: semanticEvent.type })).not.toBeInTheDocument();
  });

  it("merges only live events of the selected type by occurrence time, breaking ties by cursor", async () => {
    const user = userEvent.setup();
    const events = timelineHistory(51);
    const { calls } = await renderPath("/timeline", { events });
    await screen.findByText("task · task_51");
    const typeMenu = screen.getByRole("combobox", { name: "Event type" });
    await user.selectOptions(typeMenu, semanticEvent.type);
    await waitFor(() => expect(calls.filter((call) => call.url === "/api/v1/events").at(-1)?.params.get("event_type")).toBe(semanticEvent.type));
    await screen.findByText("task · task_51");
    const fetched = calls.filter((call) => call.url === "/api/v1/events").length;
    const newest = { ...semanticEvent, id: "live-newest", subject_id: "newest", cursor: 155, occurred_at: "2026-07-27T12:00:00.000900Z" };
    const earlier = { ...newest, id: "live-earlier", subject_id: "earlier", cursor: 157, occurred_at: "2026-07-27T12:00:00.000100Z" };
    const tied = { ...earlier, id: "live-tie", subject_id: "tie", cursor: 158 };
    const late = { ...newest, id: "late", subject_id: "late", cursor: 160, occurred_at: "2026-07-01T12:00:00Z" };
    const unrelated = { ...newest, type: `${semanticEvent.type}.extra`, id: "other", subject_id: "other", cursor: 161 };
    events.push(newest, earlier, tied, late, unrelated);
    const socket = sockets().at(-1)!;
    act(() => {
      for (const event of [newest, earlier, tied, late, unrelated, newest]) {
        socket.emitMessage({ type: event.type, cursor: event.cursor, occurred_at: event.occurred_at, data: event });
      }
    });
    await screen.findByText("task · newest");
    const items = within(screen.getByRole("list", { name: "Event timeline" })).getAllByRole("listitem");
    expect(items).toHaveLength(50);
    expect(items.slice(0, 4).map((item) => within(item).getByRole("heading").textContent))
      .toEqual(["task · newest", "task · tie", "task · earlier", "task · task_51"]);
    expect(screen.queryByText("task · late")).not.toBeInTheDocument();
    expect(screen.queryByText("task · other")).not.toBeInTheDocument();
    expect(within(typeMenu).getByRole("option", { name: unrelated.type })).toBeInTheDocument();
    expect(calls.filter((call) => call.url === "/api/v1/events")).toHaveLength(fetched);
    await user.click(screen.getByRole("button", { name: "Older" }));
    expect(await screen.findByText("task · late")).toBeInTheDocument();
    expect(screen.getByText("task · task_4")).toBeInTheDocument();
    expect(screen.queryByText("task · task_5")).not.toBeInTheDocument();
  });

  it("refreshes one bounded page for a burst of incomplete stream notifications", async () => {
    const events = timelineHistory(51);
    const { calls } = await renderPath("/timeline", { events });
    await screen.findByText("task · task_51");
    events.push({ ...semanticEvent, id: "new-event", subject_id: "new-task", cursor: 160 });
    const socket = sockets().at(-1)!;
    act(() => {
      socket.emitMessage({ type: "task.updated", cursor: 159, occurred_at: semanticEvent.occurred_at });
      socket.emitMessage({ type: "task.updated", cursor: 160, occurred_at: semanticEvent.occurred_at });
    });
    expect(await screen.findByText("task · new-task")).toBeInTheDocument();
    const requests = calls.filter((call) => call.url === "/api/v1/events");
    expect(requests).toHaveLength(2);
    expect(requests[1]!.params.get("limit")).toBe("50");
    expect(within(screen.getByRole("list", { name: "Event timeline" })).getAllByRole("listitem")).toHaveLength(50);
  });

  it("keeps a live event received while the latest page is loading", async () => {
    let finishSnapshot!: () => void;
    const snapshot = new Promise<void>((resolve) => { finishSnapshot = resolve; });
    const request = vi.spyOn(api, "timeline").mockImplementationOnce(async () => {
      await snapshot;
      return { items: [semanticEvent] };
    });
    const incoming = { ...semanticEvent, id: "incoming", subject_id: "new-task", cursor: semanticEvent.cursor + 1 };
    await renderPath("/timeline", { events: [semanticEvent, incoming] });
    await waitFor(() => expect(request).toHaveBeenCalled());
    act(() => sockets().at(-1)!.emitMessage({
      type: incoming.type, cursor: incoming.cursor, occurred_at: incoming.occurred_at, data: incoming,
    }));
    await act(async () => {
      finishSnapshot();
      await snapshot;
    });
    await screen.findByText("task · task_1");
    expect(await screen.findByText("task · new-task")).toBeInTheDocument();
  });

  it("enables Older when an initially empty timeline grows past one page", async () => {
    const user = userEvent.setup();
    const events: SemanticEvent[] = [];
    await renderPath("/timeline", { events });
    await screen.findByText("No semantic events");
    const socket = sockets().at(-1)!;
    events.push(...timelineHistory(51));
    act(() => {
      for (const event of events) {
        socket.emitMessage({ type: event.type, cursor: event.cursor, occurred_at: event.occurred_at, data: event });
      }
    });
    await screen.findByText("task · task_51");
    expect(screen.queryByText("task · task_1")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Older" }));
    expect(await screen.findByText("task · task_1")).toBeInTheDocument();
  });

  it("navigates to the portfolio dashboard from the brand area and syncs the project selector", async () => {
    const user = userEvent.setup();
    const projectList: Project[] = [
      { id: "project_alpha", name: "Agent Room", version: 1, updated_at: semanticEvent.occurred_at, capabilities: ["*"] },
      { id: "project_beta", name: "Beta", version: 1, updated_at: semanticEvent.occurred_at, capabilities: ["*"] },
    ];
    const { calls } = await renderPath("/tasks", { projects: projectList });
    expect(await screen.findByRole("heading", { name: "Tasks & review" })).toBeInTheDocument();
    const brandLink = screen.getByRole("link", { name: /Agent Room/i });
    expect(brandLink).toHaveAttribute("href", "/portfolio");

    await user.click(brandLink);
    expect(await screen.findByRole("heading", { name: "Portfolio dashboard" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/portfolio");
    expect(brandLink).toHaveAttribute("aria-current", "page");
    expect(screen.getByLabelText("Project")).toHaveValue("__portfolio__");

    const beforeFocus = calls.length;
    await user.selectOptions(screen.getByLabelText("Project"), "project_beta");
    expect(await screen.findByRole("heading", { level: 1, name: "Beta" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/workspace");
    expect(window.location.search).toBe("?project=project_beta");
    await waitFor(() => expect(calls.slice(beforeFocus).some((call) =>
      call.url === "/api/v1/overview" && call.params.get("project_id") === "project_beta")).toBe(true));
    expect(calls.slice(beforeFocus).some((call) => call.url === "/api/v1/portfolio/overviews")).toBe(false);
    expect(screen.getByLabelText("Project")).toHaveValue("project_beta");

    await user.selectOptions(screen.getByLabelText("Project"), "__portfolio__");
    expect(await screen.findByRole("heading", { name: "Portfolio dashboard" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/portfolio");

    const nav = within(screen.getByRole("navigation", { name: "Primary navigation" }));
    expect(nav.getByRole("link", { name: /Portfolio/ })).toHaveAttribute("aria-current", "page");
    expect(nav.getByRole("link", { name: /Activity/ })).toBeInTheDocument();
    expect(nav.getByRole("link", { name: /Chat \(All\)/ })).toBeInTheDocument();
    expect(nav.queryByRole("link", { name: /Tasks & review/ })).not.toBeInTheDocument();

    // Selecting a project restores the full project sidebar navigation.
    await user.selectOptions(screen.getByLabelText("Project"), "project_beta");
    expect(await screen.findByRole("heading", { level: 1, name: "Beta" })).toBeInTheDocument();
    await user.click(within(screen.getByRole("navigation", { name: "Primary navigation" })).getByRole("link", { name: /Tasks & review/ }));
    expect(await screen.findByRole("heading", { name: "Tasks & review" })).toBeInTheDocument();
    expect(screen.getByLabelText("Project")).toHaveValue("project_beta");
  });

  it("returns to the sign-in threshold on 4401 stream expiry or 401 API response instead of showing Access denied", async () => {
    await renderPath("/timeline");
    await screen.findByText("task · task_1");
    const socket = sockets().at(-1)!;
    act(() => socket.emitClose(4401));
    expect(await screen.findByRole("heading", { name: "The work continues. The room remembers." })).toBeInTheDocument();
    expect(screen.queryByText("Access denied")).not.toBeInTheDocument();
    expect(window.location.pathname).toBe("/timeline");
    cleanup();

    await renderPath("/");
    await screen.findByRole("heading", { name: "What needs you now" });
    vi.stubGlobal("fetch", vi.fn(() =>
      Promise.resolve(Response.json({ title: "Unauthorized", status: 401 }, { status: 401 })),
    ));
    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("heading", { name: "The work continues. The room remembers." })).toBeInTheDocument();
    expect(screen.queryByText("Access denied")).not.toBeInTheDocument();
  });

  it("groups recently active projects first in the selector and navigates from the What landed portfolio feed", async () => {
    const user = userEvent.setup();
    const recentIso = new Date().toISOString();
    const oldIso = "2025-01-01T00:00:00Z";
    const projectList: Project[] = [
      { id: "project_alpha", name: "Alpha Quiet", version: 1, updated_at: oldIso, capabilities: ["*"] },
      { id: "project_beta", name: "Beta Active", version: 1, updated_at: oldIso, last_activity_at: recentIso, capabilities: ["*"] },
    ];
    const activityItems: PortfolioActivityItem[] = [
      {
        id: "ev-act-1",
        cursor: 99,
        project_id: "project_beta",
        project_name: "Beta Active",
        type: "evidence.created",
        subject_type: "evidence",
        subject_id: "evidence-1",
        actor_id: "agent_codex",
        occurred_at: recentIso,
        kind: "acceptance",
        summary: "Signed build passed all native checks",
        task_id: "task-7",
      },
    ];
    const { calls } = await renderPath("/portfolio", { projects: projectList, portfolioActivity: activityItems });

    expect(await screen.findByRole("heading", { name: /What landed/i })).toBeInTheDocument();
    expect(await screen.findByText("Signed build passed all native checks")).toBeInTheDocument();

    const select = screen.getByLabelText("Project");
    const groups = Array.from(select.querySelectorAll("optgroup")).map((group) => group.label);
    expect(groups).toEqual(["Active recently", "All projects"]);
    const activeOptions = Array.from(select.querySelectorAll('optgroup[label="Active recently"] option')).map((opt) => opt.textContent);
    expect(activeOptions).toEqual(["Beta Active"]);

    await user.click(screen.getByRole("button", { name: "24h" }));
    await waitFor(() => {
      expect(calls.some((call) => call.url === "/api/v1/portfolio/activity" && call.params.get("window") === "24h")).toBe(true);
    });

    await user.click(screen.getByRole("button", { name: /Signed build passed all native checks/i }));
    expect(await screen.findByRole("heading", { level: 1, name: "Beta Active" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/workspace");
    expect(window.location.search).toBe("?project=project_beta&task=task-7");
  });

  it("interleaves narrated work with chat and switches between room views and scopes", async () => {
    const user = userEvent.setup();
    const { container, calls } = await renderPath("/chat");
    const room = await screen.findByRole("region", { name: "Room conversation and narrated work" });
    const text = () => room.textContent ?? "";
    await within(room).findByText("I found one review that needs your attention.");
    expect(within(room).getByText(/moved Wave 3 API gate to review/)).toBeInTheDocument();
    expect(within(room).getByText(/posted test result evidence: All 145 API tests pass/)).toBeInTheDocument();
    expect(text().indexOf("I found one review")).toBeLessThan(text().indexOf("Wave 3 API gate"));
    expect(text().indexOf("Wave 3 API gate")).toBeLessThan(text().indexOf("All 145 API tests"));
    expect(within(room).queryByText(/Beta lane is green/)).not.toBeInTheDocument();
    expect(container.querySelectorAll(".room-work")).toHaveLength(2);
    expect(container.querySelector(".room-work--attention")).toHaveTextContent("Wave 3 API gate");
    expect(container.querySelector(".room-work--evidence")).toHaveTextContent("All 145 API tests");
    expect(screen.getByRole("button", { name: "Work + Chat" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "This project" })).toHaveAttribute("aria-pressed", "true");
    const roomCall = calls.find((call) => call.url === "/api/v1/portfolio/activity");
    expect(Object.fromEntries(roomCall?.params ?? [])).toEqual({ window: "7d", limit: "60", project_id: "project_alpha" });
    expect(screen.getByText(/One room for the whole fleet: Claude, Codex, Antigravity, Pip/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Speak/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Ambient voice" })).not.toBeInTheDocument();
    expect((await axe(container)).violations).toEqual([]);

    await user.click(screen.getByRole("button", { name: "All projects" }));
    const portfolioRoom = await screen.findByRole("region", { name: "Room conversation and narrated work" });
    expect(await within(portfolioRoom).findByText("Beta lane is green; handing off the release notes.")).toBeInTheDocument();
    expect(within(portfolioRoom).getByText("Beta Lab")).toHaveClass("room-project");
    expect(calls.filter((call) => call.url === "/api/v1/portfolio/activity").at(-1)?.params.has("project_id")).toBe(false);
    expect(screen.getByText(/Posts to Agent Room\./)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Chat only" }));
    const chats = await screen.findByRole("region", { name: "Room messages" });
    await within(chats).findByText(/Beta lane is green/);
    expect(within(chats).queryByText(/Wave 3 API gate/)).not.toBeInTheDocument();
    expect(container.querySelectorAll(".room-work")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "This project" }));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Room messages" })).queryByText(/Beta lane/)).not.toBeInTheDocument());
    expect(await screen.findByText("Pip · Hermes agent")).toBeInTheDocument();
    expect(calls.some((call) => call.url === "/api/v1/chat/messages" && call.init?.method !== "POST")).toBe(true);
    expect((await axe(container)).violations).toEqual([]);
  });

  it("speaks room entries on demand and runs opt-in ambient voice from the top bar", async () => {
    const speech = installSpeech();
    try {
      const user = userEvent.setup();
      const { container, calls } = await renderPath("/chat");
      await screen.findByText("I found one review that needs your attention.");
      const controls = screen.getByRole("group", { name: "Ambient voice" });
      const toggle = within(controls).getByRole("button", { name: "Listen" });
      expect(toggle).toHaveAttribute("aria-pressed", "false");
      expect(within(controls).queryByText("Voice options")).not.toBeInTheDocument();
      expect(speech.spoken).toHaveLength(0);

      await user.click(screen.getByRole("button", { name: "Speak Claude's update" }));
      expect(speech.last()?.text).toBe("In Agent Room, Claude moved Wave 3 API gate to review.");
      expect(within(controls).getByText("Claude")).toHaveClass("voice-now");
      await user.click(screen.getByRole("button", { name: "Speak Pip's message" }));
      expect(speech.last()?.text).toBe("Pip in Agent Room: I found one review that needs your attention.");
      await user.click(screen.getByRole("button", { name: "Test Codex voice" }));
      expect(speech.last()?.text).toBe("This is Codex, speaking in Agent Room.");
      expect(speech.synth.cancel).toHaveBeenCalledTimes(2);
      await user.click(within(controls).getByRole("button", { name: "Skip" }));
      expect(within(controls).queryByRole("button", { name: "Skip" })).not.toBeInTheDocument();
      expect(calls.some((call) => call.url === "/api/v1/portfolio/activity" && call.params.get("window") === "24h")).toBe(false);

      await user.click(toggle);
      expect(within(controls).getByRole("button", { name: "Listen" })).toHaveAttribute("aria-pressed", "true");
      expect(speech.last()?.text).toBe("Ambient voice on.");
      expect(within(controls).getByText("Agent Room")).toHaveClass("voice-now");
      await waitFor(() => expect(calls.some((call) => call.url === "/api/v1/portfolio/activity" &&
        call.params.get("window") === "24h" && call.params.get("limit") === "20" && !call.params.has("project_id"))).toBe(true));
      // Let the first feed page land: it primes the engine, so everything up to its newest cursor counts as heard.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      act(() => speech.finish());
      expect(within(controls).getByText("Listening")).toHaveClass("voice-now");

      const socket = sockets().at(-1);
      act(() => socket?.emitOpen());
      const frame = (id: string, type: string, actor: string, resource: Record<string, unknown>, cursor = 100) => {
        const occurred = new Date().toISOString();
        return { cursor, type, occurred_at: occurred, data: {
          id, cursor, project_id: "project_alpha", type, subject_type: type.split(".")[0], subject_id: id,
          actor_id: actor, occurred_at: occurred, payload: { resource },
        } };
      };
      const spokenBefore = speech.spoken.length;
      act(() => socket?.emitMessage(frame("event_replayed", "chat_message.created", "agent_codex", { body: "Replayed history" }, 50)));
      act(() => socket?.emitMessage(frame("event_observed", "agent.observed", "agent_claude", { status: "active" })));
      act(() => socket?.emitMessage(frame("event_own", "chat_message.created", "human_operator", { body: "My own note" })));
      act(() => socket?.emitMessage(frame("event_progress", "task.working", "agent_claude", { title: "Wave 3 API gate" })));
      expect(speech.spoken).toHaveLength(spokenBefore);
      act(() => socket?.emitMessage(frame("event_live", "chat_message.created", "agent_codex", { body: "Lane 2 is ready for review." })));
      expect(speech.last()?.text).toBe("Codex in Agent Room: Lane 2 is ready for review.");
      act(() => socket?.emitMessage(frame("event_live", "chat_message.created", "agent_codex", { body: "Lane 2 is ready for review." })));
      expect(speech.spoken).toHaveLength(spokenBefore + 1);

      const menu = within(controls).getByText("Voice options").closest("details");
      await user.click(within(controls).getByText("Voice options"));
      expect(menu).toHaveProperty("open", true);
      await user.click(screen.getByRole("heading", { name: "Chat" }));
      expect(menu).toHaveProperty("open", false);
      await user.click(within(controls).getByText("Voice options"));
      await user.click(within(controls).getByRole("button", { name: "Chat & decisions" }));
      await user.keyboard("{Escape}");
      expect(menu).toHaveProperty("open", false);
      expect(within(controls).getByText("Voice options")).toHaveFocus();
      await user.click(within(controls).getByText("Voice options"));
      await user.keyboard("a");
      await user.click(document.body);
      await user.click(within(controls).getByText("Voice options"));
      await user.click(within(controls).getByRole("button", { name: "All progress" }));
      await user.click(within(controls).getByRole("button", { name: "This project" }));
      expect(within(controls).getByRole("button", { name: "All progress" })).toHaveAttribute("aria-pressed", "true");
      await user.selectOptions(within(controls).getByLabelText("Claude"), "urn:voice:Daniel");
      expect(within(controls).getByLabelText("Copilot")).toBeInTheDocument();
      expect(within(controls).getByLabelText("OpenCode")).toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem(VOICE_STORAGE_KEY) ?? "{}")).toEqual({
        enabled: true,
        mode: "all",
        scope: "project",
        enginePreference: "auto",
        overrides: { agent_claude: "urn:voice:Daniel" },
        serverOverrides: {},
      });
      await waitFor(() => expect(calls.filter((call) => call.url === "/api/v1/portfolio/activity" && call.params.get("window") === "24h").at(-1)?.params.get("project_id")).toBe("project_alpha"));
      expect((await axe(container)).violations).toEqual([]);

      await user.click(within(controls).getByRole("button", { name: "Stop speaking" }));
      expect(within(controls).getByRole("button", { name: "Stop speaking" })).toBeDisabled();
      const lastPoll = calls.filter((call) => call.url === "/api/v1/portfolio/activity" && call.params.get("window") === "24h").at(-1);
      await user.click(within(controls).getByRole("button", { name: "Mute" }));
      expect(within(controls).getByRole("button", { name: "Listen" })).toHaveAttribute("aria-pressed", "false");
      expect(lastPoll?.init?.signal?.aborted).toBe(true);
      expect(within(controls).queryByText("Voice options")).not.toBeInTheDocument();
    } finally {
      cleanup();
      speech.restore();
    }
  });

  it("polls recent activity every 15 seconds only while ambient voice is listening", async () => {
    const speech = installSpeech();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const feed = [...roomActivity];
      await renderPath("/", { portfolioActivity: feed });
      await screen.findByRole("heading", { name: "What needs you now" });
      const poll = vi.spyOn(api, "portfolioActivity");
      const polls = () => poll.mock.calls.filter(([window]) => window === "24h");
      await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_POLL_INTERVAL * 2); });
      expect(polls()).toHaveLength(0);

      poll.mockRejectedValueOnce(new Error("Activity feed offline"));
      await user.click(screen.getByRole("button", { name: "Listen" }));
      await waitFor(() => expect(polls()).toHaveLength(1));
      act(() => speech.finish());
      await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_POLL_INTERVAL); });
      await waitFor(() => expect(polls()).toHaveLength(2));
      expect(polls()[1]).toEqual(["24h", 20, expect.any(AbortSignal), undefined]);
      feed.unshift({
        ...roomActivity[3]!, id: "activity_fresh", cursor: 77, actor_id: "agent_claude",
        occurred_at: new Date().toISOString(), summary: "Gate evidence is attached.",
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_POLL_INTERVAL); });
      await waitFor(() => expect(polls()).toHaveLength(3));
      await waitFor(() => expect(speech.texts()).toEqual(["Ambient voice on.", "Claude in Agent Room: Gate evidence is attached."]));

      await user.click(screen.getByRole("button", { name: "Listen", pressed: true }));
      await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_POLL_INTERVAL * 3); });
      expect(polls()).toHaveLength(3);
    } finally {
      vi.useRealTimers();
      cleanup();
      speech.restore();
    }
  });

  it("renders the live Activity dashboard with voice stage, rhythm chart, fleet filters, and portfolio chat nav", async () => {
    const speech = installSpeech();
    try {
      const user = userEvent.setup();
      const projectList: Project[] = [
        { id: "project_alpha", name: "Agent Room", version: 1, updated_at: semanticEvent.occurred_at, last_activity_at: new Date().toISOString(), capabilities: ["*"] },
        { id: "project_beta", name: "Beta Lab", version: 1, updated_at: semanticEvent.occurred_at, capabilities: ["*"] },
      ];
      const nowIso = new Date().toISOString();
      const feed: PortfolioActivityItem[] = [
        {
          id: "act_1", cursor: 91, project_id: "project_alpha", project_name: "Agent Room",
          type: "chat_message.created", subject_type: "chat_message", subject_id: "m1",
          actor_id: "agent_claude", occurred_at: nowIso, summary: "Build is green across all suites.",
        },
        {
          id: "act_2", cursor: 90, project_id: "project_beta", project_name: "Beta Lab",
          type: "evidence.created", kind: "test_result", subject_type: "evidence", subject_id: "e1",
          actor_id: "agent_codex", occurred_at: nowIso, summary: "202 tests verified cleanly.",
        },
      ];
      const { container, calls } = await renderPath("/activity", { projects: projectList, portfolioActivity: feed });
      expect(await screen.findByRole("heading", { name: "Activity dashboard" })).toBeInTheDocument();
      // Uses the single batched portfolio overviews endpoint instead of N+1 per-project overview requests.
      expect(calls.filter((call) => call.url === "/api/v1/portfolio/overviews")).toHaveLength(1);
      expect(calls.filter((call) => call.url === "/api/v1/overview")).toHaveLength(0);
      expect(screen.getByLabelText("Project")).toHaveValue("__portfolio__");
      expect(screen.getByRole("region", { name: "Live voice stage" })).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Activity rhythm" })).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Fleet activity breakdown" })).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Most active projects" })).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Portfolio distribution" })).toBeInTheDocument();
      // Keeps agent chatter prose off the telemetry screen.
      expect(screen.queryByText("Build is green across all suites.")).not.toBeInTheDocument();
      expect(screen.queryByText("202 tests verified cleanly.")).not.toBeInTheDocument();

      // Entering Stage view fills the browser window (without OS fullscreen takeover) and focuses strictly on stats + waveform.
      const requestFullscreen = vi.fn(() => Promise.resolve());
      Object.defineProperty(document.documentElement, "requestFullscreen", { value: requestFullscreen, configurable: true, writable: true });
      await user.click(screen.getByRole("button", { name: "Stage view" }));
      const stage = await screen.findByRole("region", { name: "Full-window real-time activity stage" });
      expect(requestFullscreen).not.toHaveBeenCalled();
      expect(window.location.search).toContain("stage=1");
      expect(within(stage).getByRole("region", { name: "Full-window live voice stage" })).toBeInTheDocument();
      expect(within(stage).getByRole("region", { name: "Activity rhythm" })).toBeInTheDocument();
      expect(within(stage).getByRole("region", { name: "Fleet activity breakdown" })).toBeInTheDocument();
      expect(within(stage).queryByText("Build is green across all suites.")).not.toBeInTheDocument();
      expect((await axe(container)).violations).toEqual([]);
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("region", { name: "Full-window real-time activity stage" })).not.toBeInTheDocument();
      expect(window.location.search).not.toContain("stage=1");

      // Re-entering and exiting via the Exit stage button works as well.
      await user.click(screen.getByRole("button", { name: "Stage view" }));
      expect(await screen.findByRole("region", { name: "Full-window real-time activity stage" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Exit stage" }));
      expect(screen.queryByRole("region", { name: "Full-window real-time activity stage" })).not.toBeInTheDocument();

      // Clicking Chat (All) in Portfolio nav keeps All projects selected and scopes Chat to all projects.
      await user.click(within(screen.getByRole("navigation", { name: "Primary navigation" })).getByRole("link", { name: /Chat \(All\)/ }));
      expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
      expect(screen.getByLabelText("Project")).toHaveValue("__portfolio__");
      expect(screen.getByRole("button", { name: "All projects", pressed: true })).toBeInTheDocument();
      expect((await axe(container)).violations).toEqual([]);
    } finally {
      cleanup();
      speech.restore();
    }
  });

  it("keeps portfolio summaries through a 503 but clears missing and denied entries", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const batch = vi.spyOn(api, "portfolioOverviews");
      await renderPath("/portfolio");
      const summary = /Agent Room.*1 tasks/;
      await screen.findByRole("button", { name: summary });
      batch.mockRejectedValueOnce(new ApiError({ status: 503, title: "Unavailable" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(screen.getByRole("button", { name: summary })).toBeInTheDocument();
      expect(screen.getByText(/Showing previous results/)).toBeInTheDocument();
      batch.mockResolvedValueOnce({ items: {} });
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(screen.getByText("Summary unavailable")).toBeInTheDocument();
      expect(screen.queryByText(/Showing previous results/)).not.toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(screen.getByRole("button", { name: summary })).toBeInTheDocument();
      batch.mockRejectedValueOnce(new ApiError({ status: 403, title: "Denied" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(screen.getByText("Summary access restricted")).toBeInTheDocument();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("recovers Activity coverage after a 429 and retains it during a failed refresh", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const batch = vi.spyOn(api, "portfolioOverviews")
        .mockRejectedValueOnce(new ApiError({ status: 429, title: "Rate limited" }))
        .mockResolvedValueOnce({ items: { project_alpha: {
          project_id: "project_alpha", counts: { task: 1 }, event_cursor: 42, generated_at: semanticEvent.occurred_at,
          coordination: {
            complete: true, truncated: false, items: [],
            counts: { running_work: 1, agent_presence: 0, unfinished_tasks: 1, blocked_tasks: 0, canonical_blocked_tasks: 0, source_blocked_tasks: 0, requests: 0, reviews: 0, human_escalations: 0, human_approvals: 0 },
          },
        } } })
        .mockRejectedValueOnce(new ApiError({ status: 503, title: "Unavailable" }))
        .mockRejectedValueOnce(new ApiError({ status: 403, title: "Forbidden" }));
      await renderPath("/activity");
      await screen.findByText(/Retrying in one minute/);
      await act(async () => { await vi.advanceTimersByTimeAsync(55_000); });
      expect(batch).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(screen.getByRole("img", { name: /1 active, 0 quiet, 0 unknown/ })).toBeInTheDocument();
      expect(screen.queryByText(/Retrying in one minute/)).not.toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(screen.getByRole("img", { name: /1 active, 0 quiet, 0 unknown/ })).toBeInTheDocument();
      expect(screen.getByText(/Retrying in one minute/)).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(batch).toHaveBeenCalledTimes(4);
      expect(screen.getByRole("img", { name: /0 active, 0 quiet, 1 unknown/ })).toBeInTheDocument();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("finishes a slow Activity load and coalesces bursts into one follow-up", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let finish!: () => void;
      const slow = new Promise<void>((resolve) => { finish = resolve; });
      const feed = vi.spyOn(api, "portfolioActivity").mockImplementationOnce(async () => {
        await slow;
        return { items: [] };
      });
      await renderPath("/activity");
      await screen.findByRole("heading", { name: "Activity dashboard" });
      const signal = feed.mock.calls[0]![2]!;
      for (let i = 0; i < 6; i++) {
        window.dispatchEvent(new CustomEvent(STREAM_EVENT, { detail: { type: "task.updated" } }));
        await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      }
      expect(signal.aborted).toBe(false);
      expect(feed).toHaveBeenCalledTimes(1);
      await act(async () => { finish(); await slow; });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(feed).toHaveBeenCalledTimes(2);
      cleanup();
      expect(feed.mock.calls[1]![2]!.aborted).toBe(true);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("ignores stream lifecycle noise and refreshes during sustained activity", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { calls } = await renderPath("/activity");
      await screen.findByRole("heading", { name: "Activity dashboard" });
      const requests = () => calls.filter((call) => call.url === "/api/v1/portfolio/activity").length;
      const send = (type: string) => window.dispatchEvent(new CustomEvent(STREAM_EVENT, { detail: { type } }));
      const initial = requests();
      send("heartbeat");
      send("stream_connected");
      await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
      expect(requests()).toBe(initial);
      send("task.created");
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      send("task.updated");
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      expect(requests()).toBe(initial + 1);
      send("task.updated");
      cleanup();
      await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
      expect(requests()).toBe(initial + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([403, 404])("stops voice config retries on %i even when listening starts", async (status) => {
    const speech = installSpeech();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const cfg = vi.spyOn(api, "voiceConfig").mockRejectedValue(new ApiError({ title: "Unavailable", status }));
      await renderPath("/");
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await user.click(await screen.findByRole("button", { name: "Listen" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_CONFIG_RETRY_DELAYS[1]); });
      expect(cfg).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      vi.useRealTimers();
      speech.restore();
    }
  });

  it("retries a transient voice error immediately when listening starts without duplicating the timer", async () => {
    const speech = installSpeech();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const cfg = vi.spyOn(api, "voiceConfig")
        .mockRejectedValueOnce(new ApiError({ title: "Offline", status: 503 }))
        .mockResolvedValue({ enabled: false, voices: [], format: "" });
      await renderPath("/");
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await user.click(await screen.findByRole("button", { name: "Listen" }));
      expect(cfg).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_CONFIG_RETRY_DELAYS[1]); });
      expect(cfg).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      vi.useRealTimers();
      speech.restore();
    }
  });

  it("cancels pending voice configuration retries on unmount", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const cfg = vi.spyOn(api, "voiceConfig").mockRejectedValue(new Error("Offline"));
      await renderPath("/");
      await waitFor(() => expect(cfg).toHaveBeenCalledTimes(1));
      cleanup();
      await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_CONFIG_RETRY_DELAYS[1]); });
      expect(cfg).toHaveBeenCalledTimes(1);
      expect(cfg.mock.calls[0]?.[0]?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers server Neural TTS after a transient 429 on /api/v1/voice/config", async () => {
    const speech = installSpeech();
    const prevAudioContext = (window as unknown as { AudioContext?: unknown }).AudioContext;
    class MockAudioContext {
      state = "running";
      destination = {};
      createBuffer = () => ({});
      createBufferSource = () => ({ buffer: null, connect: vi.fn(), start: vi.fn(), stop: vi.fn(), onended: null });
      resume = () => Promise.resolve();
    }
    (window as unknown as { AudioContext?: unknown }).AudioContext = MockAudioContext;
    window.localStorage.setItem(VOICE_STORAGE_KEY, JSON.stringify({ enabled: true, mode: "decisions", scope: "all", enginePreference: "auto" }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const cfg = vi.spyOn(api, "voiceConfig")
        .mockRejectedValueOnce(new ApiError({ title: "Request rate exceeded", status: 429 }))
        .mockResolvedValue({ enabled: true, voices: ["Harper", "Preston", "Juniper"], format: "mp3" });
      await renderPath("/activity");
      expect(await screen.findByRole("heading", { name: "Activity dashboard" })).toBeInTheDocument();
      await waitFor(() => expect(cfg).toHaveBeenCalledTimes(1));
      // Before retry succeeds, Neural TTS is not yet active and the stage falls back to Browser voice.
      expect(screen.getByText("Browser voice")).toBeInTheDocument();

      await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_CONFIG_RETRY_DELAYS[0]); });
      await waitFor(() => expect(cfg).toHaveBeenCalledTimes(2));
      expect(await screen.findByText("Neural TTS")).toBeInTheDocument();

      // Once loaded, no further background config retries run.
      await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_CONFIG_RETRY_DELAYS[1] * 2); });
      expect(cfg).toHaveBeenCalledTimes(2);
    } finally {
      window.localStorage.removeItem(VOICE_STORAGE_KEY);
      (window as unknown as { AudioContext?: unknown }).AudioContext = prevAudioContext;
      vi.useRealTimers();
      cleanup();
      speech.restore();
    }
  });
});
