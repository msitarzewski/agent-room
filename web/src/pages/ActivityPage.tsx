import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { api } from "../api/client";
import type { PortfolioActivityItem, PortfolioActivityWindow, StreamMessage } from "../api/types";
import { useAuth } from "../auth/AuthContext";
import { Freshness, PageHeader, RelativeTime, StatusPill } from "../components/Common";
import { VoiceWaveform } from "../components/VoiceWaveform";
import { STREAM_EVENT, useStream } from "../stream/StreamContext";
import { useVoice } from "../voice/VoiceContext";
import {
  agentHue,
  classifyActivity,
  speakerName,
  VOICE_QUEUE_LIMIT,
} from "../voice/voiceEngine";
import { loadPortfolio, mergePortfolio, OVERVIEW_REFRESH_MS, portfolioRegions, projectRegion, type PortfolioEntry, type PortfolioRegion } from "../workspace/data";

type ActivityBucketKind = "chat" | "evidence" | "tasks" | "escalations";

const WINDOWS: PortfolioActivityWindow[] = ["24h", "7d", "30d"];
const ACTIVITY_REFRESH_MS = 15_000;
const STREAM_REFRESH_MS = 1_000;
const ACTIVITY_FETCH_LIMIT = 200;

interface TimeBucket {
  key: string;
  label: string;
  chat: number;
  evidence: number;
  tasks: number;
  escalations: number;
  total: number;
}

