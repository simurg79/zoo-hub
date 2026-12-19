'use strict';
const { ATTENTION, ASK_STATES, cleanSuggestions } = require('./state');
const { TOO_LONG, QUESTION_TOO_LONG } = require('./protocol');

const MAX_TASKS_PER_WINDOW = 50;
const MAX_WINDOWS_PER_MACHINE = 30;
const DEFAULT_HEARTBEAT_MS = 15000;
const MAX_HEARTBEAT_MS = 300000;
const LATE_INTERVALS = 3;
const OFFLINE_INTERVALS = 10;
const SWEEP_GAP_MS = 5000;
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
const whole = (v) => (typeof v === 'string' ? v : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function normTask(t, offset, now) {
  const off = num(offset) || 0;
  const since = num(t.stateSince);
  const act = num(t.lastActivityAt);
  const alertAfter = num(t.alertAfter);
  return {
    taskId: str(t.taskId, 80), parentTaskId: str(t.parentTaskId, 80), title: str(t.title, 160), mode: str(t.mode, 40),
    state: str(t.state, 30) || 'unknown', detail: whole(t.detail),
    suggestions: t.state === 'needs_answer' ? cleanSuggestions(t.suggestions) : null,
    ask: ASK_STATES.has(t.state) ? str(t.ask, 30) : null,
    askTs: ASK_STATES.has(t.state) ? num(t.askTs) : null,
    stateSince: since === null ? now : since + off, localSince: since, lastActivityAt: act === null ? now : act + off,
    costUsd: num(t.costUsd), source: str(t.source, 10), isSubtask: t.isSubtask === true,
    alertAfter: alertAfter === null ? null : alertAfter + off, inactive: t.inactive === true,
  };
}
function normWindow(w, offset, now) {
  const tasks = (Array.isArray(w.tasks) ? w.tasks : []).filter((t) => t && typeof t.taskId === 'string').slice(0, MAX_TASKS_PER_WINDOW);
  return {
    windowId: str(w.windowId, 80), workspace: whole(w.workspace), rooVersion: str(w.rooVersion, 30), source: str(w.source, 10),
    zooHubVersion: str(w.zooHubVersion, 30), stale: w.stale === true, apiSilent: w.apiSilent === true, updatedAt: now, tasks: tasks.map((t) => normTask(t, offset, now)),
  };
}
function tasksOf(m) {
  const map = new Map();
  for (const w of m.windows.values()) for (const t of w.tasks) map.set(`${w.windowId}|${t.taskId}`, { t, w });
  return map;
}
function diff(m, before, after, firstSync, initialWindows = null) {
  const out = [];
  for (const [key, { t, w }] of after) {
    if (w.stale) continue; // Last known reports aren't current.
    const prev = before.get(key);
    if (!prev || prev.t.state !== t.state) {
      const initial = !prev && firstSync && (!initialWindows || initialWindows.has(w.windowId));
      out.push({ kind: 'task', machineId: m.machineId, label: m.label, wslDistro: m.wslDistro, windowId: w.windowId, workspace: w.workspace, task: t, from: prev ? prev.t.state : null, initial });
    }
  }
  return out;
}
const liveCount = (m) => [...m.windows.values()].filter((w) => w.source !== 'disk').length;

/** Hub state (machines → windows → tasks) uses messages and clock readings; no I/O. */
class HubModel {
  constructor(o = {}) {
    this.machines = new Map();
    this.minHeartbeatMs = o.minHeartbeatMs === undefined ? 5000 : o.minHeartbeatMs;
    this.lastSweep = null; this.hubDisconnected = false;
  }
  get(id) {
    let m = this.machines.get(id);
    if (!m) {
      m = { machineId: id, label: null, host: null, beaconVersion: null, wslDistro: null, heartbeatMs: DEFAULT_HEARTBEAT_MS, status: 'offline', lastSeen: 0, offlineSince: null, synced: false, windows: new Map(), omittedFolders: 0, signInNeeded: false };
      this.machines.set(id, m);
    }
    return m;
  }
  seen(m, now) {
    m.lastSeen = now;
    if (m.status === 'online') return [];
    const wasKnown = m.offlineSince !== null || m.status === 'late';
    m.status = 'online'; m.offlineSince = null;
    return wasKnown ? [{ kind: 'online', machineId: m.machineId, label: m.label }] : [];
  }
  hello(id, info, now) {
    const m = this.get(id);
    m.label = str(info.machineLabel, 80) || m.label || id.slice(0, 8);
    m.host = str(info.host, 80) || m.host;
    m.beaconVersion = str(info.beaconVersion, 20) || m.beaconVersion;
    m.wslDistro = typeof info.wslDistro === 'string' ? info.wslDistro.slice(0, 80) : null;
    const hb = num(info.heartbeatMs);
    m.heartbeatMs = hb === null ? DEFAULT_HEARTBEAT_MS : Math.min(MAX_HEARTBEAT_MS, Math.max(this.minHeartbeatMs, hb));
    m.synced = false; m.signInNeeded = false;
    return this.seen(m, now);
  }
  signIn(id, needed, now) {
    const m = this.get(id);
    m.signInNeeded = needed;
    return this.seen(m, now);
  }
  heartbeat(id, now) { return this.seen(this.get(id), now); }
  /**
   * windowIds lists every window the uplink holds (absent: the ids in `windows`). Stored windows not listed are
   * removed; listed ones not in the message keep their stored state until their own `window` arrives.
   */
  sync(id, windows, offset, now, windowIds, omitted) {
    const m = this.get(id);
    const before = tasksOf(m);
    const list = (Array.isArray(windows) ? windows : []).filter((w) => w && typeof w.windowId === 'string');
    const ids = new Set(Array.isArray(windowIds) ? windowIds.filter((x) => typeof x === 'string') : list.map((w) => w.windowId));
    const next = new Map();
    for (const [wid, w] of m.windows) if (ids.has(wid)) next.set(wid, w);
    m.windows = next;
    for (const w of list) {
      if (!m.windows.has(w.windowId) && w.source !== 'disk' && liveCount(m) >= MAX_WINDOWS_PER_MACHINE) continue;
      m.windows.set(w.windowId, normWindow(w, offset, now));
    }
    if (typeof omitted === 'number') m.omittedFolders = omitted;
    const first = !m.synced;
    m.synced = true;
    return [...this.seen(m, now), ...diff(m, before, tasksOf(m), first, first ? new Set(list.map((w) => w.windowId)) : null)];
  }
  window(id, w, offset, now) {
    if (!w || typeof w.windowId !== 'string') return [];
    const m = this.get(id);
    const before = tasksOf(m);
    // The uplink bounds saved-folder groups; the hub caps live windows only.
    if (!m.windows.has(w.windowId) && w.source !== 'disk' && liveCount(m) >= MAX_WINDOWS_PER_MACHINE) return this.seen(m, now);
    m.windows.set(w.windowId, normWindow(w, offset, now));
    return [...this.seen(m, now), ...diff(m, before, tasksOf(m), false)];
  }
  omitted(id, count, now) {
    const m = this.get(id);
    m.omittedFolders = num(count) || 0;
    return this.seen(m, now);
  }
  windowGone(id, windowId, now) {
    const m = this.machines.get(id);
    if (!m) return [];
    m.windows.delete(windowId);
    return this.seen(m, now);
  }
  /** Sweep both clocks every second. If the tunnel is down, either sweep gap exceeds 5 s, or the clocks disagree by over 5 s,
   * advance lastSeen to freeze ages, set hubDisconnected and emit no transitions.
   * Otherwise use each machine's heartbeat interval: online, late at 3 intervals, offline at 10. */
  sweep(wallNow, monoNow, tunnelOk = true) {
    const prev = this.lastSweep;
    this.lastSweep = { wall: wallNow, mono: monoNow };
    let normal = tunnelOk;
    const wallStep = prev ? wallNow - prev.wall : 0;
    if (prev) {
      const monoStep = monoNow - prev.mono;
      if (wallStep > SWEEP_GAP_MS || monoStep > SWEEP_GAP_MS || Math.abs(wallStep - monoStep) > SWEEP_GAP_MS) normal = false;
    }
    if (!normal) {
      for (const m of this.machines.values()) m.lastSeen = Math.min(wallNow, m.lastSeen + wallStep);
      this.hubDisconnected = true;
      return [];
    }
    this.hubDisconnected = false;
    const out = [];
    for (const m of this.machines.values()) {
      if (m.status === 'offline') continue;
      const age = wallNow - m.lastSeen;
      if (age >= OFFLINE_INTERVALS * m.heartbeatMs) {
        m.status = 'offline'; m.offlineSince = wallNow;
        out.push({ kind: 'offline', machineId: m.machineId, label: m.label, reason: `no message for ${Math.round(age / 1000)} s` });
      } else if (age >= LATE_INTERVALS * m.heartbeatMs && m.status === 'online') {
        m.status = 'late';
        out.push({ kind: 'late', machineId: m.machineId, label: m.label });
      }
    }
    return out;
  }
  findWindow(machineId, windowId) {
    const m = this.machines.get(machineId);
    return (m && m.windows.get(windowId)) || null;
  }
  findTask(machineId, windowId, taskId) {
    const w = this.findWindow(machineId, windowId);
    return (w && w.tasks.find((t) => t.taskId === taskId)) || null;
  }
  forget(id) { return this.machines.delete(id); }
  attentionCount() {
    let n = 0;
    for (const m of this.machines.values()) for (const w of m.windows.values()) if (!w.stale) n += w.tasks.filter((t) => ATTENTION.has(t.state)).length;
    return n;
  }
  toJSON() {
    return [...this.machines.values()].map((m) => ({
      machineId: m.machineId, label: m.label, host: m.host, beaconVersion: m.beaconVersion, wslDistro: m.wslDistro,
      heartbeatMs: m.heartbeatMs, status: m.status, online: m.status !== 'offline', lastSeen: m.lastSeen,
      offlineSince: m.offlineSince, omittedFolders: m.omittedFolders, signInNeeded: m.signInNeeded, windows: [...m.windows.values()],
    }));
  }
}

const APPROVAL_ASKS = new Set(['tool', 'command', 'use_mcp_server']);
const NOT_HERE = ' Answer it in Roo.';

/**
 * Whether a hub window may answer this task's pending ask (B5). hubStatus = { snapshot, hubVersion }.
 * Returns { actionable: true } or { actionable: false, reason }. The target re-checks (B4).
 */
function askAction(machine, window, task, hubStatus) {
  const no = (reason) => ({ actionable: false, reason });
  if (!task || !(task.state === 'needs_answer' || task.state === 'needs_approval')) return no('This task is not waiting on a question or approval.');
  const snapshot = hubStatus && hubStatus.snapshot;
  if (!snapshot || snapshot.hubDisconnected || snapshot.incompatible) return no(`The hub is disconnected.${NOT_HERE}`);
  const tunnel = snapshot.tunnel && snapshot.tunnel.state;
  if (tunnel && tunnel !== 'hosting' && tunnel !== 'disabled') return no(`The hub is not actively hosting.${NOT_HERE}`);
  if (!machine || !machine.online) return no(`The machine is offline.${NOT_HERE}`);
  if (!window) return no(`The window is no longer reported.${NOT_HERE}`);
  if (window.source === 'disk') return no('This task is shown from saved files and no open VS Code window reports it; answer in Roo.');
  if (window.stale) return no(`The VS Code window is not responding.${NOT_HERE}`);
  if (window.apiSilent) return no(`Roo in that window stopped sending live updates.${NOT_HERE}`);
  if (task.detail === QUESTION_TOO_LONG || task.detail === TOO_LONG) return no(`The request was too long to send to the hub.${NOT_HERE}`);
  const kindFits = task.state === 'needs_answer' ? task.ask === 'followup' : APPROVAL_ASKS.has(task.ask);
  if (task.source === 'api' && task.ask && !kindFits) return no(`This kind of request cannot be answered from the hub.${NOT_HERE}`);
  if (task.source !== 'api' || !kindFits || typeof task.askTs !== 'number') {
    const hubVersion = (hubStatus && hubStatus.hubVersion) || snapshot.hubVersion;
    if (hubVersion && window.zooHubVersion !== hubVersion) return no('This VS Code window runs an older Zoo Hub; reload it to answer from the hub.');
    return no('Zoo Hub has not seen this question live yet; answer in Roo, or it becomes answerable after the task\'s next update.');
  }
  return { actionable: true };
}

module.exports = { HubModel, ATTENTION, APPROVAL_ASKS, normTask, askAction };
