'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { State, savedState, cleanTitle, followupDelayMs, hasSuggestion } = require('./state');

const RECENT_MS = 24 * 3600 * 1000;      // only tasks whose history changed in the last 24 h
const FINISHED_KEEP_MS = 12 * 3600 * 1000;
const RUNNING_WINDOW_MS = 10 * 60000;     // no write for 10 min and no pending question: state unknown
const MAX_TASKS = 60;
const MAX_FILE = 20 * 1024 * 1024;
const ALERT_MARGIN_MS = 3000;

/**
 * Roo's saved task files (one folder per task). Covers tasks Roo does not report through its API:
 * tasks in Roo editor tabs, and windows where Zoo Hub is not running yet. Run by the machine's uplink only.
 */
class DiskTasks extends EventEmitter {
  constructor({ dir, log, recentMs = RECENT_MS, rescanMs = 5000, fullScanMs = 10 * 60000, askGraceMs = 30000, defaultFollowupDelayMs = 60000, followupSettings = null }) {
    super();
    this.dir = dir; this.log = log; this.recentMs = recentMs; this.askGraceMs = askGraceMs; this.rescanMs = rescanMs; this.fullScanMs = fullScanMs;
    this.defaultFollowupDelayMs = defaultFollowupDelayMs; this.followupSettings = followupSettings;
    this.tasks = new Map(); this.dirty = new Set(); this.watcher = null; this.timers = []; this.flushTimer = null; this.stopped = false; this.lastFull = 0;
  }

  async start() {
    if (!this.dir) return;
    try { await fs.promises.access(this.dir); } catch { this.log.info(`no Roo task folder at ${this.dir}`); return; }
    this.settingsKey = JSON.stringify(this.currentSettings());
    await this.fullScan();
    if (this.stopped) return;
    try {
      this.watcher = fs.watch(this.dir, { recursive: true }, (_ev, file) => this.onFs(file));
      this.watcher.on('error', (e) => { this.log.warn(`watching Roo task files failed (${e.message}); checking every minute instead`); try { this.watcher.close(); } catch { /* ignore */ } this.watcher = null; });
    } catch (e) { this.log.warn(`cannot watch Roo task files (${e.message}); checking every minute instead`); }
    this.timers.push(setInterval(() => this.periodic().catch((e) => this.log.warn(`task file check failed: ${e.message}`)), this.rescanMs));
    this.log.info(`watching Roo task files: ${this.tasks.size} task(s) changed in the last ${Math.round(this.recentMs / 3600000)} h`);
  }

