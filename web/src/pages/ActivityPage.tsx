import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { api } from "../api/client";
import type { PortfolioActivityItem, PortfolioActivityWindow, ProjectOverview } from "../api/types";
import { useAuth } from "../auth/AuthContext";
import { Freshness, PageHeader, RelativeTime, StatePanel, StatusPill } from "../components/Common";
import { VoiceWaveform } from "../components/VoiceWaveform";
import { STREAM_EVENT, useStream } from "../stream/StreamContext";
import { useVoice } from "../voice/VoiceContext";
import {
  activityKindLabel,
  agentHue,
  classifyActivity,
  narrateActivity,
  speakerName,
  VOICE_QUEUE_LIMIT,
} from "../voice/voiceEngine";
import { portfolioRegions, projectRegion, type PortfolioRegion } from "../workspace/data";

type ActivityCategory = "all" | "chat" | "evidence" | "tasks" | "escalations";

const WINDOWS: PortfolioActivityWindow[] = ["24h", "7d", "30d"];
const CATEGORIES: { value: ActivityCategory; label: string }[] = [
  { value: "all", label: "All" },
  { value: "chat", label: "Chat" },
  { value: "evidence", label: "Evidence" },
  { value: "tasks", label: "Tasks & work" },
  { value: "escalations", label: "Escalations" },
];
const ACTIVITY_REFRESH_MS = 15_000;
const ACTIVITY_FETCH_LIMIT = 200;

interface TimeBucket {
  key: string;
  label: string;
  startMs: number;
  endMs: number;
  chat: number;
  evidence: number;
  tasks: number;
  escalations: number;
  total: number;
}

function categorize(item: PortfolioActivityItem): Exclude<ActivityCategory, "all"> {
  if (item.type === "chat_message.created") return "chat";
  if (item.type === "evidence.created") return "evidence";
  if (classifyActivity(item, "decisions") === "escalation") return "escalations";
  return "tasks";
}

function buildBuckets(items: readonly PortfolioActivityItem[], windowKey: PortfolioActivityWindow, nowMs: number): TimeBucket[] {
  const bucketCount = windowKey === "24h" ? 24 : windowKey === "7d" ? 7 : 15;
  const spanMs = windowKey === "24h"
    ? 60 * 60 * 1000
    : windowKey === "7d"
      ? 24 * 60 * 60 * 1000
      : 2 * 24 * 60 * 60 * 1000;
  const endAnchor = Math.ceil(nowMs / spanMs) * spanMs;
  const startAnchor = endAnchor - bucketCount * spanMs;
  const buckets: TimeBucket[] = Array.from({ length: bucketCount }, (_, idx) => {
    const startMs = startAnchor + idx * spanMs;
    const endMs = startMs + spanMs;
    const date = new Date(startMs);
    const label = windowKey === "24h"
      ? `${String(date.getHours()).padStart(2, "0")}:00`
      : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    return { key: `${startMs}`, label, startMs, endMs, chat: 0, evidence: 0, tasks: 0, escalations: 0, total: 0 };
  });
  for (const item of items) {
    const ts = Date.parse(item.occurred_at);
    if (!Number.isFinite(ts) || ts < startAnchor || ts >= endAnchor) continue;
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((ts - startAnchor) / spanMs)));
    const bucket = buckets[idx];
    if (!bucket) continue;
    const cat = categorize(item);
    bucket[cat] += 1;
    bucket.total += 1;
  }
  return buckets;
}

function hueStyle(actorId: string): CSSProperties {
  return { "--agent-hue": String(agentHue(actorId)) } as CSSProperties;
}

