'use strict';
const { until, quiet } = require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const vscode = require('vscode');
const { newTask, applyEvent } = require('../src/state');
const { normTask, askAction } = require('../src/model');
const { MAX_LINE, QUESTION_TOO_LONG, TOO_LONG, SCHEMA } = require('../src/protocol');
const { RooWatcher } = require('../src/roo');
const { HubRole } = require('../src/hub');
const { MachineLink } = require('../src/uplink');
const { AnswerPanels, buildRequest, joinSuggestion, pageHtml } = require('../src/panel');
const { buildTree } = require('../src/tree');

const question = JSON.stringify({ question: 'Pick one', suggest: [{ answer: 'Yes', mode: 'code' }, { answer: 'No' }] });
const askMessage = (ask, ts, text = question) => ({ name: 'message', message: { type: 'ask', ask, ts, text } });

function liveTask(ask = 'followup', ts = 1111) {
  const t = newTask('t1', 0);
  applyEvent(t, askMessage(ask, ts, ask === 'followup' ? question : 'npm test'), 1);
  applyEvent(t, { name: 'taskInteractive' }, 2);
  return t;
}

test('B1: askTs is published with the ask and cleared on running events', () => {
  const t = liveTask();
  assert.equal(t.state, 'needs_answer'); assert.equal(t.ask, 'followup'); assert.equal(t.askTs, 1111);
  applyEvent(t, askMessage('followup', 2222), 3);
  assert.equal(t.askTs, 1111, 'not published before the lifecycle event');
  assert.equal(applyEvent(t, { name: 'taskInteractive' }, 4), true, 'askTs change alone is a change');
  assert.equal(t.askTs, 2222);
  applyEvent(t, { name: 'taskAskResponded' }, 5);
  assert.equal(t.ask, null); assert.equal(t.askTs, null);
  const n = normTask({ taskId: 'x', state: 'running', ask: 'followup', askTs: 5 }, 100, 0);
  assert.equal(n.ask, null); assert.equal(n.askTs, null);
  const n2 = normTask({ taskId: 'x', state: 'needs_approval', ask: 'command', askTs: 5 }, 100, 0);
  assert.equal(n2.askTs, 5, 'askTs is not shifted by the clock offset');
});

const hub = { snapshot: { tunnel: { state: 'hosting' }, hubDisconnected: false, hubVersion: '1' }, hubVersion: '1' };
const machine = { online: true };
const win = (extra = {}) => ({ windowId: 'w', source: null, zooHubVersion: '1', ...extra });
const task = (extra = {}) => ({ taskId: 't1', state: 'needs_answer', ask: 'followup', askTs: 9, source: 'api', detail: 'q', ...extra });

test('B5: askAction marks only live, current asks actionable', () => {
  assert.deepEqual(askAction(machine, win(), task(), hub), { actionable: true });
  for (const askKind of ['command', 'tool', 'use_mcp_server']) {
    assert.equal(askAction(machine, win(), task({ state: 'needs_approval', ask: askKind }), hub).actionable, true, askKind);
  }
  assert.equal(askAction({ online: true, status: 'late' }, win(), task(), hub).actionable, true, 'late machine stays actionable');
  assert.equal(askAction(machine, win(), task(), { snapshot: { ...hub.snapshot, tunnel: { state: 'disabled' } }, hubVersion: '1' }).actionable, true, 'local-only host');
  const cases = [
    [machine, win(), task({ state: 'stuck', ask: null })],
    [{ online: false }, win(), task()],
    [machine, win({ stale: true }), task()],
    [machine, win({ apiSilent: true }), task()],
    [machine, win(), task({ detail: QUESTION_TOO_LONG })],
    [machine, win(), task({ state: 'needs_approval', ask: 'command', detail: TOO_LONG })],
    [machine, win(), task({ askTs: null })],
    [machine, win(), task({ source: 'disk' })],
    [machine, win(), task({ state: 'needs_approval', ask: 'browser_action_launch' })],
  ];
  for (const [m, w, t] of cases) assert.equal(askAction(m, w, t, hub).actionable, false, JSON.stringify([m, w, t]));
  assert.match(askAction(machine, win(), task({ state: 'needs_approval', ask: 'browser_action_launch' }), hub).reason, /kind of request cannot be answered/);
  assert.equal(askAction(machine, win(), task(), { snapshot: { ...hub.snapshot, hubDisconnected: true } }).actionable, false);
  assert.equal(askAction(machine, win(), task(), { snapshot: { ...hub.snapshot, incompatible: { schema: 4 } } }).actionable, false);
  assert.equal(askAction(machine, win(), task(), { snapshot: { ...hub.snapshot, tunnel: { state: 'connecting' } } }).actionable, false);
  assert.equal(askAction(machine, win(), task(), { snapshot: null }).actionable, false);
});

