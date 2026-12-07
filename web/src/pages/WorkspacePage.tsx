import { Component, Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api/client";
import type { Claim, CoordinationRequest, PortfolioActivityItem, PortfolioActivityWindow, Task } from "../api/types";
import { useAuth } from "../auth/AuthContext";
import { ActionFeedback, RelativeTime, SourceFreshness, StatusPill, hasCapability } from "../components/Common";
import { useStream } from "../stream/StreamContext";
import { loadPortfolio, PORTFOLIO_PAGE_SIZE, portfolioRegions, portfolioSignals, projectRegion, taskWaveId, waveRollups, type PortfolioEntry, type PortfolioRegion, type PortfolioSignal } from "../workspace/data";
import { useWorkspace } from "../workspace/useWorkspace";

const SceneCanvas = lazy(() => import("../workspace/SceneCanvas").then(({ SceneCanvas }) => ({ default: SceneCanvas })));

class SceneBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <div className="workspace-scene__fallback" role="status">The spatial view is unavailable. Your projects, tasks, and evidence remain available below.</div> : this.props.children;
  }
}

function useReducedMotion() {
  const [reduced, setReduced] = useState(() => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!media) return;
    const update = () => setReduced(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return reduced;
}

function workspacePath(projectId: string | null, taskId: string | null): string {
  const params = new URLSearchParams();
  if (projectId) params.set("project", projectId);
  if (taskId) params.set("task", taskId);
  const query = params.toString();
  return query ? `/workspace?${query}` : "/workspace";
}

function replaceAddress(path: string) {
  window.history.replaceState({}, "", path);
}

const ACTIVITY_WINDOWS: { value: PortfolioActivityWindow; label: string }[] = [
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
];

function activityKindLabel(item: PortfolioActivityItem): string {
  if (item.type === "evidence.created") return item.kind ? `evidence · ${item.kind}` : "evidence";
  if (item.type === "chat_message.created") return "chat";
  if (item.type === "task.transitioned") return item.status ? `task → ${item.status}` : "task transition";
  if (item.type === "task.created") return "task created";
  if (item.type === "task.claimed") return "task claimed";
  if (item.type === "task.observed") return "source task";
  if (item.type.startsWith("coordination_request.")) return item.kind ? `request · ${item.kind}` : "request";
  if (item.type.startsWith("approval.")) return "approval";
  if (item.type.startsWith("claim.")) return "review";
  return item.type.replace(/[._]/g, " ");
}

export interface WorkspacePageProps {
  mode?: "portfolio" | "project";
  navigate?: (to: string, replace?: boolean) => void;
}

export function WorkspacePage({ mode, navigate }: WorkspacePageProps = {}) {
  const { projects, projectId, setProjectId, session } = useAuth();
  const stream = useStream();
  const reducedMotion = useReducedMotion();
  const [localMode, setLocalMode] = useState<"portfolio" | "project">(() =>
    window.location.pathname === "/portfolio" ? "portfolio" : "project",
  );
  const activeMode = mode ?? localMode;
  const isPortfolio = activeMode === "portfolio";
  const [focusId, setFocusId] = useState<string | null>(() => new URLSearchParams(window.location.search).get("project"));
  const [taskId, setTaskId] = useState<string | null>(() => new URLSearchParams(window.location.search).get("task"));
  const explicitProject = focusId ? projects.find((project) => project.id === focusId) ?? null : null;
  const unauthorizedProject = !isPortfolio && projects.length > 0 && Boolean(focusId) && !explicitProject;
  const focusedProject = isPortfolio ? null : (focusId ? explicitProject : (projects.find((project) => project.id === projectId) ?? null));
  const contextId = focusedProject?.id ?? null;
  const workspace = useWorkspace(contextId);
  const snapshot = workspace.snapshot?.project_id === contextId ? workspace.snapshot : null;
  const resources = snapshot?.resources;
  const selected = focusedProject ? resources?.tasks.find((task) => task.id === taskId) : null;
  const [directory, setDirectory] = useState<Record<string, PortfolioEntry>>({});
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [activityWindow, setActivityWindow] = useState<PortfolioActivityWindow>("7d");
  const [activity, setActivity] = useState<PortfolioActivityItem[]>([]);
  const [activityLoading, setActivityLoading] = useState(false);
  const [activityError, setActivityError] = useState<string | null>(null);
  const activityWindowRef = useRef<PortfolioActivityWindow>(activityWindow);
  const activityControllerRef = useRef<AbortController | null>(null);
  const [region, setRegion] = useState<PortfolioRegion | null>(null);
  const [regionPage, setRegionPage] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [responseText, setResponseText] = useState("");
  const [requestAction, setRequestAction] = useState<{ action: "respond" | "resolve" | "cancel"; request: CoordinationRequest; body: string } | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [review, setReview] = useState<{ claim: Claim; decision: "accepted" | "rejected" } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  const confirmationTrigger = useRef<HTMLElement | null>(null);
  const initialized = useRef(false);
  const previousMode = useRef(isPortfolio);
  const previousProject = useRef(projectId);
  const pendingTransition = useRef(false);
  const actionGeneration = useRef(0);
  const capabilities = focusedProject?.capabilities ?? [];

  const goTo = useCallback((to: string, replace = false) => {
    if (navigate) {
      navigate(to, replace);
    } else {
      window.history[replace ? "replaceState" : "pushState"]({}, "", to);
      setLocalMode(to.startsWith("/portfolio") ? "portfolio" : "project");
    }
  }, [navigate]);

  useEffect(() => {
    if (!review && !requestAction) return;
    confirmation.current?.focus();
  }, [review, requestAction]);

  const dismissConfirmation = () => {
    setReview(null);
    setRequestAction(null);
    if (confirmationTrigger.current?.isConnected) confirmationTrigger.current.focus();
  };

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const loadActivity = useCallback((windowValue: PortfolioActivityWindow, initial: boolean) => {
    activityControllerRef.current?.abort();
    const request = new AbortController();
    activityControllerRef.current = request;
    if (initial) setActivityLoading(true);
    void api.portfolioActivity(windowValue, 24, request.signal).then((page) => {
      if (!request.signal.aborted) {
        setActivity(page.items);
        setActivityError(null);
        setActivityLoading(false);
      }
    }).catch((caught: unknown) => {
      if (!request.signal.aborted) {
        setActivityError(caught instanceof Error ? caught.message : "Recent activity is unavailable.");
        setActivityLoading(false);
      }
    });
  }, []);

  useEffect(() => {
    const targets = isPortfolio ? projects : (focusedProject ? [focusedProject] : []);
    if (!targets.length) {
      if (isPortfolio) {
        setDirectory({});
        setDirectoryError(null);
        setActivity([]);
        setActivityError(null);
        setActivityLoading(false);
      }
      return;
    }
    let controller = new AbortController();
    const refresh = () => {
      controller.abort();
      controller = new AbortController();
      const request = controller;
      void loadPortfolio(targets, request.signal).then((next) => {
        if (!request.signal.aborted) {
          setDirectory((previous) => (isPortfolio ? next : { ...previous, ...next }));
          setDirectoryError(null);
        }
      }).catch((caught: unknown) => {
        if (!request.signal.aborted) setDirectoryError(caught instanceof Error ? caught.message : "Project summaries are unavailable.");
      });
      if (isPortfolio) {
        loadActivity(activityWindowRef.current, false);
      }
    };
    refresh();
    const interval = window.setInterval(refresh, 60_000);
    return () => {
      controller.abort();
      activityControllerRef.current?.abort();
      window.clearInterval(interval);
    };
  }, [isPortfolio, projects, focusedProject, loadActivity]);

  useEffect(() => {
    activityWindowRef.current = activityWindow;
    if (!isPortfolio || projects.length === 0) return;
    loadActivity(activityWindow, true);
    return () => { activityControllerRef.current?.abort(); };
  }, [activityWindow, isPortfolio, projects.length, loadActivity]);

  useEffect(() => {
    if (previousMode.current !== isPortfolio) {
      previousMode.current = isPortfolio;
      if (pendingTransition.current) {
        pendingTransition.current = false;
        return;
      }
      if (isPortfolio) {
        setFocusId(null);
        setTaskId(null);
        setRequestId(null);
        setQuery("");
      } else {
        const params = new URLSearchParams(window.location.search);
        setFocusId(params.get("project"));
        setTaskId(params.get("task"));
        setRequestId(null);
        setQuery("");
      }
    }
  }, [isPortfolio]);

  useEffect(() => {
    if (!initialized.current) {
      initialized.current = true;
      if (!isPortfolio && explicitProject && explicitProject.id !== projectId) {
        previousProject.current = explicitProject.id;
        setProjectId(explicitProject.id);
        return;
      }
    } else if (!isPortfolio && previousProject.current !== projectId && projectId) {
      setFocusId(projectId);
      setTaskId(null);
      setRequestId(null);
      setQuery("");
      replaceAddress(workspacePath(projectId, null));
    }
    previousProject.current = projectId;
  }, [explicitProject, isPortfolio, projectId, setProjectId]);

  useEffect(() => {
    setReview(null);
    setRequestAction(null);
    setResponseText("");
    setBusy(false);
    setMessage(null);
    setActionError(null);
    return () => { actionGeneration.current += 1; };
  }, [contextId, taskId, requestId]);

  const selectProject = useCallback((id: string) => {
    if (!projects.some((project) => project.id === id)) return;
    pendingTransition.current = true;
    setProjectId(id);
    setFocusId(id);
    setTaskId(null);
    setRequestId(null);
    setQuery("");
    goTo(workspacePath(id, null));
  }, [goTo, projects, setProjectId]);

  const selectTask = useCallback((id: string) => {
    setTaskId(id);
    setRequestId(null);
    replaceAddress(workspacePath(isPortfolio ? null : (focusId ?? projectId), id));
    heading.current?.focus();
  }, [focusId, isPortfolio, projectId]);

  const back = useCallback(() => {
    pendingTransition.current = true;
    setFocusId(null);
    setTaskId(null);
    setRequestId(null);
    setQuery("");
    goTo("/portfolio");
  }, [goTo]);

  const perform = async (operation: () => Promise<unknown>, success: string) => {
    const generation = actionGeneration.current;
    setBusy(true);
    setActionError(null);
    setMessage(null);
    try {
      await operation();
      if (generation !== actionGeneration.current) return;
      setMessage(success);
      await workspace.refresh();
    } catch (caught) {
      if (generation !== actionGeneration.current) return;
      setActionError(caught instanceof Error ? caught.message : "The action could not be completed.");
    } finally { if (generation === actionGeneration.current) setBusy(false); }
  };

  const normalizedQuery = query.trim().toLowerCase();
  const matchingProjects = projects.filter((project) => project.name.toLowerCase().includes(normalizedQuery) && (!region || projectRegion(directory[project.id]?.overview, now) === region)).sort((a, b) => a.id.localeCompare(b.id));
  const pageCount = Math.max(1, Math.ceil(matchingProjects.length / PORTFOLIO_PAGE_SIZE));
  const displayedPage = Math.min(regionPage, pageCount - 1);
  const visibleProjects = !normalizedQuery && !region && projects.length > PORTFOLIO_PAGE_SIZE ? [] : matchingProjects.slice(displayedPage * PORTFOLIO_PAGE_SIZE, (displayedPage + 1) * PORTFOLIO_PAGE_SIZE);
  const scopedProjects = isPortfolio ? projects : (focusedProject ? [focusedProject] : []);
  const signals = portfolioSignals(scopedProjects, directory);
  const coordination = signals.filter((item) => !item.human_escalation);
  const escalations = signals.filter((item) => item.human_escalation);
  const summariesIncomplete = scopedProjects.some((project) => !directory[project.id]?.overview?.coordination?.complete);
  const readyEntries = projects.map((project) => directory[project.id]).filter((entry): entry is PortfolioEntry & { overview: NonNullable<PortfolioEntry["overview"]> } => Boolean(entry?.overview));
  const hasPortfolioSummaries = readyEntries.length > 0 || projects.length === 0;
  const regionCounts = portfolioRegions.reduce<Record<PortfolioRegion, number>>(
    (counts, item) => ({ ...counts, [item.id]: projects.filter((project) => projectRegion(directory[project.id]?.overview, now) === item.id).length }),
    { coordination: 0, work: 0, quiet: 0, unknown: 0 },
  );
  const totalRunningWork = readyEntries.reduce((sum, entry) => sum + (entry.overview.coordination?.counts.running_work ?? 0), 0);
  const totalAgentPresence = readyEntries.reduce((sum, entry) => sum + (entry.overview.coordination?.counts.agent_presence ?? 0), 0);
  const totalBlocked = readyEntries.reduce((sum, entry) => sum + (entry.overview.coordination?.counts.blocked_tasks ?? 0), 0);
  const totalRequests = readyEntries.reduce((sum, entry) => sum + (entry.overview.coordination?.counts.requests ?? 0), 0);
  const totalReviews = readyEntries.reduce((sum, entry) => sum + (entry.overview.coordination?.counts.reviews ?? 0), 0);
  const totalTasks = readyEntries.reduce((sum, entry) => sum + (entry.overview.counts.task ?? 0), 0);
  const totalAttention = readyEntries.reduce((sum, entry) => sum + (entry.overview.counts.attention ?? entry.overview.coordination?.counts.open_attention ?? 0), 0);
  const totalEscalations = readyEntries.reduce((sum, entry) => sum + (entry.overview.coordination?.counts.human_escalations ?? 0), 0);
  const totalApprovals = readyEntries.reduce((sum, entry) => sum + (entry.overview.coordination?.counts.human_approvals ?? 0), 0);
  const tasks = focusedProject && resources ? resources.tasks : [];
  const visibleTasks = tasks.filter((task) => `${task.title} ${task.status}`.toLowerCase().includes(normalizedQuery));
  const attention = focusedProject ? (resources?.attention.filter((item) => item.status !== "resolved") ?? []) : [];
  const taskRuns = resources?.runs.filter((run) => run.task_id === selected?.id) ?? [];
  const evidence = resources?.evidence.filter((item) => selected && (item.task_id === selected.id || taskRuns.some((run) => run.id === item.run_id))) ?? [];
  const artifacts = resources?.artifacts.filter((item) => selected && (item.task_id === selected.id || taskRuns.some((run) => run.id === item.run_id))) ?? [];
  const claim = resources?.claims.find((item) => item.task_id === selected?.id && item.status === "pending");
  const requests = resources?.requests ?? [];
  const waves = focusedProject && resources ? waveRollups(resources.tasks, resources.approvals) : [];
  const selectedRequest = focusedProject ? requests.find((item) => item.id === requestId) : undefined;
  const actorName = (id: string) => resources?.agents.find((item) => item.id === id)?.display_name ?? (session?.user.id === id ? session.user.display_name : undefined) ?? signals.find((item) => item.owner_id === id)?.owner_name ?? signals.find((item) => item.recipient?.id === id)?.recipient_name ?? id;
  const operator = hasCapability(capabilities, "resource:write");
  const mayRespond = selectedRequest && selectedRequest.status === "open" && (operator || selectedRequest.recipient.type === "human" && selectedRequest.recipient.id === session?.user.id && hasCapability(capabilities, "coordination:respond"));
  const mayClose = (action: "resolve" | "cancel") => selectedRequest && ["open", "responded"].includes(selectedRequest.status) && (operator || selectedRequest.owner_type === "human" && selectedRequest.owner_id === session?.user.id && hasCapability(capabilities, `coordination:${action}`));
  const reviewRequest = (action: "respond" | "resolve" | "cancel", trigger: HTMLButtonElement) => {
    if (selectedRequest) {
      confirmationTrigger.current = trigger;
      setRequestAction({ action, request: selectedRequest, body: responseText.trim() });
    }
  };
  const chooseRegion = (next: PortfolioRegion | null) => { setRegion(next); setRegionPage(0); setQuery(""); };
  const inspectSignal = (signal: PortfolioSignal) => {
    if (!projects.some((project) => project.id === signal.project_id)) return;
    pendingTransition.current = true;
    previousProject.current = signal.project_id;
    setProjectId(signal.project_id);
    setFocusId(signal.project_id);
    setQuery("");
    if (signal.resource_type === "coordination_request") {
      setRequestId(signal.id);
      setTaskId(null);
      goTo(workspacePath(signal.project_id, null));
    } else if (signal.task_id || signal.resource_type === "task" || signal.target_type === "task") {
      const id = signal.task_id ?? signal.target_id ?? signal.id;
      setRequestId(null);
      setTaskId(id);
      goTo(workspacePath(signal.project_id, id));
    } else {
      setRequestId(null);
      setTaskId(null);
      goTo(workspacePath(signal.project_id, null));
    }
  };

  const inspectActivity = (item: PortfolioActivityItem) => {
    if (!projects.some((project) => project.id === item.project_id)) return;
    pendingTransition.current = true;
    previousProject.current = item.project_id;
    setProjectId(item.project_id);
    setFocusId(item.project_id);
    setQuery("");
    if (item.subject_type === "coordination_request") {
      setRequestId(item.subject_id);
      setTaskId(null);
      goTo(workspacePath(item.project_id, null));
    } else if (item.task_id) {
      setRequestId(null);
      setTaskId(item.task_id);
      goTo(workspacePath(item.project_id, item.task_id));
    } else {
      setRequestId(null);
      setTaskId(null);
      goTo(workspacePath(item.project_id, null));
    }
  };

  const chooseAttention = (resourceId?: string) => {
    if (!focusedProject) return;
    if (resourceId && resources?.tasks.some((task) => task.id === resourceId)) {
      setTaskId(resourceId);
      setRequestId(null);
      replaceAddress(workspacePath(focusedProject.id, resourceId));
      heading.current?.focus();
    }
  };

  return (
    <div className="observatory">
      <header className="observatory-header">
        <div>
          <p className="eyebrow">{isPortfolio ? "Agent Room · Portfolio" : "Project observatory"}</p>
          <h1>{isPortfolio ? "Portfolio dashboard" : focusedProject ? focusedProject.name : unauthorizedProject ? "Project unavailable" : "Your observatory"}</h1>
          <p>{isPortfolio ? "Live activity, coordination asks, and coverage across all authorized projects." : focusedProject ? "Follow who is working, what they need, and the evidence behind it in this project." : unauthorizedProject ? "The requested project is unavailable or not authorized for your account." : "Follow who is working, what they need, and the evidence behind it."}</p>
        </div>
        <div className="observatory-signal">
          <span className="observatory-signal__orb" aria-hidden="true" />
          <span>
            {isPortfolio || !focusedProject
              ? `${projects.length} authorized ${projects.length === 1 ? "project" : "projects"}`
              : focusedProject.name}
            <small>{stream.status === "connected" ? (isPortfolio ? "Live updates connected" : "Connected to this project") : "Live connection " + stream.status}</small>
          </span>
        </div>
      </header>
      <nav className="observatory-trail" aria-label="Workspace location">
        <button type="button" onClick={back} aria-current={isPortfolio ? "location" : undefined}>Portfolio</button>
        {focusedProject ? <><span aria-hidden="true">/</span><button type="button" onClick={() => { setTaskId(null); setRequestId(null); replaceAddress(workspacePath(focusedProject.id, null)); }} aria-current={!selected ? "location" : undefined}>{focusedProject.name}</button></> : null}
        {selected ? <><span aria-hidden="true">/</span><span aria-current="location">{selected.title}</span></> : null}
      </nav>

      {isPortfolio ? (
        <section className="portfolio-stats" aria-labelledby="portfolio-stats-heading">
          <h2 id="portfolio-stats-heading" className="sr-only">Portfolio summary</h2>
          <article className="portfolio-stat">
            <span>Authorized projects</span>
            <strong>{projects.length}</strong>
            <small>{regionCounts.coordination} coordination · {regionCounts.work} active · {regionCounts.quiet} quiet · {regionCounts.unknown} unknown</small>
          </article>
          <article className="portfolio-stat">
            <span>Active agents &amp; runs</span>
            <strong>{hasPortfolioSummaries ? totalAgentPresence + totalRunningWork : "—"}</strong>
            <small>{hasPortfolioSummaries ? `${totalAgentPresence} live agents · ${totalRunningWork} active runs` : "Reading summaries…"}</small>
          </article>
          <article className="portfolio-stat">
            <span>Coordination &amp; work</span>
            <strong>{hasPortfolioSummaries ? totalBlocked + totalRequests + totalReviews : "—"}</strong>
            <small>{hasPortfolioSummaries ? `${totalBlocked} blocked · ${totalRequests} asks · ${totalReviews} reviews · ${totalTasks} tasks` : "Reading summaries…"}</small>
          </article>
          <article className="portfolio-stat">
            <span>Attention &amp; escalations</span>
            <strong>{hasPortfolioSummaries ? totalAttention : "—"}</strong>
            <small>{hasPortfolioSummaries ? `${totalEscalations} human escalations · ${totalApprovals} approvals` : "Reading summaries…"}</small>
          </article>
        </section>
      ) : null}

      {isPortfolio ? (
        <section className="portfolio-activity" aria-labelledby="portfolio-activity-heading">
          <div className="portfolio-activity__header">
            <div>
              <p className="eyebrow">Cross-project progress</p>
              <h2 id="portfolio-activity-heading">What landed <span>{activity.length}</span></h2>
            </div>
            <div className="portfolio-activity__windows" role="group" aria-label="Activity time window">
              {ACTIVITY_WINDOWS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={activityWindow === option.value}
                  onClick={() => setActivityWindow(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
          {activityError ? <p className="observatory-warning" role="status">{activityError}</p> : null}
          {activityLoading && activity.length === 0 ? <p className="observatory-muted" role="status">Reading recent activity…</p> : null}
          {!activityLoading && !activityError && activity.length === 0 ? (
            <p className="observatory-muted">No progress updates recorded in the last {activityWindow}.</p>
          ) : null}
          {activity.length > 0 ? (
            <div className="portfolio-activity__list" role="list">
              {activity.map((item) => (
                <article key={`${item.project_id}:${item.cursor}`} className="portfolio-activity__item" role="listitem">
                  <button type="button" onClick={() => inspectActivity(item)}>
                    <div className="portfolio-activity__meta">
                      <span className="portfolio-activity__project">{item.project_name}</span>
                      <span>{activityKindLabel(item)}</span>
                      <span>{item.actor_id}</span>
                      <RelativeTime value={item.occurred_at} />
                    </div>
                    <strong>{item.title || item.summary || activityKindLabel(item)}</strong>
                    {item.title && item.summary ? <p>{item.summary}</p> : null}
                  </button>
                </article>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      <div className="observatory-coordination">
        <section aria-labelledby="coordination-heading"><p className="eyebrow">{isPortfolio ? "All projects / work / recorded asks" : "Agents / work / recorded asks"}</p><h2 id="coordination-heading">Coordination <span>{coordination.length}</span></h2>
          <div className="observatory-coordination__items">{coordination.slice(0, 12).map((item) => <article key={`${item.project_id}:${item.kind}:${item.id}`} className={`observatory-coordination__item is-${item.kind}`}>
            <button type="button" onClick={() => inspectSignal(item)}><small>{isPortfolio ? `${item.project_name} · ` : ""}{item.request_kind ?? item.kind} · {item.status}</small><strong>{item.owner_name ?? item.owner_id ?? "Owner not recorded"}{item.recipient ? ` → ${item.recipient_name ?? item.recipient.id} (${item.recipient.type})` : ""}</strong><span>{item.title}</span>{item.detail ? <p>{item.detail}</p> : null}</button>
            <small>{item.source_system ? `${item.source_system} · ` : ""}Recorded <RelativeTime value={item.updated_at} /></small>
          </article>)}</div>
          {!coordination.length ? <p className="observatory-muted">{focusedProject ? `No agent participation or coordination request is recorded in ${focusedProject.name}.` : "No agent participation or coordination request is recorded in the available summaries."}</p> : null}
          {coordination.length > 12 ? <p className="observatory-muted">{isPortfolio ? "Showing 12 priority records. Open a project to inspect its full work and request feed." : "Showing 12 priority records for this project."}</p> : null}
          {summariesIncomplete || scopedProjects.some((project) => directory[project.id]?.overview?.coordination?.truncated) ? <small>Summary coverage is incomplete or bounded. Missing records do not establish quiet.</small> : null}
        </section>
        <section className="observatory-escalations" aria-labelledby="human-escalations-heading"><p className="eyebrow">Passenger / explicit decisions</p><h2 id="human-escalations-heading">Human escalations <span>{escalations.length}</span></h2>{escalations.slice(0, 6).map((item) => <article key={`${item.project_id}:${item.id}`}><button type="button" onClick={() => inspectSignal(item)}><strong>{item.title}</strong><small>{item.owner_name ?? item.owner_id ?? "Owner not recorded"} → {item.recipient_name ?? item.recipient?.id ?? "Human approval"}</small>{item.detail ? <p>{item.detail}</p> : null}</button></article>)}{!escalations.length ? <p>{focusedProject ? "No explicit human escalation is recorded in this project." : "No explicit human escalation is recorded."}</p> : null}</section>
      </div>

      {!isPortfolio ? (
        <section className="observatory-attention" aria-labelledby="workspace-attention-title"><div><p className="eyebrow">Within reach</p><h2 id="workspace-attention-title">Attention <span>{attention.length}</span></h2><small>{focusedProject?.name ?? (unauthorizedProject ? "Project unavailable" : "Select a project")}</small></div><div className="observatory-attention__items">{attention.map((item) => <article key={item.id}><button type="button" onClick={() => chooseAttention(item.resource_id)}><span className={`observatory-attention__dot observatory-attention__dot--${item.severity}`} aria-hidden="true" /><strong>{item.title}</strong><small>{item.severity} · {item.status}</small></button>{item.status === "open" && hasCapability(capabilities, "attention:manage") ? <button className="text-button" disabled={busy || workspace.stale} onClick={() => void perform(() => api.attentionAction(item, "acknowledge"), "Attention acknowledged.")}>Acknowledge</button> : null}</article>)}{attention.length === 0 ? <p>{unauthorizedProject ? "Choose an authorized project or return to the portfolio." : snapshot ? "Nothing waiting for you in this project." : focusedProject ? "Project attention is loading." : "No project selected."}</p> : null}</div></section>
      ) : null}

      <div className="observatory-body">
        <section className="observatory-world" aria-label="Spatial workspace">
          <SceneBoundary><Suspense fallback={<div className="workspace-scene__fallback" role="status">Opening your spatial workspace…</div>}>
            <SceneCanvas projects={isPortfolio ? projects : (focusedProject ? [focusedProject] : [])} activeProjectId={focusedProject?.id ?? null} tasks={tasks} runs={resources?.runs ?? []} agents={resources?.agents ?? []} requests={requests} portfolio={directory} region={isPortfolio ? region : null} page={displayedPage} now={now} signals={signals} onRegionSelect={chooseRegion} onRegionPageChange={setRegionPage} onSignalSelect={inspectSignal} attention={attention} evidence={resources?.evidence ?? []} artifacts={resources?.artifacts ?? []} selectedTaskId={selected?.id ?? null} selectedRequestId={selectedRequest?.id ?? null} onProjectSelect={selectProject} onTaskSelect={selectTask} onBack={back} reducedMotion={reducedMotion} />
          </Suspense></SceneBoundary>
          <div className="observatory-world__caption"><span>{focusedProject ? "Connections show declared dependencies and recorded agent ownership" : "Unfold a region, then a project. Coverage unknown stays distinct from quiet."}</span>{reducedMotion ? <span>Reduced motion</span> : null}</div>
        </section>

        <aside className="observatory-inspector" aria-label="Workspace inspector">
          <p className="eyebrow">{selected ? "Task / evidence" : focusedProject ? "Project / work" : unauthorizedProject ? "Project / access" : "Portfolio / overview"}</p>
          <h2 ref={heading} tabIndex={-1}>{selected?.title ?? focusedProject?.name ?? (unauthorizedProject ? "Project unavailable" : "A little perspective.")}</h2>
          {isPortfolio ? <p className="observatory-muted">Your projects have a place. Open one to see its work, dependencies, and the decisions waiting for you.</p> : null}
          {unauthorizedProject ? <div role="alert"><p>This project is unavailable or not authorized for your account.</p><button className="button button--secondary" type="button" onClick={back}>Open portfolio</button></div> : null}
          {focusedProject && !snapshot && workspace.state === "loading" ? <p role="status">Reading project state…</p> : null}
          {focusedProject && workspace.state === "denied" ? <p role="alert">Your role cannot inspect this project's complete workspace.</p> : null}
          {focusedProject && workspace.state === "error" ? <div role="alert"><p>{workspace.error}</p><button className="button button--secondary" onClick={() => void workspace.refresh()}>Retry project</button></div> : null}
          {focusedProject && workspace.stale && snapshot ? <p className="observatory-warning" role="status">Project data may be stale. Refresh before acting.</p> : null}
          {selected ? <>
            <div className="observatory-pills"><StatusPill value={selected.status} /><StatusPill value={selected.priority} />{taskWaveId(selected) ? <span className="wave-badge">Wave: {taskWaveId(selected)}</span> : null}{selected.gate ? <span className="wave-badge wave-badge--gate">Hard gate</span> : null}</div>
            {selected.description ? <p>{selected.description}</p> : null}
            {selected.blocked_reason ? <p className="observatory-warning">{selected.blocked_reason}</p> : null}
            <dl className="observatory-facts"><div><dt>Owner</dt><dd>{resources?.agents.find((agent) => agent.id === selected.owner_id)?.display_name ?? selected.owner_id ?? "Unassigned"}</dd></div><div><dt>Source</dt><dd>{selected.source.system}</dd></div><div><dt>Review</dt><dd>{selected.review_state ?? "not requested"}</dd></div><div><dt>Approval</dt><dd>{selected.approval_state ?? "not required"}</dd></div></dl>
            {"source_status" in selected && typeof selected.source_status === "string" ? <p className="observatory-muted">Source reports: {selected.source_status}. Supervised state: {selected.status}.</p> : null}
            {selected.source_observation ? <section aria-label="Latest source report"><h3>Latest source report</h3><article className="observatory-evidence">
              <strong>{selected.source_observation.title}</strong>
              {selected.source_observation.description ? <p style={{ whiteSpace: "pre-wrap" }}>{selected.source_observation.description}</p> : null}
              <small>Reported status: {selected.source_observation.status} · {selected.source.system}</small>
              {selected.source_observed_at ? <small>Observed <RelativeTime value={selected.source_observed_at} /></small> : null}
              <p>Source reference: <code>{selected.source_observation.external_url ?? selected.source_observation.external_id}</code></p>
            </article></section> : null}
            {selected.dependencies.length ? <section><h3>Depends on</h3><ul className="observatory-links">{selected.dependencies.map((id) => <li key={id}>{tasks.some((task) => task.id === id) ? <button type="button" onClick={() => selectTask(id)}>{tasks.find((task) => task.id === id)?.title}</button> : <span>{id} · details unavailable</span>}</li>)}</ul></section> : null}
            <section><h3>Evidence <span>{evidence.length}</span></h3>{evidence.length ? evidence.map((item) => <article className="observatory-evidence" key={item.id}><strong>{item.summary}</strong><small>{item.kind} · {item.source.system}</small>{item.digest ? <code>{item.digest}</code> : null}</article>) : <p className="observatory-muted">No evidence linked to this task.</p>}</section>
            {artifacts.length ? <section><h3>Artifacts</h3>{artifacts.map((item) => <a className="observatory-artifact" key={item.id} href={`/api/v1/artifacts/${encodeURIComponent(item.id)}/content?${new URLSearchParams({ project_id: item.project_id })}`}>{item.name}<small>{item.media_type}</small></a>)}</section> : null}
            {taskRuns.length ? <section><h3>Runs</h3>{taskRuns.map((run) => <article className="observatory-evidence" key={run.id}><strong>{run.summary ?? run.id}</strong><StatusPill value={run.status} />{run.driver_agent_id ? <small>Driven by {actorName(run.driver_agent_id)}</small> : null}{run.parent_session_id ? <small>Parent session <code>{run.parent_session_id}</code></small> : null}{run.status === "running" || run.status === "working" ? hasCapability(capabilities, "run:pause") && run.capabilities.includes("run:pause") ? <button className="button button--secondary" disabled={busy || workspace.stale} onClick={() => void perform(() => api.runAction(run, "pause"), "Pause requested.")}>Pause run</button> : null : null}</article>)}</section> : null}
            {selected.status === "review" && claim && hasCapability(capabilities, "claim:review") ? <div className="observatory-review"><button className="button button--primary" disabled={busy || workspace.stale} onClick={(event) => { confirmationTrigger.current = event.currentTarget; setReview({ claim, decision: "accepted" }); }}>Review completion</button><button className="button button--secondary" disabled={busy || workspace.stale} onClick={(event) => { confirmationTrigger.current = event.currentTarget; setReview({ claim, decision: "rejected" }); }}>Reject claim</button></div> : null}
          </> : !unauthorizedProject ? <div className="observatory-metrics"><div><strong>{focusedProject ? tasks.length : projects.length}</strong><span>{focusedProject ? "tasks" : "projects"}</span></div><div><strong>{focusedProject ? (snapshot ? attention.length : "—") : (hasPortfolioSummaries ? totalAttention : "—")}</strong><span>{focusedProject ? `need attention in ${focusedProject.name}` : "open attention across portfolio"}</span></div></div> : null}
          {waves.length ? <section className="wave-summary" aria-label="Waves"><h3>Waves <span>{waves.length}</span></h3><ul className="wave-summary__list">{waves.map((wave) => <li key={wave.waveId}><strong>{wave.waveId}</strong><small>{wave.gates.length ? `${wave.gatesComplete}/${wave.gates.length} hard ${wave.gates.length === 1 ? "gate" : "gates"} complete` : "No hard gates declared"} · {wave.counts.total} {wave.counts.total === 1 ? "lane" : "lanes"}{wave.counts.blocked ? ` · ${wave.counts.blocked} blocked` : ""}</small>{wave.pendingApprovals.length ? <a className="wave-badge wave-badge--pending" href="/approvals">{wave.pendingApprovals.length} gate {wave.pendingApprovals.length === 1 ? "approval" : "approvals"} pending</a> : null}</li>)}</ul></section> : null}
          {focusedProject && snapshot ? <section className="observatory-sources"><h3>Source observations</h3>{snapshot.sources.length ? snapshot.sources.map((source) => <SourceFreshness key={source.system} source={source} />) : <p className="observatory-muted">No adapter observations received.</p>}<small>Snapshot <RelativeTime value={snapshot.generated_at} /> · event {snapshot.cursor}</small></section> : null}
          {focusedProject && resources?.agents.length ? <section aria-label="Recorded participants"><h3>Recorded participants</h3>{resources.agents.map((item) => <article className="observatory-evidence" key={item.id}><strong>Agent · {item.display_name}</strong><span>Reported {item.status} · {item.source.system}</span>{item.driver_agent_id ? <span>Driven by {actorName(item.driver_agent_id)}</span> : null}{item.parent_session_id ? <small>Parent session <code>{item.parent_session_id}</code></small> : null}<small>Observed <RelativeTime value={item.observed_at ?? item.updated_at} />{item.presence_expires_at ? <> · Presence lease ends <RelativeTime value={item.presence_expires_at} /></> : " · no live presence lease recorded"}</small></article>)}<small>Idle is availability. A source project marked Active is project context.</small></section> : null}
          <ActionFeedback message={message} error={actionError} />
          {focusedProject ? <section aria-label="Coordination requests"><h3>Coordination requests <span>{requests.filter((item) => ["open", "responded"].includes(item.status)).length}</span></h3>
            {resources?.requests === undefined ? <p className="observatory-muted">The coordination request feed is unavailable in this snapshot.</p> : !requests.length ? <p className="observatory-muted">No coordination requests have been recorded.</p> : <ul className="observatory-links">{requests.map((item) => <li key={item.id}><button type="button" aria-current={requestId === item.id ? "true" : undefined} onClick={() => { setRequestId(item.id); setTaskId(null); replaceAddress(workspacePath(focusedProject.id, null)); }}>{item.title} · {item.kind} · {item.status}</button></li>)}</ul>}
            {selectedRequest ? <article className="observatory-request" aria-label="Request details"><h4>{selectedRequest.title}</h4><StatusPill value={selectedRequest.status} /><p style={{ whiteSpace: "pre-wrap" }}>{selectedRequest.body}</p>
              <dl className="observatory-facts"><div><dt>From</dt><dd>{actorName(selectedRequest.owner_id)} ({selectedRequest.owner_type})</dd></div><div><dt>To</dt><dd>{actorName(selectedRequest.recipient.id)} ({selectedRequest.recipient.type})</dd></div><div><dt>Kind</dt><dd>{selectedRequest.kind}</dd></div></dl>
              {selectedRequest.escalation_reason ? <p>Escalation reason: {selectedRequest.escalation_reason}</p> : null}
              {selectedRequest.task_id ? <button className="text-button" type="button" onClick={() => selectTask(selectedRequest.task_id!)}>Inspect linked task</button> : null}
              {selectedRequest.evidence_ids.map((id) => <p key={id}>Evidence: {resources?.evidence.find((item) => item.id === id)?.summary ?? `${id} · details unavailable`}</p>)}
              {selectedRequest.response ? <div><strong>Recorded response · {actorName(selectedRequest.response.actor_id)}</strong><p style={{ whiteSpace: "pre-wrap" }}>{selectedRequest.response.body}</p><RelativeTime value={selectedRequest.response.responded_at} />{selectedRequest.response.evidence_ids.map((id) => <p key={id}>Response evidence: {resources?.evidence.find((item) => item.id === id)?.summary ?? `${id} · details unavailable`}</p>)}</div> : null}
              {selectedRequest.resolution ? <p>Closed by {selectedRequest.resolution.actor_id}: {selectedRequest.resolution.note}</p> : null}
              {mayRespond || mayClose("resolve") || mayClose("cancel") ? <div className="observatory-request__actions"><label>Response or closure note<textarea value={responseText} maxLength={16384} onChange={(event) => setResponseText(event.target.value)} /></label>
                {mayRespond ? <button className="button button--primary" type="button" disabled={busy || workspace.stale || !responseText.trim()} onClick={(event) => reviewRequest("respond", event.currentTarget)}>Review response</button> : null}
                {mayClose("resolve") ? <button className="button button--secondary" type="button" disabled={busy || workspace.stale} onClick={(event) => reviewRequest("resolve", event.currentTarget)}>Resolve request</button> : null}
                {mayClose("cancel") ? <button className="button button--secondary" type="button" disabled={busy || workspace.stale} onClick={(event) => reviewRequest("cancel", event.currentTarget)}>Cancel request</button> : null}
              </div> : <p className="observatory-muted">Only the authorized recipient, owner or project operator can respond or close this request.</p>}
              {requestAction ? <div ref={confirmation} tabIndex={-1} className="observatory-confirm" role="alertdialog" aria-labelledby="request-confirm-title"><h4 id="request-confirm-title">Confirm {requestAction.action} request?</h4><p>{requestAction.request.title} · version {requestAction.request.version}. This records a coordination decision.</p>{requestAction.body ? <p style={{ whiteSpace: "pre-wrap" }}>{requestAction.body}</p> : null}<button className="button button--primary" disabled={busy || workspace.stale} onClick={() => { const decision = requestAction; setRequestAction(null); void perform(() => decision.action === "respond" ? api.respondToRequest(decision.request, decision.body) : api.closeRequest(decision.request, decision.action, decision.body), "Coordination decision recorded."); }}>Confirm coordination decision</button><button className="button button--secondary" onClick={dismissConfirmation}>Keep reviewing request</button></div> : null}
            </article> : null}
          </section> : null}
          {review && selected ? <div ref={confirmation} tabIndex={-1} className="observatory-confirm" role="alertdialog" aria-labelledby="workspace-review-title"><h3 id="workspace-review-title">{review.decision === "accepted" ? "Accept completion claim?" : "Reject completion claim?"}</h3><p>{selected.title}. Inspect the linked evidence before recording your decision.</p><button className="button button--primary" disabled={busy || workspace.stale} onClick={() => { const decision = review; setReview(null); void perform(() => api.reviewClaim(decision.claim, decision.decision), "Review decision recorded."); }}>Confirm decision</button><button className="button button--secondary" onClick={dismissConfirmation}>Keep reviewing</button></div> : null}
        </aside>
      </div>

      <section className="observatory-directory" aria-labelledby="workspace-directory-title">
        {directoryError ? <p className="observatory-warning" role="status">{directoryError}</p> : null}
        <div className="observatory-directory__header"><h2 id="workspace-directory-title">{isPortfolio ? "Your project directory" : "Work in this project"}</h2>{isPortfolio || focusedProject ? <label><span className="sr-only">{isPortfolio ? "Search projects" : "Search tasks"}</span><input type="search" value={query} onChange={(event) => { setQuery(event.target.value); setRegionPage(0); }} placeholder={isPortfolio ? "Find a project…" : "Find a task…"} /></label> : null}</div>
        {isPortfolio ? <nav className="observatory-regions" aria-label="Portfolio regions"><button type="button" aria-pressed={region === null} onClick={() => chooseRegion(null)}>All regions</button>{portfolioRegions.map((item) => <button type="button" key={item.id} aria-pressed={region === item.id} onClick={() => chooseRegion(item.id)}><span aria-hidden="true" style={{ color: item.color }}>{item.badge}</span><strong>{item.title}</strong><span>{regionCounts[item.id]} projects</span><small>{item.explanation}</small></button>)}</nav> : null}
        {isPortfolio && (region || normalizedQuery) && matchingProjects.length > PORTFOLIO_PAGE_SIZE ? <div className="observatory-pagination" aria-label="Project pages"><button type="button" disabled={displayedPage === 0} onClick={() => setRegionPage(displayedPage - 1)}>Previous projects</button><span>Page {displayedPage + 1} of {pageCount}</span><button type="button" disabled={displayedPage + 1 >= pageCount} onClick={() => setRegionPage(displayedPage + 1)}>Next projects</button></div> : null}
        <div className="observatory-directory__items" role="list">
          {focusedProject ? visibleTasks.map((task: Task) => <div role="listitem" key={task.id}><button className={`observatory-card ${selected?.id === task.id ? "is-selected" : ""}`} type="button" onClick={() => selectTask(task.id)}><span className={`observatory-card__mark observatory-card__mark--${task.status}`} aria-hidden="true" /><strong>{task.title}</strong><span>{task.status} · {task.dependencies.length} dependencies</span></button></div>) : isPortfolio ? visibleProjects.map((project) => <div role="listitem" key={project.id}><button className="observatory-card" type="button" onClick={() => selectProject(project.id)}><span className="observatory-card__mark" aria-hidden="true" /><strong>{project.name}</strong><span>{directory[project.id]?.overview ? `${directory[project.id]?.overview?.counts.task ?? 0} tasks · ${directory[project.id]?.overview?.counts.attention ?? 0} attention records` : directory[project.id]?.state === "denied" ? "Summary access restricted" : directory[project.id]?.state === "error" ? "Summary unavailable" : "Reading summary…"}</span>{directory[project.id]?.overview?.sources?.map((source) => <SourceFreshness key={source.system} source={source} compact />)}</button></div>) : null}
        </div>
        {(focusedProject ? visibleTasks.length : isPortfolio ? visibleProjects.length : 0) === 0 ? <p className="observatory-muted">{unauthorizedProject ? "Select an authorized project or open the portfolio." : query ? "Nothing matches your search." : focusedProject ? "No tasks have been recorded for this project." : !projects.length ? "No projects are available to your account." : !region && projects.length > PORTFOLIO_PAGE_SIZE ? "Choose a region or search to unfold the project directory." : "No projects are available in this region."}</p> : null}
      </section>


    </div>
  );
}
