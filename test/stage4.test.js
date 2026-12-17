'use strict';
const { until, sleep, quiet } = require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const net = require('net');
const { EventEmitter } = require('events');
const { RooWatcher } = require('../src/roo');
const { DiskTasks } = require('../src/disk');
const { HubRole } = require('../src/hub');
const { HubModel } = require('../src/model');
const { MachineLink, HubLink, splitSync } = require('../src/uplink');
const { SCHEMA, TOO_LONG, MAX_LINE, ndjson, fitWindow } = require('../src/protocol');
const { askDetail } = require('../src/state');
const { readMessages, TAIL_MAX } = require('../src/history');
const { TrafficCounter } = require('../src/traffic');
const { buildTree, taskDocument } = require('../src/tree');

let nextPort = 47200 + Math.floor(Math.random() * 500);
const port = () => nextPort++;
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const writeTask = (dir, id, msgs, hist) => {
  const taskDir = path.join(dir, id); fs.mkdirSync(taskDir, { recursive: true });
  if (msgs) fs.writeFileSync(path.join(taskDir, 'ui_messages.json'), JSON.stringify(msgs));
  if (hist) fs.writeFileSync(path.join(taskDir, 'history_item.json'), JSON.stringify(hist));
};
const age = (dir, id, ms) => {
  const when = (Date.now() - ms) / 1000;
  for (const f of fs.readdirSync(path.join(dir, id))) fs.utimesSync(path.join(dir, id, f), when, when);
  fs.utimesSync(path.join(dir, id), when, when);
};
const say = (text, ts = Date.now()) => ({ ts, type: 'say', say: 'text', text });
const commandAsk = (text, ts = Date.now() - 60000) => ({ ts, type: 'ask', ask: 'command', text });

async function watcher(dir, { holdMs = 300, stack = [] } = {}) {
  const api = Object.assign(new EventEmitter(), { getCurrentTaskStack: () => stack });
  const w = new RooWatcher({ log: quiet, tasksDir: dir, abortHoldMs: holdMs });
  const published = [];
  w.on('changed', () => published.push(w.snapshot()));
  await w.start({ api, version: '3.53.0' });
  return { api, w, published };
}
const ids = (snapshot) => snapshot.map((t) => t.taskId);

