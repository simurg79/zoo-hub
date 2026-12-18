'use strict';
const { until, sleep, quiet } = require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const net = require('net'); const os = require('os'); const path = require('path');
const { randomUUID } = require('crypto');
const tunnel = require('../src/tunnel');
const { HubRole } = require('../src/hub');
const { HubLink, MachineLink } = require('../src/uplink');
const { buildTree, statusText, machineStatusText } = require('../src/tree');
const { SCHEMA, ndjson } = require('../src/protocol');

let nextPort = 46000 + Math.floor(Math.random() * 800);
const port = () => nextPort++;
const NO_HOST = 'No hosts are currently accepting connections for the tunnel.';

/** In-memory Dev Tunnels relay. A token header `port:<n>` tells the fake host which local hub port it forwards. */
function fakeRelay() {
  const relay = { tunnels: [], host: null, hostOptions: [], clientConnects: 0, lookupError: null, connectError: null, hangConnect: false, created: 0 };
  class ManagementClient {
    constructor(agent, version, getToken) { this.getToken = getToken; }
    async listTunnels() { await this.getToken(); if (relay.lookupError) throw new Error(relay.lookupError); return relay.tunnels.map((t) => ({ ...t })); }
    async getTunnel(ref) { return relay.tunnels.find((t) => t.tunnelId === ref.tunnelId) || null; }
    async createTunnel(t) { relay.tunnels.push({ ...t, tunnelId: `t${++relay.created}`, clusterId: 'c', created: new Date(Date.now() + relay.created) }); }
    async createTunnelPort(t, p) { relay.tunnels.find((x) => x.tunnelId === t.tunnelId).ports.push(p); }
  }
  class Host {
    constructor() { this.listeners = []; }
    connectionStatusChanged(listener) { this.listeners.push(listener); }
    async connect(t, options) {
      const header = await this.clientToken();
      relay.hostOptions.push(options);
      if (relay.host) relay.host.drop(); // one host per tunnel: the new host displaces the old one
      const self = this;
      relay.host = { tunnelId: t.tunnelId, port: Number(/port:(\d+)/.exec(header)[1]), self, drop() { if (relay.host && relay.host.self === self) relay.host = null; self.emit('disconnected'); } };
    }
    emit(status) { for (const listener of this.listeners) listener({ status }); }
    dispose() { if (relay.host && relay.host.self === this) relay.host = null; }
  }
  class RelayClient {
    connectionStatusChanged() {}
    async connect(t) {
      relay.clientConnects++;
      if (relay.hangConnect) await new Promise(() => {});
      if (relay.connectError) throw new Error(relay.connectError);
      if (!relay.host || relay.host.tunnelId !== t.tunnelId) throw new Error(NO_HOST);
      this.target = relay.host.port;
    }
    async waitForForwardedPort() {}
    connectToForwardedPort() {
      return new Promise((resolve, reject) => { const s = net.connect({ port: this.target, host: '127.0.0.1' }); s.once('connect', () => resolve(s)); s.once('error', reject); });
    }
    dispose() {}
  }
  const sdk = {
    mgmt: { TunnelManagementHttpClient: ManagementClient, ManagementApiVersions: { Version20230927preview: 'v' } },
    contracts: { TunnelAccessScopes: { Host: 'host', Connect: 'connect' } },
    conns: {
      TunnelRelayTunnelHost: class extends Host { constructor(client) { super(); this.clientToken = client.getToken; } },
      TunnelRelayTunnelClient: RelayClient,
    },
  };
  tunnel.setSdkForTests(sdk);
  return relay;
}

