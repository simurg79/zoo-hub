'use strict';
const { ATTENTION } = require('./state');

const MAX_TASKS_PER_WINDOW = 50;
const MAX_WINDOWS_PER_MACHINE = 30;
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function normTask(t, offset, now) {
  const off = num(offset) || 0;
  const since = num(t.stateSince);
  const act = num(t.lastActivityAt);
  return {
    taskId: str(t.taskId, 80), parentTaskId: str(t.parentTaskId, 80), title: str(t.title, 160), mode: str(t.mode, 40),
    state: str(t.state, 30) || 'unknown', detail: str(t.detail, 400),
    stateSince: since === null ? now : since + off, lastActivityAt: act === null ? now : act + off,
    costUsd: num(t.costUsd), source: str(t.source, 10),
  };
}
function normWindow(w, offset, now) {
  const tasks = (Array.isArray(w.tasks) ? w.tasks : []).filter((t) => t && typeof t.taskId === 'string').slice(0, MAX_TASKS_PER_WINDOW);
  return { windowId: str(w.windowId, 80), workspace: str(w.workspace, 300), rooVersion: str(w.rooVersion, 30), source: str(w.source, 10), updatedAt: now, tasks: tasks.map((t) => normTask(t, offset, now)) };
}
function tasksOf(m) {
  const map = new Map();
  for (const w of m.windows.values()) for (const t of w.tasks) map.set(`${w.windowId}|${t.taskId}`, { t, w });
  return map;
}
function diff(m, before, after, firstSync) {
  const out = [];
  for (const [key, { t, w }] of after) {
    const prev = before.get(key);
    if (!prev || prev.t.state !== t.state) {
      out.push({ kind: 'task', machineId: m.machineId, label: m.label, workspace: w.workspace, task: t, from: prev ? prev.t.state : null, initial: !prev && firstSync });
    }
  }
  return out;
}

/** Hub-side state: machines → windows → tasks. Pure (no I/O); the hub feeds it messages and a clock. */
class HubModel {
  constructor() { this.machines = new Map(); }
  get(id) {
    let m = this.machines.get(id);
    if (!m) {
      m = { machineId: id, label: null, host: null, beaconVersion: null, online: false, lastSeen: 0, onlineSince: 0, offlineSince: null, disconnectedAt: null, synced: false, windows: new Map() };
      this.machines.set(id, m);
    }
    return m;
  }
  markOnline(m, now) {
    if (m.online) return [];
    const wasOffline = m.offlineSince !== null;
    m.online = true; m.onlineSince = now; m.offlineSince = null;
    return wasOffline ? [{ kind: 'online', machineId: m.machineId, label: m.label }] : [];
  }
  hello(id, info, now) {
    const m = this.get(id);
    m.label = str(info.machineLabel, 80) || m.label || id.slice(0, 8);
    m.host = str(info.host, 80) || m.host;
    m.beaconVersion = str(info.beaconVersion, 20) || m.beaconVersion;
    m.lastSeen = now; m.disconnectedAt = null; m.synced = false;
    return this.markOnline(m, now);
  }
  heartbeat(id, now) {
    const m = this.get(id);
    m.lastSeen = now; m.disconnectedAt = null;
    return this.markOnline(m, now);
  }
  disconnected(id, now) { const m = this.machines.get(id); if (m) m.disconnectedAt = now; }
  sync(id, windows, offset, now) {
    const m = this.get(id);
    const before = tasksOf(m);
    m.windows = new Map();
    for (const w of (Array.isArray(windows) ? windows : []).slice(0, MAX_WINDOWS_PER_MACHINE)) {
      if (w && typeof w.windowId === 'string') m.windows.set(w.windowId, normWindow(w, offset, now));
    }
    m.lastSeen = now;
    const first = !m.synced;
    m.synced = true;
    return [...this.markOnline(m, now), ...diff(m, before, tasksOf(m), first)];
  }
  window(id, w, offset, now) {
    if (!w || typeof w.windowId !== 'string') return [];
    const m = this.get(id);
    const before = tasksOf(m);
    if (!m.windows.has(w.windowId) && m.windows.size >= MAX_WINDOWS_PER_MACHINE) return [];
    m.windows.set(w.windowId, normWindow(w, offset, now));
    m.lastSeen = now;
    return diff(m, before, tasksOf(m), false);
  }
  windowGone(id, windowId, now) {
    const m = this.machines.get(id);
    if (m) { m.windows.delete(windowId); m.lastSeen = now; }
    return [];
  }
  /** Mark machines offline: silent past timeoutMs, or connection closed for longer than graceMs. */
  sweep(now, timeoutMs, graceMs) {
    const out = [];
    for (const m of this.machines.values()) {
      if (!m.online) continue;
      const silent = now - m.lastSeen > timeoutMs;
      const dropped = m.disconnectedAt !== null && now - m.disconnectedAt > graceMs;
      if (silent || dropped) {
        m.online = false; m.offlineSince = now;
        out.push({ kind: 'offline', machineId: m.machineId, label: m.label, at: now, onlineForMs: now - m.onlineSince, reason: dropped ? 'connection closed' : `no heartbeat for ${Math.round((now - m.lastSeen) / 1000)} s` });
      }
    }
    return out;
  }
  forget(id) { return this.machines.delete(id); }
  attentionCount() {
    let n = 0;
    for (const m of this.machines.values()) if (m.online) for (const w of m.windows.values()) n += w.tasks.filter((t) => ATTENTION.has(t.state)).length;
    return n;
  }
  toJSON() {
    return [...this.machines.values()].map((m) => ({
      machineId: m.machineId, label: m.label, host: m.host, beaconVersion: m.beaconVersion,
      online: m.online, lastSeen: m.lastSeen, offlineSince: m.offlineSince, windows: [...m.windows.values()],
    }));
  }
}

module.exports = { HubModel, ATTENTION, normTask };
