'use strict';
const { until } = require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { State, newTask, applyEvent } = require('../src/state');
const { HubModel } = require('../src/model');
const { planNotifications } = require('../src/notify');
const { DiskTasks } = require('../src/disk');
const { buildTree, statusText } = require('../src/tree');
const ALL = { attention: true, done: true };
const plan = (trs, cfg = ALL, now) => planNotifications(trs, cfg, now).items;

test('task: question -> needs answer, answered -> running, completion -> done with summary and cost', () => {
  const t = newTask('t1', 1000);
  applyEvent(t, { name: 'message', message: { type: 'say', say: 'text', text: 'Fix the WAL replay bug' } }, 1001);
  assert.equal(t.title, 'Fix the WAL replay bug');
  applyEvent(t, { name: 'message', message: { type: 'ask', ask: 'followup', text: JSON.stringify({ question: 'Which branch?' }) } }, 1002);
  assert.ok(applyEvent(t, { name: 'taskInteractive' }, 1003));
  assert.equal(t.state, State.NeedsAnswer);
  assert.match(t.detail || '', /Which branch/);
  applyEvent(t, { name: 'taskActive' }, 1004);
  assert.equal(t.state, State.Running);
  applyEvent(t, { name: 'message', message: { type: 'say', say: 'completion_result', text: 'Fixed in redo.c' } }, 1005);
  applyEvent(t, { name: 'taskCompleted', tokenUsage: { totalCost: 1.25 } }, 1006);
  applyEvent(t, { name: 'message', message: { type: 'ask', ask: 'completion_result', text: '' } }, 1007);
  applyEvent(t, { name: 'taskIdle' }, 1008);
  assert.equal(t.state, State.Done); assert.equal(t.costUsd, 1.25); assert.match(t.detail || '', /redo\.c/);
  assert.equal(applyEvent(t, { name: 'taskAborted' }, 1009), false, 'clearing a finished task is not an abort');
  assert.equal(t.state, State.Done);
});

// Pass both clock readings explicitly; sweeps are 1 s apart unless specified.
function sweepTo(m, from, to, tunnelOk = true) {
  let out = [];
  for (let t = from; t <= to; t += 1000) out = out.concat(m.sweep(t, t, tunnelOk));
  return out;
}

test('hub model: late at 3 own intervals, offline at 10, cleared by any message', () => {
  const m = new HubModel();
  m.hello('A', { machineLabel: 'devbox-b', heartbeatMs: 10000 }, 0);
  m.hello('B', { machineLabel: 'desk-c', heartbeatMs: 20000 }, 0);
  let tr = m.sync('A', [{ windowId: 'w1', workspace: 'C:\\git\\pg', tasks: [{ taskId: 'x', state: 'running', stateSince: 0 }] }], 0, 0);
  assert.equal(tr[0].initial, true);
  tr = m.window('A', { windowId: 'w1', workspace: 'C:\\git\\pg', tasks: [{ taskId: 'x', state: 'needs_answer', stateSince: 0 }] }, 0, 0);
  assert.equal(tr[0].from, 'running');
  m.lastSweep = null;
  assert.deepEqual(sweepTo(m, 1000, 29000), []);
  tr = sweepTo(m, 30000, 30000);
  assert.deepEqual(tr.map((t) => [t.kind, t.machineId]), [['late', 'A']]);
  assert.equal(m.toJSON().find((x) => x.machineId === 'A').online, true);
  assert.deepEqual(m.heartbeat('A', 31000).map((t) => t.kind), ['online'], 'reconnect inside the window clears Late');
  assert.deepEqual(sweepTo(m, 31000, 59000).map((t) => [t.kind, t.machineId]), []);
  assert.deepEqual(sweepTo(m, 60000, 60000).map((t) => [t.kind, t.machineId]), [['late', 'B']]);
  assert.deepEqual(sweepTo(m, 61000, 199000).filter((t) => t.machineId === 'B'), [], 'not offline before 10 intervals');
  tr = sweepTo(m, 200000, 200000).filter((t) => t.machineId === 'B');
  assert.deepEqual(tr.map((t) => t.kind), ['offline']);
  assert.equal(m.toJSON().find((x) => x.machineId === 'B').status, 'offline');
  assert.equal(m.heartbeat('B', 201000)[0].kind, 'online');
  assert.equal(m.toJSON().find((x) => x.machineId === 'B').status, 'online');
});

