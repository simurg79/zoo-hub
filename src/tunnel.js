'use strict';
const { exec } = require('child_process');
const { DEVTUNNELS_RESOURCE, MAX_LINE, ndjson } = require('./protocol');

let sdk = null;
/** Tests replace the Dev Tunnels SDK with a fake relay; null restores the real one. */
function setSdkForTests(fake) { sdk = fake; }
function loadSdk() {
  if (!sdk) {
    sdk = {
      mgmt: require('@microsoft/dev-tunnels-management'),
      contracts: require('@microsoft/dev-tunnels-contracts'),
      conns: require('@microsoft/dev-tunnels-connections'),
    };
  }
  return sdk;
}

function azToken() {
  return new Promise((resolve, reject) => {
    // Fixed command string (no user input); runs through the shell so az.cmd resolves on Windows.
    exec(`az account get-access-token --resource ${DEVTUNNELS_RESOURCE} -o json`, { windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const lines = String(stderr || err.message).trim().split(/\r?\n/).filter(Boolean);
        reject(new Error((lines.pop() || 'az failed').slice(0, 200)));
        return;
      }
      try {
        const j = JSON.parse(stdout);
        const exp = j.expires_on ? Number(j.expires_on) * 1000 : Date.parse(j.expiresOn);
        resolve({ header: `Bearer ${j.accessToken}`, expiresAt: Number.isFinite(exp) ? exp : Date.now() + 30 * 60000 });
      } catch { reject(new Error('unexpected Azure CLI output')); }
    });
  });
}

async function vscodeToken(vscodeApi, interactive) {
  if (!vscodeApi || !vscodeApi.authentication) return null;
  const opts = interactive ? { createIfNone: true } : { silent: true };
  const s = await vscodeApi.authentication.getSession('microsoft', [`${DEVTUNNELS_RESOURCE}/.default`], opts);
  if (!s) return null;
  return { header: `Bearer ${s.accessToken}`, expiresAt: Date.now() + 30 * 60000 };
}

/** Entra token for the Dev Tunnels service: Azure CLI first (silent), then a silent VS Code Microsoft session. */
class TokenSource {
  constructor(log, vscodeApi) {
    this.log = log; this.vscode = vscodeApi;
    this.cached = null; this.inflight = null; this.lastSource = null; this.lastError = null;
  }
  getHeader() {
    if (this.cached && this.cached.expiresAt - Date.now() > 5 * 60000) return Promise.resolve(this.cached.header);
    if (!this.inflight) this.inflight = this.fetch().finally(() => { this.inflight = null; });
    return this.inflight;
  }
  async fetch() {
    const errors = [];
    try {
      const t = await azToken();
      this.cached = t; this.lastSource = 'Azure CLI'; this.lastError = null;
      return t.header;
    } catch (e) { errors.push(`Azure CLI: ${e.message}`); }
    try {
      const t = await vscodeToken(this.vscode, false);
      if (t) { this.cached = t; this.lastSource = 'VS Code sign-in'; this.lastError = null; return t.header; }
      errors.push('VS Code: no Microsoft session');
    } catch (e) { errors.push(`VS Code: ${e.message}`); }
    this.lastError = errors.join('; ');
    throw new Error(`sign-in needed (${this.lastError})`);
  }
  async interactiveSignIn() {
    const t = await vscodeToken(this.vscode, true);
    if (t) { this.cached = t; this.lastSource = 'VS Code sign-in'; this.lastError = null; }
    return !!t;
  }
}

function managementClient(tokenSource, version) {
  const { TunnelManagementHttpClient, ManagementApiVersions } = loadSdk().mgmt;
  return new TunnelManagementHttpClient({ name: 'zoo-hub', version: version || '0' }, ManagementApiVersions.Version20230927preview, () => tokenSource.getHeader());
}

const createdAt = (t) => { const ms = t.created ? new Date(t.created).getTime() : NaN; return Number.isFinite(ms) ? ms : Infinity; };

