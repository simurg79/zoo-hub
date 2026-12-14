'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { State, newTask, applyEvent, savedState, cleanTitle } = require('./state');

const ROO_EXTENSION_ID = 'RooVeterinaryInc.roo-cline';
const ROO_EVENTS = [
  'taskCreated', 'taskStarted', 'taskCompleted', 'taskAborted', 'taskActive', 'taskInteractive',
  'taskResumable', 'taskIdle', 'taskPaused', 'taskUnpaused', 'taskSpawned', 'taskDelegated',
  'taskDelegationResumed', 'taskAskResponded', 'taskModeSwitched', 'taskTokenUsageUpdated', 'message',
];
const KEEP_FINISHED_MS = 12 * 3600 * 1000;
const MAX_TASKS = 40;
const MAX_UI_FILE_BYTES = 20 * 1024 * 1024;
const PUBLISH_DEBOUNCE_MS = 500;

/** Roo's task folders: %APPDATA%\Code\User\globalStorage\rooveterinaryinc.roo-cline\tasks (or Roo's custom storage path). */
function rooTasksDir(context) {
  try {
    const custom = vscode.workspace.getConfiguration('roo-cline').get('customStoragePath');
    if (typeof custom === 'string' && custom.trim()) return path.join(custom.trim(), 'tasks');
  } catch { /* ignore */ }
  try { return path.join(path.dirname(context.globalStorageUri.fsPath), 'rooveterinaryinc.roo-cline', 'tasks'); } catch { return null; }
}

/** Watches Roo Code's exported API in this window and keeps a small per-task state table. Emits 'changed'. */
class RooWatcher extends EventEmitter {
  constructor({ log, tasksDir }) {
    super();
    this.log = log; this.tasksDir = tasksDir;
    this.tasks = new Map(); this.rooVersion = null; this.api = null; this.handlers = []; this.timer = null;
  }

  /** inject = { api, version } is for tests. */
  async start(inject) {
    let api = inject && inject.api;
    let version = inject && inject.version;
    if (!api) {
      const ext = vscode.extensions.getExtension(ROO_EXTENSION_ID);
      if (!ext) { this.log.info('Roo Code is not installed in this window; beacon stays idle'); return false; }
      version = ext.packageJSON && ext.packageJSON.version;
      try { api = ext.isActive ? ext.exports : await ext.activate(); } catch (e) { this.log.warn(`Roo Code failed to activate: ${e.message}`); return false; }
    }
    if (!api || typeof api.on !== 'function') { this.log.warn('Roo Code API not available; beacon stays idle'); return false; }
    this.api = api; this.rooVersion = version || null;
    for (const name of ROO_EVENTS) {
      const handler = (...args) => this.onEvent(name, args);
      api.on(name, handler);
      this.handlers.push([name, handler]);
    }
    let stack = [];
    try { stack = (typeof api.getCurrentTaskStack === 'function' && api.getCurrentTaskStack()) || []; } catch { stack = []; }
    if (!Array.isArray(stack)) stack = [];
    for (const id of stack.slice(-10)) await this.loadFromDisk(id, stack);
    this.log.info(`Roo Code ${this.rooVersion || '?'} found; ${stack.length} task(s) open in this window`);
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
        if (!p.message || p.message.partial === true) return; // streaming: cheap exit
        taskId = p.taskId; ev.message = p.message;
      } else if (name === 'taskSpawned' || name === 'taskDelegated') {
        taskId = args[0];
        const child = args[1];
        if (typeof child === 'string' && child) { const c = this.get(child); c.parentTaskId = taskId; }
      } else if (name === 'taskModeSwitched') {
        taskId = args[0]; ev.mode = args[1];
      } else if (name === 'taskTokenUsageUpdated' || name === 'taskCompleted') {
        taskId = args[0]; ev.tokenUsage = args[1];
      } else {
        taskId = args[0];
      }
      if (typeof taskId !== 'string' || !taskId) return;
      const t = this.get(taskId);
      t.source = 'api';
      const changed = applyEvent(t, ev);
      if (changed || name === 'taskSpawned' || name === 'taskDelegated') this.changed();
    } catch (e) { this.log.warn(`Roo event ${name} could not be handled: ${e.message}`); }
  }

  /** Initial state for a task that was already open: read its saved messages (small files only). */
  async loadFromDisk(taskId, stack) {
    if (!this.tasksDir || this.tasks.has(taskId)) return;
    const dir = path.join(this.tasksDir, taskId);
    const t = newTask(taskId);
    t.source = 'disk';
    let h = {};
    try { h = JSON.parse(await fs.promises.readFile(path.join(dir, 'history_item.json'), 'utf8')) || {}; } catch { /* optional */ }
    try {
      const file = path.join(dir, 'ui_messages.json');
      const st = await fs.promises.stat(file);
      if (st.size <= MAX_UI_FILE_BYTES) {
        const d = savedState(JSON.parse(await fs.promises.readFile(file, 'utf8')), h, st.mtimeMs);
        t.state = d.state; t.detail = d.detail; t.title = d.title; t.stateSince = d.stateSince;
        t.lastAsk = d.lastAsk; t.pendingDetail = d.detail;
      } else {
        t.state = h.status === 'completed' ? State.Done : State.Unknown; t.detail = '(task history too large to inspect)';
      }
    } catch { t.state = State.Unknown; }
    if (!t.title) t.title = cleanTitle(h.task);
    if (typeof h.mode === 'string') t.mode = h.mode;
    if (typeof h.totalCost === 'number') t.costUsd = h.totalCost;
    if (typeof h.parentTaskId === 'string' && h.parentTaskId) t.parentTaskId = h.parentTaskId;
    const idx = stack.indexOf(taskId);
    if (idx > 0 && !t.parentTaskId) t.parentTaskId = stack[idx - 1];
    if (idx >= 0 && idx < stack.length - 1 && (t.state === State.Running || t.state === State.Unknown)) t.state = State.WaitingSubtask;
    if (!this.tasks.has(taskId)) this.tasks.set(taskId, t); // events may have arrived while reading
  }

  changed() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.prune(); this.emit('changed'); }, PUBLISH_DEBOUNCE_MS);
  }

  prune(now = Date.now()) {
    for (const [id, t] of this.tasks) {
      if ((t.state === State.Done || t.state === State.Aborted) && now - t.stateSince > KEEP_FINISHED_MS) this.tasks.delete(id);
    }
    if (this.tasks.size > MAX_TASKS) {
      const old = [...this.tasks.values()].sort((a, b) => a.lastActivityAt - b.lastActivityAt).slice(0, this.tasks.size - MAX_TASKS);
      for (const t of old) this.tasks.delete(t.taskId);
    }
  }

  /** Tasks to publish (no side effects). */
  snapshot() {
    return [...this.tasks.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, MAX_TASKS).map((t) => ({
      taskId: t.taskId, parentTaskId: t.parentTaskId, title: t.title, mode: t.mode, state: t.state, detail: t.detail,
      stateSince: t.stateSince, lastActivityAt: t.lastActivityAt, costUsd: t.costUsd, source: t.source,
    }));
  }

  dispose() {
    clearTimeout(this.timer);
    if (this.api) {
      for (const [n, h] of this.handlers) {
        try { if (typeof this.api.off === 'function') this.api.off(n, h); else if (typeof this.api.removeListener === 'function') this.api.removeListener(n, h); } catch { /* ignore */ }
      }
    }
    this.handlers = [];
  }
}

module.exports = { RooWatcher, rooTasksDir, ROO_EXTENSION_ID };