test('hub model: heartbeat interval is clamped to 5-300 s, 15 s when absent', () => {
  const m = new HubModel();
  m.hello('A', { heartbeatMs: 100 }, 0); m.hello('B', { heartbeatMs: 999999 }, 0); m.hello('C', {}, 0);
  assert.deepEqual(m.toJSON().map((x) => x.heartbeatMs), [5000, 300000, 15000]);
  const t = new HubModel({ minHeartbeatMs: 100 }); t.hello('A', { heartbeatMs: 200 }, 0);
  assert.equal(t.toJSON()[0].heartbeatMs, 200);
});

test('hub model: tunnel outage, sleep and clock jump give one hub-disconnected state and freeze ages', () => {
  for (const [name, run] of [
    ['tunnel down', (m) => { for (let t = 1000; t <= 120000; t += 1000) m.sweep(t, t, false); return 120000; }],
    ['sleep', (m) => { m.sweep(1000, 1000); m.sweep(120000, 120000); return 120000; }],
    ['clock jump', (m) => { m.sweep(1000, 1000); m.sweep(121000, 2000); return 121000; }],
  ]) {
    const m = new HubModel();
    m.hello('A', { heartbeatMs: 5000 }, 0);
    m.lastSweep = null;
    const end = run(m);
    assert.equal(m.hubDisconnected, true, name);
    assert.equal(m.toJSON()[0].status, 'online', `${name}: no per-machine change`);
    const after = m.sweep(end + 1000, (m.lastSweep.mono) + 1000);
    assert.deepEqual(after, [], `${name}: no transition right after recovery`);
    assert.equal(m.hubDisconnected, false, name);
  }
});

test('hub model: a sweep after a clock jump never reports a future lastSeen', () => {
  const model = new HubModel();
  model.sweep(10000, 1000);
  model.hello('A', {}, 19000);
  const wallNow = 20000;
  assert.deepStrictEqual(model.sweep(wallNow, 2000), []);
  assert.strictEqual(model.hubDisconnected, true);
  assert.strictEqual(model.toJSON()[0].lastSeen, wallNow, 'a heartbeat during the gap must not be shifted into the future');
});

test('hub model: attention count keeps pending questions on offline machines', () => {
  const m = new HubModel();
  m.hello('A', { heartbeatMs: 5000 }, 0);
  m.sync('A', [{ windowId: 'w1', tasks: [{ taskId: 'q', state: 'needs_answer', stateSince: 0 }] }], 0, 0);
  m.lastSweep = null;
  sweepTo(m, 1000, 50000);
  assert.equal(m.toJSON()[0].online, false);
  assert.equal(m.attentionCount(), 1);
  const st = { tunnel: { state: 'hosting' }, machines: m.toJSON() };
  assert.equal(statusText(st).attn, 1);
  assert.match(buildTree(st, {})[0].item.description, /offline .*1 needs you/);
});

test('notifications: question alert, no done alert on first sight, machine status never notifies, first-sync summary', () => {
  const task = (state, extra = {}) => ({ taskId: 'x', title: 'Fix WAL', state, stateSince: 5, ...extra });
  let p = plan([{ kind: 'task', machineId: 'A', label: 'devbox-b', workspace: 'C:\\git\\pg', task: task('needs_answer', { detail: 'Which branch?' }), from: 'running', initial: false }]);
  assert.equal(p.length, 1); assert.match(p[0].text, /devbox-b · pg/); assert.match(p[0].text, /Which branch/);
  assert.equal(plan([{ kind: 'task', machineId: 'A', label: 'devbox-b', workspace: null, task: task('done'), from: null, initial: true }]).length, 0);
  assert.equal(plan([{ kind: 'task', machineId: 'A', label: 'devbox-b', workspace: null, task: task('done'), from: 'running', initial: false }]).length, 1);
  for (const cfg of [ALL, { attention: false, done: false }, { attention: true, done: true, offline: true }]) {
    assert.equal(plan([{ kind: 'offline', machineId: 'A', label: 'devbox-b', reason: 'x' }, { kind: 'late', machineId: 'A', label: 'devbox-b' }], cfg).length, 0);
  }
  p = plan([1, 2, 3].map((i) => ({ kind: 'task', machineId: 'A', label: 'desk-c', workspace: null, task: task('needs_approval', { taskId: `t${i}` }), from: null, initial: true })));
  assert.equal(p.length, 1); assert.match(p[0].text, /3 tasks on desk-c need you/);
});

