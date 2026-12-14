// Roo task state machine. Mirrors Roo Code's own ask classification
// (packages/types/src/message.ts, v3.53.x): interactive / idle / resumable / non-blocking.
export const State = Object.freeze({
  Running: 'running',
  NeedsAnswer: 'needs_answer',
  NeedsApproval: 'needs_approval',
  Done: 'done',
  Stuck: 'stuck',
  Interrupted: 'interrupted',
  Aborted: 'aborted',
  WaitingSubtask: 'waiting_subtask',
  Unknown: 'unknown',
});

const ASK_TO_STATE = {
  followup: State.NeedsAnswer,
  command: State.NeedsApproval,
  tool: State.NeedsApproval,
  use_mcp_server: State.NeedsApproval,
  completion_result: State.Done,
  resume_completed_task: State.Done,
  api_req_failed: State.Stuck,
  mistake_limit_reached: State.Stuck,
  auto_approval_max_req_reached: State.Stuck,
  resume_task: State.Interrupted,
};
const NON_BLOCKING_ASKS = new Set(['command_output']);

/** Map a Roo ask type to a hub state; null means "not a state change". */
export function classifyAsk(ask) {
  if (!ask || NON_BLOCKING_ASKS.has(ask)) return null;
  return ASK_TO_STATE[ask] ?? null;
}

/** States that should raise attention in the hub. */
export const ATTENTION = new Set([State.NeedsAnswer, State.NeedsApproval, State.Stuck]);

/** Fallback when Roo's lifecycle event fires but we never saw the ask message. */
const EVENT_FALLBACK = {
  taskInteractive: State.NeedsApproval,
  taskIdle: State.Done,
  taskResumable: State.Interrupted,
};

export function newTask(taskId, now = Date.now()) {
  return { taskId, state: State.Running, lastAsk: null, detail: null, stateSince: now, lastActivityAt: now, parentTaskId: null };
}

function setState(task, state, now, detail) {
  if (task.state !== state) { task.state = state; task.stateSince = now; }
  if (detail !== undefined) task.detail = detail;
}

/**
 * Apply one Roo API event to a task (mutates and returns it).
 * ev = { name, ...payload } using Roo's RooCodeEventName values.
 */
export function applyEvent(task, ev, now = Date.now()) {
  task.lastActivityAt = now;
  switch (ev.name) {
    case 'message': {
      const m = ev.message;
      if (!m || m.partial === true) return task;            // ignore streaming
      if (m.type === 'ask' && !NON_BLOCKING_ASKS.has(m.ask)) {
        task.lastAsk = m.ask;
        task.pendingDetail = typeof m.text === 'string' ? m.text.slice(0, 300) : null;
      }
      return task;
    }
    case 'taskInteractive':
    case 'taskIdle':
    case 'taskResumable': {
      const s = classifyAsk(task.lastAsk) ?? EVENT_FALLBACK[ev.name];
      setState(task, s, now, task.pendingDetail ?? null);
      return task;
    }
    case 'taskCreated':
    case 'taskStarted':
    case 'taskActive':
    case 'taskUnpaused':
    case 'taskAskResponded':
      task.lastAsk = null; task.pendingDetail = null;
      setState(task, State.Running, now, null);
      return task;
    case 'taskPaused':
      setState(task, State.WaitingSubtask, now);
      return task;
    case 'taskCompleted':
      setState(task, State.Done, now);
      return task;
    case 'taskAborted':
      setState(task, State.Aborted, now, null);
      return task;
    default:
      return task;
  }
}

/** Derive state from a persisted ui_messages.json array (disk reconciler path). */
export function stateFromMessages(messages, fileMtimeMs, now = Date.now(), runningWindowMs = 60_000) {
  const last = [...messages].reverse().find((m) => m && m.partial !== true && !(m.type === 'ask' && NON_BLOCKING_ASKS.has(m.ask)));
  if (!last) return { state: State.Unknown, detail: null };
  if (last.type === 'ask') {
    const s = classifyAsk(last.ask) ?? State.Unknown;
    return { state: s, detail: typeof last.text === 'string' ? last.text.slice(0, 300) : null };
  }
  if (last.type === 'say' && last.say === 'completion_result') return { state: State.Done, detail: null };
  return { state: now - fileMtimeMs <= runningWindowMs ? State.Running : State.Unknown, detail: null };
}

/** Merge reports for the same task from API and disk; API wins, else newest. */
export function mergeReports(a, b) {
  if (!a) return b; if (!b) return a;
  if (a.source === 'api' && b.source !== 'api') return a;
  if (b.source === 'api' && a.source !== 'api') return b;
  return (b.stateSince ?? 0) > (a.stateSince ?? 0) ? b : a;
}
