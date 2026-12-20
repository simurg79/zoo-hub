'use strict';
const { until } = require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');
const vscode = require('vscode');

const isWindows = process.platform === 'win32';
// A unique user name keeps activation off the real per-user pipe.
const testUser = `zh-${randomUUID().slice(0, 12)}`;
os.userInfo = () => ({ username: testUser });
const toast = require('../src/toast');
const toasts = [];
toast.showToast = (text) => toasts.push(text);

function setup(withRoo = true) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zoohub-act-'));
  process.env.LOCALAPPDATA = path.join(tmp, 'local');
  process.env.ZOOHUB_NO_TUNNEL = '1';
  fs.mkdirSync(path.join(process.env.LOCALAPPDATA, 'ZooHub'), { recursive: true });
  vscode.__state.config['zooHub.hubPort'] = 47960 + Math.floor(Math.random() * 30);
  vscode.__state.messages.length = 0;
  const api = new EventEmitter(); api.getCurrentTaskStack = () => [];
  if (withRoo) vscode.__state.extensions['RooVeterinaryInc.roo-cline'] = { isActive: true, exports: api, packageJSON: { version: '3.53.7' } };
  else delete vscode.__state.extensions['RooVeterinaryInc.roo-cline'];
  const globalStorage = path.join(tmp, 'globalStorage');
  const store = new Map();
  const ctx = (extensionKind = vscode.ExtensionKind.UI) => ({
    subscriptions: [], globalStorageUri: { fsPath: path.join(globalStorage, 'simurg79.zoo-hub') },
    extension: { packageJSON: { version: '0.1.0' }, extensionKind },
    globalState: { get: (k, d) => (store.has(k) ? store.get(k) : d), update: (k, v) => { store.set(k, v); return Promise.resolve(); } },
  });
  return { tmp, api, globalStorage, ctx };
}