const tokens = (hubPort, delayMs = 0) => ({ lastError: null, lastSource: 'test', getHeader: async () => { if (delayMs) await sleep(delayMs); return `Bearer port:${hubPort}`; } });
const hub = (o) => new HubRole({ log: quiet, useTunnel: true, version: 't', tunnelLabel: 'zh-test', answerTimeoutMs: 300, hostBackoffMs: 100, ...o });
const relayUplink = (hubPort, machineId) => new HubLink({
  log: quiet, identity: { machineId, machineLabel: machineId, host: machineId }, getWindows: () => [], port: hubPort, useTunnel: true,
  tokenSource: tokens(hubPort), tunnelLabel: 'zh-test', heartbeatMs: 5000, version: 't', firstBackoffMs: 50, maxBackoffMs: 200,
});
/** A port that accepts relay streams and answers each hello with `reply` (or never). */
function fakePeer(reply) {
  const server = net.createServer((sock) => { sock.on('error', () => {}); const write = ndjson(sock, () => { if (reply) write(reply); }); });
  const peerPort = port();
  return new Promise((resolve) => server.listen(peerPort, '127.0.0.1', () => resolve({ port: peerPort, close: () => server.close() })));
}
const hostOn = (relay, tunnelId, hostPort) => { relay.host = { tunnelId, port: hostPort, self: null, drop() {} }; };
const seedTunnel = (relay, extra = {}) => { const t = { tunnelId: `seed${relay.tunnels.length}`, clusterId: 'c', labels: ['zh-test'], ports: [], created: new Date(), ...extra }; relay.tunnels.push(t); return t; };

test.afterEach(() => tunnel.setSdkForTests(null));

test('tunnel pick: oldest created, then lowest id; a tunnel without created sorts last', () => {
  const all = [
    { tunnelId: 'b', labels: ['x'], created: new Date(2000) }, { tunnelId: 'a', labels: ['x'], created: new Date(2000) },
    { tunnelId: 'c', labels: ['x'] }, { tunnelId: 'z', labels: ['y'], created: new Date(1) },
  ];
  assert.deepEqual(tunnel.pickTunnel(all, 'x'), { tunnel: all[1], count: 3 });
  assert.equal(tunnel.pickTunnel([{ tunnelId: 'c', labels: ['x'] }, { tunnelId: 'd', labels: ['x'], created: new Date(5) }], 'x').tunnel.tunnelId, 'd');
  assert.equal(tunnel.pickTunnel([], 'x').tunnel, null);
});

test('duplicate labels: hub and uplink pick the same tunnel; the hub logs the duplicates once and creates none', async () => {
  const relay = fakeRelay();
  seedTunnel(relay, { tunnelId: 'newer', created: new Date(Date.now() + 1000) });
  seedTunnel(relay, { tunnelId: 'older', created: new Date(Date.now() - 1000) });
  const lines = [];
  const hubPort = port();
  const a = hub({ port: hubPort, tokenSource: tokens(hubPort), machineLabel: 'A', log: { ...quiet, info: (m) => lines.push(m) } });
  a.start();
  const uplink = relayUplink(hubPort, 'm1'); uplink.relayOnly = true;
  try {
    await until(() => a.tunnel.state === 'hosting', 3000, 'hosting');
    assert.equal(relay.host.tunnelId, 'older');
    assert.equal(relay.tunnels.length, 2, 'no tunnel created while one exists');
    assert.equal(lines.filter((l) => /2 tunnels carry label zh-test; using older/.test(l)).length, 1);
    uplink.start();
    await until(() => uplink.state === 'connected', 3000, 'uplink on the same tunnel');
  } finally { uplink.stop(); a.stop(); }
});

test('connectClient: tunnel not found and the relay "no host" error are no-hub results', async () => {
  const relay = fakeRelay();
  const ts = tokens(1);
  await assert.rejects(tunnel.connectClient({ tokenSource: ts, label: 'zh-test', port: 1 }), (e) => e.noHub === true && /not found/.test(e.message));
  seedTunnel(relay);
  await assert.rejects(tunnel.connectClient({ tokenSource: ts, label: 'zh-test', port: 1 }), (e) => e.noHub === true && /No hosts/.test(e.message));
  relay.connectError = 'socket hang up';
  await assert.rejects(tunnel.connectClient({ tokenSource: ts, label: 'zh-test', port: 1 }), (e) => !e.noHub);
});

