'use strict';
// Roo task state machine. Mirrors Roo Code's own ask classification
// (packages/types/src/message.ts, v3.53.x): interactive / idle / resumable / non-blocking.
const State = Object.freeze({
  Running: 'running', NeedsAnswer: 'needs_answer', NeedsApproval: 'needs_approval', Done: 'done',
  Stuck: 'stuck', Interrupted: 'interrupted', Aborted: 'aborted', WaitingSubtask: 'waiting_subtask', Unknown: 'unknown',
});

const ASK_TO_STATE = {
  followup: State.NeedsAnswer,
  command: State.NeedsApproval, tool: State.NeedsApproval, use_mcp_server: State.NeedsApproval,
  completion_result: State.Done, resume_completed_task: State.Done,
  api_req_failed: State.Stuck, mistake_limit_reached: State.Stuck, auto_approval_max_req_reached: State.Stuck,
  resume_task: State.Interrupted,
};
const NON_BLOCKING_ASKS = new Set(['command_output']);
const ATTENTION = new Set([State.NeedsAnswer, State.NeedsApproval, State.Stuck]);
// Used when Roo's debounced lifecycle event fires but we never saw the ask message.
const EVENT_FALLBACK = { taskInteractive: State.NeedsApproval, taskIdle: State.Done, taskResumable: State.Interrupted };
const RUNNING_EVENTS = new Set(['taskCreated', 'taskStarted', 'taskActive', 'taskUnpaused', 'taskAskResponded']);

function classifyAsk(ask) {
  if (!ask || NON_BLOCKING_ASKS.has(ask)) return null;
  return ASK_TO_STATE[ask] || null;
}

function newTask(taskId, now = Date.now()) {
  return {
    taskId, parentTaskId: null, title: null, mode: null, state: State.Running, detail: null,
    stateSince: now, lastActivityAt: now, costUsd: null, source: 'api', lastAsk: null, pendingDetail: null,
    suggestions: null, pendingSuggestions: null, ask: null, askTs: null, pendingAskTs: null,
  };
}
const ASK_STATES = new Set([State.NeedsAnswer, State.NeedsApproval]);

function cleanTitle(s) {
  return typeof s === 'string' && s.trim() ? s.trim().replace(/\s+/g, ' ').slice(0, 120) : null;
}

/** Readable detail for an ask: the question, the command line, the tool + path, or the error text. */
function askDetail(m) {
  if (!m || typeof m.text !== 'string' || !m.text.trim()) return null;
  let text = m.text;
  if (m.ask === 'followup' || m.ask === 'tool' || m.ask === 'use_mcp_server') {
    try {
      const j = JSON.parse(text);
      if (j && typeof j === 'object') {
        if (typeof j.question === 'string') text = j.question;
        else if (typeof j.tool === 'string') text = [j.tool, j.path || j.command || ''].join(' ').trim();
        else if (typeof j.serverName === 'string') text = [j.serverName, j.toolName || j.uri || ''].join(' ').trim();
      }
    } catch { /* plain text */ }
  }
  // Commands and follow-up questions are sent whole; the message fitter replaces one that cannot fit.
  const trimmed = String(text).trim();
  return (m.ask === 'command' || m.ask === 'followup' ? trimmed : trimmed.slice(0, 300)) || null;
}

function cleanSuggestions(list) {
  if (!Array.isArray(list)) return null;
  const kept = list.filter((s) => s && typeof s === 'object' && typeof s.answer === 'string')
    .map((s) => ({ answer: s.answer, mode: typeof s.mode === 'string' && s.mode ? s.mode : null }));
  return kept.length ? kept : null;
}

/** A follow-up's suggested answers; null without a string question, since malformed data has none (FR8). */
function askSuggestions(m) {
  if (!m || m.ask !== 'followup' || typeof m.text !== 'string') return null;
  try {
    const j = JSON.parse(m.text);
    return j && typeof j === 'object' && typeof j.question === 'string' ? cleanSuggestions(j.suggest) : null;
  } catch { return null; }
}

/** What a saved task report changes on: not activity time or cost, and stateSince only while it identifies an ask. */
function reportSignature(t) {
  const { lastActivityAt, costUsd, stateSince, ...rest } = t; // eslint-disable-line no-unused-vars
  return JSON.stringify(ATTENTION.has(t.state) ? { ...rest, stateSince } : rest);
}

/** askInfo = { ask, askTs } names the pending ask; published with detail and suggestions as one set (B1). */
function setState(task, state, now, detail, suggestions, askInfo) {
  let changed = false;
  if (task.state !== state) { task.state = state; task.stateSince = now; changed = true; }
  if (detail !== undefined && task.detail !== detail) { task.detail = detail; changed = true; }
  const next = state !== State.NeedsAnswer ? null : suggestions === undefined ? task.suggestions || null : suggestions || null;
  if (JSON.stringify(task.suggestions || null) !== JSON.stringify(next)) { task.suggestions = next; changed = true; }
  const asking = ASK_STATES.has(state);
  const ask = !asking ? null : askInfo ? askInfo.ask || null : task.ask || null;
  const askTs = !asking ? null : askInfo ? (typeof askInfo.askTs === 'number' ? askInfo.askTs : null) : task.askTs ?? null;
  if (task.ask !== ask || task.askTs !== askTs) { task.ask = ask; task.askTs = askTs; changed = true; }
  return changed;
}

