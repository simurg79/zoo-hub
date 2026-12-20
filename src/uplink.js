'use strict';
const net = require('net');
const { performance } = require('perf_hooks');
const fs = require('fs');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { SCHEMA, MAX_LINE, LOCAL_MAX_LINE, ndjson, fitWindow, addRoute, median, pushCapped } = require('./protocol');
const { ATTENTION, reportSignature } = require('./state');

const INCOMPATIBLE_RETRY_MS = 5 * 60000;
const FIRST_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 2 * 60000;
const DIRECT_BLOCK_MS = 5 * 60000;
const DEFAULT_HEARTBEAT_MS = 15000;
const MAX_HEARTBEAT_MS = 300000;
const STALE_INTERVALS = 3;
const MAX_SAVED_FOLDERS = 30;
const SYNC_ENVELOPE_BYTES = 1024;

/** Windows that fit one machineSync, in list order; the rest go as their own `window` messages. */
function splitSync(windows) {
  const inline = []; const rest = [];
  let size = SYNC_ENVELOPE_BYTES + Buffer.byteLength(JSON.stringify(windows.map((w) => w.windowId)));
  for (const w of windows) {
    const bytes = Buffer.byteLength(JSON.stringify(w)) + 1;
    if (!rest.length && size + bytes <= MAX_LINE) { inline.push(w); size += bytes; } else rest.push(w);
  }
  return { inline, rest };
}
const attentionIds = (w) => (w ? w.tasks.filter((t) => ATTENTION.has(t.state)).map((t) => `${t.taskId}:${t.state}`).sort().join() : '');
const groupSignature = (w) => JSON.stringify([w.workspace, w.tasks.map(reportSignature)]);
const folderKey = (ws) => (ws || '').toLowerCase();