test('activate(): beacon reports live Roo tasks and saved-file tasks; on Windows the hub tree and status bar show them', async () => {
  const { api, globalStorage, ctx } = setup();
  if (isWindows) fs.writeFileSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'hub.enabled'), 'test');
  const tab = path.join(globalStorage, 'rooveterinaryinc.roo-cline', 'tasks', 'tab1');
  fs.mkdirSync(tab, { recursive: true });
  fs.writeFileSync(path.join(tab, 'ui_messages.json'), JSON.stringify([{ ts: Date.now() - 2000, type: 'say', say: 'text', text: 'Tab task: tune autovacuum' }, { ts: Date.now() - 1000, type: 'say', say: 'completion_result', text: 'Done' }]));
  fs.writeFileSync(path.join(tab, 'history_item.json'), JSON.stringify({ workspace: '/work/tabs' }));
  const ext = require('../src/extension');
  toasts.length = 0;
  await ext.activate(ctx());
  try {
    await until(() => fs.existsSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'machine-id')), 2000, 'machine id');
    assert.equal(fs.readFileSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'machine-id'), 'utf8').length, 32);
    if (!isWindows) {
      assert.notEqual(vscode.__state.contexts['zooHub.hubEnabled'], true, 'the hub role starts only in local Windows windows');
      await until(() => vscode.__state.commands.has('zooHub.status'), 2000, 'commands');
      return;
    }
    await until(() => vscode.__state.contexts['zooHub.hubEnabled'] === true, 2000, 'hub context set');
    api.emit('taskCreated', 'live1');
    api.emit('message', { taskId: 'live1', action: 'created', message: { ts: Date.now(), type: 'say', say: 'text', text: 'Investigate checkpoint stall' } });
    api.emit('message', { taskId: 'live1', action: 'created', message: { ts: Date.now(), type: 'ask', ask: 'command', text: 'pg_ctl restart' } });
    api.emit('taskInteractive', 'live1');
    const provider = vscode.__state.treeProviders['zooHub.tasks'];
    const flat = () => JSON.stringify(provider.getChildren().map((r) => [r.item.label, r.item.description, (r.children || []).map((w) => [w.item.label, w.item.description, (w.children || []).map((t) => [t.item.label, t.item.description])])]));
    await until(() => /Investigate checkpoint stall/.test(flat()) && /tune autovacuum/.test(flat()), 10000, 'live and saved-file tasks in the hub tree');
    const text = flat();
    assert.match(text, /Needs approval|approval/i, text);
    assert.match(text, /from saved task files/, text);
    const liveTaskNode = provider.getChildren().flatMap((m) => m.children || []).flatMap((w) => w.children || []).find((t) => /Investigate checkpoint stall/.test(t.item.label));
    assert.ok(liveTaskNode && liveTaskNode.item.command && liveTaskNode.item.command.command === 'zooHub.showTask');
    vscode.__state.shownDocuments.length = 0;
    vscode.__state.webviewPanels.length = 0;
    await vscode.commands.executeCommand(liveTaskNode.item.command.command, ...liveTaskNode.item.command.arguments);
    assert.equal(vscode.__state.shownDocuments.length, 0, 'an approval opens the answer panel, not a document');
    assert.equal(vscode.__state.webviewPanels.length, 1);
    const view = vscode.__state.webviewPanels[0].lastView();
    assert.equal(view.title, 'Investigate checkpoint stall');
    assert.equal(view.approval, true);
    assert.match(view.detail, /pg_ctl restart/);
    assert.equal(liveTaskNode.item.contextValue, 'task-answerable');
    assert.equal(view.enabled, true, view.reason);
    vscode.__state.webviewPanels[0].dispose();
    const contentProvider = vscode.__state.contentProviders['zoohub-task'];
    const changedUris = [];
    const changeSub = contentProvider.onDidChange((uri) => changedUris.push(uri.toString()));
    try {
      const baseDetail = { title: 'Question task', state: 'Question', taskState: 'needs_answer', machine: 'box', folder: '/work', taskId: 'q-refresh' };
      await vscode.commands.executeCommand('zooHub.showTask', { ...baseDetail, detail: 'First question?', suggestions: [{ answer: 'Option A', mode: null }] });
      assert.equal(changedUris.length, 1);
      assert.equal(changedUris[0], 'zoohub-task:/q-refresh');
      assert.match(vscode.__state.shownDocuments[0].getText(), /First question\?/);
      await vscode.commands.executeCommand('zooHub.showTask', { ...baseDetail, detail: 'Second question?', suggestions: [{ answer: 'Option B', mode: 'code' }] });
      assert.equal(changedUris.length, 2, 'second click fires onDidChange for the reused document URI');
      assert.equal(changedUris[1], 'zoohub-task:/q-refresh');
      const refreshedText = vscode.__state.shownDocuments[1].getText();
      assert.match(refreshedText, /Second question\?/);
      assert.match(refreshedText, /1\. Option B \(switches to mode: code\)/);
      assert.ok(!refreshedText.includes('First question?'), 'stale question is replaced');
    } finally { changeSub.dispose(); }
    const sb = vscode.__state.statusItems.filter((item) => item.command === 'zooHub.tasks.focus').pop();
    await until(() => /bell-dot\) 1/.test(sb.text), 3000, 'status bar attention count');
    await until(() => toasts.length >= 1, 3000, 'host toast');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(toasts.length, 1, JSON.stringify(toasts));
    await vscode.commands.executeCommand('zooHub.status');
    assert.ok(vscode.__state.messages.some(([, t]) => /This machine: uplink/.test(t)), JSON.stringify(vscode.__state.messages));
    assert.ok(vscode.__state.messages.some(([, text]) => /windows not seen yet are not listed/i.test(text)));
    api.emit('taskAskResponded', 'live1'); api.emit('taskActive', 'live1');
    await until(() => /check\) Roo/.test(sb.text), 3000, 'attention cleared after the answer');
  } finally { ext.deactivate(); }
});

test('activate(): a waiting auto-approvable ask gives one popup per hub window and one toast', {
  skip: !isWindows && 'the hub runs only in Windows windows',
}, async () => {
  const { api, ctx } = setup();
  fs.writeFileSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'hub.enabled'), 'test');
  api.getConfiguration = () => ({ autoApprovalEnabled: true, alwaysAllowFollowupQuestions: true, followupAutoApproveTimeoutMs: 300 });
  const extensionPath = require.resolve('../src/extension');
  const host = require(extensionPath);
  delete require.cache[extensionPath];
  const viewer = require(extensionPath);
  toasts.length = 0;
  try {
    await host.activate(ctx());
    const hostTree = vscode.__state.treeProviders['zooHub.tasks'];
    await until(() => hostTree.getChildren().some((root) => root.item.label === os.hostname()), 5000, 'host sees its beacon');
    const viewerApi = new EventEmitter();
    viewerApi.getCurrentTaskStack = () => [];
    vscode.__state.extensions['RooVeterinaryInc.roo-cline'].exports = viewerApi;
    await viewer.activate(ctx());
    const viewerTree = vscode.__state.treeProviders['zooHub.tasks'];
    await until(() => viewerTree.getChildren().some((root) => root.item.label === os.hostname()), 5000, 'viewer receives host state');

    const ask = (taskId, question) => {
      api.emit('taskCreated', taskId);
      api.emit('message', { taskId, message: { ts: Date.now(), type: 'ask', ask: 'followup', partial: false,
        text: JSON.stringify({ question, suggest: [{ answer: 'main' }] }) } });
    };
    const popups = () => vscode.__state.messages.filter(([, text]) => /waiting branch|answered branch/.test(text));
    const due = Date.now() + 300;
    // Only the window's active task is shown: the earlier ask leaves the task stack and must never alert.
    ask('answered', 'Which answered branch?');
    ask('waiting', 'Which waiting branch?');
    await until(() => hostTree.getChildren().some((root) => /1 needs you/.test(root.item.description)), 2500, 'the active ask reached the hub');
    assert.deepEqual(popups(), []);
    assert.deepEqual(toasts, []);
    await until(() => popups().length >= 2, 6500, 'both windows show the due alert');
    assert.ok(Date.now() >= due, 'alert was not early');
    assert.equal(popups().length, 2);
    assert.ok(popups().every(([, text]) => /waiting branch/.test(text)));
    assert.equal(toasts.length, 1);
    assert.match(toasts[0], /waiting branch/);
  } finally {
    viewer.deactivate();
    host.deactivate();
    delete require.cache[extensionPath];
  }
});