/** Apply one Roo API event ({ name, ...payload }) to a task. Returns true when something worth publishing changed. */
function applyEvent(task, ev, now = Date.now()) {
  task.lastActivityAt = now;
  const name = ev.name;
  if (name === 'message') {
    const m = ev.message;
    if (!m || m.partial === true) return false; // streaming updates
    if (m.type === 'say') {
      if (m.say === 'text' && !task.title) { const t = cleanTitle(m.text); if (t) { task.title = t; return true; } }
      if (m.say === 'completion_result' && typeof m.text === 'string') task.pendingDetail = m.text.trim().slice(0, 300) || null;
      return false;
    }
    if (m.type === 'ask' && !NON_BLOCKING_ASKS.has(m.ask)) {
      task.lastAsk = m.ask;
      task.pendingAskTs = typeof m.ts === 'number' && Number.isFinite(m.ts) ? m.ts : null;
      const d = askDetail(m);
      if (d || m.ask !== 'completion_result') { task.pendingDetail = d; task.pendingSuggestions = askSuggestions(m); } // keep the completion summary
    }
    return false;
  }
  if (name === 'taskInteractive' || name === 'taskIdle' || name === 'taskResumable') {
    const s = classifyAsk(task.lastAsk) || EVENT_FALLBACK[name];
    return setState(task, s, now, task.pendingDetail === undefined ? null : task.pendingDetail, task.pendingSuggestions || null,
      { ask: task.lastAsk, askTs: task.pendingAskTs });
  }
  if (RUNNING_EVENTS.has(name)) {
    task.lastAsk = null; task.pendingDetail = null; task.pendingSuggestions = null; task.pendingAskTs = null;
    return setState(task, State.Running, now, null);
  }
  if (name === 'taskPaused' || name === 'taskDelegated') return setState(task, State.WaitingSubtask, now);
  if (name === 'taskCompleted') {
    if (ev.tokenUsage && typeof ev.tokenUsage.totalCost === 'number') task.costUsd = ev.tokenUsage.totalCost;
    if (ev.isSubtask === true) task.isSubtask = true;
    return setState(task, State.Done, now);
  }
  if (name === 'taskAborted') {
    if (task.state === State.Done) return false; // clearing a finished task is not an abort
    return setState(task, State.Aborted, now, null);
  }
  if (name === 'taskModeSwitched') {
    if (ev.mode && task.mode !== ev.mode) { task.mode = ev.mode; return true; }
    return false;
  }
  if (name === 'taskTokenUsageUpdated') {
    if (ev.tokenUsage && typeof ev.tokenUsage.totalCost === 'number') task.costUsd = ev.tokenUsage.totalCost;
    return false;
  }
  return false;
}

/** Derive state from a saved ui_messages.json array (used for tasks already open when the beacon starts). */
function stateFromMessages(messages, fileMtimeMs, now = Date.now(), runningWindowMs = 60000) {
  const msgs = Array.isArray(messages) ? messages : [];
  const first = msgs.find((m) => m && m.type === 'say' && m.say === 'text' && cleanTitle(m.text));
  const title = first ? cleanTitle(first.text) : null;
  let lastIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || m.partial === true) continue;
    if (m.type === 'ask' && NON_BLOCKING_ASKS.has(m.ask)) continue;
    lastIdx = i; break;
  }
  const last = lastIdx >= 0 ? msgs[lastIdx] : null;
  const since = last && typeof last.ts === 'number' ? last.ts : fileMtimeMs;
  const base = { title, stateSince: since, lastAsk: null };
  const none = { ...base, suggestions: null };
  if (!last) return { ...none, state: State.Unknown, detail: null };
  if (last.type === 'ask') {
    let detail = askDetail(last);
    if (!detail && last.ask === 'completion_result') {
      for (let i = lastIdx - 1; i >= 0; i--) { const m = msgs[i]; if (m && m.type === 'say' && m.say === 'completion_result' && typeof m.text === 'string') { detail = m.text.trim().slice(0, 300) || null; break; } }
    }
    const state = classifyAsk(last.ask) || State.Unknown;
    return { ...base, state, detail, lastAsk: last.ask, suggestions: state === State.NeedsAnswer ? askSuggestions(last) : null };
  }
  if (last.type === 'say' && last.say === 'completion_result') return { ...none, state: State.Done, detail: typeof last.text === 'string' ? last.text.trim().slice(0, 300) : null };
  return { ...none, state: now - fileMtimeMs <= runningWindowMs ? State.Running : State.Unknown, detail: null };
}

