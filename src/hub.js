'use strict';
const net = require('net');
const { EventEmitter } = require('events');
const { performance } = require('perf_hooks');
const { SCHEMA, ndjson, sleep } = require('./protocol');
const { HubModel } = require('./model');
const { planNotifications, machineName } = require('./notify');

const INCOMPATIBLE_RETRY_MS = 5 * 60000;
const MAX_SEEN = 2000;

/**
 * The first hub window to listen on 127.0.0.1:<port> hosts state and the private dev tunnel; the others view its state.
 * Emits 'state' (snapshot or null), 'transitions' (host only), 'notify' (alerts for all roles) and 'status'.
 */
class HubRole extends EventEmitter {
  constructor(o) {
    super();
    this.log = o.log; this.port = o.port; this.useTunnel = o.useTunnel !== false; this.tokenSource = o.tokenSource;
    this.tunnelLabel = o.tunnelLabel; this.version = o.version;
    this.minHeartbeatMs = o.minHeartbeatMs === undefined ? 5000 : o.minHeartbeatMs;
    this.notifyConfig = o.notifyConfig || (() => ({ attention: true, done: true }));
    this.role = 'starting'; this.model = null; this.server = null; this.viewers = new Set(); this.owners = new Map(); this.sockets = new Set();
    this.tunnel = { state: this.useTunnel ? 'off' : 'disabled', tunnelId: null, error: null };
    this.viewerState = null; this.viewerSock = null; this.viewerWrite = null; this.stopped = false;
    this.sweepTimer = null; this.retryTimer = null; this.publishTimer = null; this.hostHandle = null;
    this.pending = new Map(); this.sent = new Set(); this.rejected = new Map(); this.incompatible = null;
  }
  start() { this.stopped = false; this.tryHost(); }
  later(fn, ms) { clearTimeout(this.retryTimer); this.retryTimer = setTimeout(fn, ms); }

  tryHost() {
    if (this.stopped) return;
    this.role = 'starting';
    const server = net.createServer((sock) => this.onConn(sock));
    server.once('error', (e) => {
      if (this.stopped) return;
      if (e.code === 'EADDRINUSE') { this.becomeViewer(); return; }
      this.log.warn(`hub: cannot listen on 127.0.0.1:${this.port} (${e.code || e.message}); retrying in 10 s`);
      this.later(() => this.tryHost(), 10000);
    });
    server.listen(this.port, '127.0.0.1', () => this.becomeHost(server));
  }

  becomeHost(server) {
    if (this.stopped) { server.close(); return; }
    this.server = server; this.role = 'host'; this.model = new HubModel({ minHeartbeatMs: this.minHeartbeatMs });
    this.incompatible = null;
    server.on('error', (e) => this.log.warn(`hub: server error: ${e.message}`));
    this.log.info(`hub: this window hosts the hub (127.0.0.1:${this.port})`);
    this.sweepTimer = setInterval(() => this.sweep(Date.now(), performance.now()), 1000);
    if (this.useTunnel) this.hostLoop().catch((e) => this.log.error(`hub: tunnel loop stopped: ${(e && e.stack) || e}`));
    this.emit('status');
    this.schedulePublish(0);
  }

  sweep(wallNow, monoNow) {
    const wasDisconnected = this.model.hubDisconnected;
    const tunnelOk = !this.useTunnel || this.tunnel.state === 'hosting';
    const tr = this.model.sweep(wallNow, monoNow, tunnelOk);
    for (const t of tr) {
      if (t.kind !== 'offline') continue;
      const s = this.owners.get(t.machineId);
      if (s) { this.owners.delete(t.machineId); s.destroy(); } // drop a possibly half-open stream
      this.log.info(`hub: ${t.label} is offline (${t.reason})`);
    }
    if (tr.length) this.onTransitions(tr);
    this.releaseDue(wallNow);
    if (tr.length || wasDisconnected !== this.model.hubDisconnected) this.schedulePublish();
  }

