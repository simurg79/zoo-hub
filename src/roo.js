'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { State, RUNNING_EVENTS, newTask, applyEvent, savedState, cleanTitle, followupDelayMs, askDetail, askSuggestions } = require('./state');
const { APPROVAL_ASKS } = require('./model');
const { readMessages } = require('./history');

const ROO_EXTENSION_ID = 'RooVeterinaryInc.roo-cline';
const ROO_EVENTS = [
  'taskCreated', 'taskStarted', 'taskCompleted', 'taskAborted', 'taskActive', 'taskInteractive',
  'taskResumable', 'taskIdle', 'taskPaused', 'taskUnpaused', 'taskSpawned', 'taskDelegated',
  'taskAskResponded', 'taskModeSwitched', 'taskTokenUsageUpdated', 'message',
];
const PUBLISH_DEBOUNCE_MS = 500;
const ABORT_HOLD_MS = 2000;
const ALERT_MARGIN_MS = 3000;
const INACTIVE_AFTER_MS = 10 * 60000;
const INACTIVE_CHECK_MS = 60000;
const SAVED_CHECK_MS = 5000;
const SILENCE_AFTER_MS = 60000;

/**
 * Roo's task folders, resolved as Roo v3.53 does: roo-cline.customStoragePath used untrimmed, created and checked
 * for read/write/execute access; empty, unreadable or unusable gives <globalStorage>/rooveterinaryinc.roo-cline.
 */