test('activate(): a viewer window shows the alert but never toasts', { skip: !isWindows && 'the hub runs only in Windows windows' }, async () => {
  const { api, ctx } = setup();
  fs.writeFileSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'hub.enabled'), 'test');
  const { HubRole } = require('../src/hub');
  const host = new HubRole({ log: { info() {}, warn() {}, error() {} }, port: vscode.__state.config['zooHub.hubPort'], useTunnel: false, version: '0.1.0' });
  host.start();
  await until(() => host.role === 'host', 3000, 'external host');
  const hostSeen = []; host.on('notify', (items) => hostSeen.push(...items));
  const ext = require('../src/extension');
  toasts.length = 0;
  await ext.activate(ctx());
  try {
    await until(() => vscode.__state.contexts['zooHub.hubEnabled'] === true, 2000, 'hub context set');
    await new Promise((r) => setTimeout(r, 1500));
    api.emit('taskCreated', 'v1');
    api.emit('message', { taskId: 'v1', action: 'created', message: { ts: Date.now(), type: 'say', say: 'text', text: 'Viewer case task' } });
    api.emit('message', { taskId: 'v1', action: 'created', message: { ts: Date.now(), type: 'ask', ask: 'command', text: 'ls' } });
    api.emit('taskInteractive', 'v1');
    await until(() => vscode.__state.messages.some(([, t]) => /Viewer case task/.test(t)), 10000, 'viewer shows the alert');
    assert.ok(hostSeen.some((n) => /Viewer case task/.test(n.text)), 'the alert came from the other window\'s hub');
    assert.deepEqual(toasts, [], 'a viewer never toasts');
    await vscode.commands.executeCommand('zooHub.status');
    assert.ok(vscode.__state.messages.some(([, t]) => /Rejected peers and windows needing a reload: run this in the window that hosts the hub/.test(t)), JSON.stringify(vscode.__state.messages));
  } finally { ext.deactivate(); host.stop(); }
});