test('notifications: same label with and without WSL gives two summaries with distinct keys and texts', () => {
  const now = 120000;
  const trs = ['A', 'B'].flatMap((id) => [1, 2].map((i) => ({ kind: 'task', machineId: id, label: 'HOST-1', wslDistro: id === 'B' ? 'Ubuntu' : null, workspace: null, task: { taskId: `${id}${i}`, state: 'needs_answer', stateSince: 1 }, from: null, initial: true })));
  const p = plan(trs, ALL, now);
  assert.equal(p.length, 2);
  assert.notEqual(p[0].key, p[1].key);
  assert.deepEqual(p.map((n) => n.key).sort(), ['init:A:2:2', 'init:B:2:2']);
  assert.deepEqual(p.map((n) => n.text).sort(), ['Zoo Hub: 2 tasks on HOST-1 WSL Ubuntu need you.', 'Zoo Hub: 2 tasks on HOST-1 need you.']);
  const one = plan([{ ...trs[2], initial: false, wslDistro: '' }], ALL, now);
  assert.match(one[0].text, /\(HOST-1 WSL\)/);
});

test('notifications: an ask with a future alertAfter is deferred and left out of the first-sync summary', () => {
  const tr = (id, alertAfter, initial) => ({ kind: 'task', machineId: 'A', windowId: 'w', label: 'devbox-b', workspace: null, task: { taskId: id, state: 'needs_answer', stateSince: 1, alertAfter }, from: null, initial });
  const r = planNotifications([tr('a', 5000, true), tr('b', null, true), tr('c', 500, false)], ALL, 1000);
  assert.deepEqual(r.deferred.map((d) => d.taskId), ['a']);
  assert.deepEqual(r.items.map((n) => n.key).sort(), ['c:needs_answer:1', 'init:A:1:0']);
});

test('saved task files: state from the last message, newest task per folder only, live tasks excluded, changes picked up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zoohub-disk-'));
  const mk = (id, msgs, hist, ageMs = 0) => {
    const d = path.join(dir, id); fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'ui_messages.json'), JSON.stringify(msgs)); fs.writeFileSync(path.join(d, 'history_item.json'), JSON.stringify(hist));
    if (ageMs) { const t = (Date.now() - ageMs) / 1000; for (const f of ['ui_messages.json', 'history_item.json', '']) fs.utimesSync(path.join(d, f), t, t); }
  };
  const now = Date.now();
  mk('a', [{ ts: now - 5000, type: 'say', say: 'text', text: 'Port the vector index' }, { ts: now - 60000, type: 'ask', ask: 'followup', text: JSON.stringify({ question: 'Use HNSW or IVF?' }) }], { workspace: 'C:\\git\\pgvector', task: 'Port the vector index', mode: 'code', totalCost: 0.5 });
  mk('b', [{ ts: now - 5000, type: 'say', say: 'text', text: 'Bench TPC-C' }, { ts: now - 4000, type: 'say', say: 'api_req_started', text: '{}' }], { workspace: 'C:\\git\\pgvector' });
  mk('c', [{ ts: now - 5000, type: 'say', say: 'text', text: 'Old' }], { workspace: 'C:\\git\\old' }, 3 * 24 * 3600 * 1000);
  const d = new DiskTasks({ dir, log: { info() {}, warn() {}, error() {} }, rescanMs: 60000 });
  await d.start();
  try {
    assert.equal(d.tasks.size, 2, 'the 3-day-old task is ignored');
    // Make 'a' the folder's most recent saved task; 'b' is then an older task and is ignored.
    d.tasks.get('a').t.lastActivityAt = Date.now() + 1000;
    const wins = d.windows(() => false);
    assert.equal(wins.length, 1); assert.equal(wins[0].source, 'disk'); assert.equal(wins[0].workspace, 'C:\\git\\pgvector');
    assert.deepEqual(wins[0].tasks.map((t) => t.taskId), ['a'], 'only the most recent saved task of the folder');
    const [a] = wins[0].tasks;
    assert.equal(a.state, 'needs_answer'); assert.match(a.detail, /HNSW/); assert.equal(a.costUsd, 0.5);
    assert.equal(d.tasks.get('b').t.state, 'running');
    assert.deepEqual(d.windows((id) => id === 'a')[0].tasks.map((t) => t.taskId), ['b'], 'a task reported live by a window is not repeated');
    const changed = new Promise((r) => { const t = setTimeout(() => r(false), 6000); d.once('changed', () => { clearTimeout(t); r(true); }); });
    fs.writeFileSync(path.join(dir, 'b', 'ui_messages.json'), JSON.stringify([{ ts: now, type: 'say', say: 'text', text: 'Bench TPC-C' }, { ts: Date.now() - 60000, type: 'ask', ask: 'command', text: 'make check' }]));
    assert.ok(await changed, 'file watcher saw the change');
    assert.equal(d.tasks.get('b').t.state, 'needs_approval');
  } finally { d.stop(); }
});

