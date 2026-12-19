'use strict';
const vscode = require('vscode');
const { ATTENTION } = require('./state');
const { machineName } = require('./notify');
const { STATE_TEXT, STATE_ICON, fmtAge, oneLine, baseName } = require('./ui');
const { askAction } = require('./model');

const STATE_ORDER = { needs_answer: 0, needs_approval: 0, stuck: 1, interrupted: 2, running: 3, waiting_subtask: 4, unknown: 5, done: 6, aborted: 7 };

function icon(id, color) { return color ? new vscode.ThemeIcon(id, new vscode.ThemeColor(color)) : new vscode.ThemeIcon(id); }
function infoNode(text, iconId, id) {
  const item = new vscode.TreeItem(text, vscode.TreeItemCollapsibleState.None);
  item.iconPath = icon(iconId || 'info');
  if (id) item.id = id;
  return { kind: 'info', item, children: [] };
}
function labelOf(m, aliases) { return (aliases && aliases[m.machineId]) || m.label || m.host || String(m.machineId).slice(0, 8); }
function attentionOf(m) { let n = 0; for (const w of m.windows) if (!w.stale) n += w.tasks.filter((t) => ATTENTION.has(t.state)).length; return n; }
const needs = (n) => `${n} need${n === 1 ? 's' : ''} you`;

function buildTree(state, aliases, now = Date.now()) {
  if (!state) return [infoNode('Starting the hub…', 'loading~spin', 'info:start')];
  if (state.incompatible) return [infoNode(`Incompatible hub version: ${oneLine(state.incompatible, 140)}; update Zoo Hub in every window`, 'warning', 'info:incompatible')];
  if (state.tunnel && state.tunnel.state === 'owned-elsewhere') {
    const node = infoNode(ownerText(state.tunnel), 'debug-disconnect', 'info:owned-elsewhere');
    node.item.tooltip = 'Run "Zoo Hub: Take over the hub" to host it on this computer instead.';
    node.item.command = { command: 'zooHub.takeOverHub', title: 'Take over the hub' };
    return [node];
  }
  if (state.tunnel && state.tunnel.state === 'conflict') {
    const node = infoNode(oneLine(state.tunnel.error || 'Automatic hub recovery stopped', 200), 'warning', 'info:conflict');
    node.item.tooltip = 'Run "Zoo Hub: Take over the hub" once only one computer should host the hub.';
    node.item.command = { command: 'zooHub.takeOverHub', title: 'Take over the hub' };
    return [node];
  }
  const out = [];
  if (state.hubDisconnected) out.push(infoNode('Hub disconnected: machine status is paused until the hub can check again', 'debug-disconnect', 'info:hub-disconnected'));
  const t = state.tunnel || {};
  if (t.state && t.state !== 'hosting' && t.state !== 'disabled') {
    out.push(infoNode(`Hub tunnel: ${t.state}${t.error ? ` — ${oneLine(t.error, 140)}` : ''}`, t.state === 'error' ? 'warning' : 'loading~spin', 'info:tunnel'));
  }
  const machines = [...(state.machines || [])];
  if (!machines.length) { out.push(infoNode('Waiting for machines to connect…', 'watch', 'info:wait')); return out; }
  machines.sort((a, b) => (Number(b.online) - Number(a.online)) || (attentionOf(b) - attentionOf(a)) || labelOf(a, aliases).localeCompare(labelOf(b, aliases)));
  for (const m of machines) out.push(machineNode(m, aliases, now, state));
  return out;
}

const shown = (w) => !!w.workspace || w.tasks.length > 0;

