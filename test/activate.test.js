'use strict';
const { until } = require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { EventEmitter } = require('events');
const vscode = require('vscode');

test('activate(): beacon reports live Roo tasks and saved-file tasks; the hub tree and status bar show them', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zoohub-act-'));
  process.env.LOCALAPPDATA = path.join(tmp, 'local');
  process.env.ZOOHUB_NO_TUNNEL = '1';
  fs.mkdirSync(path.join(process.env.LOCALAPPDATA, 'ZooHub'), { recursive: true });
  fs.writeFileSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'hub.enabled'), 'test');
  vscode.__state.config['zooHub.hubPort'] = 47960 + Math.floor(Math.random() * 30);
  const api = new EventEmitter(); api.getCurrentTaskStack = () => [];
  vscode.__state.extensions['RooVeterinaryInc.roo-cline'] = { isActive: true, exports: api, packageJSON: { version: '3.53.7' } };
  const globalStorage = path.join(tmp, 'globalStorage');
  const tab = path.join(globalStorage, 'rooveterinaryinc.roo-cline', 'tasks', 'tab1');
  fs.mkdirSync(tab, { recursive: true });
  fs.writeFileSync(path.join(tab, 'ui_messages.json'), JSON.stringify([{ ts: Date.now() - 2000, type: 'say', say: 'text', text: 'Tab task: tune autovacuum' }, { ts: Date.now() - 1000, type: 'say', say: 'completion_result', text: 'Done' }]));
  fs.writeFileSync(path.join(tab, 'history_item.json'), JSON.stringify({ workspace: '/work/tabs' }));
  const store = new Map();
  const ctx = { subscriptions: [], globalStorageUri: { fsPath: path.join(globalStorage, 'simurg79.zoo-hub') }, extension: { packageJSON: { version: '0.1.0' } },
    globalState: { get: (k, d) => (store.has(k) ? store.get(k) : d), update: (k, v) => { store.set(k, v); return Promise.resolve(); } } };
  const ext = require('../src/extension');
  await ext.activate(ctx);
  try {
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
    const sb = vscode.__state.statusItems[0];
    await until(() => /bell-dot\) 1/.test(sb.text), 3000, 'status bar attention count');
    assert.equal(fs.readFileSync(path.join(process.env.LOCALAPPDATA, 'ZooHub', 'machine-id'), 'utf8').length, 32);
    await vscode.commands.executeCommand('zooHub.status');
    assert.ok(vscode.__state.messages.some(([, t]) => /This machine: uplink/.test(t)), JSON.stringify(vscode.__state.messages));
    api.emit('taskAskResponded', 'live1'); api.emit('taskActive', 'live1');
    await until(() => /check\) Roo/.test(sb.text), 3000, 'attention cleared after the answer');
  } finally { ext.deactivate(); }
});
