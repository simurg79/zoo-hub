'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { State, RUNNING_EVENTS, newTask, applyEvent, savedState, cleanTitle, followupDelayMs, askDetail } = require('./state');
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

/** Roo's task folders: %APPDATA%\Code\User\globalStorage\rooveterinaryinc.roo-cline\tasks (or Roo's custom storage path). */
function rooTasksDir(context) {
  try {
    const custom = vscode.workspace.getConfiguration('roo-cline').get('customStoragePath');
    if (typeof custom === 'string' && custom.trim()) return path.join(custom.trim(), 'tasks');
  } catch { /* ignore */ }
  try { return path.join(path.dirname(context.globalStorageUri.fsPath), 'rooveterinaryinc.roo-cline', 'tasks'); } catch { return null; }
}

/**
 * Watches Roo Code's exported API in this window. Publishes only the task stack of the active task (the task of
 * the last running event): that task and its parentTaskId chain, without siblings. Emits 'changed'.
 */
class RooWatcher extends EventEmitter {
  constructor({ log, tasksDir, abortHoldMs = ABORT_HOLD_MS, inactiveAfterMs = INACTIVE_AFTER_MS, inactiveCheckMs = INACTIVE_CHECK_MS }) {
    super();
    this.log = log; this.tasksDir = tasksDir; this.abortHoldMs = abortHoldMs;
    this.inactiveAfterMs = inactiveAfterMs; this.inactiveCheckMs = inactiveCheckMs; this.inactiveTimer = null;
    this.tasks = new Map(); this.rooVersion = null; this.api = null; this.handlers = []; this.timer = null;
    this.heldAborts = new Map(); this.disposed = false; this.activeId = null;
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
    this.inactiveTimer = setInterval(() => this.checkInactive(), this.inactiveCheckMs);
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
    t.state = State.NeedsAnswer; t.stateSince = now; t.detail = askDetail(m);
    t.alertAfter = now + delay + ALERT_MARGIN_MS;
    return true;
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
    const dir = path.join(this.tasksDir, taskId);
    const t = newTask(taskId);
    t.source = 'disk';
    let h = null;
    try { h = JSON.parse(await fs.promises.readFile(path.join(dir, 'history_item.json'), 'utf8')) || {}; } catch { /* optional */ }
    const file = path.join(dir, 'ui_messages.json');
    let st = null;
    try { st = await fs.promises.stat(file); } catch { /* optional */ }
    if (!h && !st) return;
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
          if (d.deferredAsk) t.alertAfter = Math.max(now, d.askTs) + delayOf(d.deferredAsk) + ALERT_MARGIN_MS;
        }
      } catch { t.state = State.Unknown; }
    }
    if (!t.title) t.title = cleanTitle(h.task);
    if (typeof h.mode === 'string') t.mode = h.mode;
    if (typeof h.totalCost === 'number') t.costUsd = h.totalCost;
    if (typeof h.parentTaskId === 'string' && h.parentTaskId) t.parentTaskId = h.parentTaskId;
    if (!this.tasks.has(taskId)) this.tasks.set(taskId, t); // events may have arrived while reading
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
      stateSince: t.stateSince, lastActivityAt: t.lastActivityAt, costUsd: t.costUsd, source: t.source,
      isSubtask: t.isSubtask === true, alertAfter: t.alertAfter || null, inactive: t.inactive === true,
    }));
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer); clearInterval(this.inactiveTimer);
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

module.exports = { RooWatcher, rooTasksDir, ROO_EXTENSION_ID };