test('B5 and F1: reasons for saved-file groups, older windows and unseen asks', () => {
  assert.match(askAction(machine, win({ source: 'disk', zooHubVersion: null }), task({ source: 'disk', askTs: null }), hub).reason, /saved files and no open VS Code window/);
  assert.match(askAction(machine, win({ zooHubVersion: '0.9' }), task({ askTs: null, ask: null }), hub).reason, /older Zoo Hub; reload/);
  assert.match(askAction(machine, win(), task({ source: 'disk', askTs: null }), hub).reason, /not seen this question live yet/);
});

test('B3: suggestion with a note follows Roo shift-click order', () => {
  assert.equal(joinSuggestion('', 'Yes'), 'Yes');
  assert.equal(joinSuggestion('  ', 'Yes'), 'Yes');
  assert.equal(joinSuggestion('line1\nline2', 'Yes'), 'line1\nline2 \nYes');
  const target = { machineId: 'M', windowId: 'w' };
  const t = task({ suggestions: [{ answer: 'Yes', mode: 'code' }] });
  assert.equal(buildRequest(target, t, { kind: 'suggestion', suggestionIndex: 0, text: 'note' }).request.text, 'note \nYes');
  for (const index of ['length', 'constructor', 1, -1, 0.5, '0']) {
    assert.ok(buildRequest(target, t, { kind: 'suggestion', suggestionIndex: index, text: '' }).error, `index ${index}`);
  }
  assert.ok(buildRequest(target, t, { kind: 'text', text: '  \n ' }).error, 'whitespace-only blocked');
  assert.ok(buildRequest(target, t, { kind: 'approve', text: '' }).error, 'approve does not fit a follow-up');
  const approval = task({ state: 'needs_approval', ask: 'command' });
  assert.equal(buildRequest(target, approval, { kind: 'text', text: 'no' }).request.decision, 'feedback');
  assert.equal(buildRequest(target, approval, { kind: 'reject', text: '' }).request.decision, 'reject');
});

function watcherWith(api, ask = 'followup', ts = 1111) {
  const watcher = new RooWatcher({ log: quiet, tasksDir: null });
  watcher.api = api;
  watcher.tasks.set('t1', liveTask(ask, ts));
  watcher.activeId = 't1';
  return watcher;
}
const request = (extra = {}) => ({ taskId: 't1', ask: 'followup', askTs: 1111, decision: 'answer', text: 'hi', ...extra });

test('B4: a stale request is refused once a newer ask message has arrived', async () => {
  const calls = [];
  const watcher = watcherWith({ answerAsk: (...args) => { calls.push(args); return Promise.resolve({ ok: true }); } }, 'command');
  watcher.onEvent('message', [{ taskId: 't1', message: askMessage('command', 2222, 'rm -rf x').message }]);
  const task1 = watcher.tasks.get('t1');
  assert.equal(task1.askTs, 1111); assert.equal(task1.pendingAskTs, 2222);
  const result = await watcher.answer(request({ ask: 'command', decision: 'approve', text: '' }));
  assert.equal(result.outcome, 'refused'); assert.deepEqual(calls, []);
});