test('live delegation: three levels nested after holds longer than the publish debounce; a genuine abort is never sent', async () => {
  const dir = tmp('zoohub-s4-deleg-');
  const { api, w, published } = await watcher(dir, { holdMs: 1000 });
  try {
    api.emit('taskCreated', 'G'); api.emit('taskStarted', 'G');
    api.emit('taskAborted', 'G');
    api.emit('taskCreated', 'P'); api.emit('taskStarted', 'P');
    writeTask(dir, 'G', null, { status: 'delegated', awaitingChildId: 'P' });
    await sleep(700);
    assert.ok(w.tasks.has('G'), 'a parent with a held abort is not pruned before its read');
    await until(() => w.tasks.get('G')?.state === 'waiting_subtask', 3000, 'grandparent waiting');
    api.emit('taskAborted', 'P');
    api.emit('taskCreated', 'C'); api.emit('taskStarted', 'C');
    writeTask(dir, 'P', null, { status: 'delegated', awaitingChildId: 'C', parentTaskId: 'G' });
    await until(() => w.tasks.get('P')?.state === 'waiting_subtask' && ids(w.snapshot()).length === 3, 3000, 'parent waiting');
    await until(() => published.length && ids(published[published.length - 1]).join() === 'G,P,C', 2000, 'stack published');
    const last = published[published.length - 1];
    assert.deepEqual(last.map((t) => [t.taskId, t.state, t.parentTaskId]),
      [['G', 'waiting_subtask', null], ['P', 'waiting_subtask', 'G'], ['C', 'running', 'P']]);

    api.emit('taskCreated', 'X'); api.emit('taskAborted', 'X');
    api.emit('taskCreated', 'Y'); api.emit('taskStarted', 'Y');
    writeTask(dir, 'X', null, { status: 'active' });
    await until(() => !w.tasks.has('X'), 4000, 'genuine abort pruned after its hold');
    assert.ok(published.every((snapshot) => !ids(snapshot).includes('X')), 'the genuine abort was never sent');
    assert.deepEqual(ids(w.snapshot()), ['Y']);
  } finally { w.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const variant of ['real order', 'completed before the abort']) {
  test(`parent resume (${variant}): the child is hidden, the parent becomes active under its grandparent`, async () => {
    const { api, w, published } = await watcher(null, { holdMs: 300 });
    try {
      api.emit('taskCreated', 'G'); api.emit('taskDelegated', 'G', 'P');
      api.emit('taskCreated', 'P'); api.emit('taskDelegated', 'P', 'C');
      api.emit('taskCreated', 'C');
      await until(() => published.length && ids(published[published.length - 1]).join() === 'G,P,C', 2000, 'three-level stack');
      const before = published.length;
      if (variant !== 'real order') api.emit('taskCompleted', 'C', {}, {}, { isSubtask: true });
      api.emit('taskAborted', 'C');
      api.emit('taskCreated', 'P'); api.emit('taskActive', 'P');
      await sleep(800);
      assert.equal(w.tasks.has('C'), false, 'the finished child is pruned');
      const after = published.slice(before);
      assert.ok(after.length >= 1);
      assert.ok(after.every((snapshot) => !ids(snapshot).includes('C')), 'the child is never sent as aborted or done');
      assert.deepEqual(w.snapshot().map((t) => [t.taskId, t.state]), [['G', 'waiting_subtask'], ['P', 'running']]);
    } finally { w.dispose(); }
  });
}

test('a finished active task with no parent resuming stays shown until a new task starts', async () => {
  const { api, w } = await watcher(null);
  try {
    api.emit('taskCreated', 'A'); api.emit('taskCompleted', 'A', {}, {}, {});
    await sleep(700);
    assert.deepEqual(w.snapshot().map((t) => [t.taskId, t.state]), [['A', 'done']]);
    api.emit('taskCreated', 'B');
    await sleep(700);
    assert.deepEqual(ids(w.snapshot()), ['B']);
    assert.equal(w.tasks.has('A'), false);
  } finally { w.dispose(); }
});

test('scope: two live windows report only task stacks; sibling and older asks are not counted or alerted; aborted task stays until window closes', async () => {
  const dir = tmp('zoohub-s4-twowin-');
  const trafficDir = tmp('zoohub-s4-tr-');
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}` : path.join(dir, 'up.sock');
  const hubPort = port();
  const hub = new HubRole({ log: quiet, port: hubPort, useTunnel: false, version: 't', trafficFile: path.join(trafficDir, 'traffic.json') });
  const alerts = [];
  hub.on('notify', (items) => alerts.push(...items));
  const first = await watcher(dir, { holdMs: 250 });
  const second = await watcher(dir, { holdMs: 250 });
  const uplink = new MachineLink({
    log: quiet, pipe, identity: { machineId: 'M', machineLabel: 'M', host: 'M' },
    getOwnWindow: () => ({ windowId: 'win1', workspace: '/proj1', rooVersion: '3.53.0', tasks: first.w.snapshot() }),
    hubOptions: { port: hubPort, useTunnel: false, heartbeatMs: 5000, version: 't' },
  });
  const member = new MachineLink({
    log: quiet, pipe, identity: { machineId: 'M', machineLabel: 'M', host: 'M' },
    getOwnWindow: () => ({ windowId: 'win2', workspace: '/proj2', rooVersion: '3.53.0', tasks: second.w.snapshot() }),
    hubOptions: { port: hubPort, useTunnel: false, heartbeatMs: 5000, version: 't' },
  });
  first.w.on('changed', () => uplink.publishOwn());
  second.w.on('changed', () => member.publishOwn());
  try {
    hub.start();
    await until(() => hub.role === 'host', 3000, 'host');
    uplink.start();
    await until(() => uplink.role === 'uplink' && uplink.hub?.state === 'connected', 5000, 'uplink connected');
    member.start();
    await until(() => member.role === 'member', 5000, 'member connected');

    // Window 1: older task with pending ask, sibling with pending ask, and active subtask under parent.
    first.api.emit('taskCreated', 'old1');
    first.api.emit('message', { taskId: 'old1', action: 'created', message: { ts: Date.now(), type: 'ask', ask: 'command', text: 'echo old1' } });
    first.api.emit('taskInteractive', 'old1');
    first.api.emit('taskCreated', 'P1');
    first.api.emit('taskDelegated', 'P1', 'S1');
    first.api.emit('taskCreated', 'S1');
    first.api.emit('message', { taskId: 'S1', action: 'created', message: { ts: Date.now(), type: 'ask', ask: 'command', text: 'echo sib1' } });
    first.api.emit('taskInteractive', 'S1');
    first.api.emit('taskDelegated', 'P1', 'C1');
    first.api.emit('taskCreated', 'C1');

    // Window 2: older task with pending ask, finished sibling, and active subtask under parent.
    second.api.emit('taskCreated', 'old2');
    second.api.emit('message', { taskId: 'old2', action: 'created', message: { ts: Date.now(), type: 'ask', ask: 'command', text: 'echo old2' } });
    second.api.emit('taskInteractive', 'old2');
    second.api.emit('taskCreated', 'P2');
    second.api.emit('taskDelegated', 'P2', 'S2');
    second.api.emit('taskCreated', 'S2');
    second.api.emit('taskCompleted', 'S2', {}, {}, { isSubtask: true });
    second.api.emit('taskDelegated', 'P2', 'C2');
    second.api.emit('taskCreated', 'C2');

    await until(() => {
      const win1 = hub.model.findWindow('M', 'win1');
      const win2 = hub.model.findWindow('M', 'win2');
      return win1 && ids(win1.tasks).join() === 'P1,C1' && win2 && ids(win2.tasks).join() === 'P2,C2';
    }, 5000, 'both task stacks at the hub');

    assert.equal(hub.model.attentionCount(), 0, 'sibling and older asks are not counted');
    assert.deepEqual(alerts, [], 'sibling and older asks are not alerted');
    const machineNode = buildTree(hub.snapshot(), {})[0];
    assert.equal(machineNode.children.length, 2, 'both live windows appear');
    for (const [index, parentId, childId] of [[0, 'P1', 'C1'], [1, 'P2', 'C2']]) {
      const windowNode = machineNode.children[index];
      assert.equal(windowNode.children.length, 1, 'only the root parent at top level');
      assert.match(windowNode.children[0].item.id, new RegExp(`:${parentId}$`));
      assert.equal(windowNode.children[0].children.length, 1, 'active subtask nested under parent');
      assert.match(windowNode.children[0].children[0].item.id, new RegExp(`:${childId}$`));
    }

    // Genuine abort with no parent resuming stays shown until the window closes.
    second.api.emit('taskCreated', 'A2');
    writeTask(dir, 'A2', [say('Aborted task')], { status: 'active', task: 'Aborted task' });
    second.api.emit('taskAborted', 'A2');
    await until(() => hub.model.findTask('M', 'win2', 'A2')?.state === 'aborted', 5000, 'aborted task shown at hub');
    await sleep(700);
    assert.equal(hub.model.findTask('M', 'win2', 'A2')?.state, 'aborted', 'aborted task stays shown');
    member.stop();
    await until(() => !hub.model.findWindow('M', 'win2'), 5000, 'closing window removes finished task');
    assert.ok(hub.model.findWindow('M', 'win1'), 'the other window remains');
  } finally {
    member.stop(); uplink.stop(); first.w.dispose(); second.w.dispose(); hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(trafficDir, { recursive: true, force: true });
  }
});

test('reload mid-subtask: saved parents load as waiting, without siblings', async () => {
  const dir = tmp('zoohub-s4-reload-');
  try {
    writeTask(dir, 'G', [say('Grand')], { status: 'delegated', awaitingChildId: 'P', task: 'Grand' });
    writeTask(dir, 'P', [say('Parent')], { status: 'delegated', awaitingChildId: 'C', parentTaskId: 'G', task: 'Parent' });
    writeTask(dir, 'S', [say('Sibling')], { status: 'completed', parentTaskId: 'P', task: 'Sibling' });
    writeTask(dir, 'C', [say('Child')], { status: 'active', parentTaskId: 'P', task: 'Child' });
    const { w } = await watcher(dir, { stack: ['G', 'P', 'C'] });
    try {
      assert.deepEqual(w.snapshot().map((t) => [t.taskId, t.state]), [['G', 'waiting_subtask'], ['P', 'waiting_subtask'], ['C', 'running']]);
    } finally { w.dispose(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function linkWithDisk(disk, folderIntervalMs = 10000) {
  const link = new MachineLink({ log: quiet, folderIntervalMs });
  const sent = []; const gone = []; const omitted = [];
  link.role = 'uplink'; link.disk = disk;
  link.hub = { sendWindow: (w) => sent.push(JSON.parse(JSON.stringify(w))), sendGone: (id) => gone.push(id), sendOmitted: (n) => omitted.push(n), stop() {} };
  return { link, sent, gone, omitted };
}

test('saved scope: newest task and ancestors per folder; live folders skipped; old ancestors kept through rescans', async () => {
  const dir = tmp('zoohub-s4-scope-');
  const disk = new DiskTasks({ dir, log: quiet, rescanMs: 60000 });
  try {
    const now = Date.now();
    writeTask(dir, 'anc', [say('Ancestor', now - 4 * 86400000)], { workspace: '/a', status: 'delegated', task: 'Ancestor' });
    age(dir, 'anc', 3 * 86400000);
    writeTask(dir, 'older', [say('Older', now - 60000)], { workspace: '/a', task: 'Older' });
    age(dir, 'older', 60000);
    writeTask(dir, 'newest', [say('Newest')], { workspace: '/a', parentTaskId: 'anc', task: 'Newest' });
    writeTask(dir, 'live', [say('Live folder task')], { workspace: 'C:\\Work\\Live' });
    writeTask(dir, 'noroo', [say('No Roo window task')], { workspace: '/noroo' });
    await disk.fullScan();
    const { link, sent } = linkWithDisk(disk);
    link.windows.set('w1', { windowId: 'w1', workspace: 'c:\\work\\live', rooVersion: '3.53.0', tasks: [] });
    link.windows.set('w2', { windowId: 'w2', workspace: '/noroo', rooVersion: null, tasks: [] });
    link.refreshDisk();
    const byFolder = Object.fromEntries(sent.map((w) => [w.workspace, ids(w.tasks)]));
    assert.deepEqual(byFolder, { '/a': ['anc', 'newest'], '/noroo': ['noroo'] }, JSON.stringify(byFolder));
    await disk.periodic();
    assert.ok(disk.tasks.has('anc'), 'an ancestor older than 24 h survives the rescan while in a stack');
    assert.deepEqual(ids(disk.windows(() => false).find((w) => w.workspace === '/a').tasks), ['anc', 'newest']);
  } finally { disk.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('saved updates: activity-only writes send nothing; asks go at once; other changes paced as whole windows', async () => {
  const dir = tmp('zoohub-s4-update-');
  const disk = new DiskTasks({ dir, log: quiet, rescanMs: 60000 });
  const rescan = async (id) => { await disk.load(id, true); await disk.loadAncestors(); link.refreshDisk(); };
  const { link, sent, gone } = linkWithDisk(disk, 400);
  try {
    writeTask(dir, 'A', [say('Parent', Date.now() - 5000)], { workspace: '/f', status: 'delegated', mode: 'architect', task: 'Parent' });
    age(dir, 'A', 5000);
    const messages = [say('Child task')];
    writeTask(dir, 'T', messages, { workspace: '/f', parentTaskId: 'A', task: 'Child task', totalCost: 0.1 });
    await disk.fullScan();
    link.refreshDisk();
    assert.equal(sent.length, 1);
    assert.deepEqual(ids(sent[0].tasks), ['A', 'T']);

    messages.push({ ts: Date.now(), type: 'say', say: 'api_req_started', text: '{}' });
    writeTask(dir, 'T', messages, { workspace: '/f', parentTaskId: 'A', task: 'Child task', totalCost: 0.2 });
    await rescan('T');
    assert.equal(sent.length, 1, 'a Running append and a cost change send nothing');

    messages.push(commandAsk('make check'));
    writeTask(dir, 'T', messages, { workspace: '/f', parentTaskId: 'A', task: 'Child task' });
    await rescan('T');
    assert.equal(sent.length, 2, 'a new ask is sent at once inside the interval');
    assert.equal(sent[1].tasks[1].state, 'needs_approval');
    assert.ok(typeof sent[1].tasks[1].stateSince === 'number');

    writeTask(dir, 'A', [say('Parent', Date.now() - 5000)], { workspace: '/f', status: 'delegated', mode: 'code', task: 'Parent' });
    age(dir, 'A', 5000);
    await rescan('A');
    assert.equal(sent.length, 2, 'a non-attention change waits for the interval');
    await until(() => sent.length === 3, 2000, 'trailing send');
    assert.equal(sent[2].tasks[0].mode, 'code', 'the changed ancestor is current');
    assert.equal(sent[2].tasks[1].state, 'needs_approval');

    fs.rmSync(path.join(dir, 'T'), { recursive: true, force: true });
    await rescan('T');
    await until(() => sent.length === 4 || gone.length, 2000, 'removal');
    assert.ok(gone.length || ids(sent[3].tasks).join() === 'A', 'removal arrives as windowGone or a smaller whole window');
  } finally { link.stop(); disk.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('saved scope: an activity-only write that makes another task the folder\'s newest is reported', async () => {
  const dir = tmp('zoohub-s4-head-');
  const disk = new DiskTasks({ dir, log: quiet, rescanMs: 60000 });
  try {
    writeTask(dir, 'first', [say('First')], { workspace: '/h', task: 'First' });
    age(dir, 'first', 60000);
    writeTask(dir, 'second', [say('Second')], { workspace: '/h', task: 'Second' });
    await disk.fullScan();
    assert.deepEqual(ids(disk.windows(() => false)[0].tasks), ['second']);
    const later = (Date.now() + 5000) / 1000;
    fs.utimesSync(path.join(dir, 'first', 'ui_messages.json'), later, later);
    assert.equal(await disk.load('first', false), true, 'the folder\'s chosen task changed');
    assert.deepEqual(ids(disk.windows(() => false)[0].tasks), ['first']);
  } finally { disk.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('history: a large file reports the same recent change from a bounded tail, titled from history', async () => {
  const dir = tmp('zoohub-s4-hist-');
  const disk = new DiskTasks({ dir, log: quiet, rescanMs: 60000 });
  try {
    const filler = Array.from({ length: 1200 }, (_, iter) => say(`old reply ${iter} ${'x'.repeat(4000)}`, Date.now() - 600000 + iter));
    const large = [say('First reply that is not the title', Date.now() - 700000), ...filler, commandAsk('make installcheck')];
    writeTask(dir, 'big', large, { workspace: '/big', task: 'Saved title' });
    writeTask(dir, 'small', [say('Saved title'), commandAsk('make installcheck')], { workspace: '/small', task: 'Saved title' });
    const file = path.join(dir, 'big', 'ui_messages.json');
    assert.ok(fs.statSync(file).size > TAIL_MAX);
    const read = await readMessages(file);
    assert.equal(read.tail, true);
    assert.ok(read.messages.length < large.length / 4, 'only recent messages were read');
    await disk.fullScan();
    for (const id of ['big', 'small']) {
      const { t } = disk.tasks.get(id);
      assert.equal(t.state, 'needs_approval', id); assert.equal(t.detail, 'make installcheck', id); assert.equal(t.title, 'Saved title', id);
    }
    large.push(say('another reply'));
    fs.writeFileSync(file, JSON.stringify(large));
    await disk.load('big', true);
    assert.equal(disk.tasks.get('big').t.title, 'Saved title', 'appending does not change the title');
  } finally { disk.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('message fit: whole commands and paths when they fit; an oversized command becomes the explanation', () => {
  const command = `run ${'a'.repeat(5000)}`;
  assert.equal(askDetail({ type: 'ask', ask: 'command', text: command }), command, 'commands are never cut at the source');
  const longPath = `/work/${'p'.repeat(400)}`;
  const fits = { windowId: 'w', workspace: longPath, tasks: [{ taskId: 't', state: 'needs_approval', detail: command }] };
  assert.strictEqual(fitWindow(fits), fits);
  const model = new HubModel();
  model.window('A', fits, 0, 1);
  const stored = model.findWindow('A', 'w');
  assert.equal(stored.workspace, longPath); assert.equal(stored.tasks[0].detail, command);

  const huge = { windowId: 'w', workspace: '/x', tasks: [{ taskId: 'big', state: 'needs_approval', detail: 'b'.repeat(MAX_LINE + 10) }, { taskId: 'ok', state: 'needs_approval', detail: command }] };
  const fitted = fitWindow(huge);
  assert.equal(fitted.tasks[0].detail, TOO_LONG);
  assert.equal(fitted.tasks[1].detail, command, 'only as many commands as needed are dropped');
  assert.equal(huge.tasks[0].detail.length, MAX_LINE + 10, 'the input is not changed');
  assert.equal(fitWindow({ windowId: 'w', workspace: 'p'.repeat(MAX_LINE), tasks: [] }), null, 'a path near the limit cannot fit');
});

test('command too long: a new uplink fits its own window at once and the connection stays up', async () => {
  const p = port();
  const trafficDir = tmp('zoohub-s4-tr-');
  const hub = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't', trafficFile: path.join(trafficDir, 'traffic.json') });
  hub.start();
  const dir = tmp('zoohub-s4-pipe-');
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}` : path.join(dir, 'up.sock');
  const tasks = [{ taskId: 't', state: 'needs_approval', stateSince: 1, detail: 'c'.repeat(3 * MAX_LINE) }];
  const link = new MachineLink({ log: quiet, pipe, identity: { machineId: 'A', machineLabel: 'A', host: 'A' },
    getOwnWindow: () => ({ windowId: 'own', workspace: '/w', rooVersion: '3.53.0', tasks }), hubOptions: { port: p, useTunnel: false, heartbeatMs: 5000, version: 't' } });
  try {
    await until(() => hub.role === 'host', 3000, 'host');
    link.start();
    await until(() => hub.model.findTask('A', 'own', 't'), 5000, 'task at the hub without publishOwn');
    assert.equal(hub.model.findTask('A', 'own', 't').detail, TOO_LONG);
    const connectedAt = link.hub.connectedAt;
    link.publishOwn();
    await sleep(1500);
    assert.equal(hub.model.findTask('A', 'own', 't').detail, TOO_LONG);
    assert.equal(link.hub.state, 'connected');
    assert.equal(link.hub.connectedAt, connectedAt, 'the link did not reconnect');
    const item = buildTree({ machines: hub.model.toJSON() }, {})[0].children[0].children[0].item;
    assert.match(item.tooltip.value, /command too long to send/);
  } finally {
    link.stop(); hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(trafficDir, { recursive: true, force: true });
  }
});

test('command display: one-line preview, full tooltip, and a detail document', () => {
  const command = `psql -c "select 1"\n${'--flag '.repeat(200)}`;
  const state = { machines: [{ machineId: 'A', label: 'A', online: true, status: 'online', windows: [{ windowId: 'w', workspace: '/w', tasks: [{ taskId: 't', title: 'T', state: 'needs_approval', stateSince: Date.now(), detail: command }] }] }] };
  const item = buildTree(state, {})[0].children[0].children[0].item;
  assert.match(item.description, /psql -c "select 1" --flag/);
  assert.ok(!item.description.includes('\n') && item.description.length < 140);
  assert.ok(item.tooltip.value.includes(command));
  assert.equal(item.command.command, 'zooHub.showTask');
  const doc = taskDocument(item.command.arguments[0]);
  assert.ok(doc.includes(command)); assert.match(doc, /Folder: \/w/); assert.match(doc, /State: Needs approval/);
});

function rawUplink(p, hello) {
  const s = net.connect(p, '127.0.0.1');
  s.on('error', () => {});
  const got = [];
  const write = ndjson(s, (m) => got.push(m));
  return new Promise((resolve) => s.on('connect', () => { write({ type: 'hello', role: 'uplink', schema: SCHEMA, heartbeatMs: 5000, ...hello }); resolve({ s, write, got }); }));
}

test('oversized: a machineSync over 1 MiB arrives as machineSync plus windows; a viewer loads a state over 8 MiB', async () => {
  const p = port();
  const trafficDir = tmp('zoohub-s4-tr-');
  const hub = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't', trafficFile: path.join(trafficDir, 'traffic.json') });
  hub.start();
  let viewer; let hubLink; let uplink;
  try {
    await until(() => hub.role === 'host', 3000, 'host');
    const big = (iter) => ({ windowId: `w${iter}`, workspace: `/w${iter}`, rooVersion: '3.53.0', tasks: [{ taskId: `t${iter}`, state: 'needs_approval', stateSince: 1, detail: String(iter).repeat(900000) }] });
    const windows = Array.from({ length: 10 }, (_, iter) => big(iter));
    const { inline, rest } = splitSync(windows);
    assert.ok(inline.length >= 1 && rest.length >= 1);
    hubLink = new HubLink({
      log: quiet, port: p, useTunnel: false, heartbeatMs: 5000, version: 't',
      identity: { machineId: 'A', machineLabel: 'A', host: 'A' },
      getWindows: () => windows,
    });
    hubLink.start();
    await until(() => hub.model.machines.get('A')?.windows.size === 10, 5000, 'all windows at the hub via HubLink');

    viewer = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't' });
    viewer.start();
    await until(() => viewer.viewerState?.machines?.[0]?.windows.length === 10, 10000, 'viewer loaded every window');
    hubLink.sendWindow({ ...big(3), tasks: [{ taskId: 't3', state: 'running', stateSince: 2 }] });
    await until(() => viewer.viewerState.machines[0].windows.find((w) => w.windowId === 'w3')?.tasks[0].state === 'running', 5000, 'viewer update');
    assert.equal(viewer.role, 'viewer'); assert.equal(hubLink.state, 'connected');
    hubLink.stop();

    uplink = await rawUplink(p, { machineId: 'A', machineLabel: 'A' });
    await until(() => uplink.got.some((m) => m.type === 'welcome'), 2000, 'welcome');
    uplink.write({ type: 'machineSync', windows: [big(0)], windowIds: ['w0', 'w1'], clockOffsetMs: 0 });
    await until(() => hub.model.machines.get('A').windows.size === 2, 3000, 'unlisted windows removed, listed ones kept');
  } finally {
    hubLink?.stop(); uplink?.s.destroy(); viewer?.stop(); hub.stop();
    fs.rmSync(trafficDir, { recursive: true, force: true });
  }
});