async function resolveRooTasksDir(context, log) {
  let fallback = null;
  try { fallback = path.join(path.dirname(context.globalStorageUri.fsPath), 'rooveterinaryinc.roo-cline', 'tasks'); } catch { /* no storage */ }
  let custom = '';
  try { custom = vscode.workspace.getConfiguration('roo-cline').get('customStoragePath', ''); } catch { return fallback; }
  if (typeof custom !== 'string' || !custom) return fallback;
  try {
    await fs.promises.mkdir(custom, { recursive: true });
    await fs.promises.access(custom, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return path.join(custom, 'tasks');
  } catch (e) {
    log.warn(`Roo custom storage path "${custom}" is unusable (${e.message}); using Roo's default storage`);
    return fallback;
  }
}

/** Confirmed saved status: delegated, completed, or null. */
function savedStatus(h) {
  if (h.status === 'delegated' || (typeof h.awaitingChildId === 'string' && h.awaitingChildId)) return 'delegated';
  return h.status === 'completed' ? 'completed' : null;
}

/**
 * Watches Roo Code's exported API in this window. Publishes only the task stack of the active task (the task of
 * the last running event): that task and its parentTaskId chain, without siblings. Emits 'changed'.
 */
class RooWatcher extends EventEmitter {
  constructor({ log, tasksDir, abortHoldMs = ABORT_HOLD_MS, inactiveAfterMs = INACTIVE_AFTER_MS, inactiveCheckMs = INACTIVE_CHECK_MS, savedCheckMs = SAVED_CHECK_MS, silenceAfterMs = SILENCE_AFTER_MS }) {
    super();
    this.log = log; this.tasksDir = tasksDir; this.abortHoldMs = abortHoldMs;
    this.inactiveAfterMs = inactiveAfterMs; this.inactiveCheckMs = inactiveCheckMs; this.inactiveTimer = null;
    this.savedCheckMs = savedCheckMs; this.silenceAfterMs = silenceAfterMs; this.savedTimer = null; this.checking = false;
    this.lastEventAt = Date.now(); this.apiSilent = false;
    this.tasks = new Map(); this.rooVersion = null; this.api = null; this.handlers = []; this.timer = null;
    this.heldAborts = new Map(); this.disposed = false; this.activeId = null;
  }

  async readHistory(taskId) {
    if (!this.tasksDir) return null;
    const file = path.join(this.tasksDir, taskId, 'history_item.json');
    try {
      const st = await fs.promises.stat(file);
      return { mtimeMs: st.mtimeMs, h: JSON.parse(await fs.promises.readFile(file, 'utf8')) || {} };
    } catch { return null; }
  }

  /** Saved status at the last live start; only a later change to it overrides live state. */
  async readBaseline(taskId) {
    const read = await this.readHistory(taskId);
    const t = this.tasks.get(taskId);
    if (!t || t.baselineStatus !== undefined) return;
    t.baselineStatus = read ? savedStatus(read.h) : null;
    t.savedMtime = read ? read.mtimeMs : null;
  }

  /**
   * Every savedCheckMs:
   * 1. Reconcile: a live stack task whose saved status changed from its baseline to delegated or completed takes
   *    that state. A missing parent of the active task is copied from its file.
   * 2. Silence: the active task's messages file written silenceAfterMs after the last Roo event starts an episode,
   *    which re-seeds the stack from saved files.
   * 3. Saved-file stack tasks are re-read when their files change or while Running, so they age to Unknown.
   */
  async checkSaved(now = Date.now()) {
    if (this.checking || this.disposed || !this.tasksDir) return;
    this.checking = true;
    try {
      let changed = false;
      for (const id of this.chainIds()) {
        const t = this.tasks.get(id);
        if (!t || t.source !== 'api' || this.heldAborts.has(id)) continue;
        const read = await this.readHistory(id);
        if (this.disposed) return;
        if (!read || read.mtimeMs === t.savedMtime) continue;
        t.savedMtime = read.mtimeMs;
        const status = savedStatus(read.h);
        if (id === this.activeId && !t.parentTaskId && typeof read.h.parentTaskId === 'string' && read.h.parentTaskId) {
          this.setParent(id, read.h.parentTaskId); changed = true;
        }
        if (t.baselineStatus === undefined) { t.baselineStatus = status; continue; }
        if (!status || status === t.baselineStatus) continue;
        t.baselineStatus = status;
        if (status === 'delegated') {
          changed = applyEvent(t, { name: 'taskDelegated' }, now) || changed;
          const child = typeof read.h.awaitingChildId === 'string' && read.h.awaitingChildId;
          if (child) this.setParent(child, id);
        } else {
          t.isSubtask = true; // only finished delegated subtasks are saved as completed
          changed = applyEvent(t, { name: 'taskCompleted' }, now) || changed;
        }
        t.alertAfter = null; t.inactive = false; changed = true;
      }
      changed = (await this.checkSilence()) || changed;
      for (const id of this.chainIds()) {
        const t = this.tasks.get(id);
        if (!t || t.source !== 'disk') continue;
        const sig = await this.fileSig(id);
        if (this.disposed) return;
        if (sig === t.fileSig && t.state !== State.Running) continue;
        changed = (await this.reseed(id)) || changed;
      }
      if (changed) this.changed();
    } finally { this.checking = false; }
  }

  async fileSig(taskId) {
    const dir = path.join(this.tasksDir, taskId);
    const stat = async (f) => { try { const st = await fs.promises.stat(path.join(dir, f)); return `${st.mtimeMs}:${st.size}`; } catch { return '-'; } };
    return `${await stat('ui_messages.json')}|${await stat('history_item.json')}`;
  }

  async checkSilence() {
    if (this.apiSilent || !this.activeId) return false;
    let st;
    try { st = await fs.promises.stat(path.join(this.tasksDir, this.activeId, 'ui_messages.json')); } catch { return false; }
    if (this.disposed || this.apiSilent || st.mtimeMs - this.lastEventAt < this.silenceAfterMs) return false;
    this.apiSilent = true;
    this.log.warn('Roo API silent while task files change; reporting from saved files');
    for (const id of this.chainIds()) await this.reseed(id);
    return true;
  }

  /** Replace a stack task with its saved-file state; keeps the current task when nothing is saved. */
  async reseed(taskId) {
    const fresh = await this.readSaved(taskId);
    const t = this.tasks.get(taskId);
    if (!fresh || !t || this.disposed) return false;
    if (!fresh.parentTaskId) fresh.parentTaskId = t.parentTaskId;
    const shown = (x) => JSON.stringify([x.state, x.detail, x.suggestions || null, x.ask || null, x.askTs ?? null, x.title, x.stateSince, x.parentTaskId, x.alertAfter || null, x.source]);
    const changed = shown(fresh) !== shown(t);
    this.tasks.set(taskId, fresh);
    return changed;
  }

  /** Active task first, then its ancestors; stops at a missing or repeated id. */
  chainIds() {
    const ids = [];
    let id = this.activeId;
    while (id && this.tasks.has(id) && !ids.includes(id)) { ids.push(id); id = this.tasks.get(id).parentTaskId; }
    return ids;
  }

  /** Load missing ancestors from saved files (a parent pruned while its child ran alone, or after a reload), then publish. */
  async resolveChain() {
    const seen = new Set();
    let id = this.activeId;
    while (id && !seen.has(id)) {
      seen.add(id);
      if (!this.tasks.has(id)) {
        await this.loadFromDisk(id);
        if (this.disposed || !this.tasks.has(id)) break;
      }
      id = this.tasks.get(id).parentTaskId;
    }
    if (!this.disposed) this.changed();
  }

  setParent(childId, parentId) {
    const child = this.get(childId);
    if (child.parentTaskId === parentId) return false;
    child.parentTaskId = parentId;
    if (this.chainIds().includes(childId)) this.resolveChain().catch((e) => this.log.warn(`loading the task stack failed: ${e.message}`));
    return true;
  }

  /** Inactivity is display-only, not a task state. */
  checkInactive(now = Date.now()) {
    let changed = false;
    for (const t of this.tasks.values()) {
      const inactive = t.source === 'api' && t.state === State.Running && now - t.lastActivityAt >= this.inactiveAfterMs;
      if (inactive !== (t.inactive === true)) { t.inactive = inactive; changed = true; }
    }
    if (changed) this.changed();
  }

  /** Live Roo follow-up auto-approval settings, or null without an API. */
  followupSettings() {
    if (!this.api || typeof this.api.getConfiguration !== 'function') return null;
    try {
      const c = this.api.getConfiguration() || {};
      return { autoApprovalEnabled: c.autoApprovalEnabled, alwaysAllowFollowupQuestions: c.alwaysAllowFollowupQuestions, followupAutoApproveTimeoutMs: c.followupAutoApproveTimeoutMs };
    } catch { return null; }
  }

  /** inject = { api, version } is for tests. */
  async start(inject) {
    let api = inject && inject.api;
    let version = inject && inject.version;
    if (!api) {
      const ext = vscode.extensions.getExtension(ROO_EXTENSION_ID);
      if (!ext) { this.log.info('Roo Code is not installed in this window; this window reports no live tasks'); return false; }
      version = ext.packageJSON && ext.packageJSON.version;
      try { api = ext.isActive ? ext.exports : await ext.activate(); } catch (e) { this.log.warn(`Roo Code failed to activate: ${e.message}`); return false; }
    }
    if (this.disposed) return false;
    if (!api || typeof api.on !== 'function') { this.log.warn('Roo Code API not available; this window reports no live tasks'); return false; }
    this.api = api; this.rooVersion = version || null;
    for (const name of ROO_EVENTS) {
      const handler = (...args) => this.onEvent(name, args);
      api.on(name, handler);
      this.handlers.push([name, handler]);
    }
    let stack = [];
    try { stack = (typeof api.getCurrentTaskStack === 'function' && api.getCurrentTaskStack()) || []; } catch { stack = []; }
    if (!Array.isArray(stack)) stack = [];
    const openId = stack.length ? stack[stack.length - 1] : null;
    if (typeof openId === 'string' && openId) {
      if (!this.activeId) this.activeId = openId;
      await this.loadFromDisk(openId);
      if (!this.disposed) await this.resolveChain();
    }
    // dispose() may have run during the await; it already removed the handlers.
    if (this.disposed) return false;
    this.log.info(`Roo Code ${this.rooVersion || '?'} found; ${openId ? 'a task is' : 'no task'} open in this window`);
    this.lastEventAt = Date.now();
    this.inactiveTimer = setInterval(() => this.checkInactive(), this.inactiveCheckMs);
    this.savedTimer = setInterval(() => this.checkSaved().catch((e) => this.log.warn(`checking saved task files failed: ${e.message}`)), this.savedCheckMs);
    this.changed();
    return true;
  }

  get(taskId) {
    let t = this.tasks.get(taskId);
    if (!t) { t = newTask(taskId); this.tasks.set(taskId, t); }
    return t;
  }

  onEvent(name, args) {
    try {
      this.lastEventAt = Date.now();
      if (this.apiSilent) {
        this.apiSilent = false;
        this.log.info('Roo API events resumed; reporting live tasks again');
        this.changed();
      }
      const ev = { name };
      let taskId;
      if (name === 'message') {
        const p = args[0] || {};
        if (p.message && p.message.partial === true) {
          // Count streaming as activity; publish only if it clears the hint.
          const s = typeof p.taskId === 'string' && this.tasks.get(p.taskId);
          if (s && s.source === 'api') { s.lastActivityAt = Date.now(); if (s.inactive) { s.inactive = false; this.changed(); } }
          return;
        }
        if (!p.message) return;
        taskId = p.taskId; ev.message = p.message;
      } else if (name === 'taskSpawned' || name === 'taskDelegated') {
        taskId = args[0];
        const child = args[1];
        if (typeof child === 'string' && child && typeof taskId === 'string' && taskId) this.setParent(child, taskId);
      } else if (name === 'taskModeSwitched') {
        taskId = args[0]; ev.mode = args[1];
      } else if (name === 'taskTokenUsageUpdated' || name === 'taskCompleted') {
        taskId = args[0]; ev.tokenUsage = args[1];
        if (name === 'taskCompleted' && args[3] && args[3].isSubtask === true) ev.isSubtask = true;
      } else {
        taskId = args[0];
      }
      if (typeof taskId !== 'string' || !taskId) return;
      if (name === 'taskCreated' || name === 'taskStarted') this.cancelAbort(taskId);
      const t = this.get(taskId);
      t.source = 'api';
      if (RUNNING_EVENTS.has(name)) {
        t.baselineStatus = undefined; t.savedMtime = undefined;
        this.readBaseline(taskId).catch(() => {});
      }
      if (RUNNING_EVENTS.has(name) && this.activeId !== taskId) {
        this.activeId = taskId;
        this.resolveChain().catch((e) => this.log.warn(`loading the task stack failed: ${e.message}`));
      }
      if (name === 'taskAborted' && t.state !== State.Done) { this.holdAbort(taskId); return; }
      let changed = applyEvent(t, ev);
      if (name === 'message') changed = this.deferredAsk(t, ev.message) || changed;
      if (t.state !== State.NeedsAnswer && t.alertAfter) { t.alertAfter = null; changed = true; }
      if (t.inactive) { t.inactive = false; changed = true; }
      if (changed || name === 'taskSpawned' || name === 'taskDelegated') this.changed();
    } catch (e) { this.log.warn(`Roo event ${name} could not be handled: ${e.message}`); }
  }

  /** Auto-answerable follow-ups emit no taskInteractive: show the ask now, but wait out Roo's delay before alerting. */
  deferredAsk(t, m, now = Date.now()) {
    if (!m || m.type !== 'ask' || m.ask !== 'followup') return false;
    const delay = followupDelayMs(this.followupSettings(), m);
    if (delay === null) return false;
    t.state = State.NeedsAnswer; t.stateSince = now; t.detail = askDetail(m); t.suggestions = askSuggestions(m);
    t.ask = 'followup'; t.askTs = t.pendingAskTs;
    t.alertAfter = now + delay + ALERT_MARGIN_MS;
    return true;
  }

  /**
   * Deliver a hub answer to Roo after checking it still targets the exact pending ask (B4).
   * Resolves to { outcome: 'delivered' | 'refused' | 'failed', reason, code }.
   * The check, the answered mark and the answerAsk call share one turn so two hub windows cannot both pass.
   */
  answer(request) {
    const refuse = (reason, code = null) => Promise.resolve({ outcome: 'refused', reason, code });
    if (!this.api || this.apiSilent) return refuse('Roo in this window is not reporting live right now; answer in Roo.');
    if (typeof this.api.answerAsk !== 'function') return refuse('Roo in this window cannot be answered from the hub.');
    const t = this.tasks.get(request.taskId);
    if (!t || !this.chainIds().includes(request.taskId) || t.source !== 'api') return refuse('This task is no longer live in that window.');
    // pendingAskTs and lastAsk can already name a newer ask whose lifecycle event has not arrived yet.
    if ((t.state !== State.NeedsAnswer && t.state !== State.NeedsApproval) || typeof request.askTs !== 'number'
      || t.ask !== request.ask || t.askTs !== request.askTs || t.lastAsk !== request.ask || t.pendingAskTs !== request.askTs) {
      return refuse('This question or approval was already resolved or replaced by a newer one.');
    }
    const fits = request.decision === 'answer' ? t.ask === 'followup'
      : ['approve', 'reject', 'feedback'].includes(request.decision) && APPROVAL_ASKS.has(t.ask);
    if (!fits) return refuse('This answer does not fit the pending request.');
    if (t.answeredTs === t.askTs) return refuse('This was already answered from another hub window.');
    const text = typeof request.text === 'string' ? request.text : '';
    const call = request.decision === 'approve' ? ['approve', text.trim() ? text : undefined]
      : request.decision === 'reject' ? ['deny', text.trim() ? text : undefined] : ['message', text];
    t.answeredTs = t.askTs;
    const unmark = () => { if (t.answeredTs === request.askTs) t.answeredTs = null; };
    let pending;
    try { pending = Promise.resolve(this.api.answerAsk(request.taskId, call[0], call[1])); } catch (e) { pending = Promise.reject(e); }
    return pending.then((result) => {
      if (result && result.ok === true) return { outcome: 'delivered', reason: null, code: null };
      unmark();
      const error = (result && result.error) || {};
      return { outcome: 'refused', reason: `Roo refused the answer: ${error.message || 'no reason given'}`, code: error.code || null };
    }, (e) => {
      unmark();
      this.log.warn(`answering task ${request.taskId} failed: ${e && e.message}`);
      return { outcome: 'failed', reason: `Roo failed while taking the answer: ${(e && e.message) || e}`, code: null };
    });
  }

  holdAbort(taskId) {
    if (this.heldAborts.has(taskId)) return;
    // The entry stays until decideAbort finishes so a reopen during its read cancels it.
    const token = setTimeout(() => {
      this.decideAbort(taskId, token).catch((e) => this.log.warn(`deciding abort of ${taskId} failed: ${e.message}`));
    }, this.abortHoldMs);
    this.heldAborts.set(taskId, token);
  }

  cancelAbort(taskId) {
    const timer = this.heldAborts.get(taskId);
    if (timer) { clearTimeout(timer); this.heldAborts.delete(taskId); }
  }

  /** Roo writes delegation after the parent's abort event; read its file to tell them apart. */
  async decideAbort(taskId, token) {
    let h = {};
    if (this.tasksDir) {
      try { h = JSON.parse(await fs.promises.readFile(path.join(this.tasksDir, taskId, 'history_item.json'), 'utf8')) || {}; } catch { h = {}; }
    }
    if (this.heldAborts.get(taskId) !== token) return;
    this.heldAborts.delete(taskId);
    const t = this.tasks.get(taskId);
    if (!t) return;
    const child = typeof h.awaitingChildId === 'string' && h.awaitingChildId ? h.awaitingChildId : null;
    let changed;
    if (h.status === 'delegated' || child) {
      changed = applyEvent(t, { name: 'taskDelegated' });
      if (child && this.setParent(child, taskId)) changed = true;
    } else {
      changed = applyEvent(t, { name: 'taskAborted' });
    }
    if (t.state !== State.NeedsAnswer) t.alertAfter = null;
    if (t.inactive && t.state !== State.Running) { t.inactive = false; changed = true; }
    if (changed) this.changed();
  }

  /** Seed a task (the open one or an ancestor) from its saved files. Adds nothing when neither file exists. */
  async loadFromDisk(taskId) {
    if (!this.tasksDir || this.tasks.has(taskId)) return;
    const t = await this.readSaved(taskId);
    if (t && !this.tasks.has(taskId)) this.tasks.set(taskId, t); // events may have arrived while reading
  }

  /** A task as its saved files show it, or null when neither file exists. */
  async readSaved(taskId) {
    if (!this.tasksDir) return null;
    const dir = path.join(this.tasksDir, taskId);
    const fileSig = await this.fileSig(taskId);
    const t = newTask(taskId);
    t.source = 'disk';
    let h = null;
    try { h = JSON.parse(await fs.promises.readFile(path.join(dir, 'history_item.json'), 'utf8')) || {}; } catch { /* optional */ }
    const file = path.join(dir, 'ui_messages.json');
    let st = null;
    try { st = await fs.promises.stat(file); } catch { /* optional */ }
    if (!h && !st) return null;
    t.fileSig = fileSig;
    h = h || {};
    if (!st) {
      // History alone still says whether the task is delegated or completed.
      const d = savedState([], h, Date.now());
      t.state = d.state; t.stateSince = d.stateSince;
    } else {
      try {
        const read = await readMessages(file);
        if (read.tooLarge) {
          t.state = h.status === 'completed' ? State.Done : State.Unknown; t.detail = '(task history too large to inspect)';
        } else {
          const now = Date.now();
          const delayOf = (m) => followupDelayMs(this.followupSettings(), m);
          const d = savedState(read.messages, h, st.mtimeMs, now, { deferFollowup: (m) => delayOf(m) !== null });
          // A tail's first reply is mid-conversation; use the saved task title instead.
          t.state = d.state; t.detail = d.detail; t.title = read.tail ? null : d.title; t.stateSince = d.stateSince;
          t.lastAsk = d.lastAsk; t.pendingDetail = d.detail;
          t.suggestions = d.suggestions; t.pendingSuggestions = d.suggestions;
          if (d.deferredAsk) t.alertAfter = Math.max(now, d.askTs) + delayOf(d.deferredAsk) + ALERT_MARGIN_MS;
        }
      } catch { t.state = State.Unknown; }
    }
    if (!t.title) t.title = cleanTitle(h.task);
    if (typeof h.mode === 'string') t.mode = h.mode;
    if (typeof h.totalCost === 'number') t.costUsd = h.totalCost;
    if (typeof h.parentTaskId === 'string' && h.parentTaskId) t.parentTaskId = h.parentTaskId;
    return t;
  }

  changed() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.prune(); this.emit('changed'); }, PUBLISH_DEBOUNCE_MS);
  }

  /** Keep the task stack, and tasks with a held abort until their read decides them (a parent learns its child only then). */
  prune() {
    const keep = new Set(this.chainIds());
    for (const id of this.tasks.keys()) if (!keep.has(id) && !this.heldAborts.has(id)) this.tasks.delete(id);
  }

  /** The task stack to publish, root first (no side effects). */
  snapshot() {
    return this.chainIds().reverse().map((id) => this.tasks.get(id)).map((t) => ({
      taskId: t.taskId, parentTaskId: t.parentTaskId, title: t.title, mode: t.mode, state: t.state, detail: t.detail,
      suggestions: t.suggestions || null, ask: t.ask || null, askTs: typeof t.askTs === 'number' ? t.askTs : null,
      stateSince: t.stateSince, lastActivityAt: t.lastActivityAt, costUsd: t.costUsd, source: t.source,
      isSubtask: t.isSubtask === true, alertAfter: t.alertAfter || null, inactive: t.inactive === true,
    }));
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer); clearInterval(this.inactiveTimer); clearInterval(this.savedTimer);
    for (const timer of this.heldAborts.values()) clearTimeout(timer);
    this.heldAborts.clear();
    if (this.api) {
      for (const [n, h] of this.handlers) {
        try { if (typeof this.api.off === 'function') this.api.off(n, h); else if (typeof this.api.removeListener === 'function') this.api.removeListener(n, h); } catch { /* ignore */ }
      }
    }
    this.handlers = [];
  }
}

module.exports = { RooWatcher, resolveRooTasksDir, ROO_EXTENSION_ID };