test('probe with no tunnel hosts at once, with enableReconnect false; a hosting hub never probes', async () => {
  const relay = fakeRelay();
  const hubPort = port();
  const a = hub({ port: hubPort, tokenSource: tokens(hubPort), machineLabel: 'A' });
  a.start();
  try {
    await until(() => a.tunnel.state === 'hosting', 3000, 'hosting');
    assert.equal(relay.tunnels.length, 1, 'created the tunnel when none existed');
    assert.deepEqual(relay.hostOptions, [{ enableReconnect: false }]);
    const probes = relay.clientConnects;
    await sleep(800);
    assert.equal(relay.clientConnects, probes, 'no probe while hosting');
  } finally { a.stop(); }
});

test('two hubs: the second refuses, shows the owner only, rejects local uplinks with notOwner; takeover moves the hub', async () => {
  const relay = fakeRelay();
  const portA = port(); const portB = port();
  const a = hub({ port: portA, tokenSource: tokens(portA), machineLabel: 'Hub-A' });
  const notifiedA = []; a.on('notify', (items) => notifiedA.push(...items));
  a.start();
  await until(() => a.tunnel.state === 'hosting', 3000, 'A hosting');
  const b = hub({ port: portB, tokenSource: tokens(portB), machineLabel: 'Hub-B' });
  const notifiedB = []; b.on('notify', (items) => notifiedB.push(...items));
  b.start();
  // B's local uplink: tries B's port directly, then the relay (which reaches whoever hosts).
  const localB = relayUplink(portB, 'machine-b');
  const localA = relayUplink(portA, 'machine-a');
  localB.tokenSource = tokens(portB);
  try {
    await until(() => b.tunnel.state === 'owned-elsewhere', 3000, 'B refused');
    assert.equal(b.tunnel.owner, 'Hub-A');
    assert.notEqual(relay.host.port, portB);
    const roots = buildTree(b.snapshot(), {});
    assert.deepEqual(roots.map((r) => r.item.label), ['Hub runs on Hub-A: this computer is not hosting']);
    assert.equal(roots[0].item.command.command, 'zooHub.takeOverHub');
    assert.match(statusText(b.snapshot()).text, /Hub runs on Hub-A/);
    localB.start();
    await until(() => localB.state === 'connected' && localB.via === 'tunnel', 3000, 'B uplink reached A through the relay without a 5-minute wait');
    assert.ok(a.model.machines.has('machine-b'));
    assert.equal(b.model.machines.size, 0);
    assert.deepEqual(notifiedB, []);

    localA.start();
    await until(() => localA.state === 'connected' && localA.via === 'direct', 3000, 'A local uplink direct');
    // Queue a deferred alert on A so stepping down proves pending alerts are cleared and never released.
    const alertNow = Date.now();
    a.onTransitions(a.model.window('machine-a', {
      windowId: 'w-pending', workspace: '/proj',
      tasks: [{ taskId: 't-pending', state: 'needs_answer', title: 'Pending question', detail: 'Pick one', stateSince: alertNow, alertAfter: alertNow + 5000 }],
    }, 0, alertNow));
    assert.equal(a.pending.size, 1, 'deferred alert queued on A before takeover');
    assert.deepEqual(notifiedA, []);

    // Takeover fails cleanly when the relay is unreachable and leaves B refused.
    relay.connectError = 'relay unreachable';
    await assert.rejects(() => b.takeOver(), /relay unreachable/);
    assert.equal(b.tunnel.state, 'owned-elsewhere');
    relay.connectError = null;

    assert.equal(await b.takeOver(), 'hosting');
    await until(() => b.tunnel.state === 'hosting', 3000, 'B hosts after takeover');
    await until(() => a.tunnel.state === 'owned-elsewhere', 3000, 'A stepped down');
    assert.equal(a.tunnel.owner, 'Hub-B');
    assert.equal(a.model.machines.size, 0, 'A cleared its model');
    assert.equal(a.pending.size, 0, 'A cleared pending alerts on step-down');
    a.sweep(alertNow + 10000, 10000);
    assert.deepEqual(notifiedA, [], 'stepped-down hub releases no alert');
    await until(() => localA.state === 'connected' && localA.via === 'tunnel', 5000, 'A uplink moved to the relay');
    assert.ok(b.model.machines.has('machine-a'));
    assert.equal(await b.takeOver(), 'already');

    b.stop();
    await sleep(800);
    assert.equal(a.tunnel.state, 'owned-elsewhere', 'A never hosts again by itself');
  } finally { localA.stop(); localB.stop(); a.stop(); b.stop(); }
});

