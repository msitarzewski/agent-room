import { useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { api } from "../api/client";
import type { ChatMessage, PortfolioActivityItem } from "../api/types";
import { useAuth } from "../auth/AuthContext";
import { ActionFeedback, Freshness, PageHeader, RelativeTime, StatePanel, StatusPill } from "../components/Common";
import { loadAllPages, useProjectResource } from "../hooks/useCollection";
import { subscribeProjectChanges } from "../stream/StreamContext";
import { useVoice } from "../voice/VoiceContext";
import { activityKindLabel, agentHue, classifyActivity, FLEET_ACTORS, narrateActivity, speakerName } from "../voice/voiceEngine";

type RoomView = "work" | "chat";
type RoomScope = "project" | "all";

interface RoomEntry {
  key: string;
  activity: PortfolioActivityItem;
  /** Full project chat records keep their role and session/run provenance. */
  message?: ChatMessage;
}

export const ROOM_ACTIVITY_WINDOW = "7d";
export const ROOM_ACTIVITY_LIMIT = 60;
export const ROOM_PORTFOLIO_REFRESH = 30_000;
const VIEWS: { value: RoomView; label: string }[] = [
  { value: "work", label: "Work + Chat" },
  { value: "chat", label: "Chat only" },
];
const SCOPES: { value: RoomScope; label: string }[] = [
  { value: "project", label: "This project" },
  { value: "all", label: "All projects" },
];

const isEmptyRoom = (entries: RoomEntry[]) => entries.length === 0;
const isChat = (item: PortfolioActivityItem) => item.type === "chat_message.created";
/** Narrated work is what voice would narrate in all-progress mode; raw runtime telemetry stays in Timeline. */
const isNarratedWork = (item: PortfolioActivityItem) => !isChat(item) && classifyActivity(item, "all") !== null;
const byOccurrence = (a: RoomEntry, b: RoomEntry) => Date.parse(a.activity.occurred_at) - Date.parse(b.activity.occurred_at);

function activityEntry(item: PortfolioActivityItem): RoomEntry {
  return { key: `activity:${item.project_id}:${item.cursor}:${item.id}`, activity: item };
}

function messageEntry(message: ChatMessage): RoomEntry {
  return {
    key: `message:${message.id}`,
    message,
    activity: {
      id: message.id, cursor: 0, project_id: message.project_id, project_name: "",
      type: "chat_message.created", subject_type: "chat_message", subject_id: message.id,
      actor_id: message.author_id, occurred_at: message.created_at, summary: message.body,
    },
  };
}

/** Other projects do not stream into this tab, so the all-projects room also refreshes periodically. */
function subscribeRoomWithPortfolio(projectId: string, onChange: () => void, onDenied: () => void): () => void {
  const unsubscribe = subscribeProjectChanges(projectId, onChange, onDenied);
  const timer = window.setInterval(onChange, ROOM_PORTFOLIO_REFRESH);
  return () => {
    window.clearInterval(timer);
    unsubscribe();
  };
}

function hueStyle(actorId: string): CSSProperties {
  return { "--agent-hue": String(agentHue(actorId)) } as CSSProperties;
}

function workTone(item: PortfolioActivityItem): string {
  if (item.type === "evidence.created") return "evidence";
  return classifyActivity(item, "decisions") === "escalation" ? "attention" : "progress";
}

export function ChatPage() {
  const { projectId, projects, session } = useAuth();
  const voice = useVoice();
  const queryScope = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("scope") === "all"
    ? "all"
    : "project";
  const [view, setView] = useState<RoomView>("work");
  const [scope, setScope] = useState<RoomScope>(queryScope);
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const logRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setScope(queryScope);
  }, [queryScope]);

  const load = useCallback(async (id: string, signal: AbortSignal): Promise<RoomEntry[]> => {
    if (scope === "project") {
      // Project chat keeps full multi-line bodies; the activity feed only carries bounded summaries.
      const messages = loadAllPages(api.messages, id, signal);
      if (view === "chat") return (await messages).map(messageEntry);
      const [chat, page] = await Promise.all([
        messages,
        api.portfolioActivity(ROOM_ACTIVITY_WINDOW, ROOM_ACTIVITY_LIMIT, signal, id),
      ]);
      const work = page.items.filter((item) => item.project_id === id && isNarratedWork(item)).map(activityEntry);
      return [...chat.map(messageEntry), ...work].sort(byOccurrence);
    }
    const page = await api.portfolioActivity(ROOM_ACTIVITY_WINDOW, ROOM_ACTIVITY_LIMIT, signal);
    return page.items
      .filter((item) => isChat(item) || (view === "work" && isNarratedWork(item)))
      .reverse()
      .map(activityEntry);
  }, [view, scope]);
  const room = useProjectResource(projectId, load, isEmptyRoom, scope === "all" ? subscribeRoomWithPortfolio : subscribeProjectChanges);
  const entries = room.value ?? [];
  const latestKey = entries.at(-1)?.key;

  // Keep the newest entry in view inside the log itself; scrolling the page would hide the header on small screens.
  useEffect(() => {
    const log = logRef.current;
    if (room.state === "ready" && log) log.scrollTop = log.scrollHeight;
  }, [latestKey, room.state]);

  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const activeProjectName = projectId ? projectNames.get(projectId) ?? projectId : null;
  const selfId = session?.user.id;
  const nameOf = (actorId: string) => (actorId === selfId && session ? session.user.display_name : speakerName(actorId));
  const speakers = [...new Set(entries.map((entry) => entry.activity.actor_id).filter((actorId) => actorId && actorId !== selfId).reverse())];
  const voiceBar = [...new Set([...speakers, ...FLEET_ACTORS])].slice(0, 8);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const text = body.trim();
    if (!projectId || !text) return;
    setSending(true);
    setMessage(null);
    setError(null);
    try {
      await api.sendMessage(projectId, text);
      setBody("");
      setMessage("Message posted.");
      await room.refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The message could not be posted.");
    } finally {
      setSending(false);
    }
  };

  const renderEntry = (entry: RoomEntry) => {
    const { activity } = entry;
    const projectName = activity.project_name || projectNames.get(activity.project_id) || activity.project_id;
    const speaker = nameOf(activity.actor_id);
    const badge = scope === "all" ? <span className="room-project">{projectName}</span> : null;
    const speak = voice.supported ? (
      <button
        className="room-speak"
        type="button"
        aria-label={`Speak ${speaker}'s ${isChat(activity) ? "message" : "update"}`}
        onClick={() => voice.speakNow({ ...activity, project_name: projectName })}
      >
        Speak
      </button>
    ) : null;
    if (isChat(activity)) {
      const pip = activity.actor_id === "agent_pip";
      const role = entry.message?.role;
      return (
        <article className={pip ? "chat-message chat-message--pip" : "chat-message"} key={entry.key} style={hueStyle(activity.actor_id)}>
          <div className="avatar agent-avatar" aria-hidden="true">{speaker.slice(0, 2).toUpperCase()}</div>
          <div>
            <header>
              <strong>{speaker}</strong>
              {pip ? <StatusPill value="Pip · Hermes agent" /> : role ? <StatusPill value={role} /> : null}
              {badge}
              <RelativeTime value={activity.occurred_at} />
              {speak}
            </header>
            <p>{activity.summary}</p>
            {entry.message?.session_id || entry.message?.run_id ? (
              <small>{entry.message.session_id ? `session ${entry.message.session_id}` : ""}{entry.message.run_id ? ` · run ${entry.message.run_id}` : ""}</small>
            ) : null}
          </div>
        </article>
      );
    }
    const narration = narrateActivity(activity, speaker);
    return (
      <article className={`room-work room-work--${workTone(activity)}`} key={entry.key} style={hueStyle(activity.actor_id)}>
        <span className="agent-pill" aria-hidden="true">{speaker.slice(0, 2).toUpperCase()}</span>
        <div className="room-work__body">
          <p><strong>{narration.speaker}</strong> {narration.predicate}</p>
          <div className="room-work__meta">
            <span>{activityKindLabel(activity)}</span>
            {badge}
            <RelativeTime value={activity.occurred_at} />
            {speak}
          </div>
        </div>
      </article>
    );
  };

  return (
    <div className="page page--chat">
      <PageHeader
        eyebrow="Shared supervisory surface"
        title="Chat"
        description="One room for the whole fleet: Claude, Codex, Antigravity, Pip, and your human teammates talk here while their claims, reviews, evidence, and approvals are narrated alongside. Conversation never silently becomes a command."
        actions={(
          <div className="room-toggles">
            <div className="segmented" role="group" aria-label="Room view">
              {VIEWS.map((option) => (
                <button key={option.value} type="button" aria-pressed={view === option.value} onClick={() => setView(option.value)}>{option.label}</button>
              ))}
            </div>
            <div className="segmented" role="group" aria-label="Room scope">
              {SCOPES.map((option) => (
                <button key={option.value} type="button" aria-pressed={scope === option.value} onClick={() => setScope(option.value)}>{option.label}</button>
              ))}
            </div>
          </div>
        )}
      />
      <div className="inline-notice">
        <strong>Chat is not a command bus.</strong> Action-like language stays a message until an authorized structured action is reviewed and submitted.
      </div>
      {voice.supported ? (
        <div className="voice-bar" role="group" aria-label="Agent voices">
          <span className="voice-bar__label">Test voice</span>
          {voiceBar.map((actorId) => (
            <button key={actorId} type="button" style={hueStyle(actorId)} aria-label={`Test ${nameOf(actorId)} voice`} onClick={() => voice.testVoice(actorId)}>
              <span className="agent-dot" aria-hidden="true" />{nameOf(actorId)}
            </button>
          ))}
          <small>{voice.enabled ? "Ambient voice is listening for new updates." : "Select Listen in the top bar to hear new updates as they land."}</small>
        </div>
      ) : null}
      <Freshness loadedAt={room.lastLoadedAt} />
      <ActionFeedback message={message} error={error} />
      <StatePanel
        state={room.state}
        error={room.error}
        emptyTitle={view === "work" ? "No narrated work or conversation yet" : "No conversation yet"}
        emptyBody={view === "work"
          ? "Claude, Codex, Antigravity, Pip, and human teammates narrate claims, reviews, evidence, and questions here as they work. Say hello to start the room."
          : "Start a conversation with Claude, Codex, Antigravity, Pip, and your human teammates."}
        onRetry={() => void room.refresh()}
      >
        <section
          ref={logRef}
          className={view === "work" ? "chat-log chat-log--room" : "chat-log"}
          aria-label={view === "work" ? "Room conversation and narrated work" : "Room messages"}
          aria-live="polite"
        >
          {entries.map(renderEntry)}
        </section>
      </StatePanel>
      <form className="chat-composer" onSubmit={(event) => void submit(event)}>
        <label htmlFor="chat-body">Message this project</label>
        <div>
          <textarea
            id="chat-body"
            value={body}
            onChange={(event) => setBody(event.target.value)}
            required
            maxLength={4000}
            placeholder="Share context or ask the fleet a question…"
          />
          <button className="button button--primary" type="submit" disabled={sending || !body.trim()}>
            {sending ? "Sending…" : "Send message"}
          </button>
        </div>
        <small>{body.length}/4,000 · {scope === "all" && activeProjectName ? `Posts to ${activeProjectName}. ` : ""}Messages cannot execute controls.</small>
      </form>
    </div>
  );
}