function machineNode(m, aliases, now, state) {
  const attn = attentionOf(m);
  const name = labelOf(m, aliases);
  const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.Expanded);
  const visible = m.windows.filter(shown);
  const nWin = visible.length;
  const wsl = (typeof m.wslDistro === 'string' ? `WSL${m.wslDistro ? ` ${m.wslDistro}` : ''} · ` : '') + (m.signInNeeded ? 'sign-in needed · ' : '');
  const late = m.online && m.status === 'late' ? 'late · ' : '';
  const omitted = m.omittedFolders ? ` · ${m.omittedFolders} saved folder${m.omittedFolders === 1 ? '' : 's'} not shown` : '';
  item.description = wsl + (m.online
    ? `${late}${nWin} window${nWin === 1 ? '' : 's'}${attn ? ` · ${needs(attn)}` : ''}${omitted}`
    : `offline ${fmtAge(now - (m.offlineSince || m.lastSeen))}${attn ? ` · ${needs(attn)}` : ''}${omitted}`);
  item.iconPath = !m.online ? icon('debug-disconnect', 'disabledForeground') : m.signInNeeded ? icon('key', 'charts.orange') : late ? icon('watch', 'charts.orange') : attn ? icon('bell-dot', 'charts.yellow') : icon('vm-active', 'charts.green');
  item.contextValue = m.online ? 'machine' : 'machine-offline';
  item.id = `m:${m.machineId}`;
  const tip = new vscode.MarkdownString();
  const statusLine = !m.online ? 'Offline: tasks show their last known state' : late ? 'Late: missed check-ins, may reconnect' : 'Online';
  const wslLine = typeof m.wslDistro === 'string' ? `  \nWSL${m.wslDistro ? ` ${m.wslDistro}` : ''}` : '';
  const signInLine = m.signInNeeded ? '  \nSign-in needed: run *Zoo Hub: Sign in with your Microsoft account* or `az login` on that machine' : '';
  tip.appendMarkdown(`**${name}**${wslLine}  \nComputer: \`${m.host || '?'}\`  \nZoo Hub ${m.beaconVersion || '?'}  \n${statusLine} · last heard ${fmtAge(now - m.lastSeen)}${signInLine}`);
  item.tooltip = tip;
  const windows = visible.sort((a, b) => baseName(a.workspace).localeCompare(baseName(b.workspace)));
  const children = windows.map((w) => windowNode(m, w, now, state));
  if (!children.length && m.online) children.push(infoNode('No Roo tasks open', 'circle-outline', `info:empty:${m.machineId}`));
  return { kind: 'machine', machineId: m.machineId, item, children };
}

function windowNode(m, w, now, state) {
  const item = new vscode.TreeItem(baseName(w.workspace) || '(no folder)', vscode.TreeItemCollapsibleState.Expanded);
  const attn = w.stale ? 0 : w.tasks.filter((t) => ATTENTION.has(t.state)).length;
  const fromDisk = w.source === 'disk';
  const silent = w.apiSilent && !w.stale;
  item.description = w.stale ? 'stale' : silent ? 'Roo API silent · from saved task files'
    : `${w.tasks.length} task${w.tasks.length === 1 ? '' : 's'}${attn ? ` · ${needs(attn)}` : ''}${fromDisk ? ' · from saved task files' : ''}`;
  item.iconPath = w.stale ? icon('warning', 'charts.orange') : silent ? icon('plug') : icon(fromDisk ? 'history' : 'window');
  item.id = `w:${m.machineId}:${w.windowId}`;
  item.tooltip = `${w.workspace || 'No folder'}${w.stale ? '\n\nWindow not responding: tasks show their last known state.' : ''}${silent ? '\n\nRoo Code stopped sending events while its task files keep changing; tasks show saved-file state.' : ''}${fromDisk ? '\n\nRead from Roo\'s saved task files: the most recent saved task in a folder with no open Roo window, and its parent tasks. The state is inferred from the last saved message.' : ''}`;
  const ids = new Set(w.tasks.map((t) => t.taskId));
  const kids = new Map();
  const roots = [];
  for (const t of w.tasks) {
    if (t.parentTaskId && t.parentTaskId !== t.taskId && ids.has(t.parentTaskId)) {
      if (!kids.has(t.parentTaskId)) kids.set(t.parentTaskId, []);
      kids.get(t.parentTaskId).push(t);
    } else roots.push(t);
  }
  const order = (a, b) => ((STATE_ORDER[a.state] ?? 5) - (STATE_ORDER[b.state] ?? 5)) || (b.stateSince - a.stateSince);
  roots.sort(order);
  const seen = new Set();
  const children = roots.map((t) => taskNode(m, w, t, kids, order, seen, now, state));
  if (!children.length) children.push(infoNode('No Roo tasks open', 'circle-outline', `info:empty:${m.machineId}:${w.windowId}`));
  return { kind: 'window', item, children };
}