test('takeover confirmed in a viewer window reaches the refused host', async () => {
  const relay = fakeRelay();
  const portB = port();
  const owner = await fakePeer({ type: 'hubInfo', owner: 'Hub-A' });
  seedTunnel(relay, { tunnelId: 'only' }); hostOn(relay, 'only', owner.port);
  const b = hub({ port: portB, tokenSource: tokens(portB), machineLabel: 'Hub-B' });
  b.start();
  const viewer = hub({ port: portB, tokenSource: tokens(portB), machineLabel: 'Hub-B' });
  try {
    await until(() => b.tunnel.state === 'owned-elsewhere', 3000, 'refused');
    viewer.start();
    await until(() => viewer.role === 'viewer' && viewer.viewerWrite, 3000, 'viewer');
    // The old hub went silent meanwhile: no answer is a no-hub result, so the host hosts at once.
    owner.close(); relay.host = null;
    assert.equal(await viewer.takeOver(), 'sent');
    await until(() => b.tunnel.state === 'hosting', 3000, 'host took over');
  } finally { viewer.stop(); b.stop(); owner.close(); }
});

test('answers: a schema reject counts as an answer; a slow sign-in and lookup then an answer does not host', async () => {
  const relay = fakeRelay();
  seedTunnel(relay, { tunnelId: 'only' });
  const rejecting = await fakePeer({ type: 'reject', reason: 'schema', hubSchema: SCHEMA + 1 });
  hostOn(relay, 'only', rejecting.port);
  const p1 = port();
  const b = hub({ port: p1, tokenSource: tokens(p1) });
  b.start();
  try {
    await until(() => b.tunnel.state === 'owned-elsewhere', 3000, 'reject is an answer');
    assert.equal(b.tunnel.owner, 'a hub on another Zoo Hub version');
  } finally { b.stop(); rejecting.close(); }

  const answering = await fakePeer({ type: 'hubInfo', owner: 'Hub-A' });
  hostOn(relay, 'only', answering.port);
  const p2 = port();
  const slow = hub({ port: p2, tokenSource: tokens(p2, 700), answerTimeoutMs: 300 });
  slow.start();
  try {
    await until(() => slow.tunnel.state === 'owned-elsewhere', 5000, 'slow token still sees the answer');
    assert.equal(slow.tunnel.owner, 'Hub-A');
  } finally { slow.stop(); answering.close(); }
});

test('no answer within answerTimeoutMs after the relay connects hosts at once', async () => {
  const relay = fakeRelay();
  seedTunnel(relay, { tunnelId: 'only' });
  const silent = await fakePeer(null);
  hostOn(relay, 'only', silent.port);
  const p = port();
  const b = hub({ port: p, tokenSource: tokens(p) });
  b.start();
  try {
    await until(() => b.tunnel.state === 'hosting', 3000, 'hosted after the answer timeout');
    assert.equal(relay.host.port, p);
  } finally { b.stop(); silent.close(); }
});