test('activate(): a window without Roo still joins the machine link and reports no live tasks', async () => {
  const { ctx } = setup(false);
  const ext = require('../src/extension');
  await ext.activate(ctx());
  try {
    await until(() => vscode.__state.commands.has('zooHub.status'), 2000, 'commands');
    let ok = false;
    for (let iter = 0; iter < 60 && !ok; iter++) {
      vscode.__state.messages.length = 0;
      await vscode.commands.executeCommand('zooHub.status');
      ok = vscode.__state.messages.some(([, t]) => /This machine: uplink/.test(t));
      if (!ok) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(ok, JSON.stringify(vscode.__state.messages));
    assert.ok(vscode.__state.messages.some(([, t]) => /Roo Code here: not found/.test(t)));
  } finally { ext.deactivate(); }
});

test('activate(): configured label wins and a cleared label uses the hostname, not the tunnel name', async () => {
  const { MachineLink } = require('../src/uplink');
  const identities = [];
  const start = MachineLink.prototype.start;
  const ext = require('../src/extension');
  MachineLink.prototype.start = function () { identities.push(this.identity); };
  try {
    for (const remote of [undefined, 'wsl']) {
      for (const label of ['  My label  ', '']) {
        const { ctx } = setup(false);
        vscode.env.remoteName = remote;
        vscode.__state.config['zooHub.machineLabel'] = label;
        vscode.__state.config['zooHub.tunnelLabel'] = 'not-a-machine-name';
        await ext.activate(ctx(remote ? vscode.ExtensionKind.Workspace : vscode.ExtensionKind.UI));
        ext.deactivate();
      }
    }
    assert.deepEqual(identities.map(({ machineLabel }) => machineLabel), ['My label', os.hostname(), 'My label', os.hostname()]);
  } finally {
    ext.deactivate();
    MachineLink.prototype.start = start;
    vscode.env.remoteName = undefined;
    delete vscode.__state.config['zooHub.machineLabel'];
    delete vscode.__state.config['zooHub.tunnelLabel'];
  }
});

test('activate(): unsupported remote windows log, start nothing, show no status item, and only Show log works', async () => {
  for (const remote of ['ssh-remote', 'dev-container', 'tunnel', 'wsl']) {
    const { ctx } = setup();
    vscode.__state.statusItems.length = 0;
    vscode.env.remoteName = remote;
    const ext = require('../src/extension');
    try {
      await ext.activate(ctx(vscode.ExtensionKind.UI));
      assert.equal(fs.existsSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'machine-id')), false, `${remote}: nothing started`);
      assert.equal(vscode.__state.statusItems.length, 0, `${remote}: no status bar item in unsupported window`);
      for (const id of ['zooHub.status', 'zooHub.enableHub', 'zooHub.takeOverHub', 'zooHub.signIn', 'zooHub.refresh']) {
        vscode.__state.messages.length = 0;
        await vscode.commands.executeCommand(id);
        assert.match(vscode.__state.messages[0][1], /not supported/, `${remote} ${id}`);
      }
      if (remote === 'wsl') assert.match(vscode.__state.messages[0][1], /install Zoo Hub inside this WSL distribution/);
      vscode.__state.messages.length = 0;
      await vscode.commands.executeCommand('zooHub.showLog');
      assert.equal(vscode.__state.messages.length, 0, 'Show log opens the log');
      assert.equal(fs.existsSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'hub.enabled')), false);
    } finally { ext.deactivate(); vscode.env.remoteName = undefined; }
  }
});

test('activate(): a WSL workspace-host window shows the machine status item and refuses hub commands', async () => {
  const { ctx } = setup();
  vscode.__state.statusItems.length = 0;
  vscode.env.remoteName = 'wsl';
  process.env.WSL_DISTRO_NAME = 'Ubuntu';
  const ext = require('../src/extension');
  try {
    await ext.activate(ctx(vscode.ExtensionKind.Workspace));
    await until(() => fs.existsSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'machine-id')), 2000, 'beacon started');
    const machineItem = vscode.__state.statusItems.find((item) => item.visible && item.command === 'zooHub.status');
    assert.ok(machineItem, 'machine status item visible in supported WSL window');
    assert.match(machineItem.text, /Zoo Hub/);
    for (const id of ['zooHub.enableHub', 'zooHub.disableHub', 'zooHub.takeOverHub', 'zooHub.refresh']) {
      vscode.__state.messages.length = 0;
      await vscode.commands.executeCommand(id);
      assert.equal(vscode.__state.messages[0][1], 'Zoo Hub: Run this from a Windows window on the hub computer.');
    }
    assert.equal(fs.existsSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'hub.enabled')), false, 'no flag file written');
    assert.notEqual(vscode.__state.contexts['zooHub.hubEnabled'], true);
    vscode.__state.messages.length = 0;
    await vscode.commands.executeCommand('zooHub.status');
    assert.match(vscode.__state.messages[0][1], /This machine \(WSL Ubuntu\)/);
  } finally { ext.deactivate(); vscode.env.remoteName = undefined; delete process.env.WSL_DISTRO_NAME; }
});

