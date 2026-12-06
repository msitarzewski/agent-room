import { useState } from "react";
import { api } from "../api/client";
import type { Approval, Task, TaskStatus } from "../api/types";
import { useAuth } from "../auth/AuthContext";
import {
  ActionFeedback,
  Freshness,
  PageHeader,
  RelativeTime,
  StatePanel,
  StatusPill,
  hasCapability,
} from "../components/Common";
import { useCollection } from "../hooks/useCollection";
import { taskWaveId, waveRollups } from "../workspace/data";

const transitions: Partial<Record<TaskStatus, TaskStatus[]>> = {
  inbox: ["ready", "cancelled", "failed"],
  ready: ["working", "blocked", "cancelled", "failed"],
  working: ["review", "blocked", "cancelled", "failed"],
  review: ["working", "completed", "blocked", "cancelled", "failed"],
  completed: ["archived", "reopened"],
  reopened: ["ready", "cancelled", "failed"],
  blocked: ["ready", "working", "cancelled", "failed"],
  failed: ["reopened", "cancelled"],
};

function isSourceUnfinished(system: string, status: string): boolean {
  const normalized = status.trim().toLowerCase();
  if (system === "sentry") {
    return normalized === "upcoming" || normalized === "working" || normalized === "blocked";
  }
  if (system === "github") {
    return (
      normalized === "open" ||
      normalized === "draft" ||
      normalized === "blocked" ||
      normalized === "review" ||
      normalized === "review_requested"
    );
  }
  return false;
}

function isDoneAtSource(task: Task): boolean {
  return (
    task.status === "inbox" &&
    (task.source.system === "sentry" || task.source.system === "github") &&
    Boolean(task.source_status?.trim()) &&
    !isSourceUnfinished(task.source.system, task.source_status ?? "")
  );
}

function approvalTarget(approval: Approval, tasks: readonly Task[]): string {
  if (approval.resource_type === "project") return "Project gate";
  return tasks.find((task) => task.id === approval.resource_id)?.title ?? approval.resource_id;
}