  onTransitions(tr) {
    this.emit('transitions', tr);
    const { items, deferred } = planNotifications(tr, this.notifyConfig());
    for (const d of deferred) this.pending.set(d.key, d);
    this.deliver(items);
  }

  /** Only the same pending ask can alert when due; a changed stateSince means a new ask.
   * Compare window-local stateSince because clock offsets can change.
   * Hold stale-window alerts so a false stale mark loses none. */
  releaseDue(now) {
    const due = [];
    const attention = this.notifyConfig().attention;
    for (const [key, d] of this.pending) {
      const w = this.model.findWindow(d.machineId, d.windowId);
      if (w && w.stale) continue;
      const t = this.model.findTask(d.machineId, d.windowId, d.taskId);
      if (!attention || !t || t.state !== d.state || t.localSince !== d.localSince) { this.pending.delete(key); continue; }
      if (typeof t.alertAfter === 'number' && t.alertAfter > now) continue;
      this.pending.delete(key);
      due.push({ level: d.level, text: d.text, key: d.key });
    }
    this.deliver(due);
  }

  deliver(items) {
    const fresh = items.filter((n) => !this.sent.has(n.key));
    if (!fresh.length) return;
    for (const n of fresh) { this.sent.add(n.key); if (this.sent.size > MAX_SEEN) this.sent.delete(this.sent.values().next().value); }
    for (const w of this.viewers) w({ type: 'notify', items: fresh });
    this.emit('notify', fresh);
  }

  setTunnel(p) { this.tunnel = { ...this.tunnel, ...p }; this.schedulePublish(); this.emit('status'); }

