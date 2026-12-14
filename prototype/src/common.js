// Shared plumbing: Entra token via Azure CLI, Dev Tunnels management client, NDJSON framing.
import { exec } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';

const require = createRequire(import.meta.url);
const mgmt = require('@microsoft/dev-tunnels-management');
const contracts = require('@microsoft/dev-tunnels-contracts');
const conns = require('@microsoft/dev-tunnels-connections');

export const { TunnelManagementHttpClient, ManagementApiVersions } = mgmt;
export const { TunnelAccessScopes } = contracts;
export const { TunnelRelayTunnelHost, TunnelRelayTunnelClient } = conns;

export const HUB_LABEL = 'zoohub';          // label used to find the hub's tunnel
export const HUB_PORT = 47110;              // TCP port the hub listens on (localhost only)
const DEVTUNNELS_RESOURCE = '46da2f7e-b5ef-422a-88d4-2a7f9de6a0b2'; // Dev Tunnels first-party app (prod)

export const log = (who, ...a) => console.log(new Date().toISOString().slice(11, 23), `[${who}]`, ...a);

// ---- Entra token from Azure CLI (silent; az refreshes its own refresh token) ----
let cached = null;
export function getToken() {
  if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return Promise.resolve(cached.header);
  return new Promise((resolve, reject) => {
    // Constant command string (no user input) run through the shell: needed for az.cmd on Windows and
    // avoids Node's DEP0190 warning about args arrays combined with shell:true.
    exec(`az account get-access-token --resource ${DEVTUNNELS_RESOURCE} -o json`,
      { windowsHide: true, timeout: 60_000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`az token failed: ${(stderr || err.message).toString().slice(0, 300)}`));
        const j = JSON.parse(stdout);
        const exp = j.expires_on ? Number(j.expires_on) * 1000 : Date.parse(j.expiresOn);
        cached = { header: `Bearer ${j.accessToken}`, expiresAt: exp };
        resolve(cached.header);
      });
  });
}

export function managementClient() {
  return new TunnelManagementHttpClient(
    { name: 'zoohub-proto', version: '0.1.0' },
    ManagementApiVersions.Version20230927preview,
    () => getToken(),
  );
}

/** Find the hub tunnel by label and fetch it with the access tokens for the given scopes. */
export async function findHubTunnel(client, scopes) {
  const all = await client.listTunnels(undefined, undefined, { includePorts: true });
  const t = (all || []).find((x) => (x.labels || []).includes(HUB_LABEL));
  if (!t) return null;
  return client.getTunnel({ tunnelId: t.tunnelId, clusterId: t.clusterId }, { tokenScopes: scopes, includePorts: true });
}

// ---- newline-delimited JSON over any Duplex/socket ----
// onMessage(obj, sizeBytes); returns a writer that sends obj and returns the bytes written.
export function ndjson(stream, onMessage) {
  let buf = '';
  stream.setEncoding?.('utf8');
  stream.on('data', (chunk) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let obj; try { obj = JSON.parse(line); } catch { continue; }
      onMessage(obj, Buffer.byteLength(line) + 1);
    }
  });
  return (obj) => { const s = JSON.stringify(obj) + '\n'; stream.write(s); return Buffer.byteLength(s); };
}

export const hostname = () => os.hostname();