test('activate(): a silent Roo watcher carries apiSilent on the wire and reports it in zooHub.status', async () => {
  const { api, globalStorage, ctx } = setup();
  if (isWindows) fs.writeFileSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'hub.enabled'), 'test');
  const { RooWatcher } = require('../src/roo');
  const origStart = RooWatcher.prototype.start;
  RooWatcher.prototype.start = function (...args) {
    this.savedCheckMs = 50;
    this.silenceAfterMs = 100;
    return origStart.apply(this, args);
  };
  const ext = require('../src/extension');
  try {
    await ext.activate(ctx());
    await until(() => vscode.__state.commands.has('zooHub.status'), 2000, 'commands');
    api.emit('taskStarted', 'silent1');
    const taskDir = path.join(globalStorage, 'rooveterinaryinc.roo-cline', 'tasks', 'silent1');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'history_item.json'), JSON.stringify({ status: 'active' }));
    const messagesFile = path.join(taskDir, 'ui_messages.json');
    fs.writeFileSync(messagesFile, JSON.stringify([{ ts: Date.now(), type: 'say', say: 'text', text: 'Silent API task' }]));
    const future = new Date(Date.now() + 500);
    fs.utimesSync(messagesFile, future, future);

    if (isWindows) {
      await until(() => vscode.__state.contexts['zooHub.hubEnabled'] === true, 2000, 'hub context set');
      const provider = vscode.__state.treeProviders['zooHub.tasks'];
      const treeText = () => JSON.stringify(provider.getChildren().map((r) => [r.item.label, (r.children || []).map((w) => [w.item.label, w.item.description])]));
      await until(() => /Roo API silent · from saved task files/.test(treeText()), 5000, 'silent window reached hub tree');
    }

    let statusSeen = false;
    await until(async () => {
      vscode.__state.messages.length = 0;
      await vscode.commands.executeCommand('zooHub.status');
      statusSeen = vscode.__state.messages.some(([, text]) => /Roo Code here: .*, Roo API silent/.test(text));
      return statusSeen;
    }, 3000, 'zooHub.status reports own Roo API silent');
    assert.ok(statusSeen, JSON.stringify(vscode.__state.messages));
    if (isWindows) {
      assert.ok(vscode.__state.messages.some(([, text]) => /Roo API silent: /.test(text)), JSON.stringify(vscode.__state.messages));
    }
  } finally {
    ext.deactivate();
    RooWatcher.prototype.start = origStart;
  }
});

test('activate(): supported window shows machine status item and zooHub.signIn calls MachineLink.retry() on success', async () => {
  const { ctx } = setup();
  vscode.__state.statusItems.length = 0;
  const { MachineLink } = require('../src/uplink');
  const origRetry = MachineLink.prototype.retry;
  const origGetSession = vscode.authentication.getSession;
  let retryCalls = 0;
  MachineLink.prototype.retry = function () { retryCalls++; return origRetry.call(this); };
  const ext = require('../src/extension');
  try {
    await ext.activate(ctx());
    await until(() => vscode.__state.commands.has('zooHub.signIn'), 2000, 'commands registered');
    const machineItem = vscode.__state.statusItems.find((item) => item.visible && (item.command === 'zooHub.status' || item.command === 'zooHub.signIn'));
    assert.ok(machineItem, 'machine status item visible in supported window');
    assert.match(machineItem.text, /Zoo Hub/);

    vscode.authentication.getSession = () => Promise.resolve(undefined);
    vscode.__state.messages.length = 0;
    await vscode.commands.executeCommand('zooHub.signIn');
    assert.equal(retryCalls, 0, 'cancelled sign-in does not wake uplink');
    assert.ok(vscode.__state.messages.some(([, text]) => text === 'Zoo Hub: sign-in was cancelled.'));

    vscode.authentication.getSession = () => Promise.resolve({ accessToken: 'test-token' });
    vscode.__state.messages.length = 0;
    await vscode.commands.executeCommand('zooHub.signIn');
    assert.equal(retryCalls, 1, 'successful sign-in calls MachineLink.retry()');
    assert.ok(vscode.__state.messages.some(([, text]) => text === 'Zoo Hub: signed in.'));
  } finally {
    ext.deactivate();
    MachineLink.prototype.retry = origRetry;
    vscode.authentication.getSession = origGetSession;
  }
});

