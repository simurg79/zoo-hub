'use strict';
require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { State, newTask, applyEvent } = require('../src/state');
const { HubModel } = require('../src/model');
const { planNotifications } = require('../src/notify');
const { DiskTasks } = require('../src/disk');
const { buildTree, statusText } = require('../src/tree');
const ALL = { attention: true, done: true, offline: true };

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

test('hub model: online, task transitions, offline after silence, grace after a dropped connection', () => {
  const m = new HubModel();
  assert.deepEqual(m.hello('A', { machineLabel: 'devbox-b', host: 'HOST-1', beaconVersion: '0.1.0' }, 0), []);
  let tr = m.sync('A', [{ windowId: 'w1', workspace: 'C:\\git\\pg', tasks: [{ taskId: 'x', state: 'running', stateSince: 0 }] }], 0, 10);
  assert.equal(tr.length, 1); assert.equal(tr[0].initial, true);
  tr = m.window('A', { windowId: 'w1', workspace: 'C:\\git\\pg', tasks: [{ taskId: 'x', state: 'needs_answer', stateSince: 20 }] }, 0, 20);
  assert.equal(tr[0].from, 'running'); assert.equal(tr[0].task.state, 'needs_answer');
  assert.equal(m.attentionCount(), 1);
  assert.deepEqual(m.sweep(30000, 45000, 30000), []);
  const off = m.sweep(70000, 45000, 30000);
  assert.equal(off.length, 1); assert.equal(off[0].kind, 'offline');
  assert.equal(m.heartbeat('A', 80000)[0].kind, 'online');
  m.disconnected('A', 90000);
  assert.deepEqual(m.sweep(100000, 45000, 30000), [], 'inside the grace period');
  assert.equal(m.sweep(121000, 45000, 30000)[0].reason, 'connection closed');
});

test('notifications: question toast, no done toast on first sight, offline only after 60 s online, first-sync summary', () => {
  const task = (state, extra = {}) => ({ taskId: 'x', title: 'Fix WAL', state, stateSince: 5, ...extra });
  let p = planNotifications([{ kind: 'task', machineId: 'A', label: 'devbox-b', workspace: 'C:\\git\\pg', task: task('needs_answer', { detail: 'Which branch?' }), from: 'running', initial: false }], ALL);
  assert.equal(p.length, 1); assert.match(p[0].text, /devbox-b · pg/); assert.match(p[0].text, /Which branch/);
  assert.equal(planNotifications([{ kind: 'task', machineId: 'A', label: 'devbox-b', workspace: null, task: task('done'), from: null, initial: true }], ALL).length, 0);
  assert.equal(planNotifications([{ kind: 'task', machineId: 'A', label: 'devbox-b', workspace: null, task: task('done'), from: 'running', initial: false }], ALL).length, 1);
  assert.equal(planNotifications([{ kind: 'offline', machineId: 'A', label: 'devbox-b', at: 1, onlineForMs: 5000, reason: 'x' }], ALL).length, 0);
  p = planNotifications([1, 2, 3].map((i) => ({ kind: 'task', machineId: 'A', label: 'desk-c', workspace: null, task: task('needs_approval', { taskId: `t${i}` }), from: null, initial: true })), ALL);
  assert.equal(p.length, 1); assert.match(p[0].text, /3 tasks on desk-c need you/);
});

test('saved task files: state from the last message, grouped by folder, live tasks excluded, changes picked up', async () => {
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
    const wins = d.windows(() => false);
    assert.equal(wins.length, 1); assert.equal(wins[0].source, 'disk'); assert.equal(wins[0].workspace, 'C:\\git\\pgvector');
    const byId = Object.fromEntries(wins[0].tasks.map((t) => [t.taskId, t]));
    assert.equal(byId.a.state, 'needs_answer'); assert.match(byId.a.detail, /HNSW/); assert.equal(byId.a.costUsd, 0.5); assert.equal(byId.b.state, 'running');
    assert.equal(d.windows((id) => id === 'a')[0].tasks.length, 1, 'a task reported live by a window is not repeated');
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

test('notifications: no done toast for subtasks', () => {
  assert.equal(planNotifications([{ kind: 'task', machineId: 'A', label: 'devbox-b', workspace: null, task: { taskId: 's', parentTaskId: 'p', title: 'Gate', state: 'done', stateSince: 1 }, from: 'running', initial: false }], ALL).length, 0);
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
