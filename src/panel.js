'use strict';
const vscode = require('vscode');
const crypto = require('crypto');
const { askAction } = require('./model');
const { STATE_TEXT } = require('./ui');

const SUMMARY_NOTE = 'Only a short summary of this tool or MCP request is shown here; open Roo to see the full content.';
const MODE_NOTE = 'Answering from the hub sends the answer text only; it does not switch Roo\'s mode.';

const panelKey = (machineId, windowId, taskId) => `${machineId}:${windowId}:${taskId}`;

function locate(snapshot, machineId, windowId, taskId) {
  const machine = ((snapshot && snapshot.machines) || []).find((m) => m.machineId === machineId) || null;
  const window = machine ? machine.windows.find((w) => w.windowId === windowId) || null : null;
  const task = window ? window.tasks.find((t) => t.taskId === taskId) || null : null;
  return { machine, window, task };
}

/** The text sent for a follow-up suggestion: Roo's shift-click order and separator (B3). */
function joinSuggestion(note, answer) {
  return typeof note === 'string' && note.trim() ? `${note} \n${answer}` : answer;
}

/**
 * Builds the request for one panel action from the stored ask, never from webview data beyond
 * { kind, suggestionIndex, text }. Returns { request } or { error }.
 */
function buildRequest(target, task, message) {
  const text = typeof message.text === 'string' ? message.text : '';
  const base = { machineId: target.machineId, windowId: target.windowId, taskId: task.taskId, ask: task.ask, askTs: task.askTs };
  const followup = task.ask === 'followup';
  if (message.kind === 'suggestion') {
    const index = message.suggestionIndex;
    const valid = followup && Array.isArray(task.suggestions) && Number.isInteger(index) && index >= 0 && index < task.suggestions.length;
    const suggestion = valid ? task.suggestions[index] : null;
    if (!suggestion) return { error: 'That suggested answer is no longer available.' };
    return { request: { ...base, decision: 'answer', text: joinSuggestion(text, suggestion.answer) } };
  }
  if (message.kind === 'text') {
    if (!text.trim()) return { error: 'Type a response first.' };
    return { request: { ...base, decision: followup ? 'answer' : 'feedback', text } };
  }
  if ((message.kind === 'approve' || message.kind === 'reject') && !followup) {
    return { request: { ...base, decision: message.kind, text } };
  }
  return { error: 'That action does not fit this request.' };
}

/** One answer panel per task key (B6). submit(request) resolves to { outcome, reason }. */
class AnswerPanels {
  constructor({ getSnapshot, hubVersion, submit }) {
    this.getSnapshot = getSnapshot; this.hubVersion = hubVersion; this.submit = submit;
    this.panels = new Map();
  }

  open(target) {
    const key = panelKey(target.machineId, target.windowId, target.taskId);
    let entry = this.panels.get(key);
    if (entry) { entry.panel.reveal(); this.post(entry); return entry; }
    // Retained so a typed note survives the tab being hidden (B6).
    const panel = vscode.window.createWebviewPanel('zooHub.answer', 'Zoo Hub: answer', vscode.ViewColumn ? vscode.ViewColumn.Active : 1,
      { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true });
    entry = { key, target, panel, sendingTs: null, deliveredTs: null, status: null, statusTs: null };
    panel.webview.html = pageHtml(crypto.randomBytes(16).toString('base64'), panel.webview.cspSource || '');
    panel.webview.onDidReceiveMessage((message) => this.onMessage(entry, message));
    // Messages posted while hidden can be dropped; catch up on return.
    panel.onDidChangeViewState(() => { if (panel.visible) this.post(entry); });
    panel.onDidDispose(() => this.panels.delete(key));
    this.panels.set(key, entry);
    this.post(entry);
    return entry;
  }

  refresh() { for (const entry of this.panels.values()) this.post(entry); }

  current(entry) {
    const snapshot = this.getSnapshot();
    const { machine, window, task } = locate(snapshot, entry.target.machineId, entry.target.windowId, entry.target.taskId);
    const action = askAction(machine, window, task, { snapshot, hubVersion: this.hubVersion });
    return { machine, window, task, action };
  }

  view(entry) {
    const { window, task, action } = this.current(entry);
    const askTs = task && typeof task.askTs === 'number' ? task.askTs : null;
    const asking = !!task && (task.state === 'needs_answer' || task.state === 'needs_approval');
    const sending = entry.sendingTs !== null && entry.sendingTs === askTs;
    const delivered = entry.deliveredTs !== null && entry.deliveredTs === askTs;
    const status = entry.statusTs === askTs || sending ? entry.status : null;
    return {
      title: task ? task.title || `Task ${task.taskId.slice(0, 8)}` : 'Task no longer reported',
      state: task ? STATE_TEXT[task.state] || task.state : '—',
      folder: window ? window.workspace || '—' : '—',
      askTs,
      followup: asking && task.state === 'needs_answer',
      approval: asking && task.state === 'needs_approval',
      detail: task ? task.detail || '' : '',
      suggestions: asking && task.suggestions ? task.suggestions.map((s) => ({ answer: s.answer, mode: s.mode })) : [],
      summaryOnly: asking && (task.ask === 'tool' || task.ask === 'use_mcp_server'),
      summaryNote: SUMMARY_NOTE, modeNote: MODE_NOTE,
      enabled: action.actionable && !sending && !delivered,
      reason: action.actionable ? null : action.reason,
      status: sending ? 'Sending…' : delivered ? 'Delivered' : status,
    };
  }