/** Oldest tunnel carrying the label, then lowest id: hubs and uplinks that see duplicates all pick the same one. */
function pickTunnel(all, label) {
  const matching = (all || []).filter((x) => (x.labels || []).includes(label));
  matching.sort((a, b) => (createdAt(a) - createdAt(b)) || String(a.tunnelId).localeCompare(String(b.tunnelId)));
  return { tunnel: matching[0] || null, count: matching.length };
}

const loggedDuplicates = new Set();
async function findTunnel(client, label, scopes, log) {
  const all = await client.listTunnels(undefined, undefined, { includePorts: true });
  const { tunnel: t, count } = pickTunnel(all, label);
  if (!t) return null;
  const note = `${count} tunnels carry label ${label}; using ${t.tunnelId}`;
  if (log && count > 1 && !loggedDuplicates.has(note)) { loggedDuplicates.add(note); log.info(note); }
  return client.getTunnel({ tunnelId: t.tunnelId, clusterId: t.clusterId }, { tokenScopes: scopes, includePorts: true });
}

async function ensureHubTunnel(client, label, port, log) {
  const { TunnelAccessScopes } = loadSdk().contracts;
  let t = await findTunnel(client, label, [TunnelAccessScopes.Host], log);
  if (!t) {
    log.info(`creating private tunnel "${label}" (only your account can use it)`);
    await client.createTunnel({ labels: [label], ports: [{ portNumber: port, protocol: 'auto' }] }, { tokenScopes: [TunnelAccessScopes.Host], includePorts: true });
    t = await findTunnel(client, label, [TunnelAccessScopes.Host]);
    if (!t) throw new Error('the tunnel was created but cannot be found');
  }
  if (!(t.ports || []).some((p) => p.portNumber === port)) {
    await client.createTunnelPort(t, { portNumber: port, protocol: 'auto' }, { tokenScopes: [TunnelAccessScopes.Host] });
    t = await findTunnel(client, label, [TunnelAccessScopes.Host]);
  }
  return t;
}

/** SshDisconnectReason.tooManyConnections: the relay closed this host because another host connected. */
const TOO_MANY_CONNECTIONS = 12;

/** onStatus(status, previousStatus, disconnectReason); dispose() resolves once the SDK has released this host's endpoint. */
async function hostTunnel({ tokenSource, label, port, log, version, onStatus }) {
  const { TunnelRelayTunnelHost } = loadSdk().conns;
  const client = managementClient(tokenSource, version);
  const t = await ensureHubTunnel(client, label, port, log);
  const host = new TunnelRelayTunnelHost(client);
  host.connectionStatusChanged((e) => { try { if (onStatus) onStatus(e.status, e.previousStatus, host.disconnectReason); } catch { /* ignore */ } });
  // Every return to hosting must pass the hub's probe, so the SDK must not restore a dropped host by itself.
  try { await host.connect(t, { enableReconnect: false }); } catch (e) { try { host.dispose(); } catch { /* ignore */ } throw e; }
  const dispose = () => Promise.resolve().then(() => host.dispose())
    .catch((e) => { if (log) log.warn(`hub: releasing the relay endpoint failed: ${(e && e.message) || e}`); });
  return { tunnelId: `${t.tunnelId}.${t.clusterId}`, dispose };
}

/** Delete every endpoint on the hub tunnel, including a stale one left by a hub that exited without releasing it. */
async function clearEndpoints({ tokenSource, label, version, log }) {
  const { TunnelAccessScopes } = loadSdk().contracts;
  const client = managementClient(tokenSource, version);
  const t = await findTunnel(client, label, [TunnelAccessScopes.Host], log);
  if (!t) return 0;
  let removed = 0;
  for (const endpoint of t.endpoints || []) {
    await client.deleteTunnelEndpoints(t, endpoint.id, { tokenScopes: [TunnelAccessScopes.Host] });
    removed++;
  }
  return removed;
}

const NO_HOST = /No hosts are currently accepting connections/i;
const noHubError = (message) => { const e = new Error(message); e.noHub = true; return e; };

