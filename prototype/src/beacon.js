// Prototype beacon: finds the hub tunnel, connects OUTBOUND as a tunnel client (no local listener),
// opens a stream to the hub port, and streams simulated Roo task snapshots + heartbeats.
// Reconnects with backoff; replays full state on every (re)connect.
// Usage: node src/beacon.js --label desk-c [--ping 15] [--sim 20] [--for 0] [--connect-timeout 45]
//   --ping  seconds between heartbeats      --sim  seconds between simulated state changes
//   --for   stop after N seconds (0 = run until killed) and print a summary
import crypto from 'node:crypto';
import { log, managementClient, findHubTunnel, ndjson, hostname, HUB_PORT,
  TunnelAccessScopes, TunnelRelayTunnelClient } from './common.js';
import { newTask, applyEvent } from './state.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const label = arg('label', hostname());
const pingSec = Number(arg('ping', '15'));
const simSec = Number(arg('sim', '20'));
const runFor = Number(arg('for', '0'));
const beaconId = crypto.randomUUID();
const started = Date.now();

// --- simulated Roo task driven through the REAL state machine ---
const task = newTask('sim-1');
const script = [
  { name: 'message', message: { type: 'ask', ask: 'followup', text: 'Which branch should I use?', partial: false } }, { name: 'taskInteractive' },
  { name: 'taskActive' }, { name: 'taskAskResponded' },
  { name: 'message', message: { type: 'ask', ask: 'command', text: 'pnpm test', partial: false } }, { name: 'taskInteractive' },
  { name: 'taskActive' }, { name: 'taskAskResponded' },
  { name: 'message', message: { type: 'ask', ask: 'completion_result', partial: false } }, { name: 'taskIdle' },
  { name: 'taskStarted' },
];
let step = 0;

// --- counters ---
const stats = { pings: 0, pongs: 0, bytesOut: 0, bytesIn: 0, connects: 0, connectMs: [] };
const rtts = [];          // last 500 RTT samples
const offsets = [];       // last 50 clock-offset samples (hub - beacon)
const pending = new Map();
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };

let send = null;
// Wire-level accounting: SSH session metrics include framing, padding and MAC bytes (not WebSocket/TLS).
let currentTc = null;
const sshDone = { sent: 0, recv: 0, ms: 0, mr: 0 };
function sshNow() {
  const m = currentTc?.sshSession?.metrics;
  return { sent: sshDone.sent + (m?.bytesSent || 0), recv: sshDone.recv + (m?.bytesReceived || 0),
    ms: sshDone.ms + (m?.messagesSent || 0), mr: sshDone.mr + (m?.messagesReceived || 0) };
}
let baseline = null;   // steady-state starting point for per-heartbeat cost
const snapshot = () => ({ type: 'snapshot', sentAt: Date.now(), clockOffsetMs: median(offsets),
  tasks: [{ taskId: task.taskId, state: task.state, detail: task.detail, stateSince: task.stateSince }] });