test('B4: a request needs a numeric askTs and an allowed ask kind', async () => {
  const calls = [];
  const watcher = watcherWith({ answerAsk: (...args) => { calls.push(args); return Promise.resolve({ ok: true }); } });
  const task1 = newTask('t1', 0);
  applyEvent(task1, { name: 'taskInteractive' }, 1);
  task1.state = 'needs_approval';
  watcher.tasks.set('t1', task1);
  assert.equal((await watcher.answer(request({ ask: null, askTs: null, decision: 'approve' }))).outcome, 'refused');
  const browser = watcherWith({ answerAsk: (...args) => { calls.push(args); return Promise.resolve({ ok: true }); } }, 'browser_action_launch');
  browser.tasks.get('t1').state = 'needs_approval';
  assert.equal((await browser.answer(request({ ask: 'browser_action_launch', decision: 'approve' }))).outcome, 'refused');
  assert.deepEqual(calls, []);
});

test('B3 and B4: target checks, answered mark and Roo outcome mapping', async () => {
  const calls = [];
  const api = { answerAsk: (...a) => { calls.push(a); return Promise.resolve({ ok: true }); } };
  const watcher = watcherWith(api);
  assert.equal((await watcher.answer(request({ askTs: 1 }))).outcome, 'refused', 'stale askTs');
  assert.equal((await watcher.answer(request({ decision: 'approve' }))).outcome, 'refused', 'decision does not fit');
  assert.equal((await watcher.answer(request({ taskId: 'other' }))).outcome, 'refused', 'unknown task');
  const first = watcher.answer(request());
  const second = watcher.answer(request());
  assert.equal((await first).outcome, 'delivered');
  assert.match((await second).reason, /already answered/);
  assert.deepEqual(calls, [['t1', 'message', 'hi']]);

  const approvals = [];
  const approvalApi = { answerAsk: (...a) => { approvals.push(a); return Promise.resolve({ ok: true }); } };
  await watcherWith(approvalApi, 'command').answer(request({ ask: 'command', decision: 'approve', text: '' }));
  await watcherWith(approvalApi, 'tool').answer(request({ ask: 'tool', decision: 'approve', text: 'ok with note' }));
  await watcherWith(approvalApi, 'use_mcp_server').answer(request({ ask: 'use_mcp_server', decision: 'reject', text: '  ' }));
  await watcherWith(approvalApi, 'command').answer(request({ ask: 'command', decision: 'reject', text: 'why' }));
  await watcherWith(approvalApi, 'command').answer(request({ ask: 'command', decision: 'feedback', text: 'do x' }));
  assert.deepEqual(approvals, [
    ['t1', 'approve', undefined],
    ['t1', 'approve', 'ok with note'],
    ['t1', 'deny', undefined],
    ['t1', 'deny', 'why'],
    ['t1', 'message', 'do x'],
  ]);

  const refusing = watcherWith({ answerAsk: () => Promise.resolve({ ok: false, error: { code: 'TaskUnavailable', message: 'open in 2 views' } }) });
  const refused = await refusing.answer(request());
  assert.equal(refused.outcome, 'refused'); assert.equal(refused.code, 'TaskUnavailable'); assert.match(refused.reason, /open in 2 views/);
  assert.equal(refusing.tasks.get('t1').answeredTs, null, 'mark cleared after a refusal');
  const throwing = watcherWith({ answerAsk: () => { throw new Error('boom'); } });
  assert.equal((await throwing.answer(request())).outcome, 'failed');
  assert.match((await watcherWith({}).answer(request())).reason, /cannot be answered from the hub/, 'A1: missing method');
  const silent = watcherWith(api); silent.apiSilent = true;
  assert.equal((await silent.answer(request())).outcome, 'refused');
});