function tryDirect(port, timeoutMs) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    const timer = setTimeout(() => { s.destroy(); resolve(null); }, timeoutMs);
    s.once('connect', () => { clearTimeout(timer); resolve(s); });
    s.once('error', () => { clearTimeout(timer); resolve(null); });
  });
}

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      promise.then((r) => { try { if (r && r.dispose) r.dispose(); } catch { /* ignore */ } }, () => {});
      reject(new Error(`${what} timed out after ${Math.round(ms / 1000)} s`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** This machine's connection to the hub: direct when the hub runs on this machine, otherwise through the dev tunnel. */
class HubLink extends EventEmitter {
  constructor(o) {
    super();
    this.log = o.log; this.identity = o.identity; this.getWindows = o.getWindows; this.port = o.port;
    this.getOmitted = o.getOmitted || (() => 0);
    this.useTunnel = o.useTunnel !== false; this.tokenSource = o.tokenSource; this.tunnelLabel = o.tunnelLabel;
    this.heartbeatMs = o.heartbeatMs || 15000; this.version = o.version; this.connectTimeoutMs = o.connectTimeoutMs || 45000;
    this.firstBackoffMs = o.firstBackoffMs || FIRST_BACKOFF_MS; this.maxBackoffMs = o.maxBackoffMs || MAX_BACKOFF_MS;
    this.tokenCheckMs = o.tokenCheckMs || 10 * 60000; this.backoff = this.firstBackoffMs; this.waits = [];
    this.wslDistro = typeof o.wslDistro === 'string' ? o.wslDistro : null; this.relayOnly = this.wslDistro !== null;
    this.state = 'idle'; this.via = null; this.lastError = null; this.connectedAt = null;
    this.write = null; this.stream = null; this.stopped = false; this.offsets = []; this.rtts = []; this.directBlockedUntil = 0;
    this.wake = null;
  }
  pause(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.wake = null; resolve(); }, ms);
      this.wake = () => { clearTimeout(timer); this.wake = null; resolve(); };
    });
  }
  status() { return { state: this.state, via: this.via, lastError: this.lastError, rttMs: median(this.rtts), connectedAt: this.connectedAt }; }
  setState(s, err) { this.state = s; if (err !== undefined) this.lastError = err; this.emit('status'); }
  start() { this.loop().catch((e) => this.log.error(`hub link stopped unexpectedly: ${(e && e.stack) || e}`)); }
  stop() { this.stopped = true; if (this.stream) this.stream.destroy(); if (this.wake) this.wake(); this.setState('stopped'); }
  /** After an explicit sign-in or a member's retry: start over at the first wait and cut the current one. */
  resetBackoff() {
    this.backoff = this.firstBackoffMs;
    if (this.checkToken) this.checkToken();
    else if (this.wake && this.state !== 'incompatible') this.wake();
  }
  signInFailing() { return this.useTunnel && !!(this.tokenSource && this.tokenSource.lastError); }

  async loop() {
    while (!this.stopped) {
      let conn = null; let incompatible = false; let retryNow = false;
      try {
        this.setState('connecting');
        conn = await this.connect();
        if (this.stopped) break;
        await this.session(conn);
        if (!this.stopped) this.setState(this.signInFailing() ? 'signin' : 'waiting', 'the hub closed the connection');
      } catch (e) {
        if (this.stopped) break;
        incompatible = e.incompatible === true; retryNow = e.retryNow === true;
        this.setState(incompatible ? 'incompatible' : this.signInFailing() ? 'signin' : 'waiting', e.message);
        if (!incompatible && !retryNow) this.log.info(`hub connection: ${e.message}; retrying in ${Math.round(this.backoff / 1000)} s`);
      } finally {
        if (conn) conn.dispose();
        this.write = null; this.stream = null;
      }
      if (this.stopped) break;
      if (incompatible) { await this.pause(INCOMPATIBLE_RETRY_MS); continue; }
      if (retryNow) continue;
      const wait = this.backoff + Math.floor(Math.random() * 500);
      pushCapped(this.waits, this.backoff, 20);
      this.backoff = Math.min(this.backoff * 2, this.maxBackoffMs);
      await this.pause(wait);
    }
  }

  async connect() {
    if (!this.relayOnly && Date.now() >= this.directBlockedUntil) {
      const s = await tryDirect(this.port, 1500);
      if (s) return { stream: s, via: 'direct', dispose: () => s.destroy() };
    }
    if (!this.useTunnel) throw new Error('no hub on this machine (tunnel disabled)');
    const tunnel = require('./tunnel');
    return withTimeout(tunnel.connectClient({ tokenSource: this.tokenSource, label: this.tunnelLabel, port: this.port, version: this.version }), this.connectTimeoutMs, 'tunnel connection');
  }

  session({ stream, via }) {
    return new Promise((resolve, reject) => {
      this.stream = stream;
      let done = false; let welcomed = false; let lastPong = Date.now();
      let welcomeTimer = null; let pingTimer = null; let tokenTimer = null; let signInSent = false;
      const pending = new Map();
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(welcomeTimer); clearInterval(pingTimer); clearInterval(tokenTimer); this.checkToken = null;
        this.write = null;
        if (welcomed) this.log.info(`hub connection closed (${err ? err.message : 'closed by the hub'})`);
        if (err) reject(err); else resolve();
      };
      stream.on('close', () => finish(null));
      stream.on('error', (e) => finish(e));
      const incompatible = (why) => {
        const e = new Error(`${why}; this window's Zoo Hub ${this.version || '?'} uses schema ${SCHEMA}`);
        e.incompatible = true;
        this.log.warn(`hub connection: ${e.message}; retrying in 5 minutes`);
        stream.destroy();
        finish(e);
      };
      const write = ndjson(stream, (m) => {
        if (done) return;
        if (m.type === 'reject' && m.reason === 'notOwner') {
          // This computer's hub window is not the active hub: go to the relay at once.
          this.directBlockedUntil = Date.now() + DIRECT_BLOCK_MS;
          const e = new Error(`the hub window on this computer is not hosting (hub runs on ${m.owner || 'another computer'})`);
          e.retryNow = true;
          stream.destroy();
          finish(e);
          return;
        }
        if (m.type === 'reject') { incompatible(`the hub rejected this machine (hub schema ${m.hubSchema})`); return; }
        if (m.type === 'welcome' && !welcomed && m.schema !== SCHEMA) {
          incompatible(`the hub uses schema ${m.schema === undefined ? 'unknown' : m.schema}`);
          return;
        }
        if (m.type === 'welcome' && !welcomed) {
          welcomed = true; clearTimeout(welcomeTimer); lastPong = Date.now();
          this.via = via; this.connectedAt = Date.now(); this.write = write;
          this.backoff = this.firstBackoffMs;
          this.setState('connected', null);
          if (via === 'tunnel') {
            // A relay connection outlives its token; check renewal while the hub can still be told.
            this.checkToken = () => this.tokenSource.getHeader().then(() => {
              if (done || !signInSent) return;
              signInSent = false; write({ type: 'signIn', needed: false }); this.setState('connected', null);
            }, (err) => {
              if (done) return;
              signInSent = true; write({ type: 'signIn', needed: true }); this.setState('signin', err.message);
            });
            tokenTimer = setInterval(this.checkToken, this.tokenCheckMs);
          }
          this.log.info(`connected to the hub ${via === 'direct' ? 'on this machine' : 'through the dev tunnel'}`);
          const all = this.getWindows();
          const { inline, rest } = splitSync(all);
          const clockOffsetMs = median(this.offsets);
          write({ type: 'machineSync', windows: inline, windowIds: all.map((w) => w.windowId), omitted: this.getOmitted(), clockOffsetMs });
          for (const w of rest) write({ ...w, type: 'window', clockOffsetMs });
        } else if (m.type === 'answer' && welcomed && typeof m.id === 'string') {
          this.emit('answer', m);
        } else if (m.type === 'pong') {
          lastPong = Date.now();
          const t0 = pending.get(m.id);
          if (t0) {
            pending.delete(m.id);
            const rtt = Date.now() - t0;
            pushCapped(this.rtts, rtt, 50);
            if (typeof m.hubTime === 'number') pushCapped(this.offsets, m.hubTime - (t0 + rtt / 2), 20);
          }
        }
      }, (e) => this.log.warn(`bad message from the hub: ${e.message}`));
      const hello = { type: 'hello', role: 'uplink', schema: SCHEMA, via, machineId: this.identity.machineId, machineLabel: this.identity.machineLabel, host: this.identity.host, beaconVersion: this.version, heartbeatMs: this.heartbeatMs };
      if (this.wslDistro !== null) hello.wslDistro = this.wslDistro;
      write(hello);
      welcomeTimer = setTimeout(() => {
        if (via === 'direct') this.directBlockedUntil = Date.now() + DIRECT_BLOCK_MS; // something else owns the port
        stream.destroy();
        finish(new Error(`no answer from the hub via ${via}`));
      }, 10000);
      pingTimer = setInterval(() => {
        if (!welcomed) return;
        const silent = Date.now() - lastPong;
        if (silent > 3 * this.heartbeatMs) { stream.destroy(); finish(new Error(`no heartbeat reply for ${Math.round(silent / 1000)} s`)); return; }
        const id = crypto.randomBytes(6).toString('hex');
        pending.set(id, Date.now());
        if (pending.size > 20) pending.delete(pending.keys().next().value);
        write({ type: 'ping', id });
      }, this.heartbeatMs);
    });
  }

  sendAnswerResult(result) { if (this.write) this.write({ ...result, type: 'answerResult' }); }
  sendWindow(w) { if (this.write) this.write({ ...w, type: 'window', clockOffsetMs: median(this.offsets) }); }
  sendGone(windowId) { if (this.write) this.write({ type: 'windowGone', windowId }); }
  sendOmitted(omitted) { if (this.write) this.write({ type: 'diskOmitted', omitted }); }
}