// A frozen or unreachable host can make the SDK connect hang indefinitely; bound every attempt.
const CONNECT_TIMEOUT_MS = Number(arg('connect-timeout', '45')) * 1000;
async function connectOnce() {
  const client = managementClient();
  const t0 = Date.now();
  let tc;
  const attempt = (async () => {
    const tunnel = await findHubTunnel(client, [TunnelAccessScopes.Connect]);
    if (!tunnel) throw new Error('hub tunnel not found (is the hub running?)');
    tc = new TunnelRelayTunnelClient(client);
    tc.acceptLocalConnectionsForForwardedPorts = false;   // no local listener; direct stream only
    tc.connectionStatusChanged((e) => log('beacon', `tunnel client status: ${e.previousStatus} -> ${e.status}`));
    await tc.connect(tunnel);
    await tc.waitForForwardedPort(HUB_PORT);
    const stream = await tc.connectToForwardedPort(HUB_PORT);
    return { tunnel, stream };
  })();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`connect timed out after ${CONNECT_TIMEOUT_MS / 1000}s`)), CONNECT_TIMEOUT_MS);
  });
  try {
    const { tunnel, stream } = await Promise.race([attempt, timeout]);
    const ms = Date.now() - t0; stats.connects++; stats.connectMs.push(ms);
    currentTc = tc;
    if (!tc.sshSession?.metrics) log('beacon', 'note: SSH metrics not available from SDK session');
    log('beacon', `connected to hub tunnel ${tunnel.tunnelId} in ${ms} ms`);
    return { tc, stream };
  } catch (e) {
    attempt.catch(() => {});            // the abandoned attempt may still settle later
    try { tc?.dispose(); } catch {}
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function run() {
  let backoff = 1000;
  for (;;) {
    let tc, stream;
    try {
      ({ tc, stream } = await connectOnce());
      backoff = 1000;
      await new Promise((resolve) => {
        // Liveness from the beacon side: the SDK sends no keepalive traffic on an idle session (measured: 0 bytes
        // in 240 s), so a silently dead path is only visible as missing pongs. Reconnect after 3 missed intervals.
        let lastPong = Date.now();
        const deadAfterMs = 3 * pingSec * 1000;
        const write = ndjson(stream, (m, size) => {
          stats.bytesIn += size;
          if (m.type === 'pong') lastPong = Date.now();
          if (m.type === 'pong' && pending.has(m.id)) {
            const t0 = pending.get(m.id); pending.delete(m.id);
            const now = Date.now(); const rtt = now - t0; stats.pongs++;
            rtts.push(rtt); if (rtts.length > 500) rtts.shift();
            if (typeof m.hubTime === 'number') { offsets.push(m.hubTime - (t0 + rtt / 2)); if (offsets.length > 50) offsets.shift(); }
          }
        });
        send = (obj) => { stats.bytesOut += write(obj); };
        send({ type: 'hello', beaconId, machineLabel: label, host: hostname(), workspace: process.cwd(), schema: 1 });
        send(snapshot());   // full state on every (re)connect
        const ping = pingSec > 0 ? setInterval(() => {
          const silentMs = Date.now() - lastPong;
          if (silentMs > deadAfterMs) { stats.deadDetections = (stats.deadDetections || 0) + 1; stream.destroy(); done(`no pong for ${Math.round(silentMs / 1000)}s; reconnecting`); return; }
          const id = crypto.randomUUID(); pending.set(id, Date.now()); stats.pings++; send({ type: 'ping', id });
        }, pingSec * 1000) : null;
        const report = setInterval(() => {
          if (rtts.length) send({ type: 'stats', n: rtts.length, p50: pct(rtts, 0.5), p95: pct(rtts, 0.95), max: pct(rtts, 1), pings: stats.pings, bytesOut: stats.bytesOut, bytesIn: stats.bytesIn });
        }, 30_000);
        let ended = false;
        const done = (why) => { if (ended) return; ended = true; if (ping) clearInterval(ping); clearInterval(report); send = null; pending.clear(); log('beacon', `stream ended: ${why}`); resolve(); };
        stream.on('close', () => done('close'));
        stream.on('error', (e) => done(e.message));
        // when the SDK re-establishes the tunnel session, the old forwarded stream is dead: reopen now
        tc.connectionStatusChanged((e) => { if (e.previousStatus === 'connecting' && e.status === 'connected') { stream.destroy(); done('tunnel session re-established; reopening stream'); } });
      });
    } catch (e) {
      log('beacon', `connect failed: ${e.message}; retry in ${backoff / 1000}s`);
    } finally {
      const m = tc?.sshSession?.metrics;
      if (m) { sshDone.sent += m.bytesSent; sshDone.recv += m.bytesReceived; sshDone.ms += m.messagesSent; sshDone.mr += m.messagesReceived; }
      if (currentTc === tc) currentTc = null;
      try { tc?.dispose(); } catch {}
    }
    await new Promise((r) => setTimeout(r, backoff));
    backoff = Math.min(backoff * 2, 30_000);
  }
}

setInterval(() => {
  const before = task.state;
  while (step < script.length) { applyEvent(task, script[step++]); if (task.state !== before) break; }
  if (step >= script.length) step = 0;
  if (task.state !== before) { log('beacon', `sim task ${before} -> ${task.state}`); send?.(snapshot()); }
}, simSec * 1000);

setTimeout(() => { baseline = { t: Date.now(), ssh: sshNow(), pings: stats.pings, out: stats.bytesOut, in: stats.bytesIn }; }, 30_000);
setInterval(() => {
  const w = sshNow();
  log('beacon', `wire: sshSent=${w.sent} sshRecv=${w.recv} sshMsgs=${w.ms}/${w.mr} pings=${stats.pings} appOut=${stats.bytesOut} appIn=${stats.bytesIn}`);
}, 60_000);

function summary() {
  if (baseline) {
    const w = sshNow(); const secs = (Date.now() - baseline.t) / 1000; const dp = stats.pings - baseline.pings;
    const dWire = (w.sent - baseline.ssh.sent) + (w.recv - baseline.ssh.recv);
    const dApp = (stats.bytesOut - baseline.out) + (stats.bytesIn - baseline.in);
    log('beacon', `STEADY window=${Math.round(secs)}s pings=${dp} wireBytes=${dWire} appBytes=${dApp} ` +
      `wireBytesPerSec=${(dWire / secs).toFixed(1)} wirePerPing=${dp ? (dWire / dp).toFixed(1) : '-'} appPerPing=${dp ? (dApp / dp).toFixed(1) : '-'}`);
  }
  const secs = Math.round((Date.now() - started) / 1000);
  log('beacon', `SUMMARY label=${label} ran=${secs}s ping=${pingSec}s pings=${stats.pings} pongs=${stats.pongs} ` +
    `rtt p50=${pct(rtts, 0.5)} p95=${pct(rtts, 0.95)} max=${pct(rtts, 1)} clockOffset=${median(offsets)}ms ` +
    `appBytesOut=${stats.bytesOut} appBytesIn=${stats.bytesIn} connects=${stats.connects} deadDetections=${stats.deadDetections || 0} connectMs=${stats.connectMs.join('/')}`);
}
if (runFor > 0) setTimeout(() => { summary(); process.exit(0); }, runFor * 1000);
process.on('SIGINT', () => { summary(); process.exit(0); });

log('beacon', `starting as "${label}" on ${hostname()} id=${beaconId.slice(0, 8)} ping=${pingSec}s sim=${simSec}s for=${runFor || 'ever'}`);
run();
