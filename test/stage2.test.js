'use strict';
const { until, quiet } = require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const net = require('net');
const { EventEmitter } = require('events');
const { HubRole } = require('../src/hub');
const { HubModel } = require('../src/model');
const { MachineLink } = require('../src/uplink');
const { RooWatcher } = require('../src/roo');
const { buildTree, statusText } = require('../src/tree');
const { ndjson } = require('../src/protocol');

const port = () => 48900 + Math.floor(Math.random() * 600);
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const endpoint = (dir, name) => (process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}-${name}` : path.join(dir, `${name}.sock`));

// Keep the pipe open to simulate a frozen member.
function rawMember(pipe) {
  const sock = net.connect(pipe);
  const write = ndjson(sock, () => {});
  return new Promise((resolve, reject) => {
    sock.on('error', reject);
    sock.once('connect', () => resolve({ sock, write }));
  });
}

test('frozen window: peers keep reporting; stale survives reconnect, alive clears it, close removes it', async (context) => {
  const dir = tmp('zoohub-stale-');
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tasksDir = path.join(dir, 'tasks');
  const savedDir = path.join(tasksDir, 'saved'); fs.mkdirSync(savedDir, { recursive: true });
  fs.writeFileSync(path.join(savedDir, 'ui_messages.json'), JSON.stringify([{ ts: Date.now(), type: 'say', say: 'text', text: 'Saved task' }]));
  const p = port();
  const hub = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't', minHeartbeatMs: 100 });
  let up; let other; let frozen;
  try {
    hub.start();
    await until(() => hub.role === 'host', 3000, 'host');
    const pipe = endpoint(dir, 'up');
    const quietTask = { taskId: 'quiet', state: 'running', stateSince: 1, lastActivityAt: 1, inactive: true };
    const opts = (wid) => ({
      log: quiet, pipe, identity: { machineId: 'A', machineLabel: 'A', host: 'A' }, minHeartbeatMs: 100, diskDir: tasksDir,
      getOwnWindow: () => ({ windowId: wid, workspace: `/${wid}`, tasks: wid === 'other' ? [quietTask] : [] }),
      hubOptions: { port: p, useTunnel: false, heartbeatMs: 200, version: 't' },
    });
    up = new MachineLink(opts('up')); up.start();
    await until(() => up.role === 'uplink', 3000, 'uplink');
    other = new MachineLink(opts('other')); other.start();
    await until(() => other.role === 'member', 3000, 'live member');
    frozen = await rawMember(pipe);
    const machine = () => hub.snapshot()?.machines.find((m) => m.machineId === 'A');
    const win = (id) => machine()?.windows.find((w) => w.windowId === id);
    frozen.write({ type: 'alive', heartbeatMs: 200 });
    frozen.write({ type: 'window', windowId: 'frozen', workspace: '/frozen', tasks: [{ taskId: 'q', state: 'running', stateSince: 1 }] });
    await until(() => win('frozen') && win('other') && machine().windows.some((w) => w.source === 'disk'), 5000, 'all windows at the hub');
    const peerCheckIn = [...up.checkIns.values()].find((checkIn) => checkIn.windowId === 'other');
    assert.ok(peerCheckIn.lastAt !== null, 'the peer sent alive on connect');
    const initialPeerCheckIn = peerCheckIn.lastAt;
    await until(() => win('frozen').stale && peerCheckIn.lastAt > initialPeerCheckIn, 3000, 'frozen window stale; peer still checking in');
    assert.equal(machine().status, 'online', 'window silence never touches the machine');
    assert.equal(win('other').stale, false);
    assert.equal(win('other').tasks[0].inactive, true, 'check-ins do not clear inactivity');
    assert.equal(win('other').tasks[0].lastActivityAt, quietTask.lastActivityAt);
    assert.ok(machine().windows.some((w) => w.source === 'disk' && !w.stale), 'saved-file reporting continues');
    const previousWindow = win('frozen');
    const previousConnection = hub.owners.get('A');
    previousConnection.destroy();
    await until(() => hub.owners.has('A') && hub.owners.get('A') !== previousConnection &&
      win('frozen') && win('frozen') !== previousWindow, 5000, 'replacement connection synced its windows');
    assert.equal(win('frozen').stale, true, 'machineSync preserves the stale mark');

    frozen.write({ type: 'alive', heartbeatMs: 200 });
    await until(() => win('frozen') && !win('frozen').stale, 3000, 'fresh alive clears it');
    frozen.sock.end();
    await until(() => !win('frozen'), 3000, 'closed window removed');
  } finally { frozen?.sock.destroy(); other?.stop(); up?.stop(); hub.stop(); }
});

function memberFixture() {
  const uplink = new MachineLink({ log: quiet });
  const stream = new EventEmitter();
  uplink.onMember(stream);
  const receive = (message) => stream.emit('data', `${JSON.stringify(message)}\n`);
  return {
    uplink, receive, checkIn: uplink.checkIns.get(stream),
    reportWindow: () => receive({ type: 'window', windowId: 'member', tasks: [] }),
    window: () => uplink.windows.get('member'),
  };
}

test('a member that never sent alive is never marked stale', () => {
  const member = memberFixture();
  member.reportWindow();
  member.uplink.checkStale(Number.MAX_SAFE_INTEGER);
  assert.notEqual(member.window().stale, true);
});

test('member goes stale at exactly three intervals, clamped to 5–300 seconds', () => {
  for (const [advertisedMs, expectedMs] of [[1000, 5000], [20000, 20000], [400000, 300000]]) {
    const member = memberFixture();
    member.receive({ type: 'alive', heartbeatMs: advertisedMs });
    member.reportWindow();
    const lastCheckIn = Math.floor(member.checkIn.lastAt);
    member.checkIn.lastAt = lastCheckIn;
    const threshold = lastCheckIn + 3 * expectedMs;
    member.uplink.checkStale(threshold - 1);
    assert.notEqual(member.window().stale, true, `too early for ${advertisedMs} ms`);
    member.uplink.checkStale(threshold);
    assert.equal(member.window().stale, true, `not stale at the threshold for ${advertisedMs} ms`);
  }
});

test('window report after the first alive clears stale and resets the check-in clock', () => {
  const member = memberFixture();
  member.receive({ type: 'alive', heartbeatMs: 5000 });
  member.reportWindow();
  member.checkIn.lastAt -= 15000;
  const expiredAt = Math.ceil(member.checkIn.lastAt + 15000);
  member.uplink.checkStale(expiredAt);
  assert.equal(member.window().stale, true);
  member.reportWindow();
  member.uplink.checkStale(expiredAt);
  assert.notEqual(member.window().stale, true, 'old deadline cannot mark the updated window stale');
});

function staleFixture() {
  const hub = new HubRole({ log: quiet, useTunnel: false });
  hub.model = new HubModel();
  const seen = [];
  hub.on('notify', (items) => seen.push(...items));
  const now = Date.now();
  const due = now + 60000;
  const report = (state, stale, alertAfter = due) => hub.onTransitions(hub.model.window('A', { windowId: 'w', stale,
    tasks: [{ taskId: 'q', title: 'q', state, stateSince: now, alertAfter: state === 'needs_answer' ? alertAfter : null }] }, 0, now));
  hub.model.hello('A', {}, now);
  report('needs_answer', false);
  assert.equal(hub.pending.size, 1);
  return { hub, seen, due, report };
}

test('held alert: not released while stale; alerts once when fresh with the ask pending', () => {
  const { hub, seen, due, report } = staleFixture();
  report('needs_answer', true);
  hub.releaseDue(due + 1);
  assert.deepEqual(seen, []);
  assert.equal(hub.pending.size, 1, 'held, not dropped');
  report('needs_answer', false);
  hub.releaseDue(due + 2);
  hub.releaseDue(due + 3);
  assert.equal(seen.length, 1);
});

test('held alert: an ask answered while stale never alerts', () => {
  const { hub, seen, due, report } = staleFixture();
  report('needs_answer', true);
  report('running', false);
  hub.releaseDue(due + 1);
  assert.deepEqual(seen, []);
  assert.equal(hub.pending.size, 0);
});

test('held alert: windowGone drops the ask without notifying', () => {
  const { hub, seen, due, report } = staleFixture();
  report('needs_answer', true);
  hub.releaseDue(due + 1);
  assert.equal(hub.pending.size, 1);
  hub.onTransitions(hub.model.windowGone('A', 'w', due + 2));
  hub.releaseDue(due + 2);
  assert.deepEqual(seen, []);
  assert.equal(hub.pending.size, 0);
});

test('stale window: a task entering Needs answer only alerts if the report is fresh', () => {
  const hub = new HubRole({ log: quiet, useTunnel: false });
  hub.model = new HubModel();
  const seen = []; hub.on('notify', (items) => seen.push(...items));
  const now = Date.now();
  const report = (state, stale, time) => hub.onTransitions(hub.model.window('A', { windowId: 'w', stale,
    tasks: [{ taskId: 'q', title: 'q', state, stateSince: time }] }, 0, time));
  report('running', false, now);
  report('needs_answer', true, now + 1);
  assert.deepEqual(seen, []);
  report('running', false, now + 2);
  report('needs_answer', false, now + 3);
  assert.equal(seen.length, 1, 'positive control: the same transition from a fresh window alerts');
});

test('stale window: no task transitions, no first-sync summary, left out of every "needs you" count', () => {
  const hub = new HubRole({ log: quiet, useTunnel: false });
  hub.model = new HubModel();
  const seen = []; hub.on('notify', (items) => seen.push(...items));
  const now = Date.now();
  hub.model.hello('A', {}, now);
  const windows = [{ windowId: 'w', stale: true, workspace: '/w', tasks: [{ taskId: 'q', title: 'q', state: 'needs_answer', stateSince: 1 }] }];
  const tr = hub.model.sync('A', windows, 0, now);
  assert.deepEqual(tr.filter((t) => t.kind === 'task'), []);
  hub.onTransitions(tr);
  assert.deepEqual(seen, [], 'no init summary');
  assert.equal(hub.model.attentionCount(), 0);
  const state = { machines: hub.model.toJSON() };
  assert.equal(statusText(state).attn, 0);
  const [machineNode] = buildTree(state, {});
  assert.doesNotMatch(String(machineNode.item.description), /needs you/);
  const windowNode = machineNode.children[0];
  assert.equal(windowNode.item.description, 'stale');
  assert.equal(windowNode.item.iconPath.id, 'warning');
  assert.equal(windowNode.children[0].item.iconPath.color.id, 'disabledForeground');
});

test('Roo watcher disposed during disk load does not finish starting', async (context) => {
  const api = Object.assign(new EventEmitter(), { getCurrentTaskStack: () => ['saved'] });
  const watcher = new RooWatcher({ log: quiet });
  context.after(() => watcher.dispose());
  let finishLoad;
  const pendingLoad = new Promise((resolve) => { finishLoad = resolve; });
  let loadingTaskId;
  watcher.loadFromDisk = (taskId) => { loadingTaskId = taskId; return pendingLoad; };
  let changedCount = 0;
  watcher.on('changed', () => { changedCount += 1; });

  const starting = watcher.start({ api, version: '3.53.0' });
  assert.strictEqual(loadingTaskId, 'saved');
  watcher.dispose();
  finishLoad();

  assert.strictEqual(await starting, false);
  assert.deepStrictEqual(api.eventNames(), []);
  assert.strictEqual(watcher.inactiveTimer, null);
  assert.strictEqual(watcher.timer, null, 'no changed event was scheduled');
  assert.strictEqual(changedCount, 0);
});

test('Roo watcher disposed before start registers no handlers or interval', async (context) => {
  const api = new EventEmitter();
  const watcher = new RooWatcher({ log: quiet });
  context.after(() => watcher.dispose());

  watcher.dispose();

  assert.strictEqual(await watcher.start({ api, version: '3.53.0' }), false);
  assert.deepStrictEqual(api.eventNames(), []);
  assert.strictEqual(watcher.inactiveTimer, null);
});

test('Roo watcher disposed during activation registers no handlers or interval', async (context) => {
  const api = new EventEmitter();
  const watcher = new RooWatcher({ log: quiet });
  const { extensions } = require('vscode');
  let finishActivation;
  const pendingActivation = new Promise((resolve) => { finishActivation = resolve; });
  const activate = context.mock.fn(() => pendingActivation);
  context.mock.method(extensions, 'getExtension', () => ({ isActive: false, activate }));
  context.after(() => watcher.dispose());

  const starting = watcher.start();
  assert.equal(activate.mock.callCount(), 1);
  watcher.dispose();
  finishActivation(api);

  assert.strictEqual(await starting, false);
  assert.deepStrictEqual(api.eventNames(), []);
  assert.strictEqual(watcher.inactiveTimer, null);
});

test('inactivity: ten-minute boundary, no alert, and Roo events clear and publish the hint', async () => {
  const dir = tmp('zoohub-inactive-');
  const api = Object.assign(new EventEmitter(), { getCurrentTaskStack: () => ['saved'] });
  const watcher = new RooWatcher({ log: quiet, tasksDir: dir });
  const hub = new HubRole({ log: quiet, useTunnel: false });
  hub.model = new HubModel();
  const seen = []; hub.on('notify', (items) => seen.push(...items));
  const publish = () => {
    const transitions = hub.model.window('A', { windowId: 'w', tasks: watcher.snapshot() }, 0, Date.now());
    hub.onTransitions(transitions);
  };
  watcher.on('changed', publish);
  const snapshot = () => watcher.snapshot().find((task) => task.taskId === 'T');
  const atHub = () => hub.model.findTask('A', 'w', 'T');
  try {
    writeSaved(dir, 'saved');
    await watcher.start({ api, version: '3.53.0' });
    api.emit('taskStarted', 'T');
    await until(() => atHub()?.inactive === false, 2000, 'first fresh publication');
    const stateSince = snapshot().stateSince;
    const threshold = () => snapshot().lastActivityAt + 600000;
    watcher.checkInactive(threshold() - 1);
    assert.equal(snapshot().inactive, false);
    for (const clear of [
      () => api.emit('message', { taskId: 'T', message: { type: 'say', say: 'text', partial: true } }),
      () => api.emit('taskTokenUsageUpdated', 'T', {}),
      () => api.emit('taskPaused', 'T'),
    ]) {
      watcher.checkInactive(threshold());
      await until(() => atHub()?.inactive === true, 2000, 'hint published at the boundary');
      assert.equal(atHub().state, 'running');
      assert.equal(atHub().stateSince, stateSince);
      const saved = hub.model.findTask('A', 'w', 'saved');
      assert.equal(saved.state, 'running');
      assert.equal(saved.inactive, false);
      const previousActivity = atHub().lastActivityAt;
      clear();
      await until(() => atHub()?.inactive === false, 2000, 'clearing published');
      assert.ok(atHub().lastActivityAt > previousActivity, 'the event counted as activity');
    }
    assert.equal(atHub().state, 'waiting_subtask', 'leaving Running cleared the hint');
    assert.deepEqual(seen, [], 'inactivity changes never notify');
  } finally { watcher.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('inactivity hint: shown in the tree for a fresh window only', () => {
  const now = Date.now();
  const task = { taskId: 'T', state: 'running', stateSince: now - 700000, lastActivityAt: now - 660000, inactive: true };
  const state = (stale) => ({ machines: [{ machineId: 'A', label: 'A', online: true, status: 'online', windows: [{ windowId: 'w', stale, tasks: [task] }] }] });
  const taskItem = (stale) => buildTree(state(stale), {}, now)[0].children[0].children[0].item;
  assert.match(taskItem(false).description, /no Roo events for/);
  assert.doesNotMatch(taskItem(true).description, /no Roo events/);
});

function writeSaved(dir, id) {
  const d = path.join(dir, id); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'ui_messages.json'), JSON.stringify([{ ts: Date.now(), type: 'say', say: 'text', text: 'Saved' }]));
  fs.writeFileSync(path.join(d, 'history_item.json'), '{}');
}