test('activate(): zooHub.takeOverHub enforces guards, modal confirmation, and error reporting', {
  skip: !isWindows && 'the hub runs only in Windows windows',
}, async () => {
  const net = require('net');
  const tunnel = require('../src/tunnel');
  const { ndjson } = require('../src/protocol');
  const { ctx } = setup();
  delete process.env.ZOOHUB_NO_TUNNEL;
  const origGetHeader = tunnel.TokenSource.prototype.getHeader;
  const origWarn = vscode.window.showWarningMessage;
  tunnel.TokenSource.prototype.getHeader = async () => 'Bearer test';

  const relay = { tunnels: [], host: null, connectError: null, created: 0 };
  const ownerServer = net.createServer((sock) => {
    sock.on('error', () => {});
    const write = ndjson(sock, (msg) => {
      if (msg.role === 'probe') write({ type: 'hubInfo', owner: 'Hub-Owner' });
      else if (msg.role === 'takeOver') { write({ type: 'tookOver' }); relay.host = null; }
    });
  });
  const ownerPort = 46800 + Math.floor(Math.random() * 100);
  await new Promise((resolve) => ownerServer.listen(ownerPort, '127.0.0.1', resolve));

  class Mgmt {
    async listTunnels() { return relay.tunnels.map((item) => ({ ...item })); }
    async getTunnel(ref) { return relay.tunnels.find((item) => item.tunnelId === ref.tunnelId) || null; }
    async createTunnel(item) { relay.tunnels.push({ ...item, tunnelId: `t${++relay.created}`, clusterId: 'c', created: new Date() }); }
    async createTunnelPort(item, portDef) { relay.tunnels.find((x) => x.tunnelId === item.tunnelId).ports.push(portDef); }
  }
  class FakeHost {
    connectionStatusChanged() {}
    async connect(item) { relay.host = { tunnelId: item.tunnelId, port: vscode.__state.config['zooHub.hubPort'] }; }
    dispose() {}
  }
  class FakeClient {
    connectionStatusChanged() {}
    async connect(item) {
      if (relay.connectError) throw new Error(relay.connectError);
      if (!relay.host || relay.host.tunnelId !== item.tunnelId) throw new Error('No hosts are currently accepting connections for the tunnel.');
      this.target = relay.host.port;
    }
    async waitForForwardedPort() {}
    connectToForwardedPort() {
      return new Promise((resolve, reject) => { const sock = net.connect({ port: this.target, host: '127.0.0.1' }); sock.once('connect', () => resolve(sock)); sock.once('error', reject); });
    }
    dispose() {}
  }
  tunnel.setSdkForTests({
    mgmt: { TunnelManagementHttpClient: Mgmt, ManagementApiVersions: { Version20230927preview: 'v' } },
    contracts: { TunnelAccessScopes: { Host: 'host', Connect: 'connect' } },
    conns: { TunnelRelayTunnelHost: FakeHost, TunnelRelayTunnelClient: FakeClient },
  });

  const ext = require('../src/extension');
  const statusTextNow = async () => {
    vscode.__state.messages.length = 0;
    await vscode.commands.executeCommand('zooHub.status');
    return vscode.__state.messages.map(([, text]) => text).join('\n');
  };
  const waitStatus = async (pattern, label) => {
    const deadline = Date.now() + 3000;
    let last = '';
    while (Date.now() <= deadline) {
      last = await statusTextNow();
      if (pattern.test(last)) return last;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`timed out waiting for ${label}; last status: ${last}`);
  };
  try {
    await ext.activate(ctx());
    // 1. Hub not enabled: refuses with message and creates no flag file.
    vscode.__state.messages.length = 0;
    await vscode.commands.executeCommand('zooHub.takeOverHub');
    assert.ok(vscode.__state.messages.some(([, text]) => text === 'Zoo Hub: enable the hub on this computer first'), JSON.stringify(vscode.__state.messages));
    assert.equal(fs.existsSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'hub.enabled')), false);

    // 2. Already hosting: refuses with message and opens no modal.
    await vscode.commands.executeCommand('zooHub.enableHub');
    await waitStatus(/tunnel hosting/, 'hub hosting');
    const modals = [];
    vscode.window.showWarningMessage = (text, options, ...buttons) => { modals.push({ text, options, buttons }); return Promise.resolve(undefined); };
    vscode.__state.messages.length = 0;
    await vscode.commands.executeCommand('zooHub.takeOverHub');
    assert.ok(vscode.__state.messages.some(([, text]) => text === 'Zoo Hub: this computer already hosts the hub'), JSON.stringify(vscode.__state.messages));
    assert.equal(modals.length, 0, 'no modal when already hosting');
    ext.deactivate();

    // 3. Owned elsewhere: modal cancel changes nothing; relay error reports error; modal confirm takes over.
    relay.host = { tunnelId: relay.tunnels[0].tunnelId, port: ownerPort };
    await ext.activate(ctx());
    await waitStatus(/tunnel owned-elsewhere \(hub runs on Hub-Owner\)/, 'owned elsewhere');

    let nextChoice = undefined;
    vscode.window.showWarningMessage = (text, options, ...buttons) => { modals.push({ text, options, buttons }); return Promise.resolve(nextChoice); };
    await vscode.commands.executeCommand('zooHub.takeOverHub');
    assert.equal(modals.length, 1);
    assert.equal(modals[0].text, 'Take over the hub from Hub-Owner? Hub-Owner will stop hosting.');
    assert.deepEqual(modals[0].options, { modal: true });
    assert.deepEqual(modals[0].buttons, ['Take over']);
    assert.match(await statusTextNow(), /tunnel owned-elsewhere/);

    nextChoice = 'Take over';
    relay.connectError = 'relay unreachable';
    vscode.__state.messages.length = 0;
    await vscode.commands.executeCommand('zooHub.takeOverHub');
    assert.ok(vscode.__state.messages.some(([kind, text]) => kind === 'error' && /Zoo Hub: take over failed: relay unreachable/.test(text)), JSON.stringify(vscode.__state.messages));
    assert.match(await statusTextNow(), /tunnel owned-elsewhere/);

    relay.connectError = null;
    await vscode.commands.executeCommand('zooHub.takeOverHub');
    await waitStatus(/tunnel hosting/, 'hosting after takeover');
  } finally {
    ext.deactivate();
    ownerServer.close();
    tunnel.setSdkForTests(null);
    tunnel.TokenSource.prototype.getHeader = origGetHeader;
    vscode.window.showWarningMessage = origWarn;
    process.env.ZOOHUB_NO_TUNNEL = '1';
  }
});

