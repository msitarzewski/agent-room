import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useAuth } from "../auth/AuthContext";
import { useStream } from "../stream/StreamContext";
import { useVoice } from "../voice/VoiceContext";
import {
  candidateVoices,
  FLEET_ACTORS,
  speakerName,
  type VoiceEnginePreference,
  type VoiceMode,
  type VoiceScope,
} from "../voice/voiceEngine";
import { RelativeTime, StatusPill } from "./Common";
import { VoiceWaveform } from "./VoiceWaveform";

const portfolioNavigation = [
  { to: "/portfolio", match: "/portfolio", label: "Portfolio", glyph: "◈" },
  { to: "/activity", match: "/activity", label: "Activity", glyph: "∿" },
  { to: "/chat?scope=all", match: "/chat", label: "Chat (All)", glyph: "◌" },
  { to: "/health?scope=portfolio", match: "/health", label: "Health", glyph: "＋" },
];

const compactPortfolioLinks = portfolioNavigation.slice(0, 2);

const projectNavigation = [
  { to: "/workspace", label: "Observatory", glyph: "✧" },
  { to: "/", label: "Attention", glyph: "⌁", end: true },
  { to: "/workers", label: "Workers & runs", glyph: "◉" },
  { to: "/tasks", label: "Tasks & review", glyph: "▦" },
  { to: "/approvals", label: "Approvals", glyph: "✓" },
  { to: "/timeline", label: "Timeline", glyph: "≋" },
  { to: "/evidence", label: "Evidence", glyph: "◇" },
  { to: "/chat", label: "Chat", glyph: "◌" },
  { to: "/budgets", label: "Costs & budgets", glyph: "◒" },
  { to: "/health", label: "Health", glyph: "＋" },
  { to: "/sessions", label: "Sessions", glyph: "◎" },
];

const PORTFOLIO_OPTION = "__portfolio__";
const VOICE_MODES: { value: VoiceMode; label: string }[] = [
  { value: "decisions", label: "Chat & decisions" },
  { value: "all", label: "All progress" },
];
const VOICE_SCOPES: { value: VoiceScope; label: string }[] = [
  { value: "all", label: "All projects" },
  { value: "project", label: "This project" },
];
const VOICE_ENGINES: { value: VoiceEnginePreference; label: string }[] = [
  { value: "auto", label: "Neural" },
  { value: "browser", label: "Browser" },
];