  onFs(file) {
    if (this.stopped || !file) return;
    const id = String(file).split(/[\\/]/)[0];
    if (!id || id.length > 80 || id.startsWith('.')) return;
    this.dirty.add(id);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush().catch(() => {}); }, 1500);
  }

  async flush() {
    const ids = [...this.dirty];
    this.dirty.clear();
    let changed = false;
    for (const id of ids) changed = (await this.load(id, false)) || changed;
    if (changed && !this.stopped) this.emit('changed');
  }

  async fullScan() {
    const now = Date.now();
    this.lastFull = now;
    let names;
    try { names = await fs.promises.readdir(this.dir); } catch (e) {
      // Without a watcher, minute scans log each distinct failure once.
      if (this.readError !== e.message) { this.readError = e.message; this.log.warn(`cannot read Roo task folder ${this.dir}: ${e.message}`); }
      return;
    }
    this.readError = null;
    const recent = [];
    let i = 0;
    const worker = async () => {
      while (i < names.length && !this.stopped) {
        const n = names[i++];
        try { const st = await fs.promises.stat(path.join(this.dir, n)); if (st.isDirectory() && now - st.mtimeMs < this.recentMs) recent.push(n); } catch { /* removed meanwhile */ }
      }
    };
    await Promise.all(Array.from({ length: 16 }, worker));
    let changed = false;
    for (const id of recent) changed = (await this.load(id, false)) || changed;
    if (changed && !this.stopped) this.emit('changed');
  }

  async periodic() {
    if (this.stopped) return;
    const now = Date.now();
    let changed = false;
    // Apply Roo's delay to deferred asks even if settings arrive after the first scan.
    const settingsKey = JSON.stringify(this.currentSettings());
    const settingsChanged = settingsKey !== this.settingsKey;
    this.settingsKey = settingsKey;
    for (const [id, e] of this.tasks) {
      if ((settingsChanged && e.askTs !== null) || (e.recheckAt && e.recheckAt <= now) || now - e.mtimeMs > this.recentMs) changed = (await this.load(id, true)) || changed;
    }
    if (changed) this.emit('changed');
    if (!this.watcher ? now - this.lastFull > 60000 : now - this.lastFull > this.fullScanMs) await this.fullScan();
  }

  currentSettings() {
    try { return (this.followupSettings && this.followupSettings()) || null; } catch { return null; }
  }

  /** Use the live window's auto-answer delay, or Roo's default if unavailable. */
  followupDelay(message) {
    const settings = this.currentSettings();
    if (settings) return followupDelayMs(settings, message);
    return hasSuggestion(message) ? this.defaultFollowupDelayMs : null;
  }

  /** (Re)read one task folder. Returns true when the published view may have changed. */
  async load(id, force) {
    const dir = path.join(this.dir, id);
    let st;
    try { st = await fs.promises.stat(path.join(dir, 'ui_messages.json')); } catch { return this.tasks.delete(id); }
    let hst = null;
    try { hst = await fs.promises.stat(path.join(dir, 'history_item.json')); } catch { /* optional */ }
    const now = Date.now();
    const mtimeMs = Math.max(st.mtimeMs, hst ? hst.mtimeMs : 0);
    if (now - mtimeMs > this.recentMs) return this.tasks.delete(id);
    const sig = `${st.mtimeMs}:${st.size}:${hst ? hst.mtimeMs : 0}`;
    const prev = this.tasks.get(id);
    if (!force && prev && prev.sig === sig) return false;
    let h = {};
    try { h = JSON.parse(await fs.promises.readFile(path.join(dir, 'history_item.json'), 'utf8')) || {}; } catch { /* optional */ }
    let d;
    if (st.size > MAX_FILE) d = { state: h.status === 'completed' ? State.Done : State.Unknown, detail: '(task history too large to inspect)', title: null, stateSince: st.mtimeMs, recheckAt: null };
    else {
      const deferFollowup = (m) => this.followupDelay(m) !== null;
      try { d = savedState(JSON.parse(await fs.promises.readFile(path.join(dir, 'ui_messages.json'), 'utf8')), h, st.mtimeMs, now, { runningWindowMs: RUNNING_WINDOW_MS, askGraceMs: this.askGraceMs, deferFollowup }); }
      catch { return false; } // being rewritten: the next change event reads it again
    }
    let alertAfter = null; let firstSeen = null;
    if (d.deferredAsk) {
      // First seen cannot predate the ask's ts and resets on uplink restart.
      firstSeen = prev && prev.askTs === d.askTs && prev.firstSeen ? prev.firstSeen : Math.max(now, d.askTs);
      alertAfter = firstSeen + this.followupDelay(d.deferredAsk) + ALERT_MARGIN_MS;
    }
    const t = {
      taskId: id, parentTaskId: typeof h.parentTaskId === 'string' && h.parentTaskId ? h.parentTaskId : null,
      title: d.title || cleanTitle(h.task), mode: typeof h.mode === 'string' ? h.mode : null,
      state: d.state, detail: d.detail, stateSince: d.stateSince, lastActivityAt: mtimeMs,
      costUsd: typeof h.totalCost === 'number' ? h.totalCost : null, source: 'disk', alertAfter,
    };
    const before = prev ? JSON.stringify(prev.t) : null;
    this.tasks.set(id, { t, workspace: typeof h.workspace === 'string' && h.workspace ? h.workspace : null, mtimeMs, sig, recheckAt: d.recheckAt || null, askTs: d.deferredAsk ? d.askTs : null, firstSeen });
    return before !== JSON.stringify(t);
  }

  /** Disk-only tasks grouped by folder, as window reports. isKnown(taskId) = already reported live by a window. */
  windows(isKnown, now = Date.now()) {
    const list = [...this.tasks.values()]
      .filter((e) => !isKnown(e.t.taskId))
      .filter((e) => !((e.t.state === State.Done || e.t.state === State.Aborted) && now - e.mtimeMs > FINISHED_KEEP_MS))
      .sort((a, b) => b.t.lastActivityAt - a.t.lastActivityAt)
      .slice(0, MAX_TASKS);
    const groups = new Map();
    for (const e of list) { const k = e.workspace || ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e.t); }
    return [...groups].map(([ws, tasks]) => ({
      windowId: `disk:${crypto.createHash('sha1').update(ws.toLowerCase()).digest('hex').slice(0, 16)}`,
      workspace: ws || null, source: 'disk', rooVersion: null, tasks,
    }));
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    clearTimeout(this.flushTimer);
    if (this.watcher) { try { this.watcher.close(); } catch { /* ignore */ } this.watcher = null; }
  }
}

module.exports = { DiskTasks, RECENT_MS, FINISHED_KEEP_MS };