test('tree: attention first, subtasks nested, saved-file folders labelled, offline machines dimmed, aliases', () => {
  const now = Date.now();
  const state = { tunnel: { state: 'hosting' }, machines: [
    { machineId: 'B', label: 'desk-c', host: 'HOST-2', online: false, lastSeen: now - 60000, offlineSince: now - 50000, windows: [] },
    { machineId: 'A', label: 'devbox-b', host: 'HOST-1', online: true, lastSeen: now, offlineSince: null, windows: [
      { windowId: 'w1', workspace: 'C:\\git\\pg', tasks: [{ taskId: 'p', title: 'Parent', state: 'waiting_subtask', stateSince: 1 }, { taskId: 'c', parentTaskId: 'p', title: 'Child', state: 'needs_approval', stateSince: 2, detail: 'make check' }] },
      { windowId: 'disk:1', workspace: 'C:\\git\\x', source: 'disk', tasks: [{ taskId: 'd', title: 'Tab task', state: 'done', stateSince: 3 }] }] }] };
  const roots = buildTree(state, { B: 'physical-04' }, now);
  assert.equal(roots.length, 2);
  assert.equal(roots[0].item.label, 'devbox-b'); assert.match(roots[0].item.description, /1 needs you/);
  assert.equal(roots[1].item.label, 'physical-04'); assert.match(roots[1].item.description, /offline/);
  const pg = roots[0].children.find((c) => c.item.label === 'pg');
  assert.equal(pg.children.length, 1); assert.equal(pg.children[0].children[0].item.label, 'Child');
  assert.match(roots[0].children.find((c) => c.item.label === 'x').item.description, /saved task files/);
  const s = statusText(state); assert.equal(s.attn, 1); assert.match(s.text, /bell-dot\) 1/); assert.match(s.text, /debug-disconnect\) 1/);
});

test('tree and status bar: an incompatible hub shows one warning item and a warning status', () => {
  const state = { incompatible: 'the hub on this computer uses schema 1', machines: [] };
  const roots = buildTree(state, {});
  assert.equal(roots.length, 1);
  assert.equal(roots[0].item.label, 'Incompatible hub version: the hub on this computer uses schema 1; update Zoo Hub in every window');
  const s = statusText(state);
  assert.equal(s.text, '$(warning) Zoo Hub');
  assert.equal(s.tooltip, 'Zoo Hub: incompatible hub version (the hub on this computer uses schema 1)');
  assert.equal(s.attn, 0);
});

const { savedState } = require('../src/state');
test('saved files follow Roo records: completed, delegated, finishTask, newTask, answered asks, running commands, approval grace', () => {
  const now = 1000000000;
  const say = (text, ts) => ({ ts, type: 'say', say: 'text', text });
  const ask = (a, text, ts, extra = {}) => ({ ts, type: 'ask', ask: a, text, ...extra });
  const m0 = [say('Gate: cc-test-cases', now - 60000)];
  // Real data: finished subtasks end with an auto-approved finishTask ask and status=completed.
  assert.equal(savedState([...m0, ask('tool', '{"tool":"finishTask"}', now - 50000)], { status: 'completed' }, now - 50000, now).state, 'done');
  assert.equal(savedState([...m0, ask('tool', '{"tool":"finishTask"}', now - 50000)], {}, now - 50000, now).state, 'done');
  assert.equal(savedState([...m0, ask('tool', '{"tool":"newTask","mode":"code"}', now - 50000)], { status: 'active' }, now - 50000, now).state, 'waiting_subtask');
  assert.equal(savedState(m0, { status: 'delegated', awaitingChildId: 'c1' }, now - 50000, now).state, 'waiting_subtask');
  assert.equal(savedState([...m0, ask('tool', '{"tool":"editedExistingFile","path":"a.c"}', now - 50000, { isAnswered: true })], {}, now - 50000, now).state, 'running');
  assert.equal(savedState([...m0, ask('command', 'make check', now - 50000), ask('command_output', '...', now - 40000)], {}, now - 40000, now).state, 'running');
  const fresh = savedState([...m0, ask('command', 'pg_ctl restart', now - 5000)], {}, now - 5000, now);
  assert.equal(fresh.state, 'running', 'a fresh request may still be auto-approved');
  assert.ok(fresh.recheckAt > now && fresh.recheckAt <= now + 26000);
  const old = savedState([...m0, ask('command', 'pg_ctl restart', now - 40000)], {}, now - 40000, now);
  assert.equal(old.state, 'needs_approval');
  assert.equal(savedState([...m0, ask('followup', '{"question":"Which branch?"}', now - 120000)], {}, now - 120000, now).state, 'needs_answer');
  assert.equal(savedState([...m0, ask('followup', '{"question":"Which branch?"}', now - 120000, { isAnswered: true })], {}, now - 120000, now).state, 'running');
  assert.equal(savedState([...m0, { ts: now - 700000, type: 'say', say: 'api_req_started', text: '{}' }], {}, now - 700000, now).state, 'unknown');
});