test('folders: over 30 saved groups are counted, live windows are not; only empty folderless windows are hidden', () => {
  const groups = Array.from({ length: 35 }, (_, iter) => ({ windowId: `disk:${iter}`, workspace: `/f${iter}`, source: 'disk', tasks: [{ taskId: `t${iter}`, state: 'done' }] }));
  const { link, sent, omitted } = linkWithDisk({ windows: () => groups, stop() {} });
  link.refreshDisk();
  assert.equal(sent.length, 30); assert.deepEqual(omitted, [5]);
  assert.equal(link.omitted, 5);
  link.stop();

  const model = new HubModel();
  model.hello('A', {}, 1);
  model.window('A', { windowId: 'empty', workspace: null, tasks: [] }, 0, 1);
  model.window('A', { windowId: 'tasks-only', workspace: null, tasks: [{ taskId: 'x', state: 'running' }] }, 0, 1);
  for (let iter = 0; iter < 29; iter++) model.window('A', { windowId: `live${iter}`, workspace: `/l${iter}`, tasks: [] }, 0, 1);
  for (const g of groups.slice(0, 30)) model.window('A', g, 0, 1);
  assert.equal(model.machines.get('A').windows.size, 60, '30 live windows (the cap reached) plus 30 saved groups');
  model.omitted('A', 5, 1);
  const machine = buildTree({ machines: model.toJSON() }, {})[0];
  assert.match(machine.item.description, /5 saved folders not shown/, 'the rejected 31st live window is not counted as a saved folder');
  assert.equal(machine.children.length, 59, 'only the empty folderless window is hidden');
  assert.match(machine.item.description, /59 windows/);
  assert.equal(model.machines.get('A').windows.has('empty'), true, 'still in the model');
});

