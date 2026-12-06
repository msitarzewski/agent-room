import { useState, type MouseEvent, type ReactNode } from "react";
import { useAuth } from "../auth/AuthContext";
import { useStream } from "../stream/StreamContext";
import { RelativeTime, StatusPill } from "./Common";

const navigation = [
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
const RECENT_PROJECT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function AppShell({ children, pathname, navigate }: {
  children: ReactNode;
  pathname: string;
  navigate: (to: string) => void;
}) {
  const { session, projects, projectId, setProjectId, logout } = useAuth();
  const stream = useStream();
  const [mountedAt] = useState(() => Date.now());
  const isPortfolio = pathname === "/portfolio";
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
          className={isPortfolio ? "brand brand--active" : "brand"}
          aria-current={isPortfolio ? "page" : undefined}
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
          <ul className="nav-list">
            {navigation.map((item) => (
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
          {stream.status !== "connected" ? (
            <button className="button button--compact button--secondary" type="button" onClick={stream.reconnect}>
              Reconnect
            </button>
          ) : null}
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