test('B7: oversize answers are refused before sending; timeout fails', async () => {
  const role = new HubRole({ log: quiet, useTunnel: false, answerDeliveryTimeoutMs: 50 });
  const big = await role.submitAnswer({ machineId: 'M', windowId: 'w', taskId: 't', ask: 'followup', askTs: 1, decision: 'answer', text: 'x'.repeat(MAX_LINE) });
  assert.match(big.reason, /too long/);
  role.role = 'viewer'; role.viewerWrite = () => 1;
  const timed = await role.submitAnswer({ machineId: 'M', windowId: 'w', taskId: 't', ask: 'followup', askTs: 1, decision: 'answer', text: 'hi' });
  assert.match(timed.reason, /^no confirmation within 30 seconds/);
  assert.equal(SCHEMA, 5, 'B9');
});

const pipeName = () => (process.platform === 'win32' ? `\\\\.\\pipe\\zh-answer-${randomUUID()}` : path.join(os.tmpdir(), `zh-a-${randomUUID().slice(0, 8)}.sock`));

test('B2: viewer → host → uplink → member → Roo and back', async (context) => {
  const port = 46900 + Math.floor(Math.random() * 100);
  const warnings = [];
  const watchful = { ...quiet, warn: (message) => warnings.push(message) };
  const host = new HubRole({ log: watchful, port, useTunnel: false, version: 't' });
  host.start();
  context.after(() => host.stop());
  await until(() => host.role === 'host', 3000, 'host');
  const viewer = new HubRole({ log: quiet, port, useTunnel: false, version: 't' });
  viewer.start();
  context.after(() => viewer.stop());
  const pipe = pipeName();
  const answered = [];
  const make = (windowId, answerOwn) => new MachineLink({
    log: watchful, pipe, identity: { machineId: 'M', machineLabel: 'M', host: 'M' }, answerOwn,
    getOwnWindow: () => ({ windowId, workspace: `/w/${windowId}`, rooVersion: '3', zooHubVersion: 't', tasks: [] }),
    hubOptions: { port, useTunnel: false, heartbeatMs: 5000, version: 't' },
  });
  const uplink = make('up', (r) => { answered.push(['up', r.text]); return Promise.resolve({ outcome: 'delivered' }); });
  uplink.start();
  context.after(() => uplink.stop());
  await until(() => uplink.role === 'uplink', 3000, 'uplink');
  const member = make('mem', (r) => { answered.push(['mem', r.text]); return Promise.resolve({ outcome: 'refused', reason: 'newer ask', code: null }); });
  member.start();
  context.after(() => member.stop());
  await until(() => member.role === 'member' && uplink.memberByWindow.has('mem') && host.owners.has('M') && viewer.viewerWrite, 5000, 'connected');
  const base = { machineId: 'M', taskId: 't', ask: 'followup', askTs: 1, decision: 'answer' };
  assert.equal((await viewer.submitAnswer({ ...base, windowId: 'mem', text: 'a\nb' })).reason, 'newer ask');
  assert.equal((await host.submitAnswer({ ...base, windowId: 'up', text: 'x' })).outcome, 'delivered');
  assert.equal((await viewer.submitAnswer({ ...base, windowId: 'gone', text: 'x' })).outcome, 'failed');
  assert.equal((await viewer.submitAnswer({ ...base, machineId: 'nobody', windowId: 'x', text: 'x' })).outcome, 'failed');
  assert.deepEqual(answered, [['mem', 'a\nb'], ['up', 'x']], 'line breaks kept');

  member.memberWrite({ type: 'answerResult', id: 'forged', outcome: 'delivered' });
  uplink.hub.sendAnswerResult({ id: 'forged2', outcome: 'delivered' });
  await until(() => warnings.some((w) => /window that was not asked/.test(w)) && warnings.some((w) => /hub: dropped an answer result/.test(w)), 3000, 'drops logged');
});

