'use strict';
const fs = require('fs');
const net = require('net');
const path = require('path');
const { EventEmitter } = require('events');
const { performance } = require('perf_hooks');
const crypto = require('crypto');
const { SCHEMA, LOCAL_MAX_LINE, ANSWER_DELIVERY_TIMEOUT_MS, ndjson, sleep, answerFits, addRoute } = require('./protocol');
const { HubModel } = require('./model');
const { planNotifications, machineName } = require('./notify');
const { TrafficCounter } = require('./traffic');
const { dataDir } = require('./log');

const INCOMPATIBLE_RETRY_MS = 5 * 60000;
const MAX_SEEN = 2000;
const TRAFFIC_SAVE_MS = 60000;
const CONFLICT_WINDOW_MS = 5 * 60000;
const CONFLICT_LIMIT = 2;
const RELEASE_TIMEOUT_MS = 3000;
const CONFLICT_TEXT = 'Automatic hub recovery stopped: another hub is competing for the relay. Disable or stop the extra hub, then run Take over the hub.';
const ownerFilePath = () => path.join(dataDir(), 'hub-owner');

/** Viewer state in parts, so no single message carries every window. */
function writeState(write, st) {
  if (!st || !Array.isArray(st.machines)) { write({ type: 'state', state: st }); write({ type: 'stateEnd' }); return; }
  write({ type: 'state', state: { ...st, machines: st.machines.map((m) => ({ ...m, windows: [] })) } });
  for (const m of st.machines) for (const window of m.windows) write({ type: 'machineWindow', machineId: m.machineId, window });
  write({ type: 'stateEnd' });
}

/**
 * The first hub window to listen on 127.0.0.1:<port> hosts state and the private dev tunnel; the others view its state.
 * Emits 'state' (snapshot or null), 'transitions' (host only), 'notify' (alerts for all roles) and 'status'.
 */
class HubRole extends EventEmitter {
  constructor(o) {
    super();
    this.log = o.log; this.port = o.port; this.useTunnel = o.useTunnel !== false; this.tokenSource = o.tokenSource;
    this.tunnelLabel = o.tunnelLabel; this.version = o.version;
    this.machineLabel = o.machineLabel || null; this.answerTimeoutMs = o.answerTimeoutMs === undefined ? 5000 : o.answerTimeoutMs;
    this.hostBackoffMs = o.hostBackoffMs === undefined ? 2000 : o.hostBackoffMs;
    this.connectTimeoutMs = o.connectTimeoutMs || 45000;
    this.endHosting = null; this.taking = false; this.loopGeneration = 0; this.conflictTimes = [];
    this.ownerFile = o.ownerFile || ownerFilePath();
    this.trafficFile = o.trafficFile || path.join(dataDir(), 'traffic.json'); this.traffic = null; this.trafficTimer = null;
    this.minHeartbeatMs = o.minHeartbeatMs === undefined ? 5000 : o.minHeartbeatMs;
    this.notifyConfig = o.notifyConfig || (() => ({ attention: true, done: true }));
    this.role = 'starting'; this.model = null; this.server = null; this.viewers = new Set(); this.owners = new Map(); this.sockets = new Set();
    this.tunnel = { state: this.useTunnel ? 'off' : 'disabled', tunnelId: null, error: null };
    this.viewerState = null; this.viewerSock = null; this.viewerWrite = null; this.stopped = false;
    this.sweepTimer = null; this.retryTimer = null; this.publishTimer = null; this.hostHandle = null;
    this.pending = new Map(); this.sent = new Set(); this.rejected = new Map(); this.incompatible = null;
    this.answerDeliveryTimeoutMs = o.answerDeliveryTimeoutMs || ANSWER_DELIVERY_TIMEOUT_MS;
    this.answerRoutes = new Map(); this.myAnswers = new Map();
  }