test('prober failures retry the probe and never host; a no-host result then hosts', async () => {
  for (const fail of ['lookup', 'connect', 'bound']) {
    const relay = fakeRelay();
    seedTunnel(relay, { tunnelId: 'only' });
    if (fail === 'lookup') relay.lookupError = 'management API unreachable';
    if (fail === 'connect') relay.connectError = 'socket hang up';
    if (fail === 'bound') relay.hangConnect = true;
    const p = port();
    const b = hub({ port: p, tokenSource: tokens(p), connectTimeoutMs: 200 });
    b.start();
    try {
      await until(() => b.tunnel.state === 'error', 3000, `${fail}: error state`);
      await sleep(600);
      assert.equal(relay.host, null, `${fail}: never hosted`);
      if (fail !== 'lookup') assert.ok(relay.clientConnects >= 2, `${fail}: probe retried`);
      relay.lookupError = null; relay.connectError = null; relay.hangConnect = false;
      await until(() => b.tunnel.state === 'hosting', 3000, `${fail}: no-host result hosts`);
    } finally { b.stop(); }
  }
});

test('host drop: connecting at once, hub disconnected with no Late machine, then re-host; coming back to another hub steps down', async () => {
  const relay = fakeRelay();
  const portA = port(); const portC = port(); const portD = port();
  const a = hub({ port: portA, tokenSource: tokens(portA), machineLabel: 'Hub-A', hostBackoffMs: 300 });
  a.start();
  try {
    await until(() => a.tunnel.state === 'hosting', 3000, 'hosting');
    const t0 = Date.now();
    a.model.hello('M', { heartbeatMs: 5000, machineLabel: 'M' }, t0);
    relay.host.drop();
    assert.equal(a.tunnel.state, 'connecting', 'leaves hosting at once');
    for (let iter = 1; iter <= 60; iter++) a.sweep(t0 + iter * 1000, iter * 1000);
    const snap = a.snapshot();
    assert.equal(snap.hubDisconnected, true);
    assert.equal(snap.machines[0].status, 'online');
    assert.equal(buildTree(snap, {}).filter((r) => /Hub disconnected/.test(r.item.label)).length, 1);
    await until(() => a.tunnel.state === 'hosting', 3000, 're-hosted after no answer');
    assert.equal(relay.hostOptions.length, 2);

    relay.host.drop();
    const c = hub({ port: portC, tokenSource: tokens(portC), machineLabel: 'Hub-C' });
    const silent = await fakePeer(null);
    const d = hub({ port: portD, tokenSource: tokens(portD), machineLabel: 'Hub-D', answerTimeoutMs: 80 });
    c.start();
    try {
      await until(() => c.tunnel.state === 'hosting', 3000, 'C hosts while A is down');
      await until(() => a.tunnel.state === 'owned-elsewhere', 3000, 'A came back and stepped down');
      assert.equal(a.tunnel.owner, 'Hub-C');
      // Displacement without a takeover hello: D sees no answer, hosts and displaces C, which probes and steps down.
      relay.host.port = silent.port;
      d.start();
      await until(() => d.tunnel.state === 'hosting', 3000, 'D hosted after silent probe');
      await until(() => c.tunnel.state === 'owned-elsewhere', 3000, 'displaced C stepped down');
      assert.equal(c.tunnel.owner, 'Hub-D');
    } finally { d.stop(); c.stop(); silent.close(); }
  } finally { a.stop(); }
});