export function ActivityPage({ navigate }: { navigate: (to: string) => void }) {
  const { projects, setProjectId } = useAuth();
  const stream = useStream();
  const voice = useVoice();
  const [fullScreen, setFullScreen] = useState(
    () => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("stage") === "1",
  );
  const [windowKey, setWindowKey] = useState<PortfolioActivityWindow>("24h");
  const [category, setCategory] = useState<ActivityCategory>("all");
  const [actorFilter, setActorFilter] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [items, setItems] = useState<PortfolioActivityItem[]>([]);
  const [overviews, setOverviews] = useState<Record<string, ProjectOverview>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const controllerRef = useRef<AbortController | null>(null);
  const windowRef = useRef<PortfolioActivityWindow>(windowKey);
  const wasNativeFullscreenRef = useRef(false);

  const syncStageQuery = useCallback((active: boolean) => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (active) url.searchParams.set("stage", "1");
    else url.searchParams.delete("stage");
    window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);

  const exitFullScreen = useCallback(() => {
    setFullScreen(false);
    syncStageQuery(false);
    wasNativeFullscreenRef.current = false;
    if (typeof document !== "undefined" && document.fullscreenElement && typeof document.exitFullscreen === "function") {
      void document.exitFullscreen().catch(() => {});
    }
  }, [syncStageQuery]);

  const enterFullScreen = useCallback(() => {
    setFullScreen(true);
    syncStageQuery(true);
    if (typeof document !== "undefined" && !document.fullscreenElement && typeof document.documentElement.requestFullscreen === "function") {
      void document.documentElement.requestFullscreen()
        .then(() => { wasNativeFullscreenRef.current = true; })
        .catch(() => { wasNativeFullscreenRef.current = false; });
    }
  }, [syncStageQuery]);

  useEffect(() => {
    if (!fullScreen || typeof document === "undefined") return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        exitFullScreen();
      }
    };
    const onFullscreenChange = () => {
      if (wasNativeFullscreenRef.current && !document.fullscreenElement) {
        wasNativeFullscreenRef.current = false;
        setFullScreen(false);
        syncStageQuery(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, [fullScreen, exitFullScreen, syncStageQuery]);

  const loadActivity = useCallback((nextWindow: PortfolioActivityWindow, showSpinner: boolean) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    if (showSpinner) setLoading(true);
    setError(null);
    void api.portfolioActivity(nextWindow, ACTIVITY_FETCH_LIMIT, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setItems(page.items);
        setLoadedAt(new Date().toISOString());
        setNowMs(Date.now());
        setLoading(false);
      })
      .catch((caught) => {
        if (controller.signal.aborted) return;
        setError(caught instanceof Error ? caught.message : "Unable to load portfolio activity.");
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    windowRef.current = windowKey;
    if (projects.length === 0) {
      setItems([]);
      setLoading(false);
      return;
    }
    loadActivity(windowKey, true);
    const timer = window.setInterval(() => loadActivity(windowRef.current, false), ACTIVITY_REFRESH_MS);
    const onStream = () => loadActivity(windowRef.current, false);
    window.addEventListener(STREAM_EVENT, onStream);
    return () => {
      controllerRef.current?.abort();
      window.clearInterval(timer);
      window.removeEventListener(STREAM_EVENT, onStream);
    };
  }, [windowKey, projects.length, loadActivity]);

  // Load portfolio project overviews once per project list change for the coverage chart.
  useEffect(() => {
    if (projects.length === 0) return;
    const controller = new AbortController();
    void Promise.allSettled(
      projects.map(async (project) => [project.id, await api.overview(project.id, controller.signal)] as const),
    ).then((results) => {
      if (controller.signal.aborted) return;
      const next: Record<string, ProjectOverview> = {};
      for (const result of results) {
        if (result.status === "fulfilled") {
          next[result.value[0]] = result.value[1];
        }
      }
      setOverviews(next);
    });
    return () => controller.abort();
  }, [projects]);

  const buckets = useMemo(() => buildBuckets(items, windowKey, nowMs), [items, windowKey, nowMs]);
  const maxBucket = useMemo(() => Math.max(1, ...buckets.map((b) => b.total)), [buckets]);

  const categoryTotals = useMemo(() => {
    const totals = { chat: 0, evidence: 0, tasks: 0, escalations: 0 };
    for (const item of items) totals[categorize(item)] += 1;
    return totals;
  }, [items]);

  const agentStats = useMemo(() => {
    const byActor = new Map<string, { actorId: string; count: number; latest: string }>();
    for (const item of items) {
      const id = item.actor_id || "system";
      const existing = byActor.get(id);
      if (existing) {
        existing.count += 1;
        if (item.occurred_at > existing.latest) existing.latest = item.occurred_at;
      } else {
        byActor.set(id, { actorId: id, count: 1, latest: item.occurred_at });
      }
    }
    return [...byActor.values()].sort((a, b) => b.count - a.count || a.actorId.localeCompare(b.actorId));
  }, [items]);

  const projectStats = useMemo(() => {
    const names = new Map(projects.map((p) => [p.id, p.name]));
    const byProject = new Map<string, { projectId: string; name: string; count: number; latest: string }>();
    for (const item of items) {
      const existing = byProject.get(item.project_id);
      if (existing) {
        existing.count += 1;
        if (item.occurred_at > existing.latest) existing.latest = item.occurred_at;
      } else {
        byProject.set(item.project_id, {
          projectId: item.project_id,
          name: item.project_name || names.get(item.project_id) || item.project_id,
          count: 1,
          latest: item.occurred_at,
        });
      }
    }
    return [...byProject.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [items, projects]);

  const regionCounts = useMemo(
    () => portfolioRegions.reduce<Record<PortfolioRegion, number>>(
      (counts, region) => ({
        ...counts,
        [region.id]: projects.filter((p) => projectRegion(overviews[p.id], nowMs) === region.id).length,
      }),
      { coordination: 0, work: 0, quiet: 0, unknown: 0 },
    ),
    [projects, overviews, nowMs],
  );

  const filteredItems = useMemo(
    () => items.filter((item) => {
      if (category !== "all" && categorize(item) !== category) return false;
      if (actorFilter && (item.actor_id || "system") !== actorFilter) return false;
      if (projectFilter && item.project_id !== projectFilter) return false;
      return true;
    }),
    [items, category, actorFilter, projectFilter],
  );

  const openProject = (id: string) => {
    if (fullScreen) exitFullScreen();
    setProjectId(id);
    navigate(`/workspace?project=${encodeURIComponent(id)}`);
  };

  const speaking = voice.speaking;
  const topAgent = agentStats[0];
  const topProjectMax = Math.max(1, projectStats[0]?.count ?? 1);
  const topAgentMax = Math.max(1, agentStats[0]?.count ?? 1);
  const hasFilters = category !== "all" || actorFilter !== null || projectFilter !== null;
  const chartWidth = 600;
  const chartHeight = 148;
  const barStep = chartWidth / Math.max(1, buckets.length);
  const barW = Math.max(6, Math.min(22, barStep * 0.68));

  const renderRhythmSvg = (heightPx = chartHeight) => (
    <svg
      className="activity-rhythm__svg"
      viewBox={`0 0 ${chartWidth} ${heightPx + 22}`}
      role="img"
      aria-label={`Stacked activity bar chart across ${windowKey} showing ${items.length} total events`}
    >
      {[0.25, 0.5, 0.75, 1].map((ratio) => (
        <line
          key={ratio}
          className="activity-rhythm__grid"
          x1={0}
          x2={chartWidth}
          y1={Math.round(heightPx * (1 - ratio))}
          y2={Math.round(heightPx * (1 - ratio))}
        />
      ))}
      {buckets.map((bucket, index) => {
        const x = index * barStep + (barStep - barW) / 2;
        const scale = bucket.total > 0 ? (bucket.total / maxBucket) * (heightPx - 10) : 0;
        const segs: Array<{ cls: string; count: number }> = [
          { cls: "bar--chat", count: bucket.chat },
          { cls: "bar--evidence", count: bucket.evidence },
          { cls: "bar--tasks", count: bucket.tasks },
          { cls: "bar--escalations", count: bucket.escalations },
        ];
        let cursorY = heightPx;
        const showTick = buckets.length <= 8 || index === 0 || index === buckets.length - 1 || index % 4 === 0;
        return (
          <g key={bucket.key}>
            <title>
              {`${bucket.label}: ${bucket.total} total (${bucket.chat} chat, ${bucket.evidence} evidence, ${bucket.tasks} tasks, ${bucket.escalations} escalations)`}
            </title>
            {bucket.total === 0 ? (
              <rect className="bar--empty" x={x} y={heightPx - 2} width={barW} height={2} rx={1} />
            ) : (
              segs.map((seg) => {
                if (seg.count === 0) return null;
                const h = Math.max(2, (seg.count / bucket.total) * scale);
                cursorY -= h;
                return (
                  <rect
                    key={seg.cls}
                    className={seg.cls}
                    x={x}
                    y={cursorY}
                    width={barW}
                    height={h}
                    rx={2}
                  />
                );
              })
            )}
            {showTick ? (
              <text className="activity-rhythm__tick" x={x + barW / 2} y={heightPx + 16} textAnchor="middle">
                {bucket.label}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );

  if (fullScreen) {
    return (
      <div
        className={speaking ? "activity-stage-overlay activity-stage-overlay--speaking" : "activity-stage-overlay"}
        style={speaking ? hueStyle(speaking.actorId) : undefined}
        role="region"
        aria-label="Full-screen real-time activity stage"
      >
        <header className="stage-topbar">
          <div className="stage-topbar__status">
            <span className={`presence-dot presence-dot--${stream.status}`} aria-hidden="true" />
            <span className="eyebrow">Agent Room · Live</span>
            <StatusPill value={stream.status} />
            <span className="stage-topbar__counts">
              {items.length} events · {agentStats.length} active agents · {projectStats.length} projects
            </span>
          </div>
          <div className="stage-topbar__actions">
            <div className="segmented" role="group" aria-label="Stage time window">
              {WINDOWS.map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={windowKey === option}
                  onClick={() => setWindowKey(option)}
                >
                  {option}
                </button>
              ))}
            </div>
            {voice.supported ? (
              <>
                <button
                  className={voice.enabled ? "button button--compact button--secondary" : "button button--compact button--primary"}
                  type="button"
                  onClick={() => voice.setEnabled(!voice.enabled)}
                >
                  {voice.enabled ? "Mute" : "Listen"}
                </button>
                {voice.audioLocked ? (
                  <button className="button button--compact button--primary" type="button" onClick={voice.unlockAudio}>
                    Unmute audio
                  </button>
                ) : null}
                {speaking ? (
                  <button className="button button--compact button--secondary" type="button" onClick={voice.skip}>
                    Skip
                  </button>
                ) : null}
                {speaking || voice.queued > 0 ? (
                  <button className="button button--compact button--secondary" type="button" onClick={voice.stop}>
                    Clear queue
                  </button>
                ) : null}
              </>
            ) : null}
            <button
              className="button button--compact button--secondary"
              type="button"
              onClick={exitFullScreen}
            >
              Exit full screen
            </button>
          </div>
        </header>

        <section className="stage-hero" aria-label="Full-screen live voice stage">
          <div className="stage-hero__head">
            <div className="stage-hero__speaker">
              <strong>{speaking ? speaking.speaker : voice.enabled ? "Listening across fleet" : "Voice muted"}</strong>
              {voice.supported && voice.enabled ? (
                <span className="stage-hero__meta">
                  {voice.activeEngine === "neural" ? "Neural TTS" : "Browser voice"}
                  {voice.queued > 0 ? ` · ${voice.queued} queued` : ""}
                </span>
              ) : null}
            </div>
            {voice.lastError ? <p className="voice-menu__error" role="status">{voice.lastError}</p> : null}
          </div>
          <div className="stage-hero__wave">
            <VoiceWaveform bars={48} variant="hero" />
          </div>
          <p className="stage-hero__line">
            {speaking
              ? speaking.text
              : voice.enabled
                ? "Standing by — live chat messages, reviews, and escalations play here automatically."
                : "Enable Listen to activate the live voice waveform."}
          </p>
          {voice.queuePreview.length > 0 ? (
            <div className="stage-hero__queue" aria-label="Up next voice queue">
              <span className="stage-hero__queue-label">Up next ({voice.queued}/{VOICE_QUEUE_LIMIT})</span>
              <ol className="stage-queue-strip">
                {voice.queuePreview.map((entry) => (
                  <li key={entry.key} style={hueStyle(entry.actorId)}>
                    <strong>{entry.speaker}</strong>
                    <span>{entry.text}</span>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
        </section>

        <div className="stage-body">
          <section className="stage-feed" aria-label="Real-time stream">
            <div className="stage-section-head">
              <h2>Live stream ({filteredItems.length})</h2>
              <div className="activity-feed-controls">
                <div className="segmented" role="group" aria-label="Filter stage category">
                  {CATEGORIES.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={category === option.value}
                      onClick={() => setCategory(option.value)}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                {hasFilters ? (
                  <button
                    className="text-button"
                    type="button"
                    onClick={() => {
                      setCategory("all");
                      setActorFilter(null);
                      setProjectFilter(null);
                    }}
                  >
                    Reset
                  </button>
                ) : null}
              </div>
            </div>
            <div className="stage-feed__scroll">
              {filteredItems.length === 0 ? (
                <p className="muted">Waiting for live updates in the last {windowKey}.</p>
              ) : (
                <ul className="activity-feed-list">
                  {filteredItems.slice(0, 40).map((item) => {
                    const narration = narrateActivity(item);
                    const projectName = item.project_name || item.project_id;
                    return (
                      <li
                        key={`${item.project_id}:${item.cursor}:${item.id}`}
                        className="activity-feed-item stage-feed-item"
                        style={hueStyle(item.actor_id)}
                      >
                        <div className="activity-feed-item__meta">
                          <button
                            type="button"
                            className="activity-project-pill"
                            onClick={() => openProject(item.project_id)}
                          >
                            {projectName}
                          </button>
                          <span className="activity-feed-item__kind">{activityKindLabel(item)}</span>
                          <span className="activity-feed-item__actor">{narration.speaker}</span>
                          <RelativeTime value={item.occurred_at} />
                          {voice.supported ? (
                            <button
                              type="button"
                              className="text-button activity-feed-item__speak"
                              onClick={() => voice.speakNow(item)}
                            >
                              Speak
                            </button>
                          ) : null}
                        </div>
                        <p className="activity-feed-item__body">{item.summary || item.title || narration.predicate}</p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>

          <section className="stage-rail" aria-label="Live velocity and fleet">
            <div className="stage-rail__card">
              <div className="stage-section-head">
                <h2>Velocity ({windowKey})</h2>
                <span className="muted">Peak {maxBucket}</span>
              </div>
              {renderRhythmSvg(110)}
              <div className="activity-legend">
                <span><i className="legend-dot legend-dot--chat" />Chat ({categoryTotals.chat})</span>
                <span><i className="legend-dot legend-dot--evidence" />Evidence ({categoryTotals.evidence})</span>
                <span><i className="legend-dot legend-dot--tasks" />Tasks ({categoryTotals.tasks})</span>
                <span><i className="legend-dot legend-dot--escalations" />Escalations ({categoryTotals.escalations})</span>
              </div>
            </div>

            <div className="stage-rail__card">
              <div className="stage-section-head">
                <h2>Active fleet</h2>
                {actorFilter ? (
                  <button className="text-button" type="button" onClick={() => setActorFilter(null)}>All</button>
                ) : null}
              </div>
              {agentStats.length === 0 ? (
                <p className="muted">No active agents in {windowKey}.</p>
              ) : (
                <div className="stage-fleet-pills">
                  {agentStats.slice(0, 8).map((agent) => {
                    const active = actorFilter === agent.actorId;
                    return (
                      <button
                        key={agent.actorId}
                        type="button"
                        className={active ? "stage-fleet-pill is-selected" : "stage-fleet-pill"}
                        style={hueStyle(agent.actorId)}
                        aria-pressed={active}
                        onClick={() => setActorFilter(active ? null : agent.actorId)}
                      >
                        <span className="stage-fleet-pill__dot" aria-hidden="true" />
                        <strong>{speakerName(agent.actorId)}</strong>
                        <span>{agent.count}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="stage-rail__card">
              <div className="stage-section-head">
                <h2>Hotspots</h2>
                {projectFilter ? (
                  <button className="text-button" type="button" onClick={() => setProjectFilter(null)}>All</button>
                ) : null}
              </div>
              {projectStats.length === 0 ? (
                <p className="muted">No project traffic in {windowKey}.</p>
              ) : (
                <ul className="stage-hotspot-list">
                  {projectStats.slice(0, 5).map((project) => {
                    const active = projectFilter === project.projectId;
                    return (
                      <li key={project.projectId}>
                        <button
                          type="button"
                          className={active ? "stage-hotspot-btn is-selected" : "stage-hotspot-btn"}
                          aria-pressed={active}
                          onClick={() => setProjectFilter(active ? null : project.projectId)}
                        >
                          <span>{project.name}</span>
                          <strong>{project.count}</strong>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="page activity-page">
      <PageHeader
        eyebrow="Agent Room · Portfolio Activity"
        title="Activity dashboard"
        description="Real-time fleet pulse, voice stage, and cross-project velocity across all authorized projects."
        actions={(
          <div className="activity-header-actions">
            <div className="segmented" role="group" aria-label="Activity time window">
              {WINDOWS.map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={windowKey === option}
                  onClick={() => setWindowKey(option)}
                >
                  {option}
                </button>
              ))}
            </div>
            <button
              className="button button--primary"
              type="button"
              aria-pressed={fullScreen}
              onClick={enterFullScreen}
            >
              Full screen
            </button>
            <button
              className="button button--secondary"
              type="button"
              onClick={() => loadActivity(windowKey, true)}
            >
              Refresh
            </button>
          </div>
        )}
      />

      {voice.supported ? (
        <section
          className={speaking ? "voice-stage voice-stage--speaking" : "voice-stage"}
          style={speaking ? hueStyle(speaking.actorId) : undefined}
          aria-label="Live voice stage"
        >
          <div className="voice-stage__main">
            <div className="voice-stage__head">
              <div className="voice-stage__speaker">
                <span className="eyebrow">Voice stage</span>
                <div className="voice-stage__title">
                  <strong>{speaking ? speaking.speaker : voice.enabled ? "Listening across fleet" : "Voice muted"}</strong>
                  <StatusPill value={speaking ? "working" : voice.enabled ? "connected" : "idle"} />
                  {voice.enabled ? (
                    <span className="voice-stage__engine">
                      {voice.activeEngine === "neural" ? "Neural TTS" : "Browser voice"}
                    </span>
                  ) : null}
                </div>
              </div>
              <div className="voice-stage__controls">
                <button
                  className={voice.enabled ? "button button--compact button--secondary" : "button button--compact button--primary"}
                  type="button"
                  onClick={() => voice.setEnabled(!voice.enabled)}
                >
                  {voice.enabled ? "Mute" : "Listen"}
                </button>
                {voice.audioLocked ? (
                  <button className="button button--compact button--primary" type="button" onClick={voice.unlockAudio}>
                    Unmute audio
                  </button>
                ) : null}
                {speaking ? (
                  <button className="button button--compact button--secondary" type="button" onClick={voice.skip}>
                    Skip
                  </button>
                ) : null}
                {speaking || voice.queued > 0 ? (
                  <button className="button button--compact button--secondary" type="button" onClick={voice.stop}>
                    Clear queue
                  </button>
                ) : null}
              </div>
            </div>
            <div className="voice-stage__wave">
              <VoiceWaveform bars={36} />
            </div>
            <p className="voice-stage__line">
              {speaking
                ? speaking.text
                : voice.enabled
                  ? "Standing by — new chat messages, reviews, and escalations play automatically in sequence."
                  : "Enable Listen to hear live agent narrations with a real-time audio waveform."}
            </p>
            {voice.lastError ? <p className="voice-menu__error" role="status">{voice.lastError}</p> : null}
          </div>

          <div className="voice-stage__queue" aria-label="Voice queue">
            <div className="voice-stage__queue-head">
              <span>Up next</span>
              <strong>{voice.queued} / {VOICE_QUEUE_LIMIT}</strong>
            </div>
            {voice.queuePreview.length > 0 ? (
              <ol className="voice-queue-list">
                {voice.queuePreview.map((entry) => (
                  <li key={entry.key} style={hueStyle(entry.actorId)}>
                    <span className="voice-queue-list__speaker">{entry.speaker}</span>
                    <span className="voice-queue-list__text">{entry.text}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="voice-stage__queue-empty">
                Queue is clear. Incoming updates wait here sequentially while an agent is speaking.
              </p>
            )}
          </div>
        </section>
      ) : null}

      <section className="portfolio-stats" aria-label="Activity summary">
        <div className="portfolio-stat">
          <span>Events ({windowKey})</span>
          <strong>{items.length}</strong>
          <small>{categoryTotals.chat} chat · {categoryTotals.evidence} evidence · {categoryTotals.tasks} tasks</small>
        </div>
        <div className="portfolio-stat">
          <span>Active agents</span>
          <strong>{agentStats.length}</strong>
          <small>{topAgent ? `Top: ${speakerName(topAgent.actorId)} (${topAgent.count})` : "No agent traffic in window"}</small>
        </div>
        <div className="portfolio-stat">
          <span>Active projects</span>
          <strong>{projectStats.length}</strong>
          <small>of {projects.length} authorized</small>
        </div>
        <div className="portfolio-stat">
          <span>Portfolio state</span>
          <strong>{regionCounts.coordination + regionCounts.work}</strong>
          <small>{regionCounts.coordination} coordination · {regionCounts.work} active · {regionCounts.quiet} quiet</small>
        </div>
      </section>

      <div className="activity-charts">
        <section className="panel activity-chart-card" aria-label="Activity rhythm">
          <div className="card-heading">
            <div>
              <p className="eyebrow">Velocity</p>
              <h2>Activity rhythm ({windowKey})</h2>
            </div>
            <span className="muted">Peak {maxBucket} / {windowKey === "24h" ? "hr" : windowKey === "7d" ? "day" : "2d"}</span>
          </div>
          <div className="activity-rhythm">
            {renderRhythmSvg()}
            <div className="activity-legend">
              <span><i className="legend-dot legend-dot--chat" />Chat ({categoryTotals.chat})</span>
              <span><i className="legend-dot legend-dot--evidence" />Evidence ({categoryTotals.evidence})</span>
              <span><i className="legend-dot legend-dot--tasks" />Tasks ({categoryTotals.tasks})</span>
              <span><i className="legend-dot legend-dot--escalations" />Escalations ({categoryTotals.escalations})</span>
            </div>
          </div>
        </section>

        <section className="panel activity-chart-card" aria-label="Fleet activity breakdown">
          <div className="card-heading">
            <div>
              <p className="eyebrow">Fleet</p>
              <h2>Speakers &amp; contributors</h2>
            </div>
            {actorFilter ? (
              <button className="text-button" type="button" onClick={() => setActorFilter(null)}>Clear agent</button>
            ) : (
              <span className="muted">Click to filter</span>
            )}
          </div>
          {agentStats.length === 0 ? (
            <p className="muted">No agent activity in the last {windowKey}.</p>
          ) : (
            <ul className="activity-bars">
              {agentStats.slice(0, 8).map((agent) => {
                const pct = Math.max(6, Math.round((agent.count / topAgentMax) * 100));
                const share = items.length > 0 ? Math.round((agent.count / items.length) * 100) : 0;
                const active = actorFilter === agent.actorId;
                return (
                  <li key={agent.actorId} style={hueStyle(agent.actorId)}>
                    <button
                      type="button"
                      className={active ? "activity-bar-row is-selected" : "activity-bar-row"}
                      aria-pressed={active}
                      onClick={() => setActorFilter(active ? null : agent.actorId)}
                    >
                      <div className="activity-bar-row__meta">
                        <strong>{speakerName(agent.actorId)}</strong>
                        <span>{agent.count} ({share}%) · <RelativeTime value={agent.latest} /></span>
                      </div>
                      <div className="activity-bar-track">
                        <div className="activity-bar-fill activity-bar-fill--agent" style={{ width: `${pct}%` }} />
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <div className="activity-charts">
        <section className="panel activity-chart-card" aria-label="Most active projects">
          <div className="card-heading">
            <div>
              <p className="eyebrow">Hotspots</p>
              <h2>Most active projects</h2>
            </div>
            {projectFilter ? (
              <button className="text-button" type="button" onClick={() => setProjectFilter(null)}>Clear project</button>
            ) : null}
          </div>
          {projectStats.length === 0 ? (
            <p className="muted">No project activity in the last {windowKey}.</p>
          ) : (
            <ul className="activity-bars">
              {projectStats.slice(0, 8).map((project) => {
                const pct = Math.max(6, Math.round((project.count / topProjectMax) * 100));
                const active = projectFilter === project.projectId;
                return (
                  <li key={project.projectId} className="activity-project-row">
                    <button
                      type="button"
                      className={active ? "activity-bar-row is-selected" : "activity-bar-row"}
                      aria-pressed={active}
                      onClick={() => setProjectFilter(active ? null : project.projectId)}
                    >
                      <div className="activity-bar-row__meta">
                        <strong>{project.name}</strong>
                        <span>{project.count} events · <RelativeTime value={project.latest} /></span>
                      </div>
                      <div className="activity-bar-track">
                        <div className="activity-bar-fill" style={{ width: `${pct}%` }} />
                      </div>
                    </button>
                    <button
                      type="button"
                      className="button button--compact button--secondary"
                      onClick={() => openProject(project.projectId)}
                    >
                      Open
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="panel activity-chart-card" aria-label="Portfolio distribution">
          <div className="card-heading">
            <div>
              <p className="eyebrow">Coverage</p>
              <h2>Portfolio distribution</h2>
            </div>
            <span className="muted">{projects.length} projects</span>
          </div>
          {projects.length > 0 ? (
            <>
              <div className="coverage-bar" role="img" aria-label={`Portfolio distribution: ${regionCounts.coordination} coordination, ${regionCounts.work} active, ${regionCounts.quiet} quiet, ${regionCounts.unknown} unknown`}>
                {portfolioRegions.map((region) => {
                  const count = regionCounts[region.id];
                  if (count === 0) return null;
                  const pct = (count / projects.length) * 100;
                  return (
                    <span
                      key={region.id}
                      className={`coverage-bar__seg coverage-bar__seg--${region.id}`}
                      style={{ width: `${pct}%` }}
                      title={`${region.title}: ${count}`}
                    />
                  );
                })}
              </div>
              <div className="coverage-grid">
                {portfolioRegions.map((region) => (
                  <div key={region.id} className="coverage-item">
                    <span><i className={`legend-dot legend-dot--${region.id}`} />{region.title}</span>
                    <strong>{regionCounts[region.id]}</strong>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <p className="muted">No authorized projects yet.</p>
          )}
        </section>
      </div>

      <section className="panel activity-feed-panel" aria-label="Live activity stream">
        <div className="card-heading">
          <div>
            <p className="eyebrow">Live stream</p>
            <h2>Recent events ({filteredItems.length})</h2>
          </div>
          <div className="activity-feed-controls">
            <div className="segmented" role="group" aria-label="Filter activity category">
              {CATEGORIES.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={category === option.value}
                  onClick={() => setCategory(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {hasFilters ? (
              <button
                className="text-button"
                type="button"
                onClick={() => {
                  setCategory("all");
                  setActorFilter(null);
                  setProjectFilter(null);
                }}
              >
                Reset filters
              </button>
            ) : null}
          </div>
        </div>

        <Freshness loadedAt={loadedAt} />

        <StatePanel
          state={loading && items.length === 0 ? "loading" : error && items.length === 0 ? "error" : filteredItems.length === 0 ? "empty" : "ready"}
          error={error}
          emptyTitle="No matching activity"
          emptyBody={hasFilters ? "Try widening the time window or resetting active filters." : `No non-heartbeat progress events recorded in the last ${windowKey}.`}
          onRetry={() => loadActivity(windowKey, true)}
        >
          <ul className="activity-feed-list">
            {filteredItems.slice(0, 60).map((item) => {
              const narration = narrateActivity(item);
              const projectName = item.project_name || item.project_id;
              return (
                <li
                  key={`${item.project_id}:${item.cursor}:${item.id}`}
                  className="activity-feed-item"
                  style={hueStyle(item.actor_id)}
                >
                  <div className="activity-feed-item__meta">
                    <button
                      type="button"
                      className="activity-project-pill"
                      onClick={() => openProject(item.project_id)}
                    >
                      {projectName}
                    </button>
                    <span className="activity-feed-item__kind">{activityKindLabel(item)}</span>
                    <span className="activity-feed-item__actor">{narration.speaker}</span>
                    <RelativeTime value={item.occurred_at} />
                    {voice.supported ? (
                      <button
                        type="button"
                        className="text-button activity-feed-item__speak"
                        onClick={() => voice.speakNow(item)}
                      >
                        Speak
                      </button>
                    ) : null}
                  </div>
                  <p className="activity-feed-item__body">{item.summary || item.title || narration.predicate}</p>
                </li>
              );
            })}
          </ul>
        </StatePanel>
      </section>
    </div>
  );
}