test('notifications: no done alert for subtasks, by parent or by isSubtask alone', () => {
  assert.equal(plan([{ kind: 'task', machineId: 'A', label: 'devbox-b', workspace: null, task: { taskId: 's', parentTaskId: 'p', title: 'Gate', state: 'done', stateSince: 1 }, from: 'running', initial: false }]).length, 0);
  assert.equal(plan([{ kind: 'task', machineId: 'A', label: 'devbox-b', workspace: null, task: { taskId: 's', isSubtask: true, title: 'Gate', state: 'done', stateSince: 1 }, from: 'running', initial: false }]).length, 0);
});

test('saved task files: a status change written only to history_item.json is picked up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zoohub-hist-'));
  const d0 = path.join(dir, 'g1'); fs.mkdirSync(d0);
  fs.writeFileSync(path.join(d0, 'ui_messages.json'), JSON.stringify([{ ts: Date.now() - 60000, type: 'say', say: 'text', text: 'Gate' }, { ts: Date.now() - 50000, type: 'ask', ask: 'command', text: 'make' }]));
  fs.writeFileSync(path.join(d0, 'history_item.json'), JSON.stringify({ status: 'active', parentTaskId: 'p1', workspace: 'C:\\git\\Roo-Code' }));
  const d = new DiskTasks({ dir, log: { info() {}, warn() {}, error() {} } });
  await d.start();
  try {
    assert.equal(d.tasks.get('g1').t.state, 'needs_approval');
    assert.equal(d.tasks.get('g1').t.parentTaskId, 'p1');
    const changed = new Promise((r) => { const t = setTimeout(() => r(false), 6000); d.once('changed', () => { clearTimeout(t); r(true); }); });
    fs.writeFileSync(path.join(d0, 'history_item.json'), JSON.stringify({ status: 'completed', parentTaskId: 'p1', workspace: 'C:\\git\\Roo-Code' }));
    assert.ok(await changed);
    assert.equal(d.tasks.get('g1').t.state, 'done');
  } finally { d.stop(); }
});

test('testlib until(): awaits async predicates until truthy and times out when falsy', async () => {
  let attempts = 0;
  const resolved = await until(async () => {
    attempts += 1;
    return attempts >= 3 ? 'ready' : false;
  }, 1000, 'async truthy');
  assert.equal(resolved, 'ready');
  assert.equal(attempts, 3);

  await assert.rejects(
    () => until(async () => false, 80, 'async timeout'),
    /timed out waiting for: async timeout/,
  );
});

