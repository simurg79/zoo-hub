'use strict';
const { exec } = require('child_process');
const { DEVTUNNELS_RESOURCE } = require('./protocol');

let sdk = null;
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

async function findTunnel(client, label, scopes) {
  const all = await client.listTunnels(undefined, undefined, { includePorts: true });
  const t = (all || []).find((x) => (x.labels || []).includes(label));
  if (!t) return null;
  return client.getTunnel({ tunnelId: t.tunnelId, clusterId: t.clusterId }, { tokenScopes: scopes, includePorts: true });
}

async function ensureHubTunnel(client, label, port, log) {
  const { TunnelAccessScopes } = loadSdk().contracts;
  let t = await findTunnel(client, label, [TunnelAccessScopes.Host]);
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

async function hostTunnel({ tokenSource, label, port, log, version, onStatus }) {
  const { TunnelRelayTunnelHost } = loadSdk().conns;
  const client = managementClient(tokenSource, version);
  const t = await ensureHubTunnel(client, label, port, log);
  const host = new TunnelRelayTunnelHost(client);
  host.connectionStatusChanged((e) => { try { if (onStatus) onStatus(e.status, e.previousStatus); } catch { /* ignore */ } });
  try { await host.connect(t); } catch (e) { try { host.dispose(); } catch { /* ignore */ } throw e; }
  return { tunnelId: `${t.tunnelId}.${t.clusterId}`, dispose: () => { try { host.dispose(); } catch { /* ignore */ } } };
}

async function connectClient({ tokenSource, label, port, version }) {
  const { contracts: { TunnelAccessScopes }, conns: { TunnelRelayTunnelClient } } = loadSdk();
  const client = managementClient(tokenSource, version);
  const t = await findTunnel(client, label, [TunnelAccessScopes.Connect]);
  if (!t) throw new Error(`hub tunnel "${label}" not found (no hub has been started yet)`);
  const tc = new TunnelRelayTunnelClient(client);
  tc.acceptLocalConnectionsForForwardedPorts = false; // never open a local port on this machine
  let stream;
  try {
    await tc.connect(t);
    await tc.waitForForwardedPort(port);
    stream = await tc.connectToForwardedPort(port);
  } catch (e) { try { tc.dispose(); } catch { /* ignore */ } throw e; }
  // After the SDK re-establishes a session the forwarded stream is dead: close it so the caller reconnects at once.
  tc.connectionStatusChanged((e) => {
    if ((e.previousStatus === 'connecting' && e.status === 'connected') || e.status === 'disconnected') { try { stream.destroy(); } catch { /* ignore */ } }
  });
  return { stream, via: 'tunnel', dispose: () => { try { stream.destroy(); } catch { /* ignore */ } try { tc.dispose(); } catch { /* ignore */ } } };
}

module.exports = { TokenSource, managementClient, findTunnel, ensureHubTunnel, hostTunnel, connectClient, loadSdk };