test('back-off: 1, 2, 4 ... to the cap; reset on welcome and on retry; incompatible keeps its own wait', async () => {
  const defaults = new HubLink({ log: quiet, identity: { machineId: 'd' }, getWindows: () => [], port: port(), useTunnel: false });
  assert.equal(defaults.firstBackoffMs, 1000, 'default first wait is 1 s');
  assert.equal(defaults.maxBackoffMs, 2 * 60000, 'default cap is 2 minutes');
  assert.equal(defaults.backoff, 1000);

  const link = new HubLink({ log: quiet, identity: { machineId: 'x' }, getWindows: () => [], port: port(), useTunnel: false, firstBackoffMs: 10, maxBackoffMs: 80 });
  link.start();
  try {
    await until(() => link.waits.length >= 6, 6000, 'waits');
    assert.deepEqual(link.waits.slice(0, 6), [10, 20, 40, 80, 80, 80]);
    assert.equal(link.state, 'waiting');
    link.resetBackoff();
    const before = link.waits.length;
    await until(() => link.waits.length > before, 1500, 'next wait');
    assert.equal(link.waits[before], 10);
  } finally { link.stop(); }

  const hubPort = port();
  const real = new HubRole({ log: quiet, port: hubPort, useTunnel: false, version: 't' });
  real.start();
  await until(() => real.role === 'host', 3000, 'host');
  const welcomed = new HubLink({ log: quiet, identity: { machineId: 'w', machineLabel: 'w' }, getWindows: () => [], port: hubPort, useTunnel: false, firstBackoffMs: 10, heartbeatMs: 5000 });
  welcomed.backoff = 640;
  welcomed.start();
  try {
    await until(() => welcomed.state === 'connected', 3000, 'connected');
    assert.equal(welcomed.backoff, 10, 'welcome resets the wait');
  } finally { welcomed.stop(); real.stop(); }

  const rejecting = await fakePeer({ type: 'reject', reason: 'schema', hubSchema: SCHEMA + 1 });
  const old = new HubLink({ log: quiet, identity: { machineId: 'o' }, getWindows: () => [], port: rejecting.port, useTunnel: false, firstBackoffMs: 10 });
  old.start();
  try {
    await until(() => old.state === 'incompatible', 3000, 'incompatible');
    await sleep(200);
    assert.deepEqual(old.waits, [], 'incompatible uses its 5-minute wait, not the back-off');
    old.resetBackoff();
    await sleep(100);
    assert.equal(old.state, 'incompatible', 'retry does not cut the incompatible wait');
  } finally { old.stop(); rejecting.close(); }
});

test('sign-in: a failing token gives signin; while connected the hub shows sign-in needed with no alert, cleared on recovery', async () => {
  const relay = fakeRelay();
  const signedOut = { lastError: 'Azure CLI: run az login', getHeader: async () => { throw new Error('sign-in needed (Azure CLI: run az login)'); } };
  const failing = new HubLink({ log: quiet, identity: { machineId: 's' }, getWindows: () => [], port: port(), useTunnel: true, tokenSource: signedOut, tunnelLabel: 'zh-test', firstBackoffMs: 50 });
  failing.relayOnly = true;
  failing.start();
  try {
    await until(() => failing.state === 'signin', 3000, 'signin state');
    assert.match(failing.lastError, /sign-in needed/);
  } finally { failing.stop(); }

  const hubPort = port();
  const a = hub({ port: hubPort, tokenSource: tokens(hubPort), machineLabel: 'Hub-A' });
  const notified = []; a.on('notify', (items) => notified.push(...items));
  a.start();
  await until(() => a.tunnel.state === 'hosting', 3000, 'hosting');
  let broken = false;
  const machineTokens = { lastError: null, getHeader: async () => { if (broken) throw new Error('sign-in needed (token expired)'); return `Bearer port:${hubPort}`; } };
  const uplink = new HubLink({ log: quiet, identity: { machineId: 'm-sign', machineLabel: 'Signer' }, getWindows: () => [], port: hubPort, useTunnel: true, tokenSource: machineTokens, tunnelLabel: 'zh-test', heartbeatMs: 5000, tokenCheckMs: 50 });
  uplink.relayOnly = true;
  uplink.start();
  try {
    await until(() => uplink.state === 'connected', 3000, 'connected through the relay');
    broken = true;
    await until(() => uplink.state === 'signin', 2000, 'signin while connected');
    await until(() => a.model.machines.get('m-sign').signInNeeded === true, 2000, 'hub flag');
    a.schedulePublish(0); await sleep(50);
    const machine = buildTree(a.snapshot(), {}).find((r) => r.item.label === 'Signer');
    assert.match(machine.item.description, /sign-in needed/);
    assert.equal(machine.item.iconPath.id, 'key');
    assert.match(machine.item.tooltip.value, /az login/);
    assert.deepEqual(notified, [], 'no pop-up or toast');
    broken = false;
    uplink.resetBackoff(); // what a successful zooHub.signIn does
    await until(() => uplink.state === 'connected', 2000, 'cleared locally');
    await until(() => a.model.machines.get('m-sign').signInNeeded === false, 2000, 'cleared on the hub');
  } finally { uplink.stop(); a.stop(); }
});