const INTERACTIVE_ASKS = new Set(['followup', 'command', 'tool', 'use_mcp_server']);
function hasSuggestion(m) {
  if (!m || m.ask !== 'followup' || typeof m.text !== 'string') return false;
  try { const j = JSON.parse(m.text); return !!(j && Array.isArray(j.suggest) && j.suggest.length); } catch { return false; }
}
/** Roo v3.53 delays a follow-up's auto-answer only when all four hold (roo-src auto-approval/index.ts). */
function followupDelayMs(settings, message) {
  if (!settings || !hasSuggestion(message)) return null;
  const s = { autoApprovalEnabled: false, alwaysAllowFollowupQuestions: false, followupAutoApproveTimeoutMs: 60000, ...settings };
  const timeout = s.followupAutoApproveTimeoutMs ?? 60000;
  if (s.autoApprovalEnabled !== true || s.alwaysAllowFollowupQuestions !== true || !(timeout > 0)) return null;
  return timeout;
}
function askTool(m) {
  if (!m || m.ask !== 'tool' || typeof m.text !== 'string') return null;
  try { const j = JSON.parse(m.text); return j && typeof j.tool === 'string' ? j.tool : null; } catch { return null; }
}
function completionSummary(msgs) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m && m.type === 'say' && m.say === 'completion_result' && typeof m.text === 'string') return m.text.trim().slice(0, 300) || null;
  }
  return null;
}

/**
 * State of a task from its saved files when Roo's live events are not available (folders with no live Roo window).
 * Uses Roo's own records (v3.53 source): history status active|completed|delegated and awaitingChildId;
 * followup and tool asks get isAnswered=true when answered or auto-approved (Task.ts handleWebviewAskResponse);
 * a finished subtask ends with a finishTask tool ask; a parent creating a subtask asks for the newTask tool.
 * recheckAt: when the result can change with time alone (ask grace period, running window).
 */
function savedState(messages, history, fileMtimeMs, now = Date.now(), opts = {}) {
  const result = savedStateRaw(messages, history, fileMtimeMs, now, opts);
  return { ...result, suggestions: result.state === State.NeedsAnswer ? result.suggestions || null : null };
}
function savedStateRaw(messages, history, fileMtimeMs, now, opts) {
  const runningWindowMs = opts.runningWindowMs || 10 * 60000;
  const askGraceMs = opts.askGraceMs === undefined ? 30000 : opts.askGraceMs;
  // Writes at or before a closed window's cutoff (its shutdown save included) are not activity.
  const closed = typeof opts.runningAfter === 'number' && fileMtimeMs <= opts.runningAfter;
  const h = history || {};
  const msgs = Array.isArray(messages) ? messages : [];
  const base = stateFromMessages(msgs, fileMtimeMs, now, runningWindowMs);
  if (closed && base.state === State.Running) base.state = State.Unknown;
  if (h.status === 'completed') return { ...base, state: State.Done, detail: completionSummary(msgs), recheckAt: null };
  if (h.status === 'delegated' || (typeof h.awaitingChildId === 'string' && h.awaitingChildId)) return { ...base, state: State.WaitingSubtask, detail: null, recheckAt: null };
  let last = null; let outputAfter = false;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || m.partial === true) continue;
    if (m.type === 'ask' && NON_BLOCKING_ASKS.has(m.ask)) { outputAfter = true; continue; }
    last = m; break;
  }
  const recent = !closed && now - fileMtimeMs <= runningWindowMs;
  const runningCheck = recent ? fileMtimeMs + runningWindowMs + 1000 : null;
  if (last && last.type === 'ask' && INTERACTIVE_ASKS.has(last.ask)) {
    const tool = askTool(last);
    if (tool === 'finishTask') return { ...base, state: State.Done, detail: completionSummary(msgs), recheckAt: null };
    if (tool === 'newTask') return { ...base, state: State.WaitingSubtask, detail: null, recheckAt: null };
    if (last.isAnswered === true || (last.ask === 'command' && outputAfter)) return { ...base, state: recent ? State.Running : State.Unknown, detail: null, recheckAt: runningCheck };
    const ts = typeof last.ts === 'number' ? last.ts : fileMtimeMs;
    if (opts.deferFollowup && opts.deferFollowup(last)) return { ...base, recheckAt: null, deferredAsk: last, askTs: ts };
    if (now - ts < askGraceMs) return { ...base, state: State.Running, detail: null, recheckAt: ts + askGraceMs + 500 }; // may be auto-approved
    return { ...base, recheckAt: null };
  }
  return { ...base, recheckAt: base.state === State.Running ? runningCheck : null };
}

module.exports = {
  State, ATTENTION, ASK_STATES, RUNNING_EVENTS, classifyAsk, newTask, askDetail, askSuggestions, cleanSuggestions, applyEvent,
  stateFromMessages, savedState, cleanTitle, followupDelayMs, hasSuggestion, reportSignature,
};
