'use strict';
const { until, quiet } = require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const net = require('net');
const { EventEmitter } = require('events');
const vscode = require('vscode');
const { RooWatcher, resolveRooTasksDir } = require('../src/roo');
const { DiskTasks } = require('../src/disk');
const { savedState, State } = require('../src/state');
const { HubModel } = require('../src/model');
const { HubRole } = require('../src/hub');
const { MachineLink } = require('../src/uplink');
const { ndjson } = require('../src/protocol');
const { buildTree } = require('../src/tree');
const { planNotifications } = require('../src/notify');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const endpoint = (dir, name) => (process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}-${name}` : path.join(dir, `${name}.sock`));
const MIN = 60000;

function writeTask(dir, id, history, messages, mtimeMs) {
  const d = path.join(dir, id);
  fs.mkdirSync(d, { recursive: true });
  if (history) fs.writeFileSync(path.join(d, 'history_item.json'), JSON.stringify(history));
  if (messages) fs.writeFileSync(path.join(d, 'ui_messages.json'), JSON.stringify(messages));
  if (mtimeMs) {
    const at = new Date(mtimeMs);
    for (const f of ['history_item.json', 'ui_messages.json']) { try { fs.utimesSync(path.join(d, f), at, at); } catch { /* absent */ } }
  }
}

async function watcher(context, opts = {}) {
  const dir = tmp('zoohub-s5-');
  const api = new EventEmitter();
  api.getCurrentTaskStack = () => opts.stack || [];
  const logs = [];
  const log = { info: (m) => logs.push(m), warn: (m) => logs.push(m), error() {} };
  const w = new RooWatcher({ log, tasksDir: dir, savedCheckMs: 3600000, abortHoldMs: 50, ...opts.watcher });
  if (opts.before) opts.before(dir);
  await w.start({ api, version: 't' });
  context.after(() => { w.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { w, api, dir, logs };
}
const state = (w, id) => w.tasks.get(id) && w.tasks.get(id).state;

test('reconcile: saved delegation after the last live start shows Waiting on subtask', async (context) => {
  const { w, api, dir } = await watcher(context);
  api.emit('taskStarted', 'P');
  await until(() => w.tasks.get('P').baselineStatus !== undefined, 2000, 'baseline');
  assert.equal(w.tasks.get('P').baselineStatus, null, 'missing file: no baseline status');
  await w.checkSaved();
  assert.equal(state(w, 'P'), State.Running, 'missing file keeps live state');
  writeTask(dir, 'P', { status: 'delegated', awaitingChildId: 'C' }, null, Date.now() + 1000);
  await w.checkSaved();
  assert.equal(state(w, 'P'), State.WaitingSubtask);
  assert.equal(w.tasks.get('C').parentTaskId, 'P');
});

test('reconcile: an aborted task whose file then says delegated shows Waiting on subtask', async (context) => {
  const { w, api, dir } = await watcher(context);
  api.emit('taskStarted', 'P');
  await until(() => w.tasks.get('P').baselineStatus !== undefined, 2000, 'baseline');
  api.emit('taskAborted', 'P');
  await until(() => state(w, 'P') === State.Aborted, 2000, 'abort decided');
  writeTask(dir, 'P', { status: 'delegated' }, null, Date.now() + 1000);
  await w.checkSaved();
  assert.equal(state(w, 'P'), State.WaitingSubtask);
});

test('reconcile: saved completion shows Done as a subtask with no Done alert, parent unknown', async (context) => {
  const { w, api, dir } = await watcher(context);
  api.emit('taskStarted', 'S');
  await until(() => w.tasks.get('S').baselineStatus !== undefined, 2000, 'baseline');
  writeTask(dir, 'S', { status: 'completed' }, null, Date.now() + 1000);
  await w.checkSaved();
  const [t] = w.snapshot();
  assert.equal(t.state, State.Done);
  assert.equal(t.isSubtask, true);
  assert.equal(t.parentTaskId, null);
  const tr = [{ kind: 'task', machineId: 'm', label: 'm', windowId: 'w', workspace: '/w', task: t, from: 'running', initial: false }];
  assert.equal(planNotifications(tr, { attention: true, done: true }).items.length, 0);
});

test('reconcile: parent resume with file active stays Running', async (context) => {
  const { w, api, dir } = await watcher(context);
  writeTask(dir, 'P', { status: 'active' }, null);
  api.emit('taskCreated', 'P'); api.emit('taskActive', 'P');
  await until(() => w.tasks.get('P').baselineStatus !== undefined, 2000, 'baseline');
  writeTask(dir, 'P', { status: 'active' }, null, Date.now() + 1000);
  await w.checkSaved();
  assert.equal(state(w, 'P'), State.Running);
});

test('reconcile: a reopened finished subtask re-writing completed never overrides; its ask alerts', async (context) => {
  const { w, api, dir } = await watcher(context);
  writeTask(dir, 'S', { status: 'completed' }, null);
  api.emit('taskCreated', 'S');
  await until(() => w.tasks.get('S').baselineStatus !== undefined, 2000, 'baseline');
  assert.equal(w.tasks.get('S').baselineStatus, 'completed');
  writeTask(dir, 'S', { status: 'completed' }, null, Date.now() + 1000);
  await w.checkSaved();
  assert.equal(state(w, 'S'), State.Running);
  api.emit('message', { taskId: 'S', message: { type: 'ask', ask: 'followup', text: '{"question":"Which?"}', ts: Date.now() } });
  api.emit('taskInteractive', 'S');
  writeTask(dir, 'S', { status: 'completed' }, null, Date.now() + 2000);
  await w.checkSaved();
  const [t] = w.snapshot();
  assert.equal(t.state, State.NeedsAnswer);
  const tr = [{ kind: 'task', machineId: 'm', label: 'm', windowId: 'w', workspace: '/w', task: t, from: 'running', initial: false }];
  assert.equal(planNotifications(tr, { attention: true, done: true }).items.length, 1);
});

test('reconcile: a task live only through message events takes its baseline from the first read', async (context) => {
  const { w, api, dir } = await watcher(context, { stack: ['S'], before: (d) => writeTask(d, 'S', { status: 'completed' }, null) });
  api.emit('message', { taskId: 'S', message: { type: 'say', say: 'text', text: 'hello', ts: Date.now() } });
  api.emit('taskInteractive', 'S');
  assert.equal(w.tasks.get('S').source, 'api');
  const before = state(w, 'S');
  writeTask(dir, 'S', { status: 'completed' }, null, Date.now() + 1000);
  await w.checkSaved();
  writeTask(dir, 'S', { status: 'completed' }, null, Date.now() + 2000);
  await w.checkSaved();
  assert.equal(state(w, 'S'), before);
});

test('reconcile: a delegation written after the abort hold brings the parent back through the child', async (context) => {
  const { w, api, dir } = await watcher(context);
  api.emit('taskStarted', 'P');
  api.emit('taskAborted', 'P');
  api.emit('taskCreated', 'C');
  await until(() => !w.heldAborts.has('P'), 2000, 'abort decided');
  w.prune();
  assert.ok(!w.tasks.has('P'), 'aborted parent pruned');
  await until(() => w.tasks.get('C').baselineStatus !== undefined, 2000, 'baseline');
  writeTask(dir, 'P', { status: 'delegated', awaitingChildId: 'C' }, null);
  writeTask(dir, 'C', { status: 'active', parentTaskId: 'P' }, null, Date.now() + 1000);
  writeTask(dir, 'X', { status: 'active', workspace: '/w' }, null);
  await w.checkSaved();
  await until(() => w.tasks.has('P'), 2000, 'parent loaded');
  assert.equal(state(w, 'P'), State.WaitingSubtask);
  assert.deepEqual(w.snapshot().map((t) => t.taskId), ['P', 'C']);
  assert.ok(!w.tasks.has('X'), 'no task outside the stack');
});

test('silence: saved writes with no events flag the window, report from saved files, and clear on an event', async (context) => {
  const { w, api, dir, logs } = await watcher(context, { watcher: { silenceAfterMs: 1000 } });
  api.emit('taskStarted', 'T');
  await until(() => w.tasks.get('T').baselineStatus !== undefined, 2000, 'baseline');
  writeTask(dir, 'T', { status: 'active' }, [{ ts: Date.now() - MIN, type: 'ask', ask: 'followup', text: '{"question":"Q?"}' }]);
  await w.checkSaved();
  assert.equal(w.apiSilent, false, 'no flag within the threshold after start');
  w.lastEventAt = Date.now() - 5000;
  await w.checkSaved();
  assert.equal(w.apiSilent, true);
  assert.equal(w.tasks.get('T').source, 'disk');
  assert.equal(state(w, 'T'), State.NeedsAnswer, 'stack from saved files');
  await w.checkSaved();
  assert.equal(logs.filter((m) => /Roo API silent/.test(m)).length, 1, 'logged once per episode');
  w.checkInactive(Date.now() + 3600000);
  assert.equal(w.tasks.get('T').inactive, undefined, 'no inactivity hint on saved-file tasks');
  api.emit('message', { taskId: 'T', message: { type: 'say', say: 'text', text: 'x', partial: true } });
  assert.equal(w.apiSilent, false);
  assert.equal(logs.filter((m) => /resumed/.test(m)).length, 1);
  assert.equal(w.tasks.get('T').source, 'disk', 'saved state stays until a non-partial event');
  api.emit('taskActive', 'T');
  assert.equal(w.tasks.get('T').source, 'api');
});

test('silence: a saved-file fallback task goes Unknown after 10 minutes without writes', async (context) => {
  const { w, api, dir } = await watcher(context, { watcher: { silenceAfterMs: 1000 } });
  api.emit('taskStarted', 'T');
  await until(() => w.tasks.get('T').baselineStatus !== undefined, 2000, 'baseline');
  writeTask(dir, 'T', { status: 'active' }, [{ ts: Date.now(), type: 'say', say: 'text', text: 'working' }]);
  w.lastEventAt = Date.now() - 5000;
  await w.checkSaved();
  assert.equal(state(w, 'T'), State.Running);
  writeTask(dir, 'T', null, null, Date.now() - 11 * MIN);
  await w.checkSaved();
  assert.equal(state(w, 'T'), State.Unknown);
});

test('silence: the tree shows plug for a silent window, stale wins, tasks still count', () => {
  const model = new HubModel();
  model.hello('A', { machineLabel: 'A' }, Date.now());
  const task = { taskId: 't', state: 'needs_answer', stateSince: Date.now() };
  model.sync('A', [{ windowId: 'w1', workspace: '/one', rooVersion: 'r', apiSilent: true, tasks: [task] },
    { windowId: 'w2', workspace: '/two', rooVersion: 'r', apiSilent: true, stale: true, tasks: [] }], 0, Date.now());
  const st = { machines: model.toJSON() };
  assert.equal(model.attentionCount(), 1);
  const [machine] = buildTree(st, {});
  const one = machine.children.find((c) => c.item.label === 'one').item;
  const two = machine.children.find((c) => c.item.label === 'two').item;
  assert.equal(one.description, 'Roo API silent · from saved task files');
  assert.equal(one.iconPath.id, 'plug');
  assert.equal(two.description, 'stale');
});

test('silence: HubRole.status().silentWindows tracks apiSilent windows and flag raises no alert', async (context) => {
  const hubPort = 47700 + Math.floor(Math.random() * 200);
  const hub = new HubRole({ log: quiet, port: hubPort, useTunnel: false, version: 't' });
  context.after(() => hub.stop());
  hub.start();
  await until(() => hub.role === 'host', 3000, 'host');
  const now = Date.now();
  hub.model.hello('M1', { machineLabel: 'M1' }, now);
  const silentSync = hub.model.sync('M1', [
    { windowId: 'w1', workspace: '/silent-ws', rooVersion: '3.53', apiSilent: true, tasks: [{ taskId: 'r1', state: 'running', stateSince: now }] },
    { windowId: 'w2', workspace: '/normal-ws', rooVersion: '3.53', tasks: [] },
  ], 0, now);
  assert.deepEqual(hub.status().silentWindows, [{ machine: 'M1', workspace: '/silent-ws' }]);
  assert.equal(planNotifications(silentSync, { attention: true, done: true }).items.length, 0);
  hub.model.sync('M1', [
    { windowId: 'w1', workspace: '/silent-ws', rooVersion: '3.53', apiSilent: false, tasks: [{ taskId: 'r1', state: 'running', stateSince: now }] },
  ], 0, now + 1000);
  assert.deepEqual(hub.status().silentWindows, []);
});

test('running window: closure cutoff makes earlier writes Unknown; later writes Running again', () => {
  const now = Date.now();
  const msgs = [{ ts: now - 5000, type: 'say', say: 'text', text: 'working' }];
  assert.equal(savedState(msgs, {}, now - 5000, now).state, State.Running);
  assert.equal(savedState(msgs, {}, now - 11 * MIN, now).state, State.Unknown);
  assert.equal(savedState(msgs, {}, now - 5000, now, { runningAfter: now - 4000 }).state, State.Unknown);
  assert.equal(savedState(msgs, {}, now - 3000, now, { runningAfter: now - 4000 }).state, State.Running);
  const model = new HubModel();
  model.hello('A', { machineLabel: 'A' }, now);
  model.sync('A', [{ windowId: 'disk:w', source: 'disk', workspace: '/w', tasks: [{ taskId: 't', state: State.Running, stateSince: now }] }], 0, now);
  const transitions = model.sync('A', [{ windowId: 'disk:w', source: 'disk', workspace: '/w', tasks: [{ taskId: 't', state: State.Unknown, stateSince: now }] }], 0, now + 11 * MIN);
  assert.equal(model.attentionCount(), 0);
  assert.equal(planNotifications(transitions, { attention: true, done: true }).items.length, 0);
});

test('running window: a closed folder shows Unknown, then Running after a later write', async (context) => {
  const dir = tmp('zoohub-s5-disk-');
  const disk = new DiskTasks({ dir, log: quiet, rescanMs: 3600000 });
  context.after(() => { disk.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  writeTask(dir, 'T', { workspace: '/W' }, [{ ts: Date.now(), type: 'say', say: 'text', text: 'x' }]);
  await disk.start();
  assert.equal(disk.tasks.get('T').t.state, State.Running);
  await disk.folderClosed('/w', Date.now() + 10);
  assert.equal(disk.tasks.get('T').t.state, State.Unknown);
  writeTask(dir, 'T', null, null, Date.now() + 1000);
  await disk.load('T', true);
  assert.equal(disk.tasks.get('T').t.state, State.Running);
});

test('running window: the uplink sets a cutoff after a live member closes, unless another window holds the folder', async (context) => {
  const link = new MachineLink({ log: quiet, closureDelayMs: 20, identity: {} });
  const calls = [];
  link.disk = { folderClosed: async (ws, at) => calls.push([ws, at]), stop() {} };
  context.after(() => link.stop());
  const t0 = Date.now();
  link.scheduleClosure('/W');
  await until(() => calls.length === 1, 1000, 'cutoff');
  assert.equal(calls[0][0], '/W');
  assert.ok(calls[0][1] >= t0 + 20, 'cutoff waits for the shutdown write');
  link.windows.set('other', { windowId: 'other', workspace: '/w', rooVersion: 'r', tasks: [] });
  link.scheduleClosure('/W');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls.length, 1, 'another live window on the folder prevents the cutoff');
});

test('running window: scheduleClosure cutoff never falls below scheduled time + closureDelayMs', async (context) => {
  const link = new MachineLink({ log: quiet, closureDelayMs: 20, identity: {} });
  const calls = [];
  link.disk = { folderClosed: async (workspace, cutoff) => calls.push([workspace, cutoff]), stop() {} };
  const origDateNow = Date.now;
  let fakeNow = 1000;
  Date.now = () => fakeNow;
  context.after(() => {
    Date.now = origDateNow;
    link.stop();
  });

  // Timer fires while wall clock is still before scheduled time + closureDelayMs.
  link.scheduleClosure('/early');
  fakeNow = 1015;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['/early', 1020]);

  // Timer fires after wall clock has passed scheduled time + closureDelayMs.
  fakeNow = 2000;
  link.scheduleClosure('/late');
  fakeNow = 2050;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ['/late', 2050]);
});

test('running window: closing a real member socket sets cutoff only with rooVersion and ignores shutdown writes within closureDelayMs', async (context) => {
  const dir = tmp('zoohub-s5-pipe-');
  const tasksDir = path.join(dir, 'tasks');
  writeTask(tasksDir, 'T', { workspace: '/W' }, [{ ts: Date.now(), type: 'say', say: 'text', text: 'working' }]);
  const pipe = endpoint(dir, 'up');
  const unusedPort = 47700 + Math.floor(Math.random() * 200);
  const link = new MachineLink({
    log: quiet, pipe, identity: { machineId: 'M', machineLabel: 'M', host: 'M' },
    diskDir: tasksDir, diskOptions: { rescanMs: 3600000 }, closureDelayMs: 80,
    getOwnWindow: () => ({ windowId: 'up', workspace: '/other', rooVersion: '3.53', tasks: [] }),
    hubOptions: { port: unusedPort, useTunnel: false, version: 't' },
  });
  const sockets = [];
  context.after(() => {
    for (const socket of sockets) socket.destroy();
    link.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  link.start();
  await until(() => link.role === 'uplink' && link.disk && link.disk.tasks.has('T'), 3000, 'uplink and disk ready');
  assert.equal(link.disk.tasks.get('T').t.state, State.Running);

  const connectMember = () => new Promise((resolve, reject) => {
    const sock = net.connect(pipe);
    sockets.push(sock);
    const write = ndjson(sock, () => {});
    sock.on('error', reject);
    sock.once('connect', () => resolve({ sock, write }));
  });

  // A member without Roo's API must not produce a closure cutoff when its pipe closes.
  const withoutRoo = await connectMember();
  withoutRoo.write({ type: 'window', windowId: 'no-roo', workspace: '/W', tasks: [] });
  await until(() => link.windows.has('no-roo'), 2000, 'no-roo member registered');
  withoutRoo.sock.end();
  await until(() => !link.windows.has('no-roo'), 2000, 'no-roo member closed');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(link.disk.closedAt.size, 0, 'window without rooVersion produces no cutoff');
  assert.equal(link.disk.tasks.get('T').t.state, State.Running);

  // A live member with rooVersion captures the window before deletion and applies the cutoff after closureDelayMs.
  const withRoo = await connectMember();
  withRoo.write({ type: 'window', windowId: 'live-w', workspace: '/W', rooVersion: '3.53', tasks: [] });
  await until(() => link.windows.has('live-w'), 2000, 'live member registered');
  withRoo.sock.end();
  await until(() => !link.windows.has('live-w'), 2000, 'live member closed');
  // Shutdown save lands inside closureDelayMs and must not keep the task Running.
  writeTask(tasksDir, 'T', null, null, Date.now());
  await until(() => link.disk.tasks.get('T').t.state === State.Unknown, 2000, 'cutoff applied after closureDelayMs');
  assert.ok(link.disk.closedAt.has('/w'));

  // A later write after the cutoff restores Running.
  writeTask(tasksDir, 'T', null, null, Date.now() + 1000);
  await link.disk.load('T', true);
  assert.equal(link.disk.tasks.get('T').t.state, State.Running);
});

test('storage: usable custom path kept untrimmed; unusable one warns and falls back', async (context) => {
  const dir = tmp('zoohub-s5-store-');
  context.after(() => { delete vscode.__state.config['roo-cline.customStoragePath']; fs.rmSync(dir, { recursive: true, force: true }); });
  const context2 = { globalStorageUri: { fsPath: path.join(dir, 'gs', 'simurg79.zoo-hub') } };
  const fallback = path.join(dir, 'gs', 'rooveterinaryinc.roo-cline', 'tasks');
  const warnings = [];
  const log = { info() {}, warn: (m) => warnings.push(m), error() {} };
  assert.equal(await resolveRooTasksDir(context2, log), fallback);
  const custom = path.join(dir, 'custom ');
  vscode.__state.config['roo-cline.customStoragePath'] = custom;
  assert.equal(await resolveRooTasksDir(context2, log), path.join(custom, 'tasks'));
  assert.ok(fs.existsSync(custom), 'created like Roo does');
  const blocker = path.join(dir, 'file');
  fs.writeFileSync(blocker, '');
  vscode.__state.config['roo-cline.customStoragePath'] = path.join(blocker, 'sub');
  assert.equal(await resolveRooTasksDir(context2, log), fallback);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(path.join(blocker, 'sub')));
});

test('storage: an unreadable default store logs once and live reporting continues', async (context) => {
  const warnings = [];
  const disk = new DiskTasks({ dir: path.join(os.tmpdir(), 'zoohub-missing-store-xyz'), log: { info: (m) => warnings.push(m), warn: (m) => warnings.push(m) } });
  context.after(() => disk.stop());
  await disk.start();
  assert.equal(warnings.length, 1);
  const { w, api } = await watcher(context);
  api.emit('taskStarted', 'L');
  assert.equal(w.snapshot()[0].taskId, 'L');
});
