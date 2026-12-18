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
    if (ageMs) { const t = (Date.now() - ageMs) / 1000; fs.utimesSync(path.join(d, 'ui_messages.json'), t, t); fs.utimesSync(d, t, t); }
  };
  const now = Date.now();
  mk('a', [{ ts: now - 5000, type: 'say', say: 'text', text: 'Port the vector index' }, { ts: now - 60000, type: 'ask', ask: 'followup', text: JSON.stringify({ question: 'Use HNSW or IVF?' }) }], { workspace: 'C:\\git\\pgvector', task: 'Port the vector index', mode: 'code', totalCost: 0.5 });
  mk('b', [{ ts: now - 5000, type: 'say', say: 'text', text: 'Bench TPC-C' }, { ts: now - 4000, type: 'say', say: 'api_req_started', text: '{}' }], { workspace: 'C:\\git\\pgvector' });
  mk('c', [{ ts: now - 5000, type: 'say', say: 'text', text: 'Old' }], { workspace: 'C:\\git\\old' }, 3 * 24 * 3600 * 1000);
  const d = new DiskTasks({ dir, log: { info() {}, warn() {} }, rescanMs: 60000 });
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
  const d = new DiskTasks({ dir, log: { info() {}, warn() {} } });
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
