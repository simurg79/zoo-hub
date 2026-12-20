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
    this.tasks = new Map(); this.dirty = new Set(); this.timers = []; this.flushTimer = null; this.stopped = false; this.lastFull = 0;
    this.watching = false; // true after start(): load() alone opens no watches
    this.watches = new Map(); // '' = the tasks folder, else a task id -> fs.FSWatcher
    this.failedWatches = new Map(); // same keys -> error text without the folder path
    this.loggedWatchErrors = new Set();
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
    this.watching = true;
    await this.fullScan();
    if (this.stopped) return;
    this.timers.push(setInterval(() => this.periodic().catch((e) => this.log.warn(`task file check failed: ${e.message}`)), this.rescanMs));
    this.log.info(`watching Roo task files: ${this.tasks.size} task(s) changed in the last ${Math.round(this.recentMs / 3600000)} h`);
  }

  /** Non-recursive watch on the tasks folder (key '') or one task folder; a recursive one blocks on checkpoints/. */
  openWatch(key) {
    if (!this.watching || this.stopped || this.watches.has(key)) return;
    const folder = key ? path.join(this.dir, key) : this.dir;
    let watcher;
    try {
      watcher = fs.watch(folder, key ? () => this.onFs(key) : (_ev, file) => this.onFs(file));
    } catch (err) { this.watchFailed(key, folder, err); return; }
    watcher.on('error', (err) => {
      this.watchFailed(key, folder, err);
      // Reload even a deleted folder: the tasks watch may be failed too. A failed open is already inside load().
      if (key) this.onFs(key);
    });
    this.watches.set(key, watcher);
    this.clearFailedWatch(key);
  }

  closeWatch(key) {
    const watcher = this.watches.get(key);
    if (watcher) { try { watcher.close(); } catch { /* ignore */ } this.watches.delete(key); }
    this.clearFailedWatch(key);
  }

  watchFailed(key, folder, err) {
    const watcher = this.watches.get(key);
    if (watcher) { try { watcher.close(); } catch { /* ignore */ } this.watches.delete(key); }
    if (this.stopped || !fs.existsSync(folder)) { this.clearFailedWatch(key); return; }
    const text = String(err && err.message).split(folder).join('').replace(/\s*''\s*/g, ' ').trim();
    this.failedWatches.set(key, text);
    if (!this.loggedWatchErrors.has(text)) {
      this.loggedWatchErrors.add(text);
      this.log.error(`watching Roo task files failed (${text}), first at ${folder}; retrying every ${Math.round(this.fullScanMs / 60000)} min`);
    }
  }

  clearFailedWatch(key) {
    this.failedWatches.delete(key);
    // Log a cause again if it returns after every watch recovered.
    if (!this.failedWatches.size) this.loggedWatchErrors.clear();
  }

  watchStatus() {
    const [first] = this.failedWatches.values();
    return { failed: this.failedWatches.size, error: first === undefined ? null : first };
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
    this.openWatch('');
    let names;
    try { names = await fs.promises.readdir(this.dir); } catch (e) {
      if (this.readError !== e.message) { this.readError = e.message; this.log.warn(`cannot read Roo task folder ${this.dir}: ${e.message}`); }
      return;
    }
    this.readError = null;
    const recent = [];
    let i = 0;
    const isRecent = (st) => now - st.mtimeMs < this.recentMs;
    const worker = async () => {
      while (i < names.length && !this.stopped) {
        const n = names[i++];
        try {
          const st = await fs.promises.stat(path.join(this.dir, n));
          if (!st.isDirectory()) continue;
          if (isRecent(st)) { recent.push(n); continue; }
          // Rewriting a saved file in place leaves the folder's mtime old, and no watch sees an old folder.
          for (const file of ['ui_messages.json', 'history_item.json']) {
            try { if (isRecent(await fs.promises.stat(path.join(this.dir, n, file)))) { recent.push(n); break; } } catch { /* absent */ }
          }
        } catch { /* removed meanwhile */ }
      }
    };
    await Promise.all(Array.from({ length: 16 }, worker));
    let changed = false;
    // Only the full scan re-opens a failed watch; a dirty reload just reads the folder.
    // Watched folders with no task are rechecked so their watch closes once they age out.
    const uncachedWatches = [...this.watches.keys()].filter((key) => key && !this.tasks.has(key));
    const retry = new Set([...recent, ...[...this.failedWatches.keys()].filter(Boolean), ...uncachedWatches]);
    for (const id of retry) changed = (await this.load(id, false, true)) || changed;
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
    if (now - this.lastFull > this.fullScanMs) await this.fullScan();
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
  async load(id, force, retryWatch = false) {
    const dir = path.join(this.dir, id);
    // Opened before reading so a write in between is not missed.
    if (retryWatch || !this.failedWatches.has(id)) this.openWatch(id);
    let st;
    try { st = await fs.promises.stat(path.join(dir, 'ui_messages.json')); } catch {
      // Keep watching a new folder until its first ui_messages.json; drop gone or old ones.
      let folder = null;
      try { folder = await fs.promises.stat(dir); } catch { /* gone */ }
      if (!folder || !folder.isDirectory() || Date.now() - folder.mtimeMs > this.recentMs) this.closeWatch(id);
      return this.tasks.delete(id);
    }
    let hst = null;
    try { hst = await fs.promises.stat(path.join(dir, 'history_item.json')); } catch { /* optional */ }
    const now = Date.now();
    const mtimeMs = Math.max(st.mtimeMs, hst ? hst.mtimeMs : 0);
    if (now - mtimeMs > this.recentMs && !this.pinned.has(id)) { this.closeWatch(id); return this.tasks.delete(id); }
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
      if (e && Date.now() - e.mtimeMs > this.recentMs) { this.tasks.delete(id); this.closeWatch(id); }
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
    for (const watcher of this.watches.values()) { try { watcher.close(); } catch { /* ignore */ } }
    this.watches.clear();
    this.failedWatches.clear();
  }
}

module.exports = { DiskTasks };