test('B6: panel sends from the stored ask, blocks duplicates and shows outcomes', async () => {
  let snapshot = { tunnel: { state: 'hosting' }, hubDisconnected: false, hubVersion: '1', machines: [{ machineId: 'M', online: true, windows: [
    { windowId: 'w', zooHubVersion: '1', workspace: '/w', tasks: [task({ suggestions: [{ answer: 'Yes', mode: 'code' }] })] },
  ] }] };
  const sent = []; let release;
  const panels = new AnswerPanels({ getSnapshot: () => snapshot, hubVersion: '1', submit: (r) => { sent.push(r); return new Promise((done) => { release = done; }); } });
  const entry = panels.open({ machineId: 'M', windowId: 'w', taskId: 't1' });
  const panel = entry.panel;
  assert.match(panel.webview.html, /Content-Security-Policy/);
  assert.equal(panel.lastView().enabled, true);
  assert.equal(panel.lastView().suggestions[0].mode, 'code');
  const pending = panel.deliver({ kind: 'suggestion', suggestionIndex: 0, text: 'note' })[0];
  assert.equal(panel.lastView().status, 'Sending…'); assert.equal(panel.lastView().enabled, false);
  await panel.deliver({ kind: 'text', text: 'again' })[0];
  assert.equal(sent.length, 1, 'duplicate blocked'); assert.equal(sent[0].text, 'note \nYes'); assert.equal(sent[0].askTs, 9);
  release({ outcome: 'delivered' }); await pending;
  assert.equal(panel.lastView().status, 'Delivered');
  snapshot = { ...snapshot, machines: [{ ...snapshot.machines[0], online: false }] };
  panels.refresh();
  assert.equal(panel.lastView().enabled, false); assert.match(panel.lastView().reason, /offline/);
  panels.dispose();
});

test('B6: the panel is retained when hidden and re-posts its view on return or page load', () => {
  const snapshot = { tunnel: { state: 'hosting' }, hubDisconnected: false, hubVersion: '1', machines: [{ machineId: 'M', online: true, windows: [
    { windowId: 'w', zooHubVersion: '1', workspace: '/w', tasks: [task({ title: 'Ask' })] },
  ] }] };
  const created = vscode.__state.webviewPanels.length;
  const panels = new AnswerPanels({ getSnapshot: () => snapshot, hubVersion: '1', submit: () => Promise.resolve({ outcome: 'delivered' }) });
  const panel = panels.open({ machineId: 'M', windowId: 'w', taskId: 't1' }).panel;
  assert.equal(vscode.__state.webviewPanels.length, created + 1);
  assert.equal(panel.title, 'Zoo Hub: Ask');
  const before = panel.posted.length;
  panel.setVisible(false);
  assert.equal(panel.posted.length, before, 'nothing posted while hidden');
  panel.setVisible(true);
  assert.equal(panel.posted.length, before + 1);
  panel.deliver({ kind: 'ready' });
  assert.equal(panel.posted.length, before + 2);
  panels.dispose();
});