const LINK_STATES = new Set(['connected', 'signin', 'incompatible']);
/** Machine status as members see it: connected, waiting, signin or incompatible. */
function linkState(hubStatus) {
  if (!hubStatus) return { state: 'waiting', detail: null };
  return { state: LINK_STATES.has(hubStatus.state) ? hubStatus.state : 'waiting', detail: hubStatus.lastError || null };
}

/**
 * One uplink per machine. The first VS Code window that can listen on the per-user local pipe becomes the uplink
 * and holds the only hub connection; other windows connect to that pipe and send their tasks through it.
 * If the uplink window closes, the pipe disappears and another window takes over.
 */
class MachineLink extends EventEmitter {
  constructor(o) {
    super();
    this.log = o.log; this.pipe = o.pipe; this.identity = o.identity; this.getOwnWindow = o.getOwnWindow; this.hubOptions = o.hubOptions;
    this.answerOwn = o.answerOwn || (() => Promise.resolve({ outcome: 'refused', reason: 'Roo in this window cannot be answered from the hub.', code: null }));
    this.answerRoutes = new Map(); this.memberByWindow = new Map();
    this.role = 'starting'; this.stopped = false; this.server = null; this.memberSock = null; this.memberWrite = null;
    this.windows = new Map(); this.hub = null; this.retryTimer = null; this.members = new Set(); this.warmTimer = null;
    this.diskDir = o.diskDir || null; this.disk = null; this.diskJson = new Map(); this.diskTimer = null;
    this.diskOptions = o.diskOptions || null;
    this.folderIntervalMs = o.folderIntervalMs === undefined ? 10000 : o.folderIntervalMs;
    this.pacing = new Map(); this.omitted = 0; this.ownTooLarge = false;
    this.minHeartbeatMs = o.minHeartbeatMs === undefined ? 5000 : o.minHeartbeatMs;
    this.aliveTimer = null; this.staleTimer = null; this.checkIns = new Map();
    this.closureDelayMs = o.closureDelayMs === undefined ? 2000 : o.closureDelayMs;
    this.closureTimers = new Set(); this.memberLink = null; this.memberWrites = new Set();
  }

