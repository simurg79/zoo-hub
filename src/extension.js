'use strict';
const vscode = require('vscode');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Logger, dataDir } = require('./log');
const { RooWatcher, resolveRooTasksDir } = require('./roo');
const { MachineLink } = require('./uplink');
const { HubRole, ownerFilePath } = require('./hub');
const { TokenSource } = require('./tunnel');
const { HubTree, statusText, machineStatusText, taskDocument } = require('./tree');
const { AnswerPanels } = require('./panel');
const toast = require('./toast');
const { windowRole } = require('./role');
const { DEFAULT_HUB_PORT, DEFAULT_TUNNEL_LABEL, SCHEMA, localEndpoint } = require('./protocol');

let running = null;

const HUB_COMMANDS = ['zooHub.enableHub', 'zooHub.disableHub', 'zooHub.refresh', 'zooHub.renameMachine', 'zooHub.forgetMachine', 'zooHub.takeOverHub'];
const ALL_COMMANDS = [...HUB_COMMANDS, 'zooHub.showTask', 'zooHub.answerTask', 'zooHub.showLog', 'zooHub.status', 'zooHub.signIn'];
const WINDOWS_ONLY_TEXT = 'Zoo Hub: Run this from a Windows window on the hub computer.';

/** Random id created once per machine and user in %LOCALAPPDATA%\\ZooHub\\machine-id. */
function machineKey(log) {
  const file = path.join(dataDir(), 'machine-id');
  const read = () => { try { const v = fs.readFileSync(file, 'utf8').trim(); return /^[0-9a-f]{32}$/.test(v) ? v : null; } catch { return null; } };
  let v = read();
  if (v) return v;
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    v = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(file, v, { flag: 'wx' });
    return v;
  } catch (e) {
    for (let i = 0; i < 10; i++) { const w = read(); if (w) return w; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
    log.warn(`machine id file unusable (${e.code || e.message}); using VS Code's machine id`);
    return crypto.createHash('sha256').update(String(vscode.env.machineId)).digest('hex').slice(0, 32);
  }
}

