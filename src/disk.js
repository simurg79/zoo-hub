'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { State, savedState, cleanTitle, followupDelayMs, hasSuggestion, reportSignature } = require('./state');
const { readMessages } = require('./history');

const RECENT_MS = 24 * 3600 * 1000;      // only tasks whose history changed in the last 24 h
const RUNNING_WINDOW_MS = 10 * 60000;     // no write for 10 min and no pending question: state unknown
const ALERT_MARGIN_MS = 3000;

/**
 * Roo's saved task files (one folder per task). Reports, per folder, the most recent saved task and its ancestors
 * (its task stack); the uplink drops folders that have a live Roo window. Run by the machine's uplink only.
 */
class DiskTasks extends EventEmitter {
  constructor({ dir, log, recentMs = RECENT_MS, rescanMs = 5000, fullScanMs = 10 * 60000, askGraceMs = 30000, defaultFollowupDelayMs = 60000, followupSettings = null }) {
    super();
    this.dir = dir; this.log = log; this.recentMs = recentMs; this.askGraceMs = askGraceMs; this.rescanMs = rescanMs; this.fullScanMs = fullScanMs;
    this.defaultFollowupDelayMs = defaultFollowupDelayMs; this.followupSettings = followupSettings;
    this.tasks = new Map(); this.dirty = new Set(); this.watcher = null; this.timers = []; this.flushTimer = null; this.stopped = false; this.lastFull = 0;
    this.pinned = new Set(); // ancestors in a task stack: kept whatever their age
    this.closedAt = new Map(); // lower-cased folder -> closure cutoff of its last live window
  }

  /** A live window for this folder closed: earlier writes no longer show the task Running. */
  async folderClosed(workspace, at) {
    const key = (workspace || '').toLowerCase();
    this.closedAt.set(key, at);
    let changed = false;
    for (const [id, e] of this.tasks) if ((e.workspace || '').toLowerCase() === key) changed = (await this.load(id, true)) || changed;
    if (changed && !this.stopped) this.emit('changed');
  }

  cutoffFor(workspace, now) {
    const key = (workspace || '').toLowerCase();
    const at = this.closedAt.get(key);
    if (at === undefined) return undefined;
    // Past the running window the time rule alone gives Unknown.
    if (now - at > RUNNING_WINDOW_MS) { this.closedAt.delete(key); return undefined; }
    return at;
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
    changed = (await this.loadAncestors()) || changed;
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
    changed = (await this.loadAncestors()) || changed;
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
      const expired = now - e.mtimeMs > this.recentMs && !this.pinned.has(id);
      if ((settingsChanged && e.askTs !== null) || (e.recheckAt && e.recheckAt <= now) || expired) changed = (await this.load(id, true)) || changed;
    }
    changed = (await this.loadAncestors()) || changed;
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

  /** (Re)read one task folder. Returns true when its report signature, or whether it is present, changed. */
  async load(id, force) {
    const dir = path.join(this.dir, id);
    let st;
    try { st = await fs.promises.stat(path.join(dir, 'ui_messages.json')); } catch { return this.tasks.delete(id); }
    let hst = null;
    try { hst = await fs.promises.stat(path.join(dir, 'history_item.json')); } catch { /* optional */ }
    const now = Date.now();
    const mtimeMs = Math.max(st.mtimeMs, hst ? hst.mtimeMs : 0);
    if (now - mtimeMs > this.recentMs && !this.pinned.has(id)) return this.tasks.delete(id);
    const sig = `${st.mtimeMs}:${st.size}:${hst ? hst.mtimeMs : 0}`;
    const prev = this.tasks.get(id);
    if (!force && prev && prev.sig === sig) return false;
    let h = {};
    try { h = JSON.parse(await fs.promises.readFile(path.join(dir, 'history_item.json'), 'utf8')) || {}; } catch { /* optional */ }
    let d;
    let tail = false;
    let read;
    try { read = await readMessages(path.join(dir, 'ui_messages.json')); } catch { return false; } // being rewritten: the next change event reads it again
    const workspace = typeof h.workspace === 'string' && h.workspace ? h.workspace : null;
    if (read.tooLarge) d = { state: h.status === 'completed' ? State.Done : State.Unknown, detail: '(task history too large to inspect)', title: null, stateSince: st.mtimeMs, recheckAt: null };
    else {
      tail = read.tail;
      const deferFollowup = (m) => this.followupDelay(m) !== null;
      const runningAfter = this.cutoffFor(workspace, now);
      d = savedState(read.messages, h, st.mtimeMs, now, { runningWindowMs: RUNNING_WINDOW_MS, askGraceMs: this.askGraceMs, deferFollowup, runningAfter });
    }
    let alertAfter = null; let firstSeen = null;
    if (d.deferredAsk) {
      // First seen cannot predate the ask's ts and resets on uplink restart.
      firstSeen = prev && prev.askTs === d.askTs && prev.firstSeen ? prev.firstSeen : Math.max(now, d.askTs);
      alertAfter = firstSeen + this.followupDelay(d.deferredAsk) + ALERT_MARGIN_MS;
    }
    const t = {
      taskId: id, parentTaskId: typeof h.parentTaskId === 'string' && h.parentTaskId ? h.parentTaskId : null,
      // A tail's first reply is mid-conversation and moves as the tail slides.
      title: (tail ? null : d.title) || cleanTitle(h.task), mode: typeof h.mode === 'string' ? h.mode : null,
      state: d.state, detail: d.detail, suggestions: d.suggestions || null, stateSince: d.stateSince, lastActivityAt: mtimeMs,
      costUsd: typeof h.totalCost === 'number' ? h.totalCost : null, source: 'disk', alertAfter,
    };
    const before = prev ? reportSignature(prev.t) : null;
    // An activity-only write can make this the folder's newest task, which changes the reported stack.
    const headBefore = this.folderHead(workspace);
    this.tasks.set(id, { t, workspace, mtimeMs, sig, recheckAt: d.recheckAt || null, askTs: d.deferredAsk ? d.askTs : null, firstSeen });
    return before !== reportSignature(t) || headBefore !== this.folderHead(workspace);
  }