  /** This machine's reporting state; a member shows what the uplink last sent, waiting before that. */
  link() {
    if (this.role === 'uplink' && this.hub) return linkState(this.hub.status());
    if (this.role === 'member' && this.memberLink) return this.memberLink;
    return { state: 'waiting', detail: null };
  }

  /** After a successful explicit sign-in anywhere on this machine. */
  retry() {
    if (this.role === 'uplink' && this.hub) this.hub.resetBackoff();
    else if (this.role === 'member' && this.memberWrite) this.memberWrite({ type: 'retry' });
  }

  broadcastLink() {
    const message = { type: 'link', ...this.link() };
    for (const write of this.memberWrites) write(message);
  }

  /** Roo's own shutdown save lands after the pipe closes, so the cutoff waits closureDelayMs. */
  scheduleClosure(workspace) {
    // Timers can fire before the wall clock has advanced closureDelayMs.
    const earliest = Date.now() + this.closureDelayMs;
    const timer = setTimeout(() => {
      this.closureTimers.delete(timer);
      if (this.stopped || !this.disk) return;
      const key = folderKey(workspace);
      for (const w of this.windows.values()) if (w.source !== 'disk' && w.rooVersion && folderKey(w.workspace) === key) return;
      this.disk.folderClosed(workspace, Math.max(Date.now(), earliest)).catch((e) => this.log.warn(`rereading closed folder failed: ${e.message}`));
    }, this.closureDelayMs);
    this.closureTimers.add(timer);
  }
  heartbeatMs() { return (this.hubOptions && this.hubOptions.heartbeatMs) || DEFAULT_HEARTBEAT_MS; }
  status() {
    const status = { role: this.role, windows: this.role === 'uplink' ? this.windows.size : null, hub: this.hub ? this.hub.status() : null };
    if (this.disk) status.diskWatch = this.disk.watchStatus();
    return status;
  }
  start() { this.stopped = false; this.tryLead(); }
  later(fn, ms) { clearTimeout(this.retryTimer); this.retryTimer = setTimeout(fn, ms); }

  tryLead() {
    if (this.stopped) return;
    const server = net.createServer((sock) => this.onMember(sock));
    server.once('error', (e) => {
      if (this.stopped) return;
      if (e.code === 'EADDRINUSE') { this.joinAsMember(true); return; }
      this.log.warn(`machine uplink: cannot open ${this.pipe} (${e.code || e.message}); retrying in 5 s`);
      this.later(() => this.tryLead(), 5000);
    });
    server.listen(this.pipe, () => this.becomeLeader(server));
  }

