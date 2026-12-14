// Prototype hub: owns ONE private dev tunnel (label "zoohub"), hosts it, and listens on
// 127.0.0.1:47110 for beacon streams arriving through the tunnel. Logs transitions, latency,
// app-level bytes and the service's per-user consumption counters.
// Usage: node src/hub.js [--timeout 45] [--limits-every 60] [--for 0]   (--for N: exit after N seconds)
import net from 'node:net';
import { log, managementClient, findHubTunnel, ndjson, HUB_LABEL, HUB_PORT,
  TunnelAccessScopes, TunnelRelayTunnelHost } from './common.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const HEARTBEAT_TIMEOUT_MS = Number(arg('timeout', process.env.ZOOHUB_HB_TIMEOUT_S || '45')) * 1000;
const LIMITS_EVERY_MS = Number(arg('limits-every', '60')) * 1000;
const RUN_FOR_S = Number(arg('for', '0'));
const beacons = new Map(); // beaconId -> { label, workspace, tasks, connectedAt, lastSeen, online, rtt, bytesIn, bytesOut, lags[] }

function startServer() {
  const server = net.createServer((sock) => {
    let id = null;
    const rawWrite = ndjson(sock, (m, size) => {
      const now = Date.now();
      if (m.type === 'hello') {
        id = m.beaconId;
        const b = beacons.get(id) || { bytesIn: 0, bytesOut: 0, lags: [] };
        if (b.sock && b.sock !== sock) b.sock.destroy();   // a reconnect supersedes any half-open old stream
        beacons.set(id, { ...b, sock, label: m.machineLabel, host: m.host, workspace: m.workspace, connectedAt: now, lastSeen: now, online: true, tasks: b.tasks || [], hellos: (b.hellos || 0) + 1, offlines: b.offlines || 0 });
        log('hub', `beacon ONLINE  ${m.machineLabel} [${m.host}] (${id.slice(0, 8)})`);
      }
      const b = id && beacons.get(id);
      if (!b || b.sock !== sock) return;
      b.bytesIn += size; b.lastSeen = now;
      if (!b.online) { b.online = true; log('hub', `beacon ONLINE  ${b.label} (heartbeat resumed)`); }
      if (m.type === 'snapshot') {
        b.tasks = m.tasks;
        // one-way estimate using the beacon's NTP-style clock offset (hub - beacon)
        const lag = typeof m.clockOffsetMs === 'number' ? now - (m.sentAt + m.clockOffsetMs) : null;
        if (lag !== null) { b.lags.push(lag); if (b.lags.length > 500) b.lags.shift(); }
        log('hub', `state ${b.label}: ${m.tasks.map((t) => `${t.taskId}=${t.state}`).join(', ')}  one-way~${lag === null ? '?' : lag + ' ms'}`);
      } else if (m.type === 'ping') {
        send({ type: 'pong', id: m.id, hubTime: Date.now() });
      } else if (m.type === 'stats') {
        b.rtt = m;
      }
    });
    const send = (obj) => { const n = rawWrite(obj); const b = id && beacons.get(id); if (b) b.bytesOut += n; };
    const gone = (why) => {
      const b = id && beacons.get(id);
      if (b && b.sock === sock && b.online) { b.online = false; b.offlines = (b.offlines || 0) + 1; log('hub', `beacon OFFLINE ${b.label} (${why})`); }
    };
    sock.on('close', () => gone('stream closed'));
    sock.on('error', (e) => gone(e.code || e.message));
  });
  return new Promise((r) => server.listen(HUB_PORT, '127.0.0.1', () => { log('hub', `listening on 127.0.0.1:${HUB_PORT}, offline after ${HEARTBEAT_TIMEOUT_MS / 1000}s without heartbeat`); r(server); }));
}