  folderHead(workspace) {
    const entry = this.newestPerFolder(() => false).get(workspace || '');
    return entry ? entry.t.taskId : null;
  }

  /** Newest saved task per folder; isKnown(taskId) = already reported live by a window. */
  newestPerFolder(isKnown) {
    const newest = new Map();
    for (const entry of this.tasks.values()) {
      // Only pinned ancestors are older than the scan window; they never head a stack themselves.
      if (isKnown(entry.t.taskId) || Date.now() - entry.mtimeMs > this.recentMs) continue;
      const folder = entry.workspace || '';
      const current = newest.get(folder);
      if (!current || entry.t.lastActivityAt > current.t.lastActivityAt) newest.set(folder, entry);
    }
    return newest;
  }

  /** Root-first task stack of a focal task, from the cache. */
  stackOf(e, isKnown) {
    const out = [];
    const seen = new Set();
    for (let cur = e; cur && !seen.has(cur.t.taskId) && !isKnown(cur.t.taskId); cur = cur.t.parentTaskId ? this.tasks.get(cur.t.parentTaskId) : null) {
      seen.add(cur.t.taskId); out.push(cur.t);
    }
    return out.reverse();
  }

  /** Load ancestors missing from the cache (older than the scan window) and keep them while they are in a stack. */
  async loadAncestors() {
    let changed = false;
    const pinned = new Set();
    for (const e of this.newestPerFolder(() => false).values()) {
      const seen = new Set([e.t.taskId]);
      for (let id = e.t.parentTaskId; id && !seen.has(id) && !this.stopped; id = this.tasks.has(id) ? this.tasks.get(id).t.parentTaskId : null) {
        seen.add(id); pinned.add(id); this.pinned.add(id);
        if (!this.tasks.has(id)) changed = (await this.load(id, false)) || changed;
      }
    }
    for (const id of this.pinned) {
      if (pinned.has(id)) continue;
      this.pinned.delete(id);
      const e = this.tasks.get(id);
      if (e && Date.now() - e.mtimeMs > this.recentMs) this.tasks.delete(id);
    }
    return changed;
  }

  /** One window report per folder, newest first, each holding that folder's task stack. */
  windows(isKnown) {
    return [...this.newestPerFolder(isKnown)]
      .sort((a, b) => b[1].t.lastActivityAt - a[1].t.lastActivityAt)
      .map(([ws, e]) => ({
        windowId: `disk:${crypto.createHash('sha1').update(ws.toLowerCase()).digest('hex').slice(0, 16)}`,
        workspace: ws || null, source: 'disk', rooVersion: null, tasks: this.stackOf(e, isKnown),
      }));
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    clearTimeout(this.flushTimer);
    if (this.watcher) { try { this.watcher.close(); } catch { /* ignore */ } this.watcher = null; }
  }
}

module.exports = { DiskTasks };