  async hostLoop() {
    const tunnel = require('./tunnel');
    let backoff = 2000;
    while (!this.stopped && this.role === 'host') {
      let downSince = null;
      try {
        this.setTunnel({ state: 'connecting', error: null });
        this.hostHandle = await tunnel.hostTunnel({
          tokenSource: this.tokenSource, label: this.tunnelLabel, port: this.port, log: this.log, version: this.version,
          onStatus: (s) => {
            if (s === 'connected') { downSince = null; if (this.tunnel.state !== 'hosting' && this.hostHandle) this.setTunnel({ state: 'hosting' }); }
            else if (s === 'disconnected' || s === 'connecting') { if (!downSince) downSince = Date.now(); if (this.hostHandle) this.setTunnel({ state: 'reconnecting' }); }
          },
        });
        if (this.stopped || this.role !== 'host') break;
        backoff = 2000; downSince = null;
        this.setTunnel({ state: 'hosting', tunnelId: this.hostHandle.tunnelId, error: null });
        this.log.info(`hub: hosting private tunnel ${this.hostHandle.tunnelId}`);
        // Watchdog: if the SDK has not restored the host connection after 60 s, rebuild it.
        while (!this.stopped && this.role === 'host') {
          await sleep(5000);
          if (downSince && Date.now() - downSince > 60000) { this.log.warn('hub: tunnel host connection lost for 60 s; reconnecting'); break; }
        }
      } catch (e) {
        if (this.stopped) break;
        this.setTunnel({ state: 'error', error: e.message });
        this.log.warn(`hub: could not host the tunnel: ${e.message}; retrying in ${Math.round(backoff / 1000)} s`);
      } finally {
        if (this.hostHandle) { this.hostHandle.dispose(); this.hostHandle = null; }
      }
      if (this.stopped || this.role !== 'host') break;
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60000);
    }
  }

  reject(sock, write, m) {
    const peer = m.role === 'uplink' && typeof m.machineId === 'string' && m.machineId ? m.machineId : `viewer, schema ${m.schema}`;
    const sig = `${m.schema}|${m.beaconVersion || m.version || ''}`;
    if (!this.rejected.has(peer) || this.rejected.get(peer).sig !== sig) {
      const name = m.machineLabel || peer;
      this.log.warn(`hub: rejected ${name}: protocol schema ${m.schema === undefined ? 'missing' : m.schema}, hub schema ${SCHEMA} (peer Zoo Hub ${m.beaconVersion || m.version || '?'})`);
    }
    this.rejected.set(peer, { sig, name: m.machineLabel || peer, schema: m.schema, version: m.beaconVersion || m.version || null });
    write({ type: 'reject', reason: 'schema', hubSchema: SCHEMA });
    sock.end();
    setTimeout(() => sock.destroy(), 1000).unref();
  }

  onConn(sock) {
    let kind = null; let machineId = null;
    this.sockets.add(sock);
    sock.on('error', () => {});
    const write = ndjson(sock, (m) => {
      const now = Date.now();
      if (!kind) {
        if (m.type !== 'hello') { sock.destroy(); return; }
        if (m.schema !== SCHEMA) { kind = 'rejected'; this.reject(sock, write, m); return; }
        if (m.role === 'viewer') {
          kind = 'viewer'; this.viewers.add(write);
          write({ type: 'welcome', schema: SCHEMA, hubVersion: this.version });
          write({ type: 'state', state: this.snapshot() });
          return;
        }
        if (m.role === 'uplink' && typeof m.machineId === 'string' && m.machineId) {
          kind = 'uplink'; machineId = m.machineId;
          this.rejected.delete(machineId);
          const prev = this.owners.get(machineId);
          this.owners.set(machineId, sock);
          if (prev && prev !== sock) prev.destroy(); // a reconnect supersedes a half-open old stream
          const tr = this.model.hello(machineId, m, now);
          write({ type: 'welcome', schema: SCHEMA, hubTime: now, hubVersion: this.version });
          this.log.info(`hub: ${m.machineLabel || machineId} connected (Zoo Hub ${m.beaconVersion || '?'})`);
          if (tr.length) this.onTransitions(tr);
          this.schedulePublish();
          return;
        }
        sock.destroy();
        return;
      }
      if (kind === 'rejected') return;
      if (kind === 'viewer') { if (m.type === 'forget' && typeof m.machineId === 'string') this.forget(m.machineId); return; }
      if (this.owners.get(machineId) !== sock) return; // superseded stream: ignore
      let tr = [];
      if (m.type === 'ping') { write({ type: 'pong', id: m.id, hubTime: now }); tr = this.model.heartbeat(machineId, now); }
      else if (m.type === 'machineSync') tr = this.model.sync(machineId, m.windows, m.clockOffsetMs, now);
      else if (m.type === 'window') tr = this.model.window(machineId, m, m.clockOffsetMs, now);
      else if (m.type === 'windowGone') tr = this.model.windowGone(machineId, m.windowId, now);
      if (tr.length) this.onTransitions(tr);
      if (m.type !== 'ping' || tr.length) this.schedulePublish();
    }, (e) => this.log.warn(`hub: message handling failed: ${e.message}`));
    sock.on('close', () => {
      this.sockets.delete(sock);
      if (kind === 'viewer') this.viewers.delete(write);
      if (kind === 'uplink' && this.owners.get(machineId) === sock) { this.owners.delete(machineId); this.schedulePublish(); }
    });
  }

  becomeViewer() {
    if (this.stopped) return;
    this.role = 'viewer';
    const sock = net.connect({ port: this.port, host: '127.0.0.1' });
    this.viewerSock = sock;
    let welcomed = false; let incompatible = false;
    sock.on('error', () => {});
    const giveUp = (why) => {
      incompatible = true;
      this.incompatible = why;
      this.log.warn(`hub: ${why}; this window's Zoo Hub ${this.version || '?'} uses schema ${SCHEMA}; retrying in 5 minutes`);
      sock.destroy();
    };
    const write = ndjson(sock, (m) => {
      if (incompatible) return;
      if (m.type === 'reject') { giveUp(`the hub on this computer rejected this window (hub schema ${m.hubSchema})`); return; }
      if (m.type === 'welcome') {
        if (m.schema !== SCHEMA) { giveUp(`the hub on this computer uses schema ${m.schema === undefined ? 'unknown' : m.schema}`); return; }
        welcomed = true; this.incompatible = null; return;
      }
      if (!welcomed) { giveUp('the hub on this computer uses an older schema (state sent before welcome)'); return; }
      if (m.type === 'state') { this.viewerState = m.state; this.emit('state', m.state); }
      else if (m.type === 'notify' && Array.isArray(m.items)) this.emit('notify', m.items);
    });
    sock.once('connect', () => {
      this.viewerWrite = write;
      this.log.info('hub: another VS Code window on this computer hosts the hub; this window shows its view');
      write({ type: 'hello', role: 'viewer', schema: SCHEMA, version: this.version });
      this.emit('status');
    });
    sock.on('close', () => {
      if (this.viewerSock === sock) { this.viewerSock = null; this.viewerWrite = null; }
      if (this.stopped) return;
      this.viewerState = null; this.role = incompatible ? 'incompatible' : 'starting';
      this.emit('state', null); this.emit('status');
      this.later(() => this.tryHost(), incompatible ? INCOMPATIBLE_RETRY_MS : 300 + Math.floor(Math.random() * 1500));
    });
  }

  snapshot() {
    if (this.role === 'viewer') return this.viewerState;
    if (this.role === 'incompatible') return { incompatible: this.incompatible, machines: [] };
    if (this.role !== 'host' || !this.model) return null;
    return { role: 'host', hubTime: Date.now(), hubVersion: this.version, tunnel: this.tunnel, hubDisconnected: this.model.hubDisconnected, machines: this.model.toJSON() };
  }

  schedulePublish(delay = 250) {
    if (this.publishTimer) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      const st = this.snapshot();
      this.emit('state', st);
      if (this.role === 'host') for (const w of this.viewers) w({ type: 'state', state: st });
    }, delay);
  }

  forget(machineId) {
    if (this.role === 'viewer') { if (this.viewerWrite) this.viewerWrite({ type: 'forget', machineId }); return; }
    if (this.role === 'host' && this.model && this.model.forget(machineId)) {
      const s = this.owners.get(machineId);
      if (s) { this.owners.delete(machineId); s.destroy(); }
      this.schedulePublish(0);
    }
  }

  /** Observed windows with a different Zoo Hub version; unseen windows are unknown. */
  outdatedWindows() {
    if (!this.model) return [];
    const out = [];
    for (const m of this.model.toJSON()) {
      for (const w of m.windows) {
        if (w.source === 'disk' || w.zooHubVersion === this.version) continue;
        out.push({ machine: machineName(m), workspace: w.workspace, version: w.zooHubVersion || 'unknown' });
      }
    }
    return out;
  }

  status() {
    const s = { role: this.role, tunnel: this.tunnel, incompatible: this.incompatible };
    if (this.model) {
      s.machines = this.model.toJSON().map((m) => ({ label: m.label, status: m.status, online: m.online, windows: m.windows.length, tasks: m.windows.reduce((n, w) => n + w.tasks.length, 0) }));
      s.rejected = [...this.rejected.values()];
      s.outdatedWindows = this.outdatedWindows();
    }
    return s;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer); clearInterval(this.sweepTimer); clearTimeout(this.publishTimer);
    if (this.hostHandle) { this.hostHandle.dispose(); this.hostHandle = null; }
    for (const s of this.sockets) s.destroy();
    this.sockets.clear(); this.owners.clear(); this.viewers.clear(); this.pending.clear();
    if (this.server) { try { this.server.close(); } catch { /* ignore */ } this.server = null; }
    if (this.viewerSock) this.viewerSock.destroy();
    this.role = 'stopped';
  }
}

module.exports = { HubRole };