  joinAsMember(maybeStale) {
    if (this.stopped) return;
    const sock = net.connect(this.pipe);
    let joined = false;
    sock.on('error', (e) => {
      // A unix socket file left by a crashed process (not an issue with Windows named pipes).
      if (!joined && maybeStale && e.code === 'ECONNREFUSED' && process.platform !== 'win32') { try { fs.unlinkSync(this.pipe); } catch { /* ignore */ } }
    });
    sock.once('connect', () => {
      joined = true; this.role = 'member'; this.memberSock = sock;
      const memberWrite = ndjson(sock, (m) => {
        if (m.type === 'answer' && typeof m.id === 'string') {
          this.runOwn(m, (result) => memberWrite({ ...result, type: 'answerResult' }));
          return;
        }
        if (m.type !== 'link' || typeof m.state !== 'string') return;
        this.memberLink = { state: m.state, detail: typeof m.detail === 'string' ? m.detail : null };
        this.emit('status');
      });
      this.memberWrite = memberWrite;
      this.log.info('machine uplink: another VS Code window carries this machine\'s connection; sending tasks through it');
      this.warmToken();
      const alive = () => { if (this.memberWrite) this.memberWrite({ type: 'alive', heartbeatMs: this.heartbeatMs() }); };
      alive();
      clearInterval(this.aliveTimer);
      this.aliveTimer = setInterval(alive, this.heartbeatMs());
      this.publishOwn();
      this.emit('status');
    });
    sock.on('close', () => {
      if (this.memberSock === sock) { this.memberSock = null; this.memberWrite = null; this.memberLink = null; clearInterval(this.aliveTimer); this.aliveTimer = null; }
      if (this.stopped) return;
      this.role = 'starting'; this.emit('status');
      this.later(() => this.tryLead(), joined ? 200 + Math.floor(Math.random() * 1500) : 1000 + Math.floor(Math.random() * 2000));
    });
  }

  /** Keep a sign-in token ready so this window can take over quickly if the uplink window closes. */
  warmToken() {
    const ts = this.hubOptions && this.hubOptions.useTunnel !== false && this.hubOptions.tokenSource;
    if (!ts || this.warmTimer) return;
    const warm = () => { ts.getHeader().catch(() => {}); };
    warm();
    this.warmTimer = setInterval(() => { if (this.role === 'member') warm(); }, 45 * 60000);
  }

  becomeLeader(server) {
    if (this.stopped) { server.close(); return; }
    this.server = server; this.role = 'uplink'; this.windows = new Map();
    const raw = this.getOwnWindow();
    const own = raw && fitWindow(raw);
    if (own) this.windows.set(own.windowId, own);
    this.log.info('machine uplink: this window carries this machine\'s connection to the hub');
    this.hub = new HubLink({ ...this.hubOptions, log: this.log, identity: this.identity, getWindows: () => [...this.windows.values()], getOmitted: () => this.omitted });
    this.hub.on('status', () => { this.broadcastLink(); this.emit('status'); });
    this.hub.on('answer', (m) => this.routeAnswer(m));
    this.hub.start();
    if (this.diskDir) this.startDisk();
    this.staleTimer = setInterval(() => this.checkStale(performance.now()), 1000);
    this.emit('status');
  }

  /** Answer with this window's own watcher; replies with the same request id. */
  runOwn(m, reply) {
    const done = (r) => reply({ id: m.id, outcome: r.outcome, reason: r.reason || null, code: r.code || null });
    Promise.resolve().then(() => this.answerOwn(m)).then(done, (e) => done({ outcome: 'failed', reason: `answering failed: ${e && e.message}` }));
  }