test('B6 and B11: approval panel shows summary note for tool/MCP and surfaces refusal/failure without locking controls', async () => {
  const toolTask = task({ state: 'needs_approval', ask: 'tool', detail: 'edit src/a.js' });
  const snapshot = { tunnel: { state: 'hosting' }, hubDisconnected: false, hubVersion: '1', machines: [{ machineId: 'M', online: true, windows: [
    { windowId: 'w', zooHubVersion: '1', workspace: '/w', tasks: [toolTask] },
  ] }] };
  let nextResult = { outcome: 'refused', reason: 'open in 2 views' };
  const panels = new AnswerPanels({ getSnapshot: () => snapshot, hubVersion: '1', submit: () => Promise.resolve(nextResult) });
  const entry = panels.open({ machineId: 'M', windowId: 'w', taskId: 't1' });
  const panel = entry.panel;
  assert.equal(panel.lastView().approval, true);
  assert.equal(panel.lastView().summaryOnly, true);
  assert.match(panel.lastView().summaryNote, /short summary/);

  const revealedBefore = panel.revealed;
  assert.equal(panels.open({ machineId: 'M', windowId: 'w', taskId: 't1' }), entry);
  assert.equal(panel.revealed, revealedBefore + 1);

  await panel.deliver({ kind: 'text', text: '   ' })[0];
  assert.match(panel.lastView().status, /Type a response first/);
  assert.equal(panel.lastView().enabled, true);

  await panel.deliver({ kind: 'approve', text: '' })[0];
  assert.equal(panel.lastView().status, 'Refused: open in 2 views');
  assert.equal(panel.lastView().enabled, true);

  nextResult = { outcome: 'failed', reason: 'machine disconnected' };
  await panel.deliver({ kind: 'reject', text: 'no' })[0];
  assert.equal(panel.lastView().status, 'Failed: machine disconnected');
  assert.equal(panel.lastView().enabled, true);
  panels.dispose();
});

test('B6: page forwards empty text sends to the host and keeps Approve readable', () => {
  const html = pageHtml('n', '');
  assert.match(html, /const send = \(kind, extra\) => vscodeApi\.postMessage\(\{ kind, text: textBox\.value, \.\.\.extra \}\);/);
  assert.match(html, /'Send text', 'plain', \(\) => send\('text'\), view\.enabled/);
  assert.match(html, /'Send as feedback \(rejects\)', 'plain', \(\) => send\('text'\), view\.enabled/);
  const approveRule = html.match(/button\.approve \{[^}]*\}/)[0];
  assert.equal(approveRule, 'button.approve { background: #2e7d32; color: #fff; }');
});

test('B1 and B8: deferred follow-up publishes askTs and delivery + running event clears pending alert', async () => {
  const watcher = new RooWatcher({ log: quiet, tasksDir: null });
  const calls = [];
  watcher.api = {
    getConfiguration: () => ({ autoApprovalEnabled: true, alwaysAllowFollowupQuestions: true, followupAutoApproveTimeoutMs: 5000 }),
    answerAsk: (...args) => { calls.push(args); return Promise.resolve({ ok: true }); },
  };
  watcher.activeId = 't1';
  watcher.onEvent('message', [{ taskId: 't1', message: askMessage('followup', 7777).message }]);
  const snapBefore = watcher.snapshot()[0];
  assert.equal(snapBefore.state, 'needs_answer');
  assert.equal(snapBefore.ask, 'followup');
  assert.equal(snapBefore.askTs, 7777);
  assert.equal(typeof snapBefore.alertAfter, 'number');

  const delivered = await watcher.answer(request({ askTs: 7777, text: 'Yes' }));
  assert.equal(delivered.outcome, 'delivered');
  assert.deepEqual(calls, [['t1', 'message', 'Yes']]);

  watcher.onEvent('taskAskResponded', ['t1']);
  const snapAfter = watcher.snapshot()[0];
  assert.equal(snapAfter.state, 'running');
  assert.equal(snapAfter.ask, null);
  assert.equal(snapAfter.askTs, null);
  assert.equal(snapAfter.alertAfter, null);
});

test('tree: actionable asks get the inline answer action', () => {
  const state = { tunnel: { state: 'hosting' }, hubDisconnected: false, hubVersion: '1', machines: [{ machineId: 'M', label: 'M', online: true, status: 'online', windows: [
    { windowId: 'w', zooHubVersion: '1', workspace: '/w', tasks: [task({ stateSince: 0 }), task({ taskId: 't2', askTs: null, stateSince: 0 })] },
  ] }] };
  const tasks = buildTree(state, {})[0].children[0].children;
  const values = tasks.map((n) => n.item.contextValue);
  assert.deepEqual(values.sort(), [undefined, 'task-answerable'].sort());
});