test('activate(): disableHub deletes owner marker, takeOverHub prompt without owner, and deactivate() awaits release', {
  skip: !isWindows && 'the hub runs only in Windows windows',
}, async () => {
  const tunnel = require('../src/tunnel');
  const { tmp: tempDir, ctx } = setup();
  delete process.env.ZOOHUB_NO_TUNNEL;
  const origGetHeader = tunnel.TokenSource.prototype.getHeader;
  const origWarn = vscode.window.showWarningMessage;
  tunnel.TokenSource.prototype.getHeader = async () => 'Bearer test';

  const relay = { tunnels: [], host: null, connectError: null, created: 0, disposeDelayMs: 0, disposeCompleted: false };
  class Mgmt {
    async listTunnels() { return relay.tunnels.map((item) => ({ ...item })); }
    async getTunnel(ref) { return relay.tunnels.find((item) => item.tunnelId === ref.tunnelId) || null; }
    async deleteTunnelEndpoints() { return true; }
    async createTunnel(item) { relay.tunnels.push({ ...item, tunnelId: `t${++relay.created}`, clusterId: 'c', created: new Date() }); }
    async createTunnelPort(item, portDef) { relay.tunnels.find((entry) => entry.tunnelId === item.tunnelId).ports.push(portDef); }
  }
  class FakeHost {
    connectionStatusChanged() {}
    async connect(item) {
      relay.disposeCompleted = false;
      relay.host = { tunnelId: item.tunnelId, port: vscode.__state.config['zooHub.hubPort'] };
    }
    dispose() {
      const finish = () => { relay.host = null; relay.disposeCompleted = true; };
      if (relay.disposeDelayMs > 0) return new Promise((resolve) => setTimeout(() => { finish(); resolve(); }, relay.disposeDelayMs));
      finish();
    }
  }
  class FakeClient {
    connectionStatusChanged() {}
    async connect(item) {
      if (relay.connectError) throw new Error(relay.connectError);
      if (!relay.host || relay.host.tunnelId !== item.tunnelId) throw new Error('No hosts are currently accepting connections for the tunnel.');
    }
    async waitForForwardedPort() {}
    dispose() {}
  }
  tunnel.setSdkForTests({
    mgmt: { TunnelManagementHttpClient: Mgmt, ManagementApiVersions: { Version20230927preview: 'v' } },
    contracts: { TunnelAccessScopes: { Host: 'host', Connect: 'connect' } },
    conns: { TunnelRelayTunnelHost: FakeHost, TunnelRelayTunnelClient: FakeClient },
  });

  const ext = require('../src/extension');
  const ownerMarkerFile = path.join(process.env.LOCALAPPDATA, 'ZooHub', 'hub-owner');
  const flagFile = path.join(process.env.LOCALAPPDATA, 'ZooHub', 'hub.enabled');
  const statusTextNow = async () => {
    vscode.__state.messages.length = 0;
    await vscode.commands.executeCommand('zooHub.status');
    return vscode.__state.messages.map(([, text]) => text).join('\n');
  };
  const waitStatus = async (pattern, label) => {
    const deadline = Date.now() + 3000;
    let last = '';
    while (Date.now() <= deadline) {
      last = await statusTextNow();
      if (pattern.test(last)) return last;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`timed out waiting for ${label}; last status: ${last}`);
  };
  try {
    await ext.activate(ctx());
    await vscode.commands.executeCommand('zooHub.enableHub');
    await waitStatus(/tunnel hosting/, 'hub hosting');
    assert.equal(fs.existsSync(ownerMarkerFile), true, 'hosting created the owner marker');

    relay.disposeDelayMs = 150;
    let deactivateResolved = false;
    const deactivatePromise = ext.deactivate();
    assert.ok(deactivatePromise && typeof deactivatePromise.then === 'function', 'deactivate() returns a promise');
    const tracked = deactivatePromise.then(() => { deactivateResolved = true; });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(deactivateResolved, false, 'deactivate() waits for async endpoint release');
    assert.equal(relay.disposeCompleted, false);
    await tracked;
    assert.equal(relay.disposeCompleted, true, 'endpoint release completed before deactivate() resolved');
    assert.equal(relay.host, null);
    assert.equal(fs.existsSync(ownerMarkerFile), true, 'deactivate() keeps owner marker for reload recovery');

    relay.disposeDelayMs = 0;
    relay.connectError = 'relay unreachable';
    await ext.activate(ctx());
    await waitStatus(/tunnel error/, 'hub in error state without known owner');
    const modals = [];
    vscode.window.showWarningMessage = (text, options, ...buttons) => { modals.push({ text, options, buttons }); return Promise.resolve(undefined); };
    await vscode.commands.executeCommand('zooHub.takeOverHub');
    assert.equal(modals.length, 1);
    assert.equal(
      modals[0].text,
      'Take over the hub? Any other hub will stop hosting, and leftover relay connections are removed.',
    );
    assert.deepEqual(modals[0].options, { modal: true });
    assert.deepEqual(modals[0].buttons, ['Take over']);

    relay.connectError = null;
    await waitStatus(/tunnel hosting/, 'hub hosting again before disableHub');
    assert.equal(fs.existsSync(flagFile), true);
    assert.equal(fs.existsSync(ownerMarkerFile), true);
    await vscode.commands.executeCommand('zooHub.disableHub');
    assert.equal(fs.existsSync(flagFile), false, 'disableHub deleted hub.enabled');
    assert.equal(fs.existsSync(ownerMarkerFile), false, 'disableHub deleted hub-owner marker');
  } finally {
    await ext.deactivate();
    tunnel.setSdkForTests(null);
    tunnel.TokenSource.prototype.getHeader = origGetHeader;
    vscode.window.showWarningMessage = origWarn;
    process.env.ZOOHUB_NO_TUNNEL = '1';
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('activate(): zooHub.status reports saved-task watch failures and omits the line when watches are healthy', async () => {
  const { tmp: tempDir, globalStorage, ctx } = setup(false);
  const tasksDir = path.join(globalStorage, 'rooveterinaryinc.roo-cline', 'tasks');
  const taskDir = path.join(tasksDir, 'wf1');
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'ui_messages.json'), JSON.stringify([{ ts: Date.now() - 1000, type: 'say', say: 'text', text: 'Watch failure status task' }]));
  fs.writeFileSync(path.join(taskDir, 'history_item.json'), JSON.stringify({ status: 'active', workspace: '/work/wf1' }));

  const origWatch = fs.watch;
  let failWatch = true;
  fs.watch = function stubWatch(target) {
    const targetPath = String(target);
    if (failWatch && (targetPath === tasksDir || targetPath.startsWith(tasksDir + path.sep))) {
      throw new Error(`ENOSPC: System limit for number of file watchers reached '${targetPath}'`);
    }
    return origWatch.apply(this, arguments);
  };

  const ext = require('../src/extension');
  try {
    await ext.activate(ctx());
    await until(() => vscode.__state.commands.has('zooHub.status'), 2000, 'commands registered');
    let statusMessage = '';
    await until(async () => {
      vscode.__state.messages.length = 0;
      await vscode.commands.executeCommand('zooHub.status');
      statusMessage = vscode.__state.messages.map(([, text]) => text).join('\n');
      return /Saved task file watching failed for 2 folder\(s\)/.test(statusMessage);
    }, 3000, 'zooHub.status shows watch failure line');
    assert.match(
      statusMessage,
      /Saved task file watching failed for 2 folder\(s\) \(ENOSPC: System limit for number of file watchers reached\); saved-task updates may be up to 10 minutes late\. See log\./,
    );
    await ext.deactivate();

    failWatch = false;
    await ext.activate(ctx());
    await until(async () => {
      vscode.__state.messages.length = 0;
      await vscode.commands.executeCommand('zooHub.status');
      statusMessage = vscode.__state.messages.map(([, text]) => text).join('\n');
      return /This machine: uplink/.test(statusMessage);
    }, 3000, 'healthy uplink status');
    assert.doesNotMatch(statusMessage, /Saved task file watching failed/);
  } finally {
    await ext.deactivate();
    fs.watch = origWatch;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