test('traffic: tunnel uplinks counted, direct uplinks and viewers not; restart keeps the month; a new month resets', async () => {
  const dir = tmp('zoohub-s4-traffic-');
  const file = path.join(dir, 'traffic.json');
  const p = port();
  const hub = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't', trafficFile: file });
  hub.start();
  let viewer; const sockets = [];
  try {
    await until(() => hub.role === 'host', 3000, 'host');
    const direct = await rawUplink(p, { machineId: 'D', via: 'direct' }); sockets.push(direct.s);
    viewer = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't' }); viewer.start();
    await until(() => direct.got.length && viewer.viewerState, 3000, 'direct and viewer connected');
    direct.write({ type: 'ping', id: '1' });
    await sleep(300);
    assert.equal(hub.traffic.sentBytes + hub.traffic.receivedBytes, 0);
    const relayed = await rawUplink(p, { machineId: 'T', via: 'tunnel' }); sockets.push(relayed.s);
    await until(() => relayed.got.length, 2000, 'welcome');
    relayed.write({ type: 'ping', id: '2' });
    await until(() => relayed.got.some((m) => m.type === 'pong'), 2000, 'pong');
    assert.ok(hub.traffic.receivedBytes > 0 && hub.traffic.sentBytes > 0);
    assert.match(hub.status().traffic, /measured by Zoo Hub at this hub \(not the relay provider's quota\)/);
  } finally { for (const s of sockets) s.destroy(); viewer?.stop(); hub.stop(); }
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(saved.receivedBytes > 0);
  const restarted = new TrafficCounter(file);
  assert.equal(restarted.receivedBytes, saved.receivedBytes, 'restart keeps the month');
  let clock = new Date(2026, 11, 31, 23, 59);
  const counter = new TrafficCounter(path.join(dir, 'other.json'), () => clock);
  counter.received(100);
  clock = new Date(2027, 0, 1, 0, 0);
  counter.sent(5);
  assert.deepEqual([counter.month, counter.sentBytes, counter.receivedBytes], ['2027-01', 5, 0]);
  const otherDir = tmp('zoohub-s4-other-');
  try {
    assert.equal(new TrafficCounter(path.join(otherDir, 'traffic.json')).receivedBytes, 0, 'another data dir starts at zero');
  } finally {
    fs.rmSync(otherDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('schema: a schema 3 hub rejects a schema 2 uplink', async () => {
  const p = port();
  const hub = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't' });
  hub.start();
  try {
    await until(() => hub.role === 'host', 3000, 'host');
    assert.equal(SCHEMA, 3);
    const old = await rawUplink(p, { machineId: 'OLD', schema: 2 });
    await until(() => old.got.length, 2000, 'answer');
    assert.deepEqual(old.got.map((m) => m.type), ['reject']);
    assert.equal(hub.model.machines.size, 0);
  } finally { hub.stop(); }
});