test('saved task files: full scan loads an old folder whose saved files are fresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zoohub-fresh-'));
  const oldSec = (Date.now() - 3 * 24 * 3600 * 1000) / 1000;
  const makeResumed = (id, agedFiles) => {
    const folder = path.join(dir, id);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'ui_messages.json'), JSON.stringify([{ ts: Date.now() - 1000, type: 'say', say: 'text', text: `Resumed ${id}` }]));
    fs.writeFileSync(path.join(folder, 'history_item.json'), JSON.stringify({ status: 'active' }));
    for (const file of [...agedFiles, '']) fs.utimesSync(path.join(folder, file), oldSec, oldSec);
  };
  makeResumed('resumed-hist', ['ui_messages.json']);
  makeResumed('resumed-ui', ['history_item.json']);
  const disk = new DiskTasks({ dir, log: { info() {}, warn() {}, error() {} } });
  try {
    await disk.fullScan();
    assert.equal(disk.tasks.has('resumed-hist'), true);
    assert.equal(disk.tasks.has('resumed-ui'), true);
  } finally { disk.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('saved task files: shallow watches only, bulk checkpoints/ churn keeps event-loop delay bounded and updates still detected', async () => {
  const { monitorEventLoopDelay } = require('perf_hooks');
  const { spawn } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zoohub-shallow-'));
  const now = Date.now();
  const oldTime = (now - 3 * 24 * 3600 * 1000) / 1000;
  for (let iter = 0; iter < 150; iter++) {
    const oldFolder = path.join(dir, `old-${iter}`);
    fs.mkdirSync(oldFolder);
    const oldMessages = path.join(oldFolder, 'ui_messages.json');
    fs.writeFileSync(oldMessages, '[]');
    fs.utimesSync(oldMessages, oldTime, oldTime);
    fs.utimesSync(oldFolder, oldTime, oldTime);
  }
  const recentDir = path.join(dir, 'recent1');
  const checkpointsDir = path.join(recentDir, 'checkpoints');
  fs.mkdirSync(checkpointsDir, { recursive: true });
  fs.writeFileSync(
    path.join(recentDir, 'ui_messages.json'),
    JSON.stringify([{ ts: now - 5000, type: 'say', say: 'text', text: 'Shallow watch task' }, { ts: now - 4000, type: 'say', say: 'api_req_started', text: '{}' }]),
  );
  fs.writeFileSync(path.join(recentDir, 'history_item.json'), JSON.stringify({ status: 'active', workspace: '/work/shallow' }));
  fs.writeFileSync(path.join(recentDir, 'task_metadata.json'), JSON.stringify({ files_in_context: [] }));

  const origWatch = fs.watch;
  const watchCalls = [];
  fs.watch = function trackedWatch(target, options, listener) {
    watchCalls.push({ target: String(target), recursive: Boolean(options && typeof options === 'object' && options.recursive) });
    return origWatch.apply(this, arguments);
  };

  const disk = new DiskTasks({ dir, log: { info() {}, warn() {}, error() {} }, rescanMs: 60000 });
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  try {
    await disk.start();
    assert.ok(watchCalls.length > 0, 'expected watches to open');
    assert.ok(watchCalls.every((entry) => !entry.recursive), `no recursive fs.watch allowed: ${JSON.stringify(watchCalls)}`);
    assert.deepEqual(
      watchCalls.map((entry) => entry.target).sort(),
      [dir, recentDir].sort(),
      'only the tasks folder and the recent task folder are watched (no old folders or checkpoints/)',
    );
    assert.equal(disk.tasks.size, 1);

    // Run bulk file create + delete in a child process so disk churn mirrors an external process.
    const churnScript = [
      'const fs = require("fs"); const path = require("path");',
      'const root = process.argv[1];',
      'for (let dirIndex = 0; dirIndex < 40; dirIndex++) {',
      '  const sub = path.join(root, "b" + dirIndex);',
      '  fs.mkdirSync(sub, { recursive: true });',
      '  for (let fileIndex = 0; fileIndex < 50; fileIndex++) fs.writeFileSync(path.join(sub, "f" + fileIndex), "x");',
      '}',
      'for (let dirIndex = 0; dirIndex < 40; dirIndex++) fs.rmSync(path.join(root, "b" + dirIndex), { recursive: true, force: true });',
    ].join(' ');
    histogram.enable();
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', churnScript, checkpointsDir], { stdio: 'ignore' });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`churn child exited ${code}`))));
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    histogram.disable();
    const maxDelayMs = histogram.max / 1e6;
    // Generous bound: a recursive watch blocked for minutes; unrelated GC or host pauses stay well under this.
    assert.ok(maxDelayMs < 2000, `event-loop max delay during checkpoints/ churn was ${maxDelayMs.toFixed(1)} ms (expected < 2000 ms)`);

    const waitChanged = () => new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      disk.once('changed', () => { clearTimeout(timer); resolve(true); });
    });
    fs.writeFileSync(path.join(recentDir, 'task_metadata.json'), JSON.stringify({ files_in_context: [{ path: 'a.js' }] }));
    let changedPromise = waitChanged();
    fs.writeFileSync(
      path.join(recentDir, 'ui_messages.json'),
      JSON.stringify([{ ts: now, type: 'say', say: 'text', text: 'Shallow watch task' }, { ts: Date.now() - 60000, type: 'ask', ask: 'command', text: 'npm test' }]),
    );
    assert.ok(await changedPromise, 'ui_messages.json edit detected after checkpoints/ churn');
    assert.equal(disk.tasks.get('recent1').t.state, 'needs_approval');

    changedPromise = waitChanged();
    fs.writeFileSync(path.join(recentDir, 'history_item.json'), JSON.stringify({ status: 'completed', workspace: '/work/shallow' }));
    assert.ok(await changedPromise, 'history_item.json edit detected after checkpoints/ churn');
    assert.equal(disk.tasks.get('recent1').t.state, 'done');

    const newTaskDir = path.join(dir, 'fresh2');
    fs.mkdirSync(newTaskDir);
    await new Promise((resolve) => setTimeout(resolve, 100));
    changedPromise = waitChanged();
    fs.writeFileSync(
      path.join(newTaskDir, 'ui_messages.json'),
      JSON.stringify([{ ts: Date.now() - 1000, type: 'say', say: 'text', text: 'Brand new task' }, { ts: Date.now() - 500, type: 'say', say: 'completion_result', text: 'OK' }]),
    );
    fs.writeFileSync(path.join(newTaskDir, 'history_item.json'), JSON.stringify({ status: 'completed', workspace: '/work/fresh' }));
    assert.ok(await changedPromise, 'new task folder detected via tasks watch');
    assert.equal(disk.tasks.get('fresh2').t.state, 'done');
  } finally {
    disk.stop();
    fs.watch = origWatch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saved task files: watch failure handling', async () => {
  const { EventEmitter } = require('events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zoohub-wfail-'));
  const now = Date.now();
  const makeTask = (id, extra = {}) => {
    const folder = path.join(dir, id);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'ui_messages.json'), JSON.stringify([{ ts: now - 1000, type: 'say', say: 'text', text: `Task ${id}` }]));
    fs.writeFileSync(path.join(folder, 'history_item.json'), JSON.stringify({ status: 'active', workspace: `/work/${id}`, ...extra }));
    return folder;
  };
  const folder1 = makeTask('t1');
  const folder2 = makeTask('t2');
  const folder3 = makeTask('t3');
  const folder4 = makeTask('t4', { parentTaskId: 'anc' });
  const ancestorFolder = makeTask('anc');
  const oldSec = (now - 3 * 24 * 3600 * 1000) / 1000;
  for (const file of ['ui_messages.json', 'history_item.json', '']) fs.utimesSync(path.join(ancestorFolder, file), oldSec, oldSec);

  const origWatch = fs.watch;
  const failErrors = new Map([
    [folder1, new Error(`ENOSPC: System limit reached '${folder1}'`)],
    [folder2, new Error(`ENOSPC: System limit reached '${folder2}'`)],
    [folder3, new Error(`EMFILE: Too many open files '${folder3}'`)],
    [ancestorFolder, new Error(`ENOSPC: System limit reached '${ancestorFolder}'`)],
  ]);
  const openAttempts = new Map();
  const fakeWatchers = new Map();
  fs.watch = (target) => {
    const key = String(target);
    openAttempts.set(key, (openAttempts.get(key) || 0) + 1);
    const err = failErrors.get(key) || (fs.existsSync(key) ? null : new Error(`ENOENT: no such file or directory '${key}'`));
    if (err) throw err;
    const watcher = new EventEmitter();
    watcher.closed = false;
    watcher.close = () => { watcher.closed = true; };
    fakeWatchers.set(key, watcher);
    return watcher;
  };

  const errors = [];
  const disk = new DiskTasks({
    dir,
    log: { info() {}, warn() {}, error: (message) => errors.push(message) },
    rescanMs: 60000,
    fullScanMs: 10 * 60000,
  });
  try {
    const coldDisk = new DiskTasks({ dir, log: { info() {}, warn() {}, error() {} } });
    await coldDisk.load('t4', false);
    assert.equal(coldDisk.watching, false);
    assert.equal(coldDisk.watches.size, 0);
    assert.equal(openAttempts.size, 0, 'load() without start() must not call fs.watch');

    await disk.start();
    assert.ok(disk.pinned.has('anc'), 'old ancestor is pinned');
    assert.equal(disk.watchStatus().failed, 4);
    // t1 and t2 share one cause after path stripping, so only two distinct errors are logged.
    assert.equal(errors.length, 2, `expected 2 distinct error logs, got: ${JSON.stringify(errors)}`);
    assert.ok(errors.some((message) => /ENOSPC: System limit reached/.test(message)), `expected ENOSPC log, got: ${JSON.stringify(errors)}`);
    assert.ok(errors.some((message) => /EMFILE: Too many open files/.test(message)), `expected EMFILE log, got: ${JSON.stringify(errors)}`);

    const attemptsBeforeReload = openAttempts.get(folder1);
    fs.writeFileSync(path.join(folder1, 'history_item.json'), JSON.stringify({ status: 'completed', workspace: '/work/t1' }));
    const reloaded = await disk.load('t1', false);
    assert.equal(reloaded, true, 'dirty reload still reads updated files');
    assert.equal(disk.tasks.get('t1').t.state, 'done');
    assert.equal(openAttempts.get(folder1), attemptsBeforeReload, 'dirty reload must not re-open a failed watch');

    disk.lastFull = Date.now() - 2 * 60000;
    await disk.periodic();
    assert.equal(openAttempts.get(folder1), attemptsBeforeReload, 'periodic() must not fall back to a 1-minute full scan');

    fs.rmSync(folder2, { recursive: true, force: true });
    await disk.load('t2', false);
    assert.equal(disk.failedWatches.has('t2'), false, 'deleted folder cleared from failedWatches');
    assert.equal(disk.watchStatus().failed, 3);

    const expiredSec = (Date.now() - 25 * 3600 * 1000) / 1000;
    fs.utimesSync(path.join(folder3, 'ui_messages.json'), expiredSec, expiredSec);
    fs.utimesSync(path.join(folder3, 'history_item.json'), expiredSec, expiredSec);
    fs.utimesSync(folder3, expiredSec, expiredSec);
    await disk.load('t3', true);
    assert.equal(disk.failedWatches.has('t3'), false, 'expired folder cleared from failedWatches');
    assert.deepEqual(disk.watchStatus(), { failed: 2, error: 'ENOSPC: System limit reached' });

    failErrors.delete(folder1);
    failErrors.delete(ancestorFolder);
    const ancestorAttempts = openAttempts.get(ancestorFolder);
    await disk.fullScan();
    assert.equal(openAttempts.get(folder1), attemptsBeforeReload + 1, 'fullScan() retries failed watch');
    assert.equal(openAttempts.get(ancestorFolder), ancestorAttempts + 1, 'fullScan() retries a pinned old ancestor');
    assert.deepEqual(disk.watchStatus(), { failed: 0, error: null });

    const emptyFolder = path.join(dir, 'empty1');
    fs.mkdirSync(emptyFolder);
    await disk.fullScan();
    assert.equal(disk.watches.has('empty1'), true, 'new folder without ui_messages.json is watched');
    fs.utimesSync(emptyFolder, oldSec, oldSec);
    await disk.fullScan();
    assert.equal(fakeWatchers.get(emptyFolder).closed, true, 'aged-out uncached folder watch is closed');
    assert.equal(disk.watches.has('empty1'), false);

    const watcher1 = fakeWatchers.get(folder1);
    disk.dirty.clear();
    watcher1.emit('error', new Error(`ENOSPC: System limit reached '${folder1}'`));
    assert.equal(watcher1.closed, true);
    assert.equal(disk.dirty.has('t1'), true, 'task-folder watch error marks the task dirty');
    assert.deepEqual(disk.watchStatus(), { failed: 1, error: 'ENOSPC: System limit reached' });
    assert.equal(errors.length, 3, 'same cause logs again after all watches had recovered');

    const watcher4 = fakeWatchers.get(folder4);
    fs.rmSync(folder4, { recursive: true, force: true });
    watcher4.emit('error', new Error(`EPERM: operation not permitted '${folder4}'`));
    assert.equal(watcher4.closed, true);
    assert.equal(disk.failedWatches.has('t4'), false, 'deleted folder must not be recorded as a watch failure');
    assert.equal(errors.length, 3, 'deleted folder must not log a watch error');
    assert.equal(disk.dirty.has('t4'), true, 'deleted folder is still marked dirty so it is dropped');
    clearTimeout(disk.flushTimer);
    disk.flushTimer = null;
    await disk.flush();
    assert.equal(disk.tasks.has('t4'), false, 'deleted folder dropped from the task list');
    assert.equal(disk.dirty.size, 0, 'a failed re-open of a deleted folder must not mark it dirty again');
    assert.equal(disk.flushTimer, null, 'a failed re-open of a deleted folder must not schedule another flush');

    const plainFile = path.join(dir, 'notes.txt');
    fs.writeFileSync(plainFile, 'x');
    await disk.load('notes.txt', false);
    assert.equal(fakeWatchers.get(plainFile).closed, true, 'non-directory entry watch is closed');
    assert.equal(disk.watches.has('notes.txt'), false);

    assert.equal(disk.failedWatches.size, 1);
    disk.stop();
    assert.equal(disk.failedWatches.size, 0);
    assert.deepEqual(disk.watchStatus(), { failed: 0, error: null });
  } finally {
    disk.stop();
    fs.watch = origWatch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