async function ensureTunnel(client) {
  let t = await findHubTunnel(client, [TunnelAccessScopes.Host]);
  if (t) { log('hub', `reusing tunnel ${t.tunnelId}.${t.clusterId}`); }
  else {
    log('hub', 'creating private tunnel (owner-only access)…');
    await client.createTunnel({ labels: [HUB_LABEL], ports: [{ portNumber: HUB_PORT, protocol: 'auto' }] },
      { tokenScopes: [TunnelAccessScopes.Host], includePorts: true });
    t = await findHubTunnel(client, [TunnelAccessScopes.Host]);
    log('hub', `created tunnel ${t.tunnelId}.${t.clusterId}`);
  }
  if (!(t.ports || []).some((p) => p.portNumber === HUB_PORT)) {
    await client.createTunnelPort(t, { portNumber: HUB_PORT, protocol: 'auto' }, { tokenScopes: [TunnelAccessScopes.Host] });
    t = await findHubTunnel(client, [TunnelAccessScopes.Host]);
  }
  return t;
}

async function logLimits(client) {
  try {
    const limits = await client.listUserLimits();
    const s = (limits || []).map((l) => `${l.name}=${l.current}/${l.limit ?? '-'}`).join('  ');
    log('hub', `service usage: ${s || '(none returned)'}`);
  } catch (e) { log('hub', `listUserLimits failed: ${e.message}`); }
}

const pct = (arr, p) => { if (!arr.length) return '-'; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
function printTable() {
  const now = Date.now();
  const rows = [...beacons.values()].map((b) => {
    const age = Math.round((now - b.lastSeen) / 1000);
    const st = b.online ? `online(${age}s)` : 'OFFLINE';
    const rtt = b.rtt ? `rtt p50=${b.rtt.p50} p95=${b.rtt.p95} max=${b.rtt.max} n=${b.rtt.n} pings=${b.rtt.pings} beaconBytesOut=${b.rtt.bytesOut} beaconBytesIn=${b.rtt.bytesIn}` : '';
    return `  ${String(b.label).padEnd(10)} ${st.padEnd(12)} hellos=${b.hellos || 0} offlines=${b.offlines || 0} tasks=${(b.tasks || []).length} oneway p50=${pct(b.lags, 0.5)} max=${pct(b.lags, 1)} hubBytesIn=${b.bytesIn} hubBytesOut=${b.bytesOut} ${rtt}`;
  });
  if (rows.length) console.log(`--- ${beacons.size} beacon(s) ---\n${rows.join('\n')}`);
}

(async () => {
  await startServer();
  const client = managementClient();
  const tunnel = await ensureTunnel(client);
  const host = new TunnelRelayTunnelHost(client);
  host.connectionStatusChanged((e) => log('hub', `tunnel host status: ${e.previousStatus} -> ${e.status}`));
  const t0 = Date.now();
  await host.connect(tunnel);
  log('hub', `hosting tunnel ${tunnel.tunnelId} in ${Date.now() - t0} ms; waiting for beacons…`);
  await logLimits(client);
  setInterval(() => logLimits(client), LIMITS_EVERY_MS);
  setInterval(printTable, 30_000);
  // Liveness = heartbeat within timeout. The relay does not reliably close the hub-side stream when a
  // beacon dies abruptly (verified on devbox-a).
  setInterval(() => {
    const now = Date.now();
    for (const b of beacons.values()) {
      if (b.online && now - b.lastSeen > HEARTBEAT_TIMEOUT_MS) {
        b.online = false; b.offlines = (b.offlines || 0) + 1;
        log('hub', `beacon OFFLINE ${b.label} (no heartbeat for ${Math.round((now - b.lastSeen) / 1000)}s)`);
        b.sock?.destroy();   // drop a possibly half-open stream; the beacon reconnects on its own
      }
    }
  }, 1_000);
  const stop = (why) => { log('hub', `stopping: ${why} (tunnel kept for reuse)`); printTable(); host.dispose(); process.exit(0); };
  process.on('SIGINT', () => stop('SIGINT'));
  if (RUN_FOR_S > 0) setTimeout(() => stop(`--for ${RUN_FOR_S}s elapsed`), RUN_FOR_S * 1000);
})().catch((e) => { log('hub', 'FATAL', e?.stack || e); process.exit(1); });