  /** From the hub stream: answer here when this window owns the task, else pass it to the member window (B2). */
  routeAnswer(m) {
    const reply = (r) => { if (this.hub) this.hub.sendAnswerResult(r); };
    const own = this.getOwnWindow();
    if (own && own.windowId === m.windowId) { this.runOwn(m, reply); return; }
    const member = this.memberByWindow.get(m.windowId);
    if (!member) { reply({ id: m.id, outcome: 'failed', reason: 'That VS Code window is no longer connected.', code: null }); return; }
    addRoute(this.answerRoutes, m.id, member);
    member({ type: 'answer', id: m.id, machineId: m.machineId, windowId: m.windowId, taskId: m.taskId, ask: m.ask, askTs: m.askTs, decision: m.decision, text: m.text });
  }

  /** Three missed check-ins mark a window stale, but only after its first `alive`. */
  checkStale(now) {
    for (const c of this.checkIns.values()) {
      const w = c.windowId && this.windows.get(c.windowId);
      if (!w || w.stale || c.lastAt === null || now - c.lastAt < STALE_INTERVALS * c.intervalMs) continue;
      w.stale = true;
      if (this.hub) this.hub.sendWindow(w);
    }
  }

  startDisk() {
    const { DiskTasks } = require('./disk');
    this.disk = new DiskTasks({ dir: this.diskDir, log: this.log, ...(this.diskOptions || {}) });
    this.disk.on('changed', () => this.refreshDisk());
    this.disk.start().catch((e) => this.log.warn(`reading Roo task files failed: ${e.message}`));
  }

  scheduleDisk() {
    if (!this.disk || this.diskTimer) return;
    this.diskTimer = setTimeout(() => { this.diskTimer = null; this.refreshDisk(); }, 1000);
  }

  /**
   * Publish saved-file task stacks for folders with no live Roo window (one reporting a Roo version), at most
   * MAX_SAVED_FOLDERS, newest first. Groups beyond that, or too large to send, are counted as omitted.
   */
  refreshDisk() {
    if (!this.disk || this.role !== 'uplink') return;
    const known = new Set(); const liveFolders = new Set();
    for (const w of this.windows.values()) {
      if (w.source === 'disk') continue;
      for (const t of w.tasks || []) known.add(t.taskId);
      if (w.rooVersion) liveFolders.add(folderKey(w.workspace));
    }
    const groups = this.disk.windows((id) => known.has(id)).filter((w) => !liveFolders.has(folderKey(w.workspace)));
    let omitted = Math.max(0, groups.length - MAX_SAVED_FOLDERS);
    const ids = new Set();
    for (const group of groups.slice(0, MAX_SAVED_FOLDERS)) {
      const fitted = fitWindow(group);
      if (!fitted) { omitted++; continue; }
      ids.add(fitted.windowId);
      const signature = groupSignature(fitted);
      if (this.diskJson.get(fitted.windowId) === signature) continue;
      this.diskJson.set(fitted.windowId, signature);
      this.sendPaced(fitted);
    }
    for (const id of [...this.diskJson.keys()]) {
      if (ids.has(id)) continue;
      this.diskJson.delete(id); this.windows.delete(id);
      const pace = this.pacing.get(id);
      if (pace) clearTimeout(pace.timer);
      this.pacing.delete(id);
      if (this.hub) this.hub.sendGone(id);
    }
    if (omitted !== this.omitted) { this.omitted = omitted; if (this.hub) this.hub.sendOmitted(omitted); }
  }

  /**
   * Per saved folder: the first change goes at once; later ones within folderIntervalMs merge and go when it ends.
   * A change into or out of an attention state goes at once and restarts the interval.
   */
  sendPaced(w, now = Date.now()) {
    const pace = this.pacing.get(w.windowId) || { lastSentAt: -Infinity, timer: null, sent: null };
    this.pacing.set(w.windowId, pace);
    const flush = () => {
      clearTimeout(pace.timer); pace.timer = null;
      const latest = this.windows.get(w.windowId);
      if (!latest || latest.source !== 'disk') return;
      pace.lastSentAt = Date.now(); pace.sent = latest;
      if (this.hub) this.hub.sendWindow(latest);
    };
    this.windows.set(w.windowId, w);
    if (attentionIds(pace.sent) !== attentionIds(w) || now - pace.lastSentAt >= this.folderIntervalMs) { flush(); return; }
    if (!pace.timer) pace.timer = setTimeout(flush, pace.lastSentAt + this.folderIntervalMs - now);
  }

