import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from "react";
import { useAuth } from "./auth/AuthContext";
import { AppShell } from "./components/AppShell";
import { ActivityPage } from "./pages/ActivityPage";
import { AttentionPage } from "./pages/AttentionPage";
import { ApprovalsPage } from "./pages/ApprovalsPage";
import { BudgetsPage } from "./pages/BudgetsPage";
import { ChatPage } from "./pages/ChatPage";
import { EvidencePage } from "./pages/EvidencePage";
import { HealthPage } from "./pages/HealthPage";
import { LoginPage } from "./pages/LoginPage";
import { SessionsPage } from "./pages/SessionsPage";
import { TasksPage } from "./pages/TasksPage";
import { TimelinePage } from "./pages/TimelinePage";
import { WorkersPage } from "./pages/WorkersPage";
import { WorkspacePage } from "./pages/WorkspacePage";
import { StreamProvider } from "./stream/StreamContext";
import { VoiceProvider } from "./voice/VoiceContext";

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Agent Room UI failure", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <main className="fatal-error">
          <p className="eyebrow">Interface failure</p>
          <h1>Agent Room could not render this view.</h1>
          <p>{this.state.error.message}</p>
          <button className="button button--primary" type="button" onClick={() => window.location.reload()}>
            Reload the control room
          </button>
        </main>
      );
    }
    return this.props.children;
  }
}

function renderRoute(pathname: string, navigate: (to: string, replace?: boolean) => void): ReactNode {
  switch (pathname) {
    case "/": return <AttentionPage />;
    case "/portfolio": return <WorkspacePage mode="portfolio" navigate={navigate} />;
    case "/activity": return <ActivityPage navigate={navigate} />;
    case "/workspace": return <WorkspacePage mode="project" navigate={navigate} />;
    case "/workers": return <WorkersPage />;
    case "/tasks": return <TasksPage />;
    case "/approvals": return <ApprovalsPage />;
    case "/timeline": return <TimelinePage />;
    case "/evidence": return <EvidencePage />;
    case "/chat": return <ChatPage />;
    case "/budgets": return <BudgetsPage />;
    case "/health": return <HealthPage />;
    case "/sessions": return <SessionsPage />;
    default: return <Redirect to="/" navigate={navigate} />;
  }
}

function useLocation() {
  const [loc, setLoc] = useState(() => ({ pathname: window.location.pathname, search: window.location.search }));
  useEffect(() => {
    const update = () => setLoc({ pathname: window.location.pathname, search: window.location.search });
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);
  const navigate = (to: string, replace = false) => {
    window.history[replace ? "replaceState" : "pushState"]({}, "", to);
    setLoc({ pathname: window.location.pathname, search: window.location.search });
  };
  return { pathname: loc.pathname, search: loc.search, navigate };
}

function Redirect({ to, navigate }: { to: string; navigate: (to: string, replace?: boolean) => void }) {
  useEffect(() => navigate(to, true), [navigate, to]);
  return null;
}

function ProtectedRoutes({ pathname, search, navigate }: {
  pathname: string;
  search: string;
  navigate: (to: string, replace?: boolean) => void;
}) {
  const { session, loading, error, refresh } = useAuth();
  if (loading) {
    return <main className="bootstrap-state" role="status"><span className="spinner" aria-hidden="true" /><h1>Opening Agent Room</h1><p>Verifying your session and permissions.</p></main>;
  }
  if (error) {
    return <main className="bootstrap-state" role="alert"><span className="state-icon" aria-hidden="true">!</span><h1>Agent Room is unreachable</h1><p>{error}</p><button className="button button--primary" type="button" onClick={() => void refresh()}>Try again</button></main>;
  }
  if (!session) {
    return <LoginPage navigate={navigate} />;
  }
  return (
    <StreamProvider>
      <VoiceProvider>
        <AppShell pathname={pathname} search={search} navigate={navigate}>
          {renderRoute(pathname, navigate)}
        </AppShell>
      </VoiceProvider>
    </StreamProvider>
  );
}

export function App() {
  const { pathname, search, navigate } = useLocation();
  return (
    <ErrorBoundary>
      {pathname === "/login" ? <LoginPage navigate={navigate} /> : <ProtectedRoutes pathname={pathname} search={search} navigate={navigate} />}
    </ErrorBoundary>
  );
}