function categorize(item: PortfolioActivityItem): ActivityBucketKind {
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
    const date = new Date(startMs);
    const label = windowKey === "24h"
      ? `${String(date.getHours()).padStart(2, "0")}:00`
      : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    return { key: `${startMs}`, label, chat: 0, evidence: 0, tasks: 0, escalations: 0, total: 0 };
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
  const [stageMode, setStageMode] = useState(
    () => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("stage") === "1",
  );
  const [windowKey, setWindowKey] = useState<PortfolioActivityWindow>("24h");
  const [items, setItems] = useState<PortfolioActivityItem[]>([]);
  const [overviews, setOverviews] = useState<Record<string, PortfolioEntry>>({});
  const [error, setError] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const refreshActivity = useRef<(() => void) | null>(null);

  const syncStageQuery = useCallback((active: boolean) => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (active) url.searchParams.set("stage", "1");
    else url.searchParams.delete("stage");
    window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);

  const exitStage = useCallback(() => {
    setStageMode(false);
    syncStageQuery(false);
  }, [syncStageQuery]);

  const enterStage = useCallback(() => {
    setStageMode(true);
    syncStageQuery(true);
  }, [syncStageQuery]);

  useEffect(() => {
    if (!stageMode || typeof document === "undefined") return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        exitStage();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [stageMode, exitStage]);

  useEffect(() => {
    if (projects.length === 0) {
      setItems([]);
      return;
    }
    const controller = new AbortController();
    let loading = false;
    let queued = false;
    let streamTimer: number | undefined;
    const refresh = () => {
      // A poll or manual refresh also covers any pending stream notifications.
      window.clearTimeout(streamTimer);
      streamTimer = undefined;
      if (loading) {
        queued = true;
        return;
      }
      loading = true;
      setError(null);
      void api.portfolioActivity(windowKey, ACTIVITY_FETCH_LIMIT, controller.signal)
        .then((page) => {
          if (controller.signal.aborted) return;
          setItems(page.items);
          setLoadedAt(new Date().toISOString());
          setNowMs(Date.now());
        })
        .catch((caught) => {
          if (controller.signal.aborted) return;
          setError(caught instanceof Error ? caught.message : "Unable to load portfolio activity.");
        })
        .finally(() => {
          loading = false;
          if (queued && !controller.signal.aborted) {
            queued = false;
            refresh();
          }
        });
    };
    refreshActivity.current = refresh;
    refresh();
    const timer = window.setInterval(refresh, ACTIVITY_REFRESH_MS);
    const onStream = (event: Event) => {
      const frameType = (event as CustomEvent<StreamMessage | undefined>).detail?.type;
      if (frameType === "heartbeat" || frameType === "stream_connected" || queued || streamTimer !== undefined) return;
      streamTimer = window.setTimeout(refresh, STREAM_REFRESH_MS);
    };
    window.addEventListener(STREAM_EVENT, onStream);
    return () => {
      refreshActivity.current = null;
      controller.abort();
      window.clearInterval(timer);
      window.clearTimeout(streamTimer);
      window.removeEventListener(STREAM_EVENT, onStream);
    };
  }, [windowKey, projects]);

  useEffect(() => {
    if (projects.length === 0) {
      setOverviews({});
      return;
    }
    const controller = new AbortController();
    let timer: number | undefined;
    const refresh = () => {
      void loadPortfolio(projects, controller.signal).then((entries) => {
        if (controller.signal.aborted) return;
        setOverviews((previous) => mergePortfolio(previous, entries));
        // Schedule after completion so slow batches never overlap.
        if (Object.values(entries).some((entry) => entry.state !== "denied")) {
          timer = window.setTimeout(refresh, OVERVIEW_REFRESH_MS);
        }
      }).catch(() => {
        // Abort on unmount or a changed project list.
      });
    };
    refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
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
        [region.id]: projects.filter((p) => projectRegion(overviews[p.id]?.overview, nowMs) === region.id).length,
      }),
      { coordination: 0, work: 0, quiet: 0, unknown: 0 },
    ),
    [projects, overviews, nowMs],
  );

  const openProject = (id: string) => {
    if (stageMode) exitStage();
    setProjectId(id);
    navigate(`/workspace?project=${encodeURIComponent(id)}`);
  };

  const speaking = voice.speaking;
  const topAgent = agentStats[0];
  const topProjectMax = Math.max(1, projectStats[0]?.count ?? 1);
  const topAgentMax = Math.max(1, agentStats[0]?.count ?? 1);
  const chartWidth = 600;
  const chartHeight = stageMode ? 132 : 148;
  const barStep = chartWidth / Math.max(1, buckets.length);
  const barW = Math.max(6, Math.min(22, barStep * 0.68));

  const renderVoiceStrip = (hero: boolean) => {
    if (!voice.supported) return null;
    return (
      <section
        className={speaking ? `voice-stage voice-stage--compact voice-stage--speaking${hero ? " voice-stage--hero" : ""}` : `voice-stage voice-stage--compact${hero ? " voice-stage--hero" : ""}`}
        style={speaking ? hueStyle(speaking.actorId) : undefined}
        aria-label={hero ? "Full-window live voice stage" : "Live voice stage"}
      >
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
            <span className="voice-stage__queue-pill" aria-label={`Voice queue ${voice.queued} of ${VOICE_QUEUE_LIMIT}`}>
              Queue {voice.queued}/{VOICE_QUEUE_LIMIT}
            </span>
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
          <VoiceWaveform bars={hero ? 48 : 36} variant={hero ? "hero" : "stage"} />
        </div>
        {voice.queuePreview.length > 0 ? (
          <div className="stage-hero__queue" aria-label="Up next voice queue">
            <span className="stage-hero__queue-label">Up next</span>
            <ol className="stage-queue-pills">
              {voice.queuePreview.map((entry) => (
                <li key={entry.key} style={hueStyle(entry.actorId)}>
                  <span className="stage-fleet-pill__dot" aria-hidden="true" />
                  <strong>{entry.speaker}</strong>
                </li>
              ))}
            </ol>
          </div>
        ) : null}
        {voice.lastError ? <p className="voice-menu__error" role="status">{voice.lastError}</p> : null}
      </section>
    );
  };

  const renderStatsAndCharts = () => (
    <>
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

      {error ? (
        <div className="state-panel state-panel--danger" role="alert">
          <span className="state-icon" aria-hidden="true">!</span>
          <div>
            <strong>Unable to refresh telemetry</strong>
            <p>{error}</p>
            <button className="button button--secondary" type="button" onClick={() => refreshActivity.current?.()}>
              Try again
            </button>
          </div>
        </div>
      ) : null}

      <div className="activity-charts-grid">
        <section className="panel activity-chart-card" aria-label="Activity rhythm">
          <div className="card-heading">
            <div>
              <p className="eyebrow">Velocity</p>
              <h2>Activity rhythm ({windowKey})</h2>
            </div>
            <span className="muted">Peak {maxBucket} / {windowKey === "24h" ? "hr" : windowKey === "7d" ? "day" : "2d"}</span>
          </div>
          <div className="activity-rhythm">
            <svg
              className="activity-rhythm__svg"
              viewBox={`0 0 ${chartWidth} ${chartHeight + 22}`}
              role="img"
              aria-label={`Stacked activity bar chart across ${windowKey} showing ${items.length} total events`}
            >
              {[0.25, 0.5, 0.75, 1].map((ratio) => (
                <line
                  key={ratio}
                  className="activity-rhythm__grid"
                  x1={0}
                  x2={chartWidth}
                  y1={Math.round(chartHeight * (1 - ratio))}
                  y2={Math.round(chartHeight * (1 - ratio))}
                />
              ))}
              {buckets.map((bucket, index) => {
                const x = index * barStep + (barStep - barW) / 2;
                const scale = bucket.total > 0 ? (bucket.total / maxBucket) * (chartHeight - 10) : 0;
                const segs: Array<{ cls: string; count: number }> = [
                  { cls: "bar--chat", count: bucket.chat },
                  { cls: "bar--evidence", count: bucket.evidence },
                  { cls: "bar--tasks", count: bucket.tasks },
                  { cls: "bar--escalations", count: bucket.escalations },
                ];
                let cursorY = chartHeight;
                const showTick = buckets.length <= 8 || index === 0 || index === buckets.length - 1 || index % 4 === 0;
                return (
                  <g key={bucket.key}>
                    <title>
                      {`${bucket.label}: ${bucket.total} total (${bucket.chat} chat, ${bucket.evidence} evidence, ${bucket.tasks} tasks, ${bucket.escalations} escalations)`}
                    </title>
                    {bucket.total === 0 ? (
                      <rect className="bar--empty" x={x} y={chartHeight - 2} width={barW} height={2} rx={1} />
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
                      <text
                        className="activity-rhythm__tick"
                        x={index === 0 ? 0 : index === buckets.length - 1 ? chartWidth : x + barW / 2}
                        y={chartHeight + 16}
                        textAnchor={index === 0 ? "start" : index === buckets.length - 1 ? "end" : "middle"}
                      >
                        {bucket.label}
                      </text>
                    ) : null}
                  </g>
                );
              })}
            </svg>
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
            <span className="muted">{agentStats.length} active</span>
          </div>
          {agentStats.length === 0 ? (
            <p className="muted">No agent activity in the last {windowKey}.</p>
          ) : (
            <ul className="activity-bars">
              {agentStats.slice(0, 7).map((agent) => {
                const pct = Math.max(6, Math.round((agent.count / topAgentMax) * 100));
                const share = items.length > 0 ? Math.round((agent.count / items.length) * 100) : 0;
                return (
                  <li key={agent.actorId} style={hueStyle(agent.actorId)} className="activity-bar-item">
                    <div className="activity-bar-row__meta">
                      <strong>{speakerName(agent.actorId)}</strong>
                      <span>{agent.count} ({share}%) · <RelativeTime value={agent.latest} /></span>
                    </div>
                    <div className="activity-bar-track">
                      <div className="activity-bar-fill activity-bar-fill--agent" style={{ width: `${pct}%` }} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="panel activity-chart-card" aria-label="Most active projects">
          <div className="card-heading">
            <div>
              <p className="eyebrow">Hotspots</p>
              <h2>Most active projects</h2>
            </div>
            <span className="muted">{projectStats.length} active</span>
          </div>
          {projectStats.length === 0 ? (
            <p className="muted">No project activity in the last {windowKey}.</p>
          ) : (
            <ul className="activity-bars">
              {projectStats.slice(0, 6).map((project) => {
                const pct = Math.max(6, Math.round((project.count / topProjectMax) * 100));
                return (
                  <li key={project.projectId} className="activity-project-row">
                    <div className="activity-bar-item">
                      <div className="activity-bar-row__meta">
                        <strong>{project.name}</strong>
                        <span>{project.count} events · <RelativeTime value={project.latest} /></span>
                      </div>
                      <div className="activity-bar-track">
                        <div className="activity-bar-fill" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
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
              <div
                className="coverage-bar"
                role="img"
                aria-label={`Portfolio distribution: ${regionCounts.coordination} coordination, ${regionCounts.work} active, ${regionCounts.quiet} quiet, ${regionCounts.unknown} unknown`}
              >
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
              {Object.values(overviews).some((entry) => entry.transient) && (
                <p className="muted" role="status">Project summaries could not refresh. Retrying in one minute.</p>
              )}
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
    </>
  );

  if (stageMode) {
    return (
      <div
        className={speaking ? "activity-stage-overlay activity-stage-overlay--speaking" : "activity-stage-overlay"}
        style={speaking ? hueStyle(speaking.actorId) : undefined}
        role="region"
        aria-label="Full-window real-time activity stage"
      >
        <header className="stage-topbar">
          <div className="stage-topbar__status">
            <span className={`presence-dot presence-dot--${stream.status}`} aria-hidden="true" />
            <span className="eyebrow">Agent Room · Live</span>
            <StatusPill value={stream.status} />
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
            <button
              className="button button--compact button--secondary"
              type="button"
              onClick={exitStage}
            >
              Exit stage
            </button>
          </div>
        </header>

        {renderVoiceStrip(true)}
        <div className="stage-telemetry">
          {renderStatsAndCharts()}
        </div>
      </div>
    );
  }

  return (
    <div className="page activity-page">
      <PageHeader
        eyebrow="Agent Room · Portfolio Activity"
        title="Activity dashboard"
        description="Real-time fleet pulse, voice waveform, and cross-project velocity across all authorized projects."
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
              aria-pressed={stageMode}
              onClick={enterStage}
            >
              Stage view
            </button>
            <button
              className="button button--secondary"
              type="button"
              onClick={() => refreshActivity.current?.()}
            >
              Refresh
            </button>
          </div>
        )}
      />

      <Freshness loadedAt={loadedAt} />
      {renderVoiceStrip(false)}
      {renderStatsAndCharts()}

      <p className="activity-chat-footer muted">
        Want the full message transcript?{" "}
        <button className="text-button" type="button" onClick={() => navigate("/chat?scope=all")}>
          Open Chat (All)
        </button>
      </p>
    </div>
  );
}