async function activate(context) {
  const version = (context.extension && context.extension.packageJSON && context.extension.packageJSON.version) || '0.0.0';
  const channel = vscode.window.createOutputChannel('Zoo Hub');
  const log = new Logger(channel, 'zoohub');
  const remote = vscode.env.remoteName || null;
  const role = windowRole({ platform: process.platform, remoteName: remote, extensionKind: context.extension && context.extension.extensionKind });
  const r = { log, roo: null, link: null, hub: null, timers: [], disposables: [], stopped: false, statusFile: null };
  running = r;
  const reg = (id, fn) => r.disposables.push(vscode.commands.registerCommand(id, fn));

  if (role.unsupported) {
    log.info(`${role.unsupported}; Zoo Hub stays idle in this window`);
    for (const id of ALL_COMMANDS) reg(id, id === 'zooHub.showLog' ? () => channel.show() : () => vscode.window.showInformationMessage(`${role.unsupported}.`));
    vscode.commands.executeCommand('setContext', 'zooHub.hubEnabled', false);
    context.subscriptions.push({ dispose: stopAll }, channel);
    return;
  }

  const cfg = () => vscode.workspace.getConfiguration('zooHub');
  const hostName = os.hostname();
  const identity = {
    // A random id stored once per machine and user (shared by every VS Code window on the machine), plus the host name.
    machineId: crypto.createHash('sha256').update(`${machineKey(log)}|${hostName}`).digest('hex').slice(0, 32),
    machineLabel: String(cfg().get('machineLabel') || '').trim() || hostName,
    host: hostName,
  };
  const windowId = crypto.randomUUID();
  const port = Number(cfg().get('hubPort', DEFAULT_HUB_PORT)) || DEFAULT_HUB_PORT;
  const tunnelLabel = String(cfg().get('tunnelLabel') || '').trim() || DEFAULT_TUNNEL_LABEL;
  const heartbeatMs = Math.min(300, Math.max(5, Number(cfg().get('heartbeatSeconds', 15)) || 15)) * 1000;
  const tokenSource = new TokenSource(log, vscode);
  const useTunnel = process.env.ZOOHUB_NO_TUNNEL !== '1'; // tests only
  const wslDistro = role.wsl ? (process.env.WSL_DISTRO_NAME || '') : null;
  log.info(`Zoo Hub ${version} starting (pid ${process.pid}, ${remote ? `remote "${remote}"` : 'local'} extension host, Node ${process.versions.node}, machine "${identity.machineLabel}"${role.wsl ? `, WSL ${wslDistro || '?'}` : ''})`);

  // Hub: local Windows windows on the enabled computer only.
  const flagFile = path.join(dataDir(), 'hub.enabled');
  const hubEnabled = () => { try { return fs.existsSync(flagFile); } catch { return false; } };
  const tree = new HubTree();
  const view = vscode.window.createTreeView('zooHub.tasks', { treeDataProvider: tree, showCollapseAll: true });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = 'zooHub.tasks.focus';
  const seen = new Set();
  const aliases = () => context.globalState.get('zooHub.aliases', {});
  const panels = new AnswerPanels({
    getSnapshot: () => (r.hub ? r.hub.snapshot() : null),
    hubVersion: version,
    submit: (request) => (r.hub ? r.hub.submitAnswer(request) : Promise.resolve({ outcome: 'failed', reason: 'The hub is not running in this window.' })),
  });
  r.disposables.push(panels);
  const render = () => {
    const st = r.hub ? r.hub.snapshot() : null;
    tree.update(st, aliases());
    panels.refresh();
    if (!r.hub) { status.hide(); try { view.badge = undefined; } catch { /* older VS Code */ } return; }
    const s = statusText(st);
    status.text = s.text; status.tooltip = s.tooltip; status.show();
    try { view.badge = s.attn ? { value: s.attn, tooltip: `${s.attn} Roo task(s) need you` } : undefined; } catch { /* older VS Code */ }
  };
  const notify = (items) => {
    for (const n of items) {
      if (!n || typeof n.key !== 'string' || seen.has(n.key)) continue;
      seen.add(n.key);
      if (seen.size > 2000) seen.delete(seen.values().next().value);
      const show = n.level === 'warn' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
      Promise.resolve(show(n.text, 'Show')).then((choice) => { if (choice === 'Show') vscode.commands.executeCommand('zooHub.tasks.focus'); }, () => {});
      if (r.hub && r.hub.role === 'host') toast.showToast(n.text, log);
    }
  };
  const startHub = () => {
    if (!role.hub || r.hub || r.stopped) return;
    const notifyConfig = () => ({ attention: cfg().get('notify.attention', true), done: cfg().get('notify.done', true) });
    r.hub = new HubRole({ log, port, useTunnel, tokenSource, tunnelLabel, version, notifyConfig, machineLabel: identity.machineLabel });
    r.hub.on('state', render);
    r.hub.on('notify', notify);
    r.hub.start();
    vscode.commands.executeCommand('setContext', 'zooHub.hubEnabled', true);
    render();
  };
  const stopHub = () => {
    if (!r.hub) return;
    r.hub.stop().catch((e) => log.warn(`hub: stop failed: ${e.message}`)); r.hub = null;
    vscode.commands.executeCommand('setContext', 'zooHub.hubEnabled', false);
    render();
  };
  if (role.hub) {
    if (hubEnabled()) startHub(); else vscode.commands.executeCommand('setContext', 'zooHub.hubEnabled', false);
    r.timers.push(setInterval(() => { const on = hubEnabled(); if (on && !r.hub) startHub(); else if (!on && r.hub) stopHub(); }, 10000));
    r.timers.push(setInterval(() => { if (r.hub) render(); }, 30000));
  } else vscode.commands.executeCommand('setContext', 'zooHub.hubEnabled', false);

  // Beacon: every supported window, even without Roo's API.
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  const workspace = (folder && folder.uri && folder.uri.fsPath) || vscode.workspace.name || null;
  const tasksDir = await resolveRooTasksDir(context, log);
  if (r.stopped) return;
  r.roo = new RooWatcher({ log, tasksDir });
  r.link = new MachineLink({
    log, pipe: localEndpoint('uplink'), identity, diskDir: tasksDir,
    answerOwn: (request) => r.roo.answer(request),
    diskOptions: { followupSettings: () => r.roo.followupSettings() },
    getOwnWindow: () => ({
      windowId, workspace, rooVersion: r.roo.rooVersion, zooHubVersion: version, tasks: r.roo.api ? r.roo.snapshot() : [],
      ...(r.roo.apiSilent ? { apiSilent: true } : {}),
    }),
    hubOptions: { port, useTunnel, tokenSource, tunnelLabel, heartbeatMs, version, wslDistro },
  });
  const machineStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  const renderMachine = () => {
    if (r.stopped || !r.link) return;
    const s = machineStatusText(r.link.link(), !!(r.roo && r.roo.api));
    machineStatus.text = s.text; machineStatus.tooltip = s.tooltip; machineStatus.command = s.command; machineStatus.show();
  };
  r.link.on('status', renderMachine);
  r.disposables.push(machineStatus);
  r.link.start();
  renderMachine();
  r.roo.on('changed', () => { if (r.link) r.link.publishOwn(); });
  r.roo.start().then((ok) => { if (ok && !r.stopped) r.link.publishOwn(); }, (e) => log.error(`Roo watcher failed to start: ${(e && e.stack) || e}`));

  // ---------- commands ----------
  const hubCommand = (fn) => (role.hub ? fn : () => vscode.window.showInformationMessage(WINDOWS_ONLY_TEXT));
  reg('zooHub.enableHub', hubCommand(() => {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(flagFile, `enabled ${new Date().toISOString()} on ${hostName}\n`);
    startHub();
    vscode.window.showInformationMessage('Zoo Hub: this computer now shows Roo tasks from all your machines (Zoo Hub icon in the activity bar). If another computer already hosts the hub, this one waits and offers "Take over the hub".');
  }));
  reg('zooHub.takeOverHub', hubCommand(async () => {
    if (!r.hub) { vscode.window.showInformationMessage('Zoo Hub: enable the hub on this computer first'); return; }
    const st = r.hub.snapshot();
    const tunnelState = r.hub.role === 'host' ? r.hub.tunnel.state : st && st.tunnel && st.tunnel.state;
    if (tunnelState === 'hosting') { vscode.window.showInformationMessage('Zoo Hub: this computer already hosts the hub'); return; }
    const owner = r.hub.role === 'host' ? r.hub.tunnel.owner : st && st.tunnel && st.tunnel.owner;
    const text = owner
      ? `Take over the hub from ${owner}? ${owner} will stop hosting.`
      : 'Take over the hub? Any other hub will stop hosting, and leftover relay connections are removed.';
    const choice = await vscode.window.showWarningMessage(text, { modal: true }, 'Take over');
    if (choice !== 'Take over' || !r.hub) return;
    try { await r.hub.takeOver(); } catch (e) { vscode.window.showErrorMessage(`Zoo Hub: take over failed: ${e.message}`); }
  }));
  reg('zooHub.disableHub', hubCommand(() => {
    try { fs.unlinkSync(flagFile); } catch { /* not enabled */ }
    try { fs.unlinkSync(ownerFilePath()); } catch (e) { if (e.code !== 'ENOENT') log.warn(`hub: cannot delete the hub owner marker: ${e.message}`); }
    stopHub();
    vscode.window.showInformationMessage('Zoo Hub: this computer no longer shows all machines.');
  }));
  reg('zooHub.refresh', hubCommand(() => render()));
  reg('zooHub.renameMachine', hubCommand(async (node) => {
    if (!node || !node.machineId) return;
    const current = aliases()[node.machineId] || (node.item && node.item.label) || '';
    const name = await vscode.window.showInputBox({ prompt: 'Name for this machine in Zoo Hub (leave empty to use the computer name)', value: String(current) });
    if (name === undefined) return;
    const a = { ...aliases() };
    if (name.trim()) a[node.machineId] = name.trim(); else delete a[node.machineId];
    await context.globalState.update('zooHub.aliases', a);
    render();
  }));
  reg('zooHub.forgetMachine', hubCommand((node) => { if (node && node.machineId && r.hub) r.hub.forget(node.machineId); }));
  const taskDocs = new Map();
  const taskDocChanged = new vscode.EventEmitter();
  r.disposables.push(taskDocChanged);
  r.disposables.push(vscode.workspace.registerTextDocumentContentProvider('zoohub-task', { onDidChange: taskDocChanged.event, provideTextDocumentContent: (uri) => taskDocs.get(uri.path) || '' }));
  const openPanel = (detail) => panels.open({ machineId: detail.machineId, windowId: detail.windowId, taskId: detail.taskId });
  const asking = (detail) => detail.taskState === 'needs_answer' || detail.taskState === 'needs_approval';
  reg('zooHub.answerTask', hubCommand((node) => {
    const detail = node && (node.detail || node);
    if (detail && typeof detail.taskId === 'string' && typeof detail.machineId === 'string') openPanel(detail);
  }));
  reg('zooHub.showTask', hubCommand(async (detail) => {
    if (!detail || typeof detail.taskId !== 'string') return;
    if (asking(detail) && typeof detail.machineId === 'string') { openPanel(detail); return; }
    const key = `/${detail.taskId}`;
    taskDocs.set(key, taskDocument(detail));
    if (taskDocs.size > 50) taskDocs.delete(taskDocs.keys().next().value);
    const uri = vscode.Uri.parse(`zoohub-task:${key}`);
    // VS Code reuses an open document; firing the change makes it re-read the latest question.
    taskDocChanged.fire(uri);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: true });
  }));
  reg('zooHub.showLog', () => channel.show());
  reg('zooHub.status', () => {
    const lines = [];
    lines.push(`Roo Code here: ${r.roo && r.roo.api ? `${r.roo.rooVersion || '?'}, ${r.roo.tasks.size} task(s)${r.roo.apiSilent ? ', Roo API silent' : ''}` : 'not found'}`);
    if (r.link) {
      const s = r.link.status();
      lines.push(`This machine${role.wsl ? ` (WSL ${wslDistro || '?'})` : ''}: ${s.role}${s.hub ? `, hub connection ${s.hub.state}${s.hub.via ? ` via ${s.hub.via}` : ''}${s.hub.lastError ? ` (${s.hub.lastError})` : ''}` : ''}`);
      if (s.diskWatch && s.diskWatch.failed) lines.push(`Saved task file watching failed for ${s.diskWatch.failed} folder(s) (${s.diskWatch.error}); saved-task updates may be up to 10 minutes late. See log.`);
    }
    if (r.hub) {
      const s = r.hub.status();
      lines.push(`Hub on this computer: ${s.role}, tunnel ${s.tunnel.state}${s.tunnel.owner ? ` (hub runs on ${s.tunnel.owner})` : ''}${s.tunnel.error ? ` (${s.tunnel.error})` : ''}${s.incompatible ? ` (incompatible: ${s.incompatible})` : ''}`);
      if (s.rejected && s.rejected.length) lines.push(`Rejected (protocol schema differs from ${SCHEMA}): ${s.rejected.map((p) => `${p.name} schema ${p.schema === undefined ? '?' : p.schema}, Zoo Hub ${p.version || '?'}`).join('; ')}`);
      if (s.role === 'viewer') lines.push('Rejected peers and windows needing a reload: run this in the window that hosts the hub');
      if (s.traffic) lines.push(s.traffic);
      if (s.silentWindows && s.silentWindows.length) lines.push(`Roo API silent: ${s.silentWindows.map((w) => `${w.machine} · ${w.workspace || '(no folder)'}`).join('; ')}`);
      if (s.outdatedWindows) {
        lines.push(s.outdatedWindows.length
          ? `Windows needing a reload (not on Zoo Hub ${version}): ${s.outdatedWindows.map((w) => `${w.machine} · ${w.workspace || '(no folder)'} (${w.version})`).join('; ')}. Windows not seen yet are not listed`
          : `No observed window runs another Zoo Hub version; windows not seen yet are not listed`);
      }
    }
    lines.push(`Sign-in: ${tokenSource.lastSource || 'not needed yet'}${tokenSource.lastError ? ` (${tokenSource.lastError})` : ''}`);
    Promise.resolve(vscode.window.showInformationMessage(lines.join(' · '), 'Show log')).then((c) => { if (c === 'Show log') channel.show(); }, () => {});
  });
  reg('zooHub.signIn', async () => {
    try {
      const ok = await tokenSource.interactiveSignIn();
      if (ok && r.link) r.link.retry();
      vscode.window.showInformationMessage(ok ? 'Zoo Hub: signed in.' : 'Zoo Hub: sign-in was cancelled.');
    } catch (e) { vscode.window.showErrorMessage(`Zoo Hub: sign-in failed: ${e.message}`); }
  });

  // Diagnostics: <data dir>/status/window-<pid>.json
  const statusDir = path.join(dataDir(), 'status');
  r.statusFile = path.join(statusDir, `window-${process.pid}.json`);
  try {
    fs.mkdirSync(statusDir, { recursive: true });
    for (const f of fs.readdirSync(statusDir)) { const p = path.join(statusDir, f); try { if (Date.now() - fs.statSync(p).mtimeMs > 3600000) fs.unlinkSync(p); } catch { /* ignore */ } }
  } catch { /* ignore */ }
  const writeStatus = () => {
    if (r.stopped) return;
    try {
      fs.writeFileSync(r.statusFile, JSON.stringify({
        pid: process.pid, version, remote, workspace, machine: identity.machineLabel, wslDistro,
        roo: r.roo && r.roo.api ? { version: r.roo.rooVersion, tasks: r.roo.snapshot().map((t) => ({ id: t.taskId.slice(0, 8), state: t.state, title: t.title ? t.title.slice(0, 60) : null, source: t.source })) } : null,
        link: r.link ? r.link.status() : null,
        hub: r.hub ? r.hub.status() : null,
        signIn: { source: tokenSource.lastSource, error: tokenSource.lastError },
        updatedAt: new Date().toISOString(),
      }, null, 1));
    } catch { /* diagnostics only */ }
  };
  r.timers.push(setInterval(writeStatus, 15000));
  r.timers.push(setTimeout(writeStatus, 3000));
  context.subscriptions.push({ dispose: stopAll }, view, status, channel, tree);
}

/** Resolves once the hub has released its relay endpoint, so VS Code can wait for it on reload or close. */
async function stopAll() {
  const r = running;
  if (!r || r.stopped) return;
  r.stopped = true;
  for (const t of r.timers) { clearInterval(t); clearTimeout(t); }
  try { if (r.link) r.link.stop(); } catch { /* ignore */ }
  let hubStopped = Promise.resolve();
  try { if (r.hub) hubStopped = r.hub.stop(); } catch { /* ignore */ }
  try { if (r.roo) r.roo.dispose(); } catch { /* ignore */ }
  // Dispose synchronously: a late dispose would remove commands a following activate() registered again.
  for (const d of r.disposables) { try { d.dispose(); } catch { /* ignore */ } }
  try { if (r.statusFile) fs.unlinkSync(r.statusFile); } catch { /* ignore */ }
  try { await hubStopped; } catch { /* ignore */ }
  try { r.log.info('Zoo Hub stopped'); r.log.dispose(); } catch { /* ignore */ }
}

function deactivate() { return stopAll(); }

module.exports = { activate, deactivate };