function taskNode(m, w, t, kids, order, seen, now, state) {
  seen.add(t.taskId);
  const sub = (kids.get(t.taskId) || []).filter((c) => !seen.has(c.taskId)).sort(order);
  const childNodes = sub.map((c) => taskNode(m, w, c, kids, order, seen, now, state));
  const item = new vscode.TreeItem(t.title || `Task ${t.taskId.slice(0, 8)}`, childNodes.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
  const inactive = t.inactive && !w.stale;
  const question = t.state === 'needs_answer';
  const preview = (t.state === 'needs_approval' || question) && t.detail ? ` · ${oneLine(t.detail, 80)}` : '';
  item.description = `${STATE_TEXT[t.state] || t.state} · ${fmtAge(now - t.stateSince)}${inactive ? ` · no Roo events for ${fmtAge(now - t.lastActivityAt)}` : ''}${preview}`;
  const ic = STATE_ICON[t.state] || STATE_ICON.unknown;
  item.iconPath = icon(ic.id, m.online && !w.stale ? ic.color : 'disabledForeground');
  item.id = `t:${m.machineId}:${w.windowId}:${t.taskId}`;
  const tip = new vscode.MarkdownString();
  const note = !m.online ? ' (machine offline: last known state)' : w.stale ? ' (window not responding: last known state)' : '';
  tip.appendMarkdown(`**${STATE_TEXT[t.state] || t.state}** for ${fmtAge(now - t.stateSince)}${note}\n\n`);
  if (inactive) tip.appendMarkdown('No Roo events recently; the task may be waiting on a slow model or tool, or Roo may have stopped reporting.\n\n');
  if (question && t.detail) {
    // appendText escapes Markdown, so question text cannot break out of the tooltip.
    tip.appendText(t.detail);
    if (t.suggestions) {
      tip.appendMarkdown('\n\n**Suggested answers**\n\n');
      // A line break would end the list item, so each answer is kept on one line here.
      t.suggestions.forEach((s, index) => {
        tip.appendMarkdown(`${index + 1}. `);
        tip.appendText(`${s.answer.replace(/\s*[\r\n]+\s*/g, ' ')}${s.mode ? ` (switches to mode: ${s.mode})` : ''}`);
        tip.appendMarkdown('\n');
      });
    }
    tip.appendMarkdown('\n');
  } else if (t.detail) tip.appendCodeblock(t.detail, 'text');
  const machine = machineName({ label: m.label || m.host || '?', wslDistro: m.wslDistro });
  tip.appendMarkdown(`\n${t.title ? `Task: ${t.title}  \n` : ''}Machine: ${machine}  \nFolder: ${w.workspace || '—'}${t.mode ? `  \nMode: ${t.mode}` : ''}${typeof t.costUsd === 'number' ? `  \nCost so far: $${t.costUsd.toFixed(2)}` : ''}  \nTask id: \`${t.taskId}\``);
  item.tooltip = tip;
  const detail = {
    title: t.title || `Task ${t.taskId.slice(0, 8)}`, state: STATE_TEXT[t.state] || t.state, taskState: t.state, machine, folder: w.workspace,
    detail: t.detail, suggestions: t.suggestions || null, taskId: t.taskId, machineId: m.machineId, windowId: w.windowId,
  };
  item.command = { command: 'zooHub.showTask', title: 'Show task', arguments: [detail] };
  if (askAction(m, w, t, { snapshot: state }).actionable) item.contextValue = 'task-answerable';
  return { kind: 'task', detail, item, children: childNodes };
}

/** Read-only detail text for zooHub.showTask. */
function taskDocument(d) {
  const question = d.taskState === 'needs_answer';
  const lines = ['Read-only view: answer in Roo.', '', `Task: ${d.title}`, `State: ${d.state}`, `Machine: ${d.machine}`, `Folder: ${d.folder || '—'}`, `Task id: ${d.taskId}`, ''];
  if (question) lines.push('Question:');
  lines.push(d.detail || '(no detail)', '');
  if (question && Array.isArray(d.suggestions) && d.suggestions.length) {
    lines.push('Suggested answers (read-only; answer in Roo):');
    d.suggestions.forEach((s, index) => lines.push(`${index + 1}. ${s.answer}${s.mode ? ` (switches to mode: ${s.mode})` : ''}`));
    lines.push('');
  }
  return lines.join('\n');
}

const ownerText = (tunnel) => `Hub runs on ${tunnel.owner || 'another computer'}: this computer is not hosting`;

function statusText(state) {
  if (!state) return { text: '$(loading~spin) Zoo Hub', tooltip: 'Zoo Hub is starting', attn: 0 };
  if (state.tunnel && state.tunnel.state === 'owned-elsewhere') return { text: `$(debug-disconnect) ${ownerText(state.tunnel)}`, tooltip: `Zoo Hub: ${ownerText(state.tunnel)}`, attn: 0 };
  if (state.tunnel && state.tunnel.state === 'conflict') return { text: '$(warning) Zoo Hub: hub conflict', tooltip: `Zoo Hub: ${state.tunnel.error || 'automatic hub recovery stopped'}`, attn: 0 };
  if (state.incompatible) return { text: '$(warning) Zoo Hub', tooltip: `Zoo Hub: incompatible hub version (${oneLine(state.incompatible, 120)})`, attn: 0 };
  let attn = 0; let offline = 0;
  const machines = state.machines || [];
  for (const m of machines) { if (!m.online) offline++; attn += attentionOf(m); }
  const t = state.tunnel || {};
  const tunnelBad = t.state === 'error';
  let text = attn ? `$(bell-dot) ${attn}` : '$(check) Roo';
  if (offline) text += ` $(debug-disconnect) ${offline}`;
  if (tunnelBad) text = `$(warning) ${text}`;
  const online = machines.length - offline;
  const tooltip = `Zoo Hub: ${attn} task${attn === 1 ? '' : 's'} ${attn === 1 ? 'needs' : 'need'} you · ${online} of ${machines.length} machine${machines.length === 1 ? '' : 's'} online${tunnelBad ? ` · tunnel problem: ${oneLine(t.error, 120)}` : ''}`;
  return { text, tooltip, attn };
}

const LINK_TEXT = {
  connected: ['$(check) Zoo Hub', 'connected'],
  waiting: ['$(sync~spin) Zoo Hub: waiting', 'waiting for the hub'],
  signin: ['$(key) Zoo Hub: sign in', 'sign-in needed'],
  incompatible: ['$(warning) Zoo Hub: incompatible', 'incompatible with the hub'],
};
/** Machine status item: `connecting`/`waiting`/unknown show waiting; sign-in needed clicks through to sign in. */
function machineStatusText(link, rooFound) {
  const shown = link && LINK_TEXT[link.state] ? link.state : 'waiting';
  const [text, label] = LINK_TEXT[shown];
  const lines = [`Zoo Hub: this machine is ${label}`];
  if (link && link.detail && shown !== 'connected') lines.push(link.detail);
  if (!rooFound) lines.push('Roo Code not found in this window');
  return { text, tooltip: lines.join('\n'), command: shown === 'signin' ? 'zooHub.signIn' : 'zooHub.status' };
}

class HubTree {
  constructor() {
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    this.roots = [infoNode('Starting the hub…', 'loading~spin', 'info:start')];
  }
  update(state, aliases) { this.roots = buildTree(state, aliases || {}); this.emitter.fire(undefined); }
  getTreeItem(el) { return el.item; }
  getChildren(el) { return el ? el.children : this.roots; }
  dispose() { this.emitter.dispose(); }
}

module.exports = { HubTree, buildTree, statusText, machineStatusText, labelOf, taskDocument };
