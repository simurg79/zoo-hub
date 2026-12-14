'use strict';
const net = require('net');
const { EventEmitter } = require('events');
const { SCHEMA, ndjson, sleep } = require('./protocol');
const { HubModel } = require('./model');

/**
 * Hub role. The first VS Code window on the hub computer that can listen on 127.0.0.1:<port> hosts the hub
 * (state + private dev tunnel). Other windows on that computer become viewers of the host's state.
 * Emits 'state' (snapshot or null), 'transitions' (host only) and 'status'.
 */
class HubRole extends EventEmitter {
  constructor(o) {
    super();
    this.log = o.log; this.port = o.port; this.useTunnel = o.useTunnel !== false; this.tokenSource = o.tokenSource;
    this.tunnelLabel = o.tunnelLabel; this.version = o.version; this.offlineAfterMs = o.offlineAfterMs || 45000;
    this.graceMs = o.graceMs === undefined ? 30000 : o.graceMs;
    this.role = 'starting'; this.model = null; this.server = null; this.viewers = new Set(); this.owners = new Map(); this.sockets = new Set();
    this.tunnel = { state: this.useTunnel ? 'off' : 'disabled', tunnelId: null, error: null };
    this.viewerState = null; this.viewerSock = null; this.viewerWrite = null; this.stopped = false;
    this.sweepTimer = null; this.retryTimer = null; this.publishTimer = null; this.hostHandle = null;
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
    this.server = server; this.role = 'host'; this.model = new HubModel();
    server.on('error', (e) => this.log.warn(`hub: server error: ${e.message}`));
    this.log.info(`hub: this window hosts the hub (127.0.0.1:${this.port})`);
    this.sweepTimer = setInterval(() => {
      const tr = this.model.sweep(Date.now(), this.offlineAfterMs, this.graceMs);
      for (const t of tr) {
        const s = this.owners.get(t.machineId);
        if (s) { this.owners.delete(t.machineId); s.destroy(); } // drop a possibly half-open stream
        this.log.info(`hub: ${t.label} is offline (${t.reason})`);
      }
      if (tr.length) { this.emit('transitions', tr); this.schedulePublish(); }
    }, 1000);
    if (this.useTunnel) this.hostLoop().catch((e) => this.log.error(`hub: tunnel loop stopped: ${(e && e.stack) || e}`));
    this.emit('status');
    this.schedulePublish(0);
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

  onConn(sock) {
    let kind = null; let machineId = null;
    this.sockets.add(sock);
    sock.on('error', () => {});
    const write = ndjson(sock, (m) => {
      const now = Date.now();
      if (!kind) {
        if (m.type !== 'hello') { sock.destroy(); return; }
        if (m.role === 'viewer') { kind = 'viewer'; this.viewers.add(write); write({ type: 'state', state: this.snapshot() }); return; }
        if (m.role === 'uplink' && typeof m.machineId === 'string' && m.machineId) {
          kind = 'uplink'; machineId = m.machineId;
          const prev = this.owners.get(machineId);
          this.owners.set(machineId, sock);
          if (prev && prev !== sock) prev.destroy(); // a reconnect supersedes a half-open old stream
          const tr = this.model.hello(machineId, m, now);
          write({ type: 'welcome', schema: SCHEMA, hubTime: now, hubVersion: this.version });
          this.log.info(`hub: ${m.machineLabel || machineId} connected (Zoo Hub ${m.beaconVersion || '?'})`);
          if (tr.length) this.emit('transitions', tr);
          this.schedulePublish();
          return;
        }
        sock.destroy();
        return;
      }
      if (kind === 'viewer') { if (m.type === 'forget' && typeof m.machineId === 'string') this.forget(m.machineId); return; }
      if (this.owners.get(machineId) !== sock) return; // superseded stream: ignore
      let tr = [];
      if (m.type === 'ping') { write({ type: 'pong', id: m.id, hubTime: now }); tr = this.model.heartbeat(machineId, now); }
      else if (m.type === 'machineSync') tr = this.model.sync(machineId, m.windows, m.clockOffsetMs, now);
      else if (m.type === 'window') tr = this.model.window(machineId, m, m.clockOffsetMs, now);
      else if (m.type === 'windowGone') tr = this.model.windowGone(machineId, m.windowId, now);
      if (tr.length) this.emit('transitions', tr);
      if (m.type !== 'ping' || tr.length) this.schedulePublish();
    }, (e) => this.log.warn(`hub: message handling failed: ${e.message}`));
    sock.on('close', () => {
      this.sockets.delete(sock);
      if (kind === 'viewer') this.viewers.delete(write);
      if (kind === 'uplink' && this.owners.get(machineId) === sock) {
        this.owners.delete(machineId);
        if (this.model) this.model.disconnected(machineId, Date.now());
        this.schedulePublish();
      }
    });
  }

  becomeViewer() {
    if (this.stopped) return;
    this.role = 'viewer';
    const sock = net.connect({ port: this.port, host: '127.0.0.1' });
    this.viewerSock = sock;
    sock.on('error', () => {});
    const write = ndjson(sock, (m) => { if (m.type === 'state') { this.viewerState = m.state; this.emit('state', m.state); } });
    sock.once('connect', () => {
      this.viewerWrite = write;
      this.log.info('hub: another VS Code window on this computer hosts the hub; this window shows its view');
      write({ type: 'hello', role: 'viewer', schema: SCHEMA });
      this.emit('status');
    });
    sock.on('close', () => {
      if (this.viewerSock === sock) { this.viewerSock = null; this.viewerWrite = null; }
      if (this.stopped) return;
      this.viewerState = null; this.role = 'starting';
      this.emit('state', null); this.emit('status');
      this.later(() => this.tryHost(), 300 + Math.floor(Math.random() * 1500));
    });
  }

  snapshot() {
    if (this.role === 'viewer') return this.viewerState;
    if (this.role !== 'host' || !this.model) return null;
    return { role: 'host', hubTime: Date.now(), hubVersion: this.version, tunnel: this.tunnel, machines: this.model.toJSON() };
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

  status() {
    const s = { role: this.role, tunnel: this.tunnel };
    if (this.model) s.machines = this.model.toJSON().map((m) => ({ label: m.label, online: m.online, windows: m.windows.length, tasks: m.windows.reduce((n, w) => n + w.tasks.length, 0) }));
    return s;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer); clearInterval(this.sweepTimer); clearTimeout(this.publishTimer);
    if (this.hostHandle) { this.hostHandle.dispose(); this.hostHandle = null; }
    for (const s of this.sockets) s.destroy();
    this.sockets.clear(); this.owners.clear(); this.viewers.clear();
    if (this.server) { try { this.server.close(); } catch { /* ignore */ } this.server = null; }
    if (this.viewerSock) this.viewerSock.destroy();
    this.role = 'stopped';
  }
}

module.exports = { HubRole };