/** Compact, opt-in ambient voice controls; nothing renders where the browser cannot speak. */
function AmbientVoiceControls() {
  const voice = useVoice();
  const menuRef = useRef<HTMLDetailsElement | null>(null);

  // A native <details> stays open; close the popover like one on outside press or Escape.
  useEffect(() => {
    if (!voice.enabled) return;
    const close = (event: PointerEvent | KeyboardEvent) => {
      const menu = menuRef.current;
      if (!menu?.open) return;
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
        const hadFocus = menu.contains(document.activeElement);
        menu.open = false;
        if (hadFocus) menu.querySelector("summary")?.focus();
      } else if (!(event.target instanceof Node && menu.contains(event.target))) {
        menu.open = false;
      }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [voice.enabled]);

  if (!voice.supported) return null;
  const speaking = voice.speaking;
  const useNeuralVoices = voice.activeEngine === "neural" && voice.serverConfig.enabled;
  const browserChoices = candidateVoices(voice.voices);
  const voiceChoices = useNeuralVoices
    ? voice.serverConfig.voices.map((id) => ({ value: id, label: id }))
    : browserChoices.map((v) => ({ value: v.voiceURI, label: `${v.name} (${v.lang})` }));
  return (
    <div className={voice.enabled ? "voice-controls voice-controls--on" : "voice-controls"} role="group" aria-label="Ambient voice">
      <button
        className="voice-toggle"
        type="button"
        aria-pressed={voice.enabled}
        title={voice.enabled ? "Ambient voice is on. Select to mute." : "Speak new chat and decisions aloud"}
        onClick={() => voice.setEnabled(!voice.enabled)}
      >
        <VoiceWaveform bars={5} compact className="voice-toggle__wave" />
        Listen
      </button>
      {voice.enabled || speaking ? (
        <span className="voice-now" title={speaking?.text}>
          {speaking ? speaking.speaker : "Listening"}
          {voice.queued > 0 ? <span className="voice-queue-badge" title={`${voice.queued} queued`}>+{voice.queued}</span> : null}
        </span>
      ) : null}
      {voice.audioLocked ? (
        <button className="button button--compact button--primary" type="button" onClick={voice.unlockAudio}>
          Unmute audio
        </button>
      ) : null}
      {speaking ? (
        <button className="button button--compact button--secondary" type="button" onClick={voice.skip}>Skip</button>
      ) : null}
      {voice.enabled ? (
        <details className="voice-menu" ref={menuRef}>
          <summary>Voice options</summary>
          <div className="voice-menu__body">
            {voice.serverConfig.enabled ? (
              <>
                <span className="voice-menu__label" id="voice-engine-label">Engine</span>
                <div className="segmented" role="group" aria-labelledby="voice-engine-label">
                  {VOICE_ENGINES.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={voice.enginePreference === option.value}
                      onClick={() => voice.setEnginePreference(option.value)}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              </>
            ) : null}
            <span className="voice-menu__label" id="voice-mode-label">Speak</span>
            <div className="segmented" role="group" aria-labelledby="voice-mode-label">
              {VOICE_MODES.map((option) => (
                <button key={option.value} type="button" aria-pressed={voice.mode === option.value} onClick={() => voice.setMode(option.value)}>
                  {option.label}
                </button>
              ))}
            </div>
            <span className="voice-menu__label" id="voice-scope-label">From</span>
            <div className="segmented" role="group" aria-labelledby="voice-scope-label">
              {VOICE_SCOPES.map((option) => (
                <button key={option.value} type="button" aria-pressed={voice.scope === option.value} onClick={() => voice.setScope(option.value)}>
                  {option.label}
                </button>
              ))}
            </div>
            {voiceChoices.length > 0 ? (
              <div className="voice-menu__fleet">
                <span className="voice-menu__label">Fleet voices</span>
                {FLEET_ACTORS.map((actorId) => {
                  const name = speakerName(actorId);
                  const current = useNeuralVoices ? (voice.serverOverrides[actorId] ?? "") : (voice.overrides[actorId] ?? "");
                  return (
                    <div className="voice-menu__actor" key={actorId}>
                      <label htmlFor={`voice-select-${actorId}`}>{name}</label>
                      <select
                        id={`voice-select-${actorId}`}
                        value={current}
                        onChange={(event) => {
                          const next = event.target.value || null;
                          if (useNeuralVoices) voice.setServerVoiceOverride(actorId, next);
                          else voice.setVoiceOverride(actorId, next);
                        }}
                      >
                        <option value="">Auto</option>
                        {voiceChoices.map((choice) => (
                          <option key={choice.value} value={choice.value}>{choice.label}</option>
                        ))}
                      </select>
                      <button
                        className="button button--compact button--secondary"
                        type="button"
                        aria-label={`Preview ${name} voice`}
                        onClick={() => voice.testVoice(actorId)}
                      >
                        Test
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : null}
            {voice.lastError ? <p className="voice-menu__error" role="status">{voice.lastError}</p> : null}
            <div className="voice-menu__actions">
              <button className="button button--compact button--secondary" type="button" onClick={voice.stop} disabled={!speaking && voice.queued === 0}>
                Stop speaking
              </button>
              <button className="button button--compact button--secondary" type="button" onClick={() => voice.setEnabled(false)}>
                Mute
              </button>
            </div>
            <small>Never speaks heartbeats. An agent&apos;s progress updates are skipped within 8 seconds of its last spoken update; at most 6 updates wait.</small>
          </div>
        </details>
      ) : null}
    </div>
  );
}
const RECENT_PROJECT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function AppShell({ children, pathname, search = "", navigate }: {
  children: ReactNode;
  pathname: string;
  search?: string;
  navigate: (to: string) => void;
}) {
  const { session, projects, projectId, setProjectId, logout } = useAuth();
  const stream = useStream();
  const [mountedAt] = useState(() => Date.now());
  const params = new URLSearchParams(search);
  const isPortfolio = pathname === "/portfolio"
    || pathname === "/activity"
    || (pathname === "/chat" && params.get("scope") === "all")
    || (pathname === "/health" && params.get("scope") === "portfolio");
  const activeProject = projects.find((project) => project.id === projectId) ?? null;
  const recentCutoff = mountedAt - RECENT_PROJECT_WINDOW_MS;
  const recentProjects = projects
    .filter((project) => {
      const parsed = Date.parse(project.last_activity_at ?? "");
      return Number.isFinite(parsed) && parsed >= recentCutoff;
    })
    .sort((a, b) => Date.parse(b.last_activity_at ?? "") - Date.parse(a.last_activity_at ?? "") || a.name.localeCompare(b.name));
  const recentIds = new Set(recentProjects.map((project) => project.id));
  const otherProjects = projects.filter((project) => !recentIds.has(project.id));

  const handleNavClick = (to: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      navigate(to);
    }
  };

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">Skip to content</a>
      <aside className="sidebar" aria-label="Primary">
        <a
          href="/portfolio"
          className={pathname === "/portfolio" ? "brand brand--active" : "brand"}
          aria-current={pathname === "/portfolio" ? "page" : undefined}
          onClick={handleNavClick("/portfolio")}
        >
          <span className="brand-mark" aria-hidden="true">AR</span>
          <div><strong>Agent Room</strong><span>Portfolio &amp; control plane</span></div>
        </a>
        <label className="project-picker" htmlFor="project-id">
          <span>Project</span>
          <select
            id="project-id"
            value={projects.length === 0 ? "" : isPortfolio ? PORTFOLIO_OPTION : (projectId ?? "")}
            onChange={(event) => {
              const next = event.target.value;
              if (next === PORTFOLIO_OPTION) {
                navigate("/portfolio");
                return;
              }
              setProjectId(next);
              if (isPortfolio) {
                navigate(`/workspace?project=${encodeURIComponent(next)}`);
              }
            }}
            disabled={projects.length === 0}
          >
            {projects.length === 0 ? <option value="">No authorized projects</option> : (
              <option value={PORTFOLIO_OPTION}>All projects (Portfolio)</option>
            )}
            {recentProjects.length > 0 ? (
              <>
                <optgroup label="Active recently">
                  {recentProjects.map((project) => <option value={project.id} key={project.id}>{project.name}</option>)}
                </optgroup>
                {otherProjects.length > 0 ? (
                  <optgroup label="All projects">
                    {otherProjects.map((project) => <option value={project.id} key={project.id}>{project.name}</option>)}
                  </optgroup>
                ) : null}
              </>
            ) : (
              projects.map((project) => <option value={project.id} key={project.id}>{project.name}</option>)
            )}
          </select>
        </label>
        <nav aria-label="Primary navigation">
          {isPortfolio ? (
            <>
              <p className="nav-section-label">Portfolio</p>
              <ul className="nav-list">
                {portfolioNavigation.map((item) => {
                  const active = pathname === item.match;
                  return (
                    <li key={item.to}>
                      <a
                        href={item.to}
                        className={active ? "active" : undefined}
                        aria-current={active ? "page" : undefined}
                        onClick={handleNavClick(item.to)}
                      >
                        <span aria-hidden="true">{item.glyph}</span>{item.label}
                      </a>
                    </li>
                  );
                })}
              </ul>
              {recentProjects.length > 0 ? (
                <div className="nav-recent">
                  <p className="nav-section-label">Active recently</p>
                  <ul className="nav-recent-list">
                    {recentProjects.slice(0, 5).map((project) => (
                      <li key={project.id}>
                        <button
                          type="button"
                          onClick={() => {
                            setProjectId(project.id);
                            navigate(`/workspace?project=${encodeURIComponent(project.id)}`);
                          }}
                        >
                          <span className="nav-recent-dot" aria-hidden="true" />
                          <span>{project.name}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <p className="nav-scope-hint">
                Select a project above for Tasks, Workers, Timeline, Evidence, Budgets, and Sessions.
              </p>
            </>
          ) : (
            <>
              <p className="nav-section-label">Portfolio</p>
              <ul className="nav-list nav-list--compact">
                {compactPortfolioLinks.map((item) => (
                  <li key={item.to}>
                    <a href={item.to} onClick={handleNavClick(item.to)}>
                      <span aria-hidden="true">{item.glyph}</span>{item.label}
                    </a>
                  </li>
                ))}
              </ul>
              <p className="nav-section-label nav-section-label--spaced">
                {activeProject ? activeProject.name : "Project"}
              </p>
              <ul className="nav-list">
                {projectNavigation.map((item) => (
                  <li key={item.to}>
                    <a
                      href={item.to}
                      className={pathname === item.to || (!item.end && pathname.startsWith(`${item.to}/`)) ? "active" : undefined}
                      aria-current={pathname === item.to ? "page" : undefined}
                      onClick={handleNavClick(item.to)}
                    >
                      <span aria-hidden="true">{item.glyph}</span>{item.label}
                    </a>
                  </li>
                ))}
              </ul>
            </>
          )}
        </nav>
        <div className="sidebar-footer">
          <div className="identity">
            <span className="avatar">{session?.user.display_name.slice(0, 2).toUpperCase()}</span>
            <div><strong>{session?.user.display_name}</strong><span>{session?.user.username}</span></div>
          </div>
          <button className="text-button" type="button" onClick={() => void logout()}>Sign out</button>
        </div>
      </aside>
      <div className="workspace">
        <header className="topbar">
          <div className="stream-state">
            <span className={`presence-dot presence-dot--${stream.status}`} aria-hidden="true" />
            <span>Live stream</span>
            <StatusPill value={stream.status} />
            {stream.lastMessageAt ? (
              <span className="muted">
                {isPortfolio && activeProject ? `Last ${activeProject.name} activity ` : "Last project activity "}
                <RelativeTime value={stream.lastMessageAt} />
              </span>
            ) : null}
            <details className="stream-health"><summary>Connection details</summary><div className="stream-health__body">
              <p>Connection opened {stream.connectedAt ? <RelativeTime value={stream.connectedAt} /> : "Not established"}</p>
              <p>Last message received {stream.lastReceivedAt ? <RelativeTime value={stream.lastReceivedAt} /> : "Waiting for a message"}</p>
              <small>Message receipt includes heartbeats.</small>
            </div></details>
          </div>
          <div className="topbar-actions">
            <AmbientVoiceControls />
            {stream.status !== "connected" ? (
              <button className="button button--compact button--secondary" type="button" onClick={stream.reconnect}>
                Reconnect
              </button>
            ) : null}
          </div>
        </header>
        {stream.status === "reconnecting" || stream.status === "error" || stream.status === "disconnected" ? (
          <div className="connection-banner" role="status">
            <strong>Live updates {stream.status}.</strong> Displayed data remains available but may be stale.
          </div>
        ) : null}
        <main id="main-content" tabIndex={-1}>{children}</main>
      </div>
    </div>
  );
}