test('relay drop: a stream the hub closes sends the uplink back to waiting', async () => {
  fakeRelay();
  const hubPort = port();
  const a = hub({ port: hubPort, tokenSource: tokens(hubPort) });
  a.start();
  await until(() => a.tunnel.state === 'hosting', 3000, 'hosting');
  const uplink = relayUplink(hubPort, 'drop'); uplink.relayOnly = true; uplink.firstBackoffMs = 2000; uplink.backoff = 2000;
  uplink.start();
  try {
    await until(() => uplink.state === 'connected', 3000, 'connected');
    for (const s of a.owners.values()) s.destroy();
    await until(() => uplink.state === 'waiting', 2000, 'waiting after the drop');
  } finally { uplink.stop(); a.stop(); }
});

test('machine status item: four states with text, tooltip and click target', () => {
  assert.deepEqual(machineStatusText({ state: 'connected' }, true), { text: '$(check) Zoo Hub', tooltip: 'Zoo Hub: this machine is connected', command: 'zooHub.status' });
  const waiting = machineStatusText({ state: 'waiting', detail: 'hub tunnel "zoohub-ext" not found' }, false);
  assert.equal(waiting.text, '$(sync~spin) Zoo Hub: waiting');
  assert.match(waiting.tooltip, /not found[\s\S]*Roo Code not found in this window/);
  const signin = machineStatusText({ state: 'signin', detail: 'sign-in needed (token expired)' }, true);
  assert.equal(signin.text, '$(key) Zoo Hub: sign in');
  assert.equal(signin.command, 'zooHub.signIn');
  const incompatible = machineStatusText({ state: 'incompatible', detail: 'the hub uses schema 9' }, true);
  assert.equal(incompatible.text, '$(warning) Zoo Hub: incompatible');
  assert.match(incompatible.tooltip, /schema 9/);
  assert.equal(machineStatusText(null, true).text, '$(sync~spin) Zoo Hub: waiting');
});

test('member windows mirror the uplink link state and send retry on sign-in', async () => {
  const rejecting = await fakePeer({ type: 'reject', reason: 'schema', hubSchema: SCHEMA + 1 });
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\zh-test-${randomUUID()}` : path.join(os.tmpdir(), `zh-${randomUUID().slice(0, 8)}.sock`);
  const make = () => new MachineLink({ log: quiet, pipe, identity: { machineId: 'mm', machineLabel: 'mm' }, getOwnWindow: () => null, hubOptions: { port: rejecting.port, useTunnel: false, heartbeatMs: 5000 } });
  const leader = make(); const member = make();
  leader.start();
  try {
    await until(() => leader.role === 'uplink', 3000, 'uplink');
    member.start();
    await until(() => member.role === 'member', 3000, 'member');
    assert.ok(['waiting', 'incompatible'].includes(member.link().state));
    await until(() => member.link().state === 'incompatible', 3000, 'member mirrors incompatible');
    assert.match(member.link().detail, /schema/);
    let resets = 0; leader.hub.resetBackoff = () => { resets++; };
    member.retry();
    await until(() => resets === 1, 2000, 'retry reached the uplink');
  } finally { member.stop(); leader.stop(); rejecting.close(); }
});