/** Errors that show no hub is hosting carry `noHub`; onConnected fires once the relay client connection succeeds. */
async function connectClient({ tokenSource, label, port, version, onConnected }) {
  const { contracts: { TunnelAccessScopes }, conns: { TunnelRelayTunnelClient } } = loadSdk();
  const client = managementClient(tokenSource, version);
  const t = await findTunnel(client, label, [TunnelAccessScopes.Connect]);
  if (!t) throw noHubError(`hub tunnel "${label}" not found (no hub has been started yet)`);
  const tc = new TunnelRelayTunnelClient(client);
  tc.acceptLocalConnectionsForForwardedPorts = false; // never open a local port on this machine
  let stream;
  try {
    await tc.connect(t);
    if (onConnected) onConnected();
    await tc.waitForForwardedPort(port);
    stream = await tc.connectToForwardedPort(port);
  } catch (e) {
    try { tc.dispose(); } catch { /* ignore */ }
    if (NO_HOST.test((e && e.message) || '')) throw noHubError(e.message);
    throw e;
  }
  // After the SDK re-establishes a session the forwarded stream is dead: close it so the caller reconnects at once.
  tc.connectionStatusChanged((e) => {
    if ((e.previousStatus === 'connecting' && e.status === 'connected') || e.status === 'disconnected') { try { stream.destroy(); } catch { /* ignore */ } }
  });
  return { stream, via: 'tunnel', dispose: () => { try { stream.destroy(); } catch { /* ignore */ } try { tc.dispose(); } catch { /* ignore */ } } };
}

/**
 * Send one hello through the relay and wait for the hub's answer.
 * 1. Answered: resolves { answered: true, type, owner } on hubInfo, tookOver or reject.
 * 2. No hub: resolves { noHub: reason } when the tunnel is missing, the relay reports no host, or nothing answers
 *    within answerTimeoutMs, timed from the successful relay client connection.
 * Anything else (sign-in, lookup, connect error, the connect bound) rejects: it shows nothing about another hub.
 */
function askHub({ tokenSource, label, port, version, hello, answerTimeoutMs = 5000, connectTimeoutMs = 45000 }) {
  return new Promise((resolve, reject) => {
    let settled = false; let conn = null; let answerTimer = null;
    const done = (err, result) => {
      if (settled) return;
      settled = true; clearTimeout(connectTimer); clearTimeout(answerTimer);
      if (conn) conn.dispose();
      if (err) reject(err); else resolve(result);
    };
    // A single stale endpoint makes the relay client hang, so callers treat connectTimeout as a possible stale endpoint.
    const connectTimer = setTimeout(() => {
      const e = new Error(`relay connection timed out after ${Math.round(connectTimeoutMs / 1000)} s`);
      e.connectTimeout = true;
      done(e);
    }, connectTimeoutMs);
    const onConnected = () => {
      clearTimeout(connectTimer);
      answerTimer = setTimeout(() => done(null, { noHub: `no answer within ${Math.round(answerTimeoutMs / 1000)} s` }), answerTimeoutMs);
    };
    connectClient({ tokenSource, label, port, version, onConnected }).then((c) => {
      if (settled) { c.dispose(); return; }
      conn = c;
      c.stream.on('error', () => {});
      c.stream.on('close', () => done(new Error('the hub closed the connection without answering')));
      const write = ndjson(c.stream, (m) => {
        if (m.type === 'hubInfo' || m.type === 'tookOver') done(null, { answered: true, type: m.type, owner: typeof m.owner === 'string' ? m.owner : null });
        else if (m.type === 'reject') done(null, { answered: true, type: 'reject', owner: typeof m.owner === 'string' ? m.owner : 'a hub on another Zoo Hub version' });
      }, () => {}, MAX_LINE);
      write(hello);
    }, (e) => { if (e && e.noHub) done(null, { noHub: e.message }); else done(e); });
  });
}

module.exports = {
  TokenSource, managementClient, pickTunnel, findTunnel, ensureHubTunnel, hostTunnel, clearEndpoints, connectClient, askHub,
  loadSdk, setSdkForTests, TOO_MANY_CONNECTIONS,
};