export function TasksPage() {
  const { projectId, projects } = useAuth();
  const collection = useCollection(api.tasks);
  const claims = useCollection(api.claims);
  const evidence = useCollection(api.evidence);
  const approvals = useCollection(api.approvals);
  const [statusFilter, setStatusFilter] = useState("active");
  const [waveFilter, setWaveFilter] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [blockPrompt, setBlockPrompt] = useState<Task | null>(null);
  const [blockReason, setBlockReason] = useState("");
  const doneAtSourceCount = collection.items.filter(isDoneAtSource).length;
  const waves = waveRollups(collection.items, approvals.items);
  const activeWave = waveFilter && waves.some((wave) => wave.waveId === waveFilter) ? waveFilter : null;
  const evidenceCounts = new Map<string, number>();
  for (const item of evidence.items) {
    if (item.task_id) evidenceCounts.set(item.task_id, (evidenceCounts.get(item.task_id) ?? 0) + 1);
  }
  const gateRecordsUnavailable = ["error", "denied"].includes(evidence.state) || ["error", "denied"].includes(approvals.state);
  const visible = collection.items.filter((task) =>
    (!activeWave || taskWaveId(task) === activeWave) && (statusFilter === "all"
      ? true
      : statusFilter === "active"
        ? !["archived", "cancelled", "completed"].includes(task.status) && !isDoneAtSource(task)
        : statusFilter === "done_at_source"
          ? isDoneAtSource(task)
          : task.status === statusFilter),
  );
  const projectCapabilities = projects.find((project) => project.id === projectId)?.capabilities ?? [];
  const canTransition = hasCapability(projectCapabilities, "task:transition");
  const canReview = hasCapability(projectCapabilities, "claim:review");

  const execute = async (task: Task, operation: () => Promise<unknown>, description: string) => {
    setBusyId(task.id);
    setMessage(null);
    setError(null);
    try {
      await operation();
      setMessage(description);
      await collection.reload();
      await claims.reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The task could not be updated.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="page">
      <PageHeader
        eyebrow="Work state"
        title="Tasks & review"
        description="Explicit task transitions, evidence requirements, and review decisions—never inferred from chat."
        actions={
          <label className="compact-field"><span>Status</span>
            <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
              <option value="active">Active work</option>
              <option value="done_at_source">Done at source ({doneAtSourceCount})</option>
              <option value="all">All tasks</option>
              <option value="review">Awaiting review</option>
              <option value="blocked">Blocked</option>
              <option value="completed">Completed</option>
              <option value="failed">Failed</option>
            </select>
          </label>
        }
      />
      <Freshness loadedAt={collection.lastLoadedAt} />
      <ActionFeedback message={message} error={error} />
      {statusFilter === "active" && doneAtSourceCount > 0 ? (
        <div className="inline-notice" role="status">
          <span>
            {doneAtSourceCount === 1
              ? "1 inbox task is marked done or merged at its source and hidden from Active work."
              : `${doneAtSourceCount} inbox tasks are marked done or merged at their sources and hidden from Active work.`}
          </span>{" "}
          <button
            className="button button--secondary"
            type="button"
            onClick={() => setStatusFilter("done_at_source")}
          >
            Review done at source
          </button>
        </div>
      ) : null}
      <StatePanel
        state={collection.state}
        error={collection.error}
        emptyTitle="No tasks yet"
        emptyBody="Tasks created by authorized people or connected workers will appear here."
        onRetry={() => void collection.reload()}
      >
        {waves.length ? (
          <section className="wave-rollup" aria-labelledby="wave-rollup-heading">
            <div className="section-heading">
              <h2 id="wave-rollup-heading">Waves &amp; hard gates</h2>
              <span>{activeWave ? `Showing wave ${activeWave}` : `${waves.length} ${waves.length === 1 ? "wave" : "waves"}`}</span>
            </div>
            {gateRecordsUnavailable ? (
              <p className="inline-notice" role="status">Gate evidence or approvals are unavailable for your role. Counts below may be incomplete; confirm in Evidence and Approvals before deciding.</p>
            ) : null}
            <div className="wave-grid">
              {waves.map((wave, index) => (
                <article className={`wave-card${activeWave === wave.waveId ? " is-filtered" : ""}`} key={wave.waveId} aria-labelledby={`wave-heading-${index}`}>
                  <div className="card-heading">
                    <div>
                      <p className="eyebrow">Wave · updated <RelativeTime value={wave.updatedAt} /></p>
                      <h3 id={`wave-heading-${index}`}>{wave.waveId}</h3>
                    </div>
                    <button
                      className="button button--secondary"
                      type="button"
                      aria-label={activeWave === wave.waveId ? undefined : `Filter to wave ${wave.waveId}`}
                      onClick={() => setWaveFilter(activeWave === wave.waveId ? null : wave.waveId)}
                    >
                      {activeWave === wave.waveId ? "All waves" : "Filter to wave"}
                    </button>
                  </div>
                  <dl className="wave-counts" aria-label={`Lane status for ${wave.waveId}`}>
                    <div><dt>Working</dt><dd>{wave.counts.working}</dd></div>
                    <div><dt>Review</dt><dd>{wave.counts.review}</dd></div>
                    <div className={wave.counts.blocked ? "is-alert" : undefined}><dt>Blocked</dt><dd>{wave.counts.blocked}</dd></div>
                    <div><dt>Completed</dt><dd>{wave.counts.completed}</dd></div>
                    <div><dt>Lanes</dt><dd>{wave.counts.total}</dd></div>
                  </dl>
                  {wave.gates.length ? (
                    <ul className="wave-gates" aria-label={`Hard gates in ${wave.waveId}`}>
                      {wave.gates.map((gate) => {
                        const linked = evidenceCounts.get(gate.id) ?? 0;
                        return (
                          <li key={gate.id}>
                            <strong>{gate.title}</strong>
                            <StatusPill value={gate.status} />
                            <small>Owner {gate.owner_id ?? "unassigned"} · {linked} linked evidence {linked === 1 ? "record" : "records"}</small>
                          </li>
                        );
                      })}
                    </ul>
                  ) : <p className="muted">No hard gates are declared in this wave.</p>}
                  {wave.pendingApprovals.length ? (
                    <div className="wave-decision" role="status">
                      <strong>Go/no-go pending · {wave.pendingApprovals.length} {wave.pendingApprovals.length === 1 ? "approval" : "approvals"}</strong>
                      <ul>
                        {wave.pendingApprovals.map((approval) => (
                          <li key={approval.id}>
                            <span>{approvalTarget(approval, collection.items)} · {approval.kind}</span>
                            {approval.reason ? <small>{approval.reason}</small> : null}
                            <small>Expires <RelativeTime value={approval.expires_at} /></small>
                          </li>
                        ))}
                      </ul>
                      <a href="/approvals">Review in Approvals</a>
                    </div>
                  ) : null}
                </article>
              ))}
            </div>
          </section>
        ) : null}
        {visible.length === 0 ? <div className="state-panel"><strong>No tasks match this filter.</strong></div> : (
          <div className="task-board">
            {visible.map((task) => (
              <article className={`task-card task-card--${task.priority}`} key={task.id}>
                {(() => {
                  const claim = claims.items.find((item) => item.task_id === task.id && !["accepted", "rejected"].includes(item.status));
                  return (
                    <>
                <div className="card-heading">
                  <div><p className="eyebrow">{task.source.system} · {task.priority} priority</p><h2>{task.title}</h2></div>
                  <StatusPill value={task.status} />
                </div>
                {taskWaveId(task) || task.gate ? (
                  <div className="wave-badges">
                    {taskWaveId(task) ? <span className="wave-badge">Wave: {taskWaveId(task)}</span> : null}
                    {task.gate ? <span className="wave-badge wave-badge--gate">Hard gate</span> : null}
                  </div>
                ) : null}
                {task.description ? <p>{task.description}</p> : null}
                {task.blocked_reason ? <div className="inline-notice inline-notice--danger"><strong>Blocked:</strong> {task.blocked_reason}</div> : null}
                <dl className="metadata-row">
                  <div><dt>Owner</dt><dd>{task.owner_id ?? "Unassigned"}</dd></div>
                  <div><dt>Review</dt><dd><StatusPill value={task.review_state ?? "not requested"} /></dd></div>
                  <div><dt>Approval</dt><dd><StatusPill value={task.approval_state ?? "not required"} /></dd></div>
                  {task.source_status ? <div><dt>Source status</dt><dd><StatusPill value={task.source_status} /></dd></div> : null}
                  <div><dt>Dependencies</dt><dd>{task.dependencies.length}</dd></div>
                </dl>
                <div className="card-actions" aria-label={`Actions for ${task.title}`}>
                  {(transitions[task.status] ?? []).map((next) =>
                    canTransition ? (
                      <button
                        className={next === "cancelled" || next === "failed" ? "button button--danger" : "button button--secondary"}
                        disabled={busyId === task.id}
                        type="button"
                        key={next}
                        onClick={() => {
                          if (next === "blocked") {
                            setBlockPrompt(task);
                            setBlockReason("");
                          } else {
                            void execute(task, () => api.transitionTask(task, next), `${task.title} moved to ${next}.`);
                          }
                        }}
                      >
                        Move to {next}
                      </button>
                    ) : null,
                  )}
                  {task.status === "review" && claim && canReview ? (
                    <button
                      className="button button--primary"
                      disabled={busyId === task.id}
                      type="button"
                      onClick={() => void execute(task, () => api.reviewClaim(claim, "accepted"), `${task.title} was approved.`)}
                    >Approve evidence</button>
                  ) : null}
                  {task.status === "review" && claim && canReview ? (
                    <button
                      className="button button--danger"
                      disabled={busyId === task.id}
                      type="button"
                      onClick={() => void execute(task, () => api.reviewClaim(claim, "rejected"), `${task.title} was rejected.`)}
                    >Reject claim</button>
                  ) : null}
                  {!canTransition && !canReview ? <span className="muted">Read-only for your role.</span> : null}
                </div>
                    </>
                  );
                })()}
              </article>
            ))}
          </div>
        )}
      </StatePanel>
      {blockPrompt ? (
        <form
          className="confirm-panel"
          role="alertdialog"
          aria-labelledby="block-task-title"
          onSubmit={(event) => {
            event.preventDefault();
            const reason = blockReason.trim();
            if (!reason) return;
            const taskToBlock = blockPrompt;
            setBlockPrompt(null);
            void execute(taskToBlock, () => api.transitionTask(taskToBlock, "blocked", reason), `${taskToBlock.title} was blocked.`);
          }}
        >
          <strong id="block-task-title">Why is {blockPrompt.title} blocked?</strong>
          <p>This reason becomes part of the durable task state and audit trail.</p>
          <label>
            <span>Blocking reason</span>
            <textarea required maxLength={2000} value={blockReason} onChange={(event) => setBlockReason(event.target.value)} />
          </label>
          <div>
            <button className="button button--danger" disabled={!blockReason.trim()} type="submit">Confirm blocked state</button>
            <button className="button button--secondary" type="button" onClick={() => setBlockPrompt(null)}>Keep current state</button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