  /**
   * Send an answer from this hub window (B2, B7). request = { machineId, windowId, taskId, ask, askTs, decision, text }.
   * Resolves to { outcome: 'delivered' | 'refused' | 'failed', reason, code }; never rejects.
   */
  submitAnswer(request) {
    const id = crypto.randomBytes(8).toString('hex');
    const message = { type: 'answer', id, machineId: request.machineId, windowId: request.windowId, taskId: request.taskId,
      ask: request.ask, askTs: request.askTs, decision: request.decision, text: typeof request.text === 'string' ? request.text : '' };
    if (!answerFits(message)) return Promise.resolve({ outcome: 'failed', reason: 'Your response is too long to send.', code: 'TooLong' });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.myAnswers.delete(id);
        resolve({ outcome: 'failed', reason: 'no confirmation within 30 seconds; the answer may or may not have reached Roo.', code: 'Timeout' });
      }, this.answerDeliveryTimeoutMs);
      this.myAnswers.set(id, (r) => { clearTimeout(timer); this.myAnswers.delete(id); resolve(r); });
      if (this.role === 'viewer' && this.viewerWrite) this.viewerWrite(message);
      else if (this.role === 'host') this.routeAnswer(message, null);
      else this.finishAnswer({ id, outcome: 'failed', reason: 'This hub window is not connected to the hub.' });
    });
  }

  /** Resolve this window's own request; a late or unknown result is logged and ignored. */
  finishAnswer(r) {
    const done = this.myAnswers.get(r.id);
    if (!done) { this.log.info(`hub: ignored a late or unknown answer result (${r.outcome})`); return; }
    const outcome = ['delivered', 'refused', 'failed'].includes(r.outcome) ? r.outcome : 'failed';
    done({ outcome, reason: typeof r.reason === 'string' ? r.reason : null, code: typeof r.code === 'string' ? r.code : null });
  }

  /** Host: pass a request to the machine's uplink stream; from = viewer writer, or null for this window. */
  routeAnswer(m, from) {
    const reply = (result) => { if (from) from({ ...result, type: 'answerResult' }); else this.finishAnswer(result); };
    const message = { type: 'answer', id: m.id, machineId: m.machineId, windowId: m.windowId, taskId: m.taskId,
      ask: m.ask, askTs: m.askTs, decision: m.decision, text: typeof m.text === 'string' ? m.text : '' };
    if (!answerFits(message)) { reply({ id: m.id, outcome: 'failed', reason: 'Your response is too long to send.', code: 'TooLong' }); return; }
    const sock = typeof m.machineId === 'string' && this.owners.get(m.machineId);
    if (!sock || !sock.zooWrite) { reply({ id: m.id, outcome: 'failed', reason: 'That machine is not connected to the hub.', code: null }); return; }
    addRoute(this.answerRoutes, m.id, { from, machineId: m.machineId, reply });
    sock.zooWrite(message);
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
    this.traffic = new TrafficCounter(this.trafficFile);
    this.trafficTimer = setInterval(() => this.traffic.save(), TRAFFIC_SAVE_MS);
    server.on('error', (e) => this.log.warn(`hub: server error: ${e.message}`));
    this.log.info(`hub: this window hosts the hub (127.0.0.1:${this.port})`);
    this.sweepTimer = setInterval(() => this.sweep(Date.now(), performance.now()), 1000);
    if (this.useTunnel) this.hostLoop().catch((e) => this.log.error(`hub: tunnel loop stopped: ${(e && e.stack) || e}`));
    this.emit('status');
    this.schedulePublish(0);
  }

  get ownedElsewhere() { return this.tunnel.state === 'owned-elsewhere'; }
  /** Not hosting and not trying to: another hub holds the relay, or the conflict limit stopped recovery. */
  get standingDown() { return this.ownedElsewhere || this.tunnel.state === 'conflict'; }

  isOwner() {
    try { fs.statSync(this.ownerFile); return true; } catch (e) {
      if (e.code !== 'ENOENT') this.log.warn(`hub: cannot read ${this.ownerFile}: ${e.message}`);
      return false;
    }
  }
  markOwner() {
    try { fs.mkdirSync(path.dirname(this.ownerFile), { recursive: true }); fs.writeFileSync(this.ownerFile, ''); } catch (e) { this.log.warn(`hub: cannot write ${this.ownerFile}: ${e.message}`); }
  }
  clearOwner() {
    try { fs.unlinkSync(this.ownerFile); } catch (e) { if (e.code !== 'ENOENT') this.log.warn(`hub: cannot delete ${this.ownerFile}: ${e.message}`); }
  }

  clearEndpoints() {
    return require('./tunnel').clearEndpoints({ tokenSource: this.tokenSource, label: this.tunnelLabel, version: this.version, log: this.log })
      .then((count) => this.log.info(`hub: removed ${count} relay endpoint(s) before hosting`));
  }

  /** Release the hosted endpoint, bounded so shutdown never waits on a hung relay. */
  releaseHost() {
    const handle = this.hostHandle;
    this.hostHandle = null;
    if (!handle) return Promise.resolve();
    let timer;
    const bound = new Promise((resolve) => { timer = setTimeout(resolve, RELEASE_TIMEOUT_MS); });
    return Promise.race([handle.dispose(), bound]).finally(() => clearTimeout(timer));
  }

  /** Records a displacement by another host; true once the limit is reached within the window. */
  recordConflict(now = Date.now()) {
    this.conflictTimes = this.conflictTimes.filter((at) => now - at < CONFLICT_WINDOW_MS);
    this.conflictTimes.push(now);
    return this.conflictTimes.length >= CONFLICT_LIMIT;
  }

  sweep(wallNow, monoNow) {
    if (this.standingDown) { this.model.lastSweep = null; this.model.hubDisconnected = false; return; }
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

  /** Ask over the relay whether a hub answers; see tunnel.askHub for the result shapes. */
  askHub(hello) {
    return require('./tunnel').askHub({
      tokenSource: this.tokenSource, label: this.tunnelLabel, port: this.port, version: this.version, hello,
      answerTimeoutMs: this.answerTimeoutMs, connectTimeoutMs: this.connectTimeoutMs,
    });
  }

  startLoop(skipProbe) {
    this.hostLoop(skipProbe).catch((e) => this.log.error(`hub: tunnel loop stopped: ${(e && e.stack) || e}`));
  }

  /**
   * Probe before every hosting attempt (unless a takeover just cleared the way); host until the relay drops us.
   * Starting a loop ends any earlier one, so only one loop runs at a time.
   */
  async hostLoop(skipProbe = false) {
    const tunnel = require('./tunnel');
    const generation = ++this.loopGeneration;
    let backoff = this.hostBackoffMs;
    const active = () => generation === this.loopGeneration && !this.stopped && this.role === 'host' && !this.standingDown;
    while (active()) {
      let displaced = false;
      try {
        this.setTunnel({ state: 'connecting', error: null });
        if (!skipProbe) {
          let answer = null;
          try {
            answer = await this.askHub({ type: 'hello', role: 'probe', schema: SCHEMA });
          } catch (e) {
            // A connect timeout may be our own stale endpoint; only the remembered owner may remove it.
            if (!e.connectTimeout || !active() || !this.isOwner()) throw e;
            this.log.warn(`hub: ${e.message}; this computer was the hub, so removing the stale relay endpoint`);
            await this.clearEndpoints();
          }
          if (!active()) break;
          if (answer && answer.answered) { this.stepDown(answer.owner, `${answer.owner} already hosts the hub`); break; }
          if (answer) this.log.info(`hub: no other hub answers (${answer.noHub}); hosting`);
        }
        skipProbe = false;
        const ended = new Promise((resolve) => { this.endHosting = resolve; });
        const handle = await tunnel.hostTunnel({
          tokenSource: this.tokenSource, label: this.tunnelLabel, port: this.port, log: this.log, version: this.version,
          onStatus: (s, previous, reason) => {
            if (s !== 'disconnected' || generation !== this.loopGeneration || !this.endHosting) return;
            if (this.tunnel.state === 'hosting') this.setTunnel({ state: 'connecting', error: null });
            displaced = reason === tunnel.TOO_MANY_CONNECTIONS;
            this.endHosting(displaced ? 'another host connected to the hub tunnel' : `the relay host connection ended (reason ${reason})`);
          },
        });
        if (!active()) { await handle.dispose(); break; }
        this.hostHandle = handle;
        backoff = this.hostBackoffMs;
        this.setTunnel({ state: 'hosting', tunnelId: this.hostHandle.tunnelId, error: null });
        this.markOwner();
        this.log.info(`hub: hosting private tunnel ${this.hostHandle.tunnelId}`);
        const why = await ended;
        if (!active()) break;
        if (displaced && this.recordConflict()) {
          this.log.warn(`hub: ${why} again within 5 minutes; stopping automatic recovery`);
          this.clearOwner();
          this.dropLocalState();
          this.setTunnel({ state: 'conflict', tunnelId: null, error: CONFLICT_TEXT });
          break;
        }
        this.log.warn(`hub: ${why}; checking for another hub before hosting again`);
      } catch (e) {
        if (!active()) break;
        this.setTunnel({ state: 'error', error: e.message });
        this.log.warn(`hub: could not host the tunnel: ${e.message}; retrying in ${Math.round(backoff / 1000)} s`);
      } finally {
        // A replaced loop must not touch the newer loop's resolver or endpoint.
        if (generation === this.loopGeneration) { this.endHosting = null; await this.releaseHost(); }
      }
      if (!active()) break;
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60000);
    }
  }

  /** Another computer hosts: show only its name and send this computer's uplinks to the relay. */
  stepDown(owner, why) {
    if (this.role !== 'host') return Promise.resolve();
    this.log.warn(`hub: ${why}; this computer does not host the hub until you take over`);
    this.clearOwner();
    const released = this.releaseHost();
    if (this.endHosting) this.endHosting('stepped down');
    this.dropLocalState();
    this.setTunnel({ state: 'owned-elsewhere', owner: owner || 'another computer', tunnelId: null, error: null });
    return released;
  }

  /** Not hosting: forget the model and alerts and send local uplinks to whichever hub holds the relay. */
  dropLocalState() {
    this.model = new HubModel({ minHeartbeatMs: this.minHeartbeatMs });
    this.pending.clear();
    for (const s of this.owners.values()) s.destroy();
    this.owners.clear();
  }

  /**
   * After the user confirms; allowed from any state except hosting, and clears the conflict stop. Results:
   * 1. 'sent': a viewer passed it to the host window.
   * 2. 'already' / 'busy': hosting, or a takeover is under way; nothing changes.
   * 3. 'hosting': the old hub answered tookOver, or no hub answered (including a connect timeout on a stale
   *    endpoint); leftover endpoints are removed and this hub hosts at once.
   * 4. Error: the relay could not be reached. From owned-elsewhere the hub stays there; otherwise the
   *    normal probe-first loop restarts.
   */
  async takeOver() {
    if (this.role === 'viewer') { if (this.viewerWrite) this.viewerWrite({ type: 'takeOver' }); return 'sent'; }
    if (this.role !== 'host' || !this.useTunnel) return 'busy';
    if (this.tunnel.state === 'hosting') return 'already';
    if (this.taking) return 'busy';
    this.taking = true;
    const fromOwnedElsewhere = this.ownedElsewhere;
    this.conflictTimes = [];
    const generation = ++this.loopGeneration;
    if (this.endHosting) this.endHosting('taking over');
    const current = () => generation === this.loopGeneration && !this.stopped && this.role === 'host';
    try {
      let outcome;
      try {
        const answer = await this.askHub({ type: 'hello', role: 'takeOver', schema: SCHEMA, by: this.machineLabel });
        outcome = answer.answered ? `${answer.owner || 'old hub'} answered ${answer.type}` : answer.noHub;
      } catch (e) {
        if (!e.connectTimeout) throw e;
        outcome = e.message;
      }
      if (!current()) return 'busy';
      await this.clearEndpoints();
      if (!current()) return 'busy';
      this.log.info(`hub: taking over the hub (${outcome})`);
      this.model = new HubModel({ minHeartbeatMs: this.minHeartbeatMs });
      this.setTunnel({ state: 'connecting', owner: null, error: null });
      this.startLoop(true);
      return 'hosting';
    } catch (e) {
      if (current() && !fromOwnedElsewhere) {
        this.setTunnel({ state: 'connecting', owner: null, error: null });
        this.startLoop(false);
      }
      throw e;
    } finally { this.taking = false; }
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
    let kind = null; let machineId = null; let relayed = false;
    this.sockets.add(sock);
    sock.on('error', () => {});
    const rawWrite = ndjson(sock, (m, bytes) => {
      const now = Date.now();
      if (relayed && this.traffic) this.traffic.received(bytes);
      if (!kind) {
        if (m.type !== 'hello') { sock.destroy(); return; }
        if (m.schema !== SCHEMA) { kind = 'rejected'; this.reject(sock, write, m); return; }
        if (m.role === 'probe' || m.role === 'takeOver') {
          kind = 'rejected';
          if (this.tunnel.state !== 'hosting') { sock.destroy(); return; }
          if (m.role === 'probe') write({ type: 'hubInfo', owner: this.machineLabel });
          else { write({ type: 'tookOver' }); this.stepDown(typeof m.by === 'string' ? m.by : null, `${m.by || 'another computer'} took over the hub`); }
          sock.end();
          setTimeout(() => sock.destroy(), 1000).unref();
          return;
        }
        if (m.role === 'viewer') {
          kind = 'viewer'; this.viewers.add(write);
          write({ type: 'welcome', schema: SCHEMA, hubVersion: this.version });
          writeState(write, this.snapshot());
          return;
        }
        if (m.role === 'uplink' && typeof m.machineId === 'string' && m.machineId) {
          if (this.standingDown) {
            kind = 'rejected';
            write({ type: 'reject', reason: 'notOwner', owner: this.tunnel.owner });
            sock.end();
            setTimeout(() => sock.destroy(), 1000).unref();
            return;
          }
          kind = 'uplink'; machineId = m.machineId;
          // Only relay traffic counts; the hello itself arrived before we knew.
          relayed = m.via === 'tunnel';
          if (relayed && this.traffic) this.traffic.received(bytes);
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
      if (kind === 'viewer') {
        if (m.type === 'answer' && typeof m.id === 'string') this.routeAnswer(m, write);
        else if (m.type === 'forget' && typeof m.machineId === 'string') this.forget(m.machineId);
        else if (m.type === 'takeOver') this.takeOver().catch((e) => this.log.warn(`hub: take over failed: ${e.message}`));
        return;
      }
      if (this.owners.get(machineId) !== sock) return; // superseded stream: ignore
      if (m.type === 'answerResult') {
        const route = typeof m.id === 'string' && this.answerRoutes.get(m.id);
        if (!route || route.machineId !== machineId) { this.log.warn(`hub: dropped an answer result from ${machineId} that was not asked`); return; }
        this.answerRoutes.delete(m.id);
        route.reply({ id: m.id, outcome: m.outcome, reason: m.reason, code: m.code });
        return;
      }
      let tr = [];
      if (m.type === 'ping') { write({ type: 'pong', id: m.id, hubTime: now }); tr = this.model.heartbeat(machineId, now); }
      else if (m.type === 'machineSync') tr = this.model.sync(machineId, m.windows, m.clockOffsetMs, now, m.windowIds, m.omitted);
      else if (m.type === 'window') tr = this.model.window(machineId, m, m.clockOffsetMs, now);
      else if (m.type === 'windowGone') tr = this.model.windowGone(machineId, m.windowId, now);
      else if (m.type === 'diskOmitted') tr = this.model.omitted(machineId, m.omitted, now);
      else if (m.type === 'signIn') tr = this.model.signIn(machineId, m.needed === true, now);
      if (tr.length) this.onTransitions(tr);
      if (m.type !== 'ping' || tr.length) this.schedulePublish();
    }, (e) => this.log.warn(`hub: message handling failed: ${e.message}`));
    const write = (obj) => {
      const bytes = rawWrite(obj);
      if (relayed && this.traffic) this.traffic.sent(bytes);
      return bytes;
    };
    sock.zooWrite = write;
    sock.on('close', () => {
      this.sockets.delete(sock);
      for (const [id, route] of this.answerRoutes) {
        if ((kind === 'viewer' && route.from === write) || (kind === 'uplink' && route.machineId === machineId && this.owners.get(machineId) === sock)) this.answerRoutes.delete(id);
      }
      if (kind === 'viewer') this.viewers.delete(write);
      if (kind === 'uplink' && this.owners.get(machineId) === sock) { this.owners.delete(machineId); this.schedulePublish(); }
    });
  }

  becomeViewer() {
    if (this.stopped) return;
    this.role = 'viewer';
    const sock = net.connect({ port: this.port, host: '127.0.0.1' });
    this.viewerSock = sock;
    let welcomed = false; let incompatible = false; let assembling;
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
      if (m.type === 'state') assembling = m.state;
      else if (m.type === 'machineWindow' && assembling && Array.isArray(assembling.machines)) {
        const machine = assembling.machines.find((x) => x.machineId === m.machineId);
        if (machine && m.window) machine.windows.push(m.window);
      } else if (m.type === 'stateEnd' && assembling !== undefined) {
        this.viewerState = assembling; assembling = undefined;
        this.emit('state', this.viewerState);
      } else if (m.type === 'notify' && Array.isArray(m.items)) this.emit('notify', m.items);
      else if (m.type === 'answerResult' && typeof m.id === 'string') this.finishAnswer(m);
    }, undefined, LOCAL_MAX_LINE);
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
      if (this.role === 'host') for (const w of this.viewers) writeState(w, st);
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

  /** Windows whose Roo API went silent while their task files kept changing. */
  silentWindows() {
    if (!this.model) return [];
    const out = [];
    for (const m of this.model.toJSON()) {
      for (const w of m.windows) if (w.apiSilent) out.push({ machine: machineName(m), workspace: w.workspace });
    }
    return out;
  }

  status() {
    const s = { role: this.role, tunnel: this.tunnel, incompatible: this.incompatible };
    if (this.model) {
      s.machines = this.model.toJSON().map((m) => ({ label: m.label, status: m.status, online: m.online, windows: m.windows.length, tasks: m.windows.reduce((n, w) => n + w.tasks.length, 0) }));
      s.rejected = [...this.rejected.values()];
      s.outdatedWindows = this.outdatedWindows();
      s.silentWindows = this.silentWindows();
      if (this.traffic) s.traffic = this.traffic.text();
    }
    return s;
  }

  /** Resolves after the hosted relay endpoint is released (bounded), so a reload leaves no stale endpoint. */
  async stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer); clearInterval(this.sweepTimer); clearTimeout(this.publishTimer); clearInterval(this.trafficTimer);
    if (this.traffic) this.traffic.save();
    const released = this.releaseHost();
    if (this.endHosting) this.endHosting('stopped');
    await released;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear(); this.owners.clear(); this.viewers.clear(); this.pending.clear();
    if (this.server) { try { this.server.close(); } catch { /* ignore */ } this.server = null; }
    if (this.viewerSock) this.viewerSock.destroy();
    this.role = 'stopped';
  }
}

module.exports = { HubRole, ownerFilePath };