  onMember(sock) {
    const checkIn = { windowId: null, lastAt: null, intervalMs: DEFAULT_HEARTBEAT_MS };
    this.members.add(sock);
    this.checkIns.set(sock, checkIn);
    sock.on('error', () => {});
    const write = ndjson(sock, (m) => {
      if (m.type === 'retry') { if (this.hub) this.hub.resetBackoff(); return; }
      if (m.type === 'answerResult') {
        if (typeof m.id !== 'string' || this.answerRoutes.get(m.id) !== write) { this.log.warn('dropped an answer result from a window that was not asked'); return; }
        this.answerRoutes.delete(m.id);
        if (this.hub) this.hub.sendAnswerResult({ id: m.id, outcome: m.outcome, reason: m.reason, code: m.code });
        return;
      }
      if (m.type === 'alive') {
        const hb = typeof m.heartbeatMs === 'number' && Number.isFinite(m.heartbeatMs) ? m.heartbeatMs : DEFAULT_HEARTBEAT_MS;
        checkIn.intervalMs = Math.min(MAX_HEARTBEAT_MS, Math.max(this.minHeartbeatMs, hb));
      }
      if (checkIn.lastAt !== null || m.type === 'alive') checkIn.lastAt = performance.now();
      // Members fit their own windows; forward them as received.
      if (m.type === 'window' && typeof m.windowId === 'string') {
        const { type, clockOffsetMs, stale, ...w } = m; // eslint-disable-line no-unused-vars
        checkIn.windowId = w.windowId; this.windows.set(w.windowId, w); this.memberByWindow.set(w.windowId, write);
        if (this.hub) this.hub.sendWindow(w);
        this.scheduleDisk();
      } else if (m.type === 'alive') {
        const w = checkIn.windowId && this.windows.get(checkIn.windowId);
        if (w && w.stale) { delete w.stale; if (this.hub) this.hub.sendWindow(w); }
      }
    }, undefined, LOCAL_MAX_LINE);
    this.memberWrites.add(write);
    write({ type: 'link', ...this.link() });
    sock.on('close', () => {
      this.members.delete(sock); this.checkIns.delete(sock); this.memberWrites.delete(write);
      for (const [id, route] of this.answerRoutes) if (route === write) this.answerRoutes.delete(id);
      const wid = checkIn.windowId;
      if (wid && this.memberByWindow.get(wid) === write) this.memberByWindow.delete(wid);
      const closing = wid && this.windows.get(wid);
      if (wid && this.windows.delete(wid) && this.hub) this.hub.sendGone(wid);
      if (closing && closing.rooVersion) this.scheduleClosure(closing.workspace);
      this.scheduleDisk();
    });
  }

  publishOwn() {
    const raw = this.getOwnWindow();
    if (!raw) return;
    const own = fitWindow(raw);
    if (!own) {
      if (!this.ownTooLarge) this.log.warn('this window\'s report is too large to send even without its commands; not sent');
      this.ownTooLarge = true;
      return;
    }
    this.ownTooLarge = false;
    if (this.role === 'uplink') { this.windows.set(own.windowId, own); if (this.hub) this.hub.sendWindow(own); this.scheduleDisk(); }
    else if (this.role === 'member' && this.memberWrite) this.memberWrite({ type: 'window', ...own });
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer); clearInterval(this.warmTimer); clearTimeout(this.diskTimer);
    for (const pace of this.pacing.values()) clearTimeout(pace.timer);
    clearInterval(this.aliveTimer); clearInterval(this.staleTimer);
    for (const timer of this.closureTimers) clearTimeout(timer);
    this.closureTimers.clear();
    if (this.disk) this.disk.stop();
    if (this.hub) this.hub.stop();
    for (const s of this.members) s.destroy();
    this.members.clear();
    if (this.server) { try { this.server.close(); } catch { /* ignore */ } }
    if (this.memberSock) this.memberSock.destroy();
    this.role = 'stopped';
  }
}

module.exports = { MachineLink, HubLink, tryDirect, withTimeout, splitSync, linkState };