  post(entry) {
    try {
      const view = this.view(entry);
      entry.panel.title = `Zoo Hub: ${view.title}`;
      entry.panel.webview.postMessage({ type: 'view', view });
    } catch { /* panel closed */ }
  }

  async onMessage(entry, message) {
    if (!message || typeof message !== 'object') return;
    if (message.kind === 'ready') { this.post(entry); return; }
    const { task, action } = this.current(entry);
    if (!action.actionable || !task || entry.sendingTs === task.askTs || entry.deliveredTs === task.askTs) { this.post(entry); return; }
    const built = buildRequest(entry.target, task, message);
    if (built.error) { entry.status = built.error; entry.statusTs = task.askTs; this.post(entry); return; }
    const askTs = task.askTs;
    entry.sendingTs = askTs; entry.status = null;
    this.post(entry);
    let result;
    try { result = await this.submit(built.request); } catch (e) { result = { outcome: 'failed', reason: e.message }; }
    entry.sendingTs = null;
    if (result.outcome === 'delivered') entry.deliveredTs = askTs;
    else { entry.status = `${result.outcome === 'refused' ? 'Refused' : 'Failed'}: ${result.reason || 'no reason given'}`; entry.statusTs = askTs; }
    this.post(entry);
  }

  dispose() { for (const entry of [...this.panels.values()]) { try { entry.panel.dispose(); } catch { /* ignore */ } } this.panels.clear(); }
}

function pageHtml(nonce, cspSource) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}' ${cspSource}; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 0 16px 16px; }
.reason { padding: 8px; border-left: 3px solid var(--vscode-editorWarning-foreground); margin: 8px 0; }
.detail { white-space: pre-wrap; padding: 8px; background: var(--vscode-textCodeBlock-background); margin: 8px 0; }
.note, .meta { opacity: 0.8; font-size: 0.9em; }
button { margin: 4px 4px 4px 0; padding: 4px 12px; border: 1px solid transparent; cursor: pointer; }
button.suggestion { display: block; text-align: left; white-space: pre-wrap; width: 100%; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
button.approve { background: #2e7d32; color: #fff; }
button.reject { background: var(--vscode-testing-iconFailed, #c72e0f); color: #fff; }
button.plain { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
button:disabled { opacity: 0.5; cursor: default; }
textarea { width: 100%; min-height: 6em; box-sizing: border-box; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
.status { font-weight: bold; margin-top: 8px; }
</style></head>
<body>
<h2 id="title"></h2><div class="meta" id="meta"></div>
<div class="reason" id="reason" hidden></div>
<div class="detail" id="detail"></div>
<div class="note" id="summary" hidden></div>
<div id="suggestions"></div>
<div class="note" id="modeNote" hidden></div>
<textarea id="text" placeholder="Optional note, or your own response"></textarea>
<div id="actions"></div>
<div class="status" id="status" role="status"></div>
<script nonce="${nonce}">
const vscodeApi = acquireVsCodeApi();
const byId = (id) => document.getElementById(id);
const textBox = byId('text');
let shownTs;
const button = (label, className, onClick, enabled) => {
  const element = document.createElement('button');
  element.textContent = label; element.className = className; element.disabled = !enabled;
  element.addEventListener('click', onClick);
  return element;
};
const send = (kind, extra) => vscodeApi.postMessage({ kind, text: textBox.value, ...extra });
window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'view') return;
  const view = data.view;
  if (shownTs !== undefined && view.askTs !== shownTs) textBox.value = '';
  shownTs = view.askTs;
  byId('title').textContent = view.title;
  byId('meta').textContent = view.state + ' · ' + view.folder;
  byId('reason').hidden = !view.reason; byId('reason').textContent = view.reason || '';
  byId('detail').textContent = view.detail;
  byId('summary').hidden = !view.summaryOnly; byId('summary').textContent = view.summaryNote;
  const list = byId('suggestions'); list.replaceChildren();
  let anyMode = false;
  view.suggestions.forEach((suggestion, index) => {
    if (suggestion.mode) anyMode = true;
    const label = suggestion.answer + (suggestion.mode ? '  [mode: ' + suggestion.mode + ']' : '');
    list.appendChild(button(label, 'suggestion', () => send('suggestion', { suggestionIndex: index }), view.enabled));
  });
  byId('modeNote').hidden = !anyMode; byId('modeNote').textContent = view.modeNote;
  textBox.disabled = !view.enabled;
  const actions = byId('actions'); actions.replaceChildren();
  if (view.followup) {
    actions.appendChild(button('Send text', 'plain', () => send('text'), view.enabled));
  } else if (view.approval) {
    actions.appendChild(button('Approve', 'approve', () => send('approve'), view.enabled));
    actions.appendChild(button('Reject', 'reject', () => send('reject'), view.enabled));
    actions.appendChild(button('Send as feedback (rejects)', 'plain', () => send('text'), view.enabled));
  }
  byId('status').textContent = view.status || '';
});
vscodeApi.postMessage({ kind: 'ready' });
</script></body></html>`;
}

module.exports = { AnswerPanels, buildRequest, joinSuggestion, panelKey, locate, pageHtml };
