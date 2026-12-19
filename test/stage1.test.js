'use strict';
const { until, sleep, quiet } = require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const net = require('net');
const { EventEmitter } = require('events');
const { RooWatcher } = require('../src/roo');
const { HubRole } = require('../src/hub');
const { HubModel } = require('../src/model');
const { HubLink } = require('../src/uplink');
const { DiskTasks } = require('../src/disk');
const { windowRole } = require('../src/role');
const { toastScript, showToast } = require('../src/toast');
const { SCHEMA, ndjson } = require('../src/protocol');

const port = () => 48100 + Math.floor(Math.random() * 800);
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const writeTask = (dir, id, msgs, hist) => {
  const d = path.join(dir, id); fs.mkdirSync(d, { recursive: true });
  if (msgs) fs.writeFileSync(path.join(d, 'ui_messages.json'), JSON.stringify(msgs));
  if (hist) fs.writeFileSync(path.join(d, 'history_item.json'), JSON.stringify(hist));
};
const followup = (ts, suggest = [{ answer: 'main' }]) => ({ ts, type: 'ask', ask: 'followup', text: JSON.stringify({ question: 'Which branch?', suggest }) });

async function watcher(dir, apiExtra = {}, holdMs = 300) {
  const api = Object.assign(new EventEmitter(), { getCurrentTaskStack: () => [] }, apiExtra);
  const w = new RooWatcher({ log: quiet, tasksDir: dir, abortHoldMs: holdMs });
  await w.start({ api, version: '3.53.0' });
  return { api, w };
}

// Order from roo-src v3.53.0 delegateParentAndOpenChild: parent abort, child creation and start, then the write.
test('delegation: parent waits on its subtask, child nested and silent; a genuine abort stays an abort', async () => {
  const dir = tmp('zoohub-deleg-');
  const { api, w } = await watcher(dir);
  try {
    api.emit('taskCreated', 'P'); api.emit('taskStarted', 'P');
    api.emit('taskAborted', 'P');
    api.emit('taskCreated', 'C'); api.emit('taskStarted', 'C');
    await sleep(50);
    writeTask(dir, 'P', null, { status: 'delegated', awaitingChildId: 'C' });
    assert.equal(w.tasks.get('P').state, 'running', 'prior state kept while the abort is held');
    await until(() => w.tasks.get('P').state === 'waiting_subtask', 2000, 'parent waiting');
    assert.equal(w.tasks.get('C').parentTaskId, 'P');
    assert.deepEqual(w.snapshot().map((t) => t.taskId), ['P', 'C'], 'the task stack, root first');
    api.emit('taskCompleted', 'C', { totalCost: 0.1 }, {}, { isSubtask: true });
    const snap = w.snapshot().find((t) => t.taskId === 'C');
    assert.equal(snap.isSubtask, true); assert.equal(snap.state, 'done');

    api.emit('taskCreated', 'G'); api.emit('taskAborted', 'G');
    writeTask(dir, 'G', null, { status: 'active' });
    await until(() => w.tasks.get('G').state === 'aborted', 2000, 'genuine abort');

    api.emit('taskCreated', 'R'); api.emit('taskAborted', 'R'); api.emit('taskStarted', 'R');
    await sleep(500);
    assert.equal(w.tasks.get('R').state, 'running', 'a reopen cancels the held abort');

    api.emit('taskCreated', 'D'); api.emit('taskCompleted', 'D', {}, {}, { isSubtask: false }); api.emit('taskAborted', 'D');
    await sleep(500);
    assert.equal(w.tasks.get('D').state, 'done', 'a finished task closed with an abort stays done');
  } finally { w.dispose(); }
});

test('delegation: a child that starts after the parent\'s delegation write is still nested', async () => {
  const dir = tmp('zoohub-deleg-late-');
  const { api, w } = await watcher(dir);
  try {
    api.emit('taskCreated', 'P'); api.emit('taskStarted', 'P');
    api.emit('taskAborted', 'P');
    writeTask(dir, 'P', null, { status: 'delegated', awaitingChildId: 'C' });
    await sleep(100);
    api.emit('taskCreated', 'C'); api.emit('taskStarted', 'C');
    await until(() => w.tasks.get('P').state === 'waiting_subtask', 2000, 'parent waiting');
    await until(() => w.tasks.get('C') && w.tasks.get('C').parentTaskId === 'P', 2000, 'child nested');
  } finally { w.dispose(); }
});

for (const reopen of ['reopen', 'reopen and re-abort']) {
  test(`delegation: ${reopen} during the abort read keeps the task running`, { timeout: 2000 }, async () => {
    const dir = tmp('zoohub-abort-read-');
    const { api, w } = await watcher(dir, {}, 0);
    const readFile = fs.promises.readFile;
    const historyPath = path.join(dir, 'parent', 'history_item.json');
    let releaseRead;
    const heldRead = new Promise((resolve) => { releaseRead = resolve; });
    let readStarted;
    const reading = new Promise((resolve) => { readStarted = resolve; });
    const decideAbort = w.decideAbort.bind(w);
    let decision;
    w.decideAbort = (...args) => { decision = decideAbort(...args); return decision; };
    fs.promises.readFile = (file, ...args) => {
      if (file !== historyPath) return readFile(file, ...args);
      readStarted();
      return heldRead;
    };
    try {
      api.emit('taskStarted', 'parent');
      api.emit('taskAborted', 'parent');
      await reading;
      const firstDecision = decision;
      api.emit('taskStarted', 'parent');
      if (reopen === 'reopen and re-abort') api.emit('taskAborted', 'parent');
      const nextHold = w.heldAborts.get('parent');
      releaseRead(JSON.stringify({ status: 'active' }));
      await firstDecision;
      assert.strictEqual(w.snapshot()[0].state, 'running', 'the old read cannot abort the reopened task');
      assert.strictEqual(w.heldAborts.size, reopen === 'reopen' ? 0 : 1);
      assert.strictEqual(w.heldAborts.get('parent'), nextHold, 'the old read cannot consume a new hold');
    } finally {
      w.dispose();
      fs.promises.readFile = readFile;
      releaseRead('{}');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('initial load reads only the open task and defers only eligible follow-ups', async () => {
  const dir = tmp('zoohub-stack-');
  const delay = 90000;
  const options = {
    getCurrentTaskStack: () => ['old', 'open'],
    getConfiguration: () => ({ autoApprovalEnabled: true, alwaysAllowFollowupQuestions: true,
      followupAutoApproveTimeoutMs: delay }),
  };
  try {
    writeTask(dir, 'old', [{ ts: Date.now(), type: 'say', say: 'text', text: 'Old parent' }], {});
    for (const [suggestions, expected] of [[[{ answer: 'main' }], 'needs_answer'], [[], 'running']]) {
      const before = Date.now();
      writeTask(dir, 'open', [followup(before - 1000, suggestions)], {});
      const { w } = await watcher(dir, options);
      try {
        const tasks = w.snapshot();
        assert.deepStrictEqual(tasks.map(({ taskId }) => taskId), ['open']);
        const [open] = tasks;
        assert.strictEqual(open.parentTaskId, null);
        assert.strictEqual(open.state, expected, 'only an eligible saved ask bypasses the grace period');
        if (suggestions.length) {
          assert.deepStrictEqual(open.suggestions, [{ answer: 'main', mode: null }]);
          assert.ok(open.alertAfter >= before + delay + 3000 && open.alertAfter <= Date.now() + delay + 3000,
            'an eligible saved ask gets the configured delay and margin from first view');
        } else {
          assert.strictEqual(open.suggestions, null);
          assert.strictEqual(open.alertAfter, null);
        }
      } finally { w.dispose(); }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('live follow-up Roo may auto-answer: needs answer at once, alertAfter = ask time + delay + 3 s', async () => {
  const cases = [
    [{ autoApprovalEnabled: true, alwaysAllowFollowupQuestions: true, followupAutoApproveTimeoutMs: 90000 }, 93000],
    [{ autoApprovalEnabled: true, alwaysAllowFollowupQuestions: true }, 63000],
    [{ autoApprovalEnabled: false, alwaysAllowFollowupQuestions: true }, null],
    [{}, null],
    [{ autoApprovalEnabled: true, alwaysAllowFollowupQuestions: true, followupAutoApproveTimeoutMs: 0 }, null],
  ];
  for (const [config, extra] of cases) {
    const { api, w } = await watcher(null, { getConfiguration: () => config });
    try {
      api.emit('taskCreated', 'T');
      const before = Date.now();
      api.emit('message', { taskId: 'T', message: { ...followup(1), partial: false } });
      const t = w.tasks.get('T');
      if (extra === null) { assert.equal(t.alertAfter || null, null, JSON.stringify(config)); assert.equal(t.state, 'running'); continue; }
      assert.equal(t.state, 'needs_answer');
      assert.deepEqual(t.suggestions, [{ answer: 'main', mode: null }]);
      assert.deepEqual(w.snapshot()[0].suggestions, [{ answer: 'main', mode: null }]);
      assert.ok(t.alertAfter >= before + extra && t.alertAfter <= Date.now() + extra, JSON.stringify(config));
      api.emit('taskAskResponded', 'T');
      assert.equal(w.tasks.get('T').alertAfter, null, 'cleared when the ask resolves');
      assert.equal(w.tasks.get('T').suggestions, null, 'suggestions cleared when the ask resolves');
    } finally { w.dispose(); }
  }
  const { api, w } = await watcher(null, { getConfiguration: () => cases[0][0] });
  try {
    api.emit('message', { taskId: 'N', message: followup(1, []) });
    assert.equal(w.tasks.get('N').alertAfter || null, null, 'no suggested answer: Roo does not wait');
  } finally { w.dispose(); }
});

test('saved follow-up: default delay without a live API, configured delay with one, grace when not eligible', async () => {
  const dir = tmp('zoohub-savedfu-');
  const now = Date.now();
  writeTask(dir, 'q', [{ ts: now - 1000, type: 'say', say: 'text', text: 'Pick' }, followup(now - 500)], {});
  writeTask(dir, 'n', [{ ts: now - 1000, type: 'say', say: 'text', text: 'No suggest' }, followup(now - 500, [])], {});
  let settings = null;
  const d = new DiskTasks({ dir, log: quiet, rescanMs: 60000, defaultFollowupDelayMs: 2000, followupSettings: () => settings });
  await d.start();
  try {
    const q = d.tasks.get('q').t;
    assert.equal(q.state, 'needs_answer', 'shows Needs answer at once');
    assert.deepEqual(q.suggestions, [{ answer: 'main', mode: null }]);
    assert.ok(q.alertAfter >= now + 5000 - 50 && q.alertAfter <= Date.now() + 5000, `${q.alertAfter - now}`);
    assert.equal(d.tasks.get('n').t.state, 'running', 'other asks keep the 30 s grace');
    assert.equal(d.tasks.get('n').t.suggestions, null);
    assert.equal(d.tasks.get('n').t.alertAfter, null);
    const firstSeen = d.tasks.get('q').firstSeen;
    await d.load('q', true);
    assert.equal(d.tasks.get('q').firstSeen, firstSeen, 'first-seen time is kept across rereads');

    settings = { autoApprovalEnabled: true, alwaysAllowFollowupQuestions: true, followupAutoApproveTimeoutMs: 120000 };
    await d.periodic();
    assert.equal(d.tasks.get('q').t.alertAfter, firstSeen + 123000, 'settings that arrive later are applied without a file change');
    settings = { autoApprovalEnabled: false };
    await d.load('q', true);
    assert.equal(d.tasks.get('q').t.state, 'running', 'not eligible: 30 s grace applies');
    assert.equal(d.tasks.get('q').t.suggestions, null);
    assert.equal(d.tasks.get('q').t.alertAfter, null);
  } finally { d.stop(); }
  const d2 = new DiskTasks({ dir, log: quiet, rescanMs: 60000, defaultFollowupDelayMs: 2000 });
  await d2.start();
  try {
    assert.ok(d2.tasks.get('q').firstSeen >= Date.now() - 2000, 'a restarted scanner starts the wait again');
  } finally { d2.stop(); }
});

test('saved follow-up delivery uses scanner deadlines and drops an answer received before expiry', async () => {
  const dir = tmp('zoohub-saved-alert-');
  try {
    for (const [settings, delay] of [[null, 200], [{ autoApprovalEnabled: true,
      alwaysAllowFollowupQuestions: true, followupAutoApproveTimeoutMs: 120000 }, 120000]]) {
      const disk = new DiskTasks({ dir, log: quiet, defaultFollowupDelayMs: 200, followupSettings: () => settings });
      const host = new HubRole({ log: quiet, useTunnel: false });
      host.model = new HubModel();
      const notices = [];
      host.on('notify', (items) => notices.push(...items));
      const now = Date.now();
      const pending = followup(now - 500);
      writeTask(dir, 'waiting', [pending], { workspace: '/waiting' });
      writeTask(dir, 'answered', [pending], { workspace: '/answered' });
      await disk.fullScan();
      const { t, firstSeen } = disk.tasks.get('waiting');
      const deadline = t.alertAfter;
      assert.equal(t.state, 'needs_answer');
      assert.equal(deadline, firstSeen + delay + 3000);
      host.model.hello('A', {}, now);
      host.onTransitions(host.model.sync('A', disk.windows(() => false), 0, now));
      assert.equal(host.pending.size, 2);
      const answerDeadline = disk.tasks.get('answered').t.alertAfter;
      host.releaseDue(Math.min(deadline, answerDeadline) - 1);
      assert.deepEqual(notices, []);
      writeTask(dir, 'answered', [{ ...pending, isAnswered: true }], { workspace: '/answered' });
      await disk.load('answered', true);
      assert.notEqual(disk.tasks.get('answered').t.state, 'needs_answer');
      host.onTransitions(host.model.sync('A', disk.windows(() => false), 0, now));
      host.releaseDue(deadline);
      assert.deepEqual(notices.map(({ key }) => key.split(':')[0]), ['waiting']);
      host.releaseDue(Math.max(deadline, answerDeadline) + 1000);
      assert.deepEqual(notices.map(({ key }) => key.split(':')[0]), ['waiting']);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('unreadable Roo task store retains saved tasks and logs errors without repeating them until recovery', async () => {
  const dir = tmp('zoohub-unreadable-');
  const warnings = [];
  const disk = new DiskTasks({ dir, log: { ...quiet, warn: (text) => warnings.push(text) } });
  const readdir = fs.promises.readdir;
  const accessDenied = 'fixture: task store access denied';
  const deviceUnavailable = 'fixture: task store device unavailable';
  const failRead = (message) => {
    fs.promises.readdir = async (target, ...args) => {
      if (target === dir) throw new Error(message);
      return readdir(target, ...args);
    };
  };
  const warning = (message) => `cannot read Roo task folder ${dir}: ${message}`;
  const taskIds = () => disk.windows(() => false).flatMap(({ tasks }) => tasks.map(({ taskId }) => taskId)).sort();
  try {
    const messages = [{ ts: Date.now(), type: 'say', say: 'text', text: 'Saved task' }];
    writeTask(dir, 'cached', messages, { workspace: '/cached' });
    await disk.fullScan();
    assert.deepStrictEqual(taskIds(), ['cached']);

    failRead(accessDenied);
    await disk.fullScan();
    await disk.fullScan();
    assert.deepStrictEqual(warnings, [warning(accessDenied)]);
    assert.deepStrictEqual(taskIds(), ['cached']);

    writeTask(dir, 'recovered', messages, { workspace: '/recovered' });
    fs.promises.readdir = readdir;
    await disk.fullScan();
    assert.deepStrictEqual(taskIds(), ['cached', 'recovered']);
    assert.deepStrictEqual(warnings, [warning(accessDenied)]);

    failRead(accessDenied);
    await disk.fullScan();
    failRead(deviceUnavailable);
    await disk.fullScan();
    assert.deepStrictEqual(warnings, [warning(accessDenied), warning(accessDenied), warning(deviceUnavailable)]);
  } finally {
    fs.promises.readdir = readdir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('window role: every platform, remote and extension-kind case', () => {
  const UI = 1; const WS = 2;
  const r = (platform, remoteName, extensionKind) => windowRole({ platform, remoteName, extensionKind });
  assert.deepEqual(r('win32', undefined, UI), { participate: true, hub: true, wsl: false, unsupported: null });
  assert.deepEqual(r('linux', undefined, UI), { participate: true, hub: false, wsl: false, unsupported: null });
  for (const remote of ['ssh-remote', 'tunnel', 'dev-container', 'wsl']) {
    const x = r('win32', remote, UI);
    assert.equal(x.participate, false); assert.equal(x.hub, false); assert.match(x.unsupported, /not supported/);
  }
  assert.match(r('win32', 'wsl', UI).unsupported, /install Zoo Hub inside this WSL distribution/);
  assert.deepEqual(r('linux', 'wsl', WS), { participate: true, hub: false, wsl: true, unsupported: null });
  assert.match(r('linux', 'ssh-remote', WS).unsupported, /not supported/);
});

function deferredAlertFixture() {
  let attention = true;
  const hub = new HubRole({ log: quiet, useTunnel: false, notifyConfig: () => ({ attention }) });
  hub.model = new HubModel();
  const seen = [];
  hub.on('notify', (items) => seen.push(...items));
  const now = Date.now();
  const due = now + 60000;
  const report = (state, stateSince, alertAfter, detail, offset = 0) => {
    const window = { windowId: 'w', tasks: [{ taskId: 'q', title: 'q', state, stateSince, alertAfter, detail }] };
    hub.onTransitions(hub.model.window('A', window, offset, now));
  };
  hub.model.hello('A', {}, now);
  report('needs_answer', now, due, 'Old question');
  assert.strictEqual(hub.pending.size, 1);
  assert.deepStrictEqual(seen, []);
  return { hub, seen, now, due, report, setAttention: (enabled) => { attention = enabled; } };
}

for (const [scenario, answered, offset] of [
  ['a replacement ask', false, 0],
  ['a replacement ask with the same converted timestamp', false, -500],
  ['an answered ask followed by another ask before the sweep', true, 0],
]) {
  test(`alerts: drop the old deferred alert for ${scenario}`, () => {
    const { hub, seen, now, due, report } = deferredAlertFixture();
    if (answered) report('running', now + 200, null, null);
    const newDue = due + 10000;
    report('needs_answer', now + 500, newDue, 'New question', offset);
    hub.releaseDue(due);
    assert.deepStrictEqual(seen, []);
    hub.releaseDue(newDue + offset);
    assert.strictEqual(seen.length, answered ? 1 : 0, 'only an observed new attention transition can alert');
    if (answered) assert.match(seen[0].text, /New question/);
    assert.strictEqual(hub.pending.size, 0);
  });
}

test('alerts: recheck the attention setting when a deferred alert becomes due', () => {
  for (const enabled of [false, true]) {
    const { hub, seen, due, setAttention } = deferredAlertFixture();
    setAttention(enabled);
    hub.releaseDue(due);
    assert.strictEqual(seen.length, enabled ? 1 : 0, `attention at release: ${enabled}`);
    assert.strictEqual(hub.pending.size, 0);
  }
});

function rawHub(p, onHello) {
  const server = net.createServer((sock) => { sock.on('error', () => {}); const write = ndjson(sock, (m) => onHello(m, write, sock)); });
  return new Promise((resolve) => server.listen(p, '127.0.0.1', () => resolve(server)));
}

test('WSL uplink sends wslDistro and heartbeatMs and never tries the direct port', async () => {
  const p = port();
  const hellos = [];
  const server = await rawHub(p, (m, write) => { if (m.type !== 'hello') return; hellos.push(m); write({ type: 'welcome', schema: SCHEMA }); });
  const wsl = new HubLink({ log: quiet, identity: { machineId: 'W', machineLabel: 'HOST', host: 'HOST' }, getWindows: () => [], port: p, useTunnel: false, heartbeatMs: 5000, wslDistro: 'Ubuntu' });
  const win = new HubLink({ log: quiet, identity: { machineId: 'X', machineLabel: 'HOST', host: 'HOST' }, getWindows: () => [], port: p, useTunnel: false, heartbeatMs: 5000 });
  try {
    wsl.start(); win.start();
    await until(() => win.state === 'connected', 3000, 'windows uplink direct');
    await until(() => wsl.state === 'waiting', 3000, 'WSL uplink refused the direct port');
    assert.match(wsl.lastError, /tunnel disabled/);
    assert.ok(hellos.length >= 1);
    assert.equal(hellos.filter((h) => h.machineId !== 'X').length, 0, JSON.stringify(hellos));
    assert.equal(hellos[0].heartbeatMs, 5000); assert.equal('wslDistro' in hellos[0], false);
  } finally { wsl.stop(); win.stop(); server.close(); }
  const hello = await new Promise((resolve) => {
    const s = new EventEmitter(); s.setEncoding = () => {}; s.write = (line) => { resolve(JSON.parse(line)); }; s.destroy = () => {}; s.destroyed = false;
    const link = new HubLink({ log: quiet, identity: { machineId: 'W', machineLabel: 'HOST', host: 'HOST' }, getWindows: () => [], port: 1, useTunnel: false, heartbeatMs: 5000, wslDistro: 'Ubuntu' });
    link.session({ stream: s, via: 'tunnel' }).catch(() => {});
    setTimeout(() => s.emit('close'), 10);
  });
  assert.equal(hello.wslDistro, 'Ubuntu'); assert.equal(hello.heartbeatMs, 5000); assert.equal(hello.schema, SCHEMA);
});

test('schema: hub rejects a schema 1 uplink and viewer before any state, and lists them', async () => {
  const p = port();
  const logs = [];
  const hub = new HubRole({ log: { info() {}, warn: (m) => logs.push(m), error() {} }, port: p, useTunnel: false, version: '0.2.0' });
  hub.start();
  try {
    await until(() => hub.role === 'host', 3000, 'hub hosting');
    const talk = (hello) => new Promise((resolve) => {
      const got = []; const s = net.connect(p, '127.0.0.1');
      s.on('error', () => {});
      const write = ndjson(s, (m) => got.push(m));
      s.on('connect', () => write(hello));
      s.on('close', () => resolve(got));
    });
    for (let iter = 0; iter < 3; iter++) {
      const got = await talk({ type: 'hello', role: 'uplink', schema: 1, machineId: 'OLD', machineLabel: 'old-box', beaconVersion: '0.1.0' });
      assert.deepEqual(got.map((m) => m.type), ['reject']); assert.equal(got[0].hubSchema, SCHEMA);
    }
    const got = await talk({ type: 'hello', role: 'viewer', schema: 1 });
    assert.deepEqual(got.map((m) => m.type), ['reject']);
    assert.equal(hub.model.machines.size, 0, 'no model change');
    assert.equal(logs.filter((l) => /rejected old-box/.test(l)).length, 1, 'one log line per peer');
    const st = hub.status();
    assert.deepEqual(st.rejected.map((x) => x.name).sort(), ['old-box', 'viewer, schema 1']);
  } finally { hub.stop(); }
});

test('schema: a client marks a schema 1 hub incompatible (welcome without a matching schema)', async () => {
  const p = port();
  const server = await rawHub(p, (m, write) => { if (m.type === 'hello') { write({ type: 'welcome', schema: 1 }); write({ type: 'state', state: {} }); } });
  const link = new HubLink({ log: quiet, identity: { machineId: 'A', machineLabel: 'a', host: 'a' }, getWindows: () => [], port: p, useTunnel: false, heartbeatMs: 5000, version: '0.2.0' });
  const viewer = new HubRole({ log: quiet, port: p, useTunnel: false, version: '0.2.0' });
  try {
    link.start(); viewer.start();
    await until(() => link.state === 'incompatible', 3000, 'uplink incompatible');
    await until(() => viewer.role === 'incompatible', 3000, 'viewer incompatible');
    assert.match(link.lastError, new RegExp(`schema 1.*Zoo Hub 0\\.2\\.0 uses schema ${SCHEMA}`));
    assert.equal(viewer.viewerState, null, 'state before a matching welcome is not used');
  } finally { link.stop(); viewer.stop(); server.close(); }
});

function uplinkTo(p, machineId, windows) {
  const s = net.connect(p, '127.0.0.1');
  s.on('error', () => {});
  const write = ndjson(s, () => {});
  return new Promise((resolve) => s.on('connect', () => {
    write({ type: 'hello', role: 'uplink', schema: SCHEMA, machineId, machineLabel: machineId, heartbeatMs: 5000 });
    write({ type: 'machineSync', windows, clockOffsetMs: 0 });
    resolve({ s, write });
  }));
}

test('alerts: host and viewer each pop up once per key; a deferred ask alerts only when due; a resolved one never', async () => {
  const p = port();
  const host = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't' });
  host.start();
  await until(() => host.role === 'host', 3000, 'host');
  const viewer = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't' });
  viewer.start();
  await until(() => viewer.role === 'viewer' && viewer.viewerWrite, 3000, 'viewer');
  await sleep(200);
  const hostSeen = []; const viewerSeen = [];
  host.on('notify', (items) => hostSeen.push(...items));
  viewer.on('notify', (items) => viewerSeen.push(...items));
  const task = (id, state, alertAfter = null) => ({ taskId: id, state, stateSince: 1000, alertAfter, title: id });
  const win = (tasks) => [{ windowId: 'w', workspace: '/x', zooHubVersion: 't', tasks }];
  const { s, write } = await uplinkTo(p, 'A', win([task('now', 'running'), task('wait', 'running'), task('auto', 'running')]));
  try {
    await sleep(300);
    const due = Date.now() + 1500;
    write({ type: 'window', windowId: 'w', workspace: '/x', zooHubVersion: 't', clockOffsetMs: 0, tasks: [task('now', 'needs_approval'), task('wait', 'needs_answer', due), task('auto', 'needs_answer', due)] });
    await until(() => hostSeen.length === 1 && viewerSeen.length === 1, 2000, 'immediate alert in both windows');
    assert.match(hostSeen[0].key, /^now:/);
    write({ type: 'window', windowId: 'w', workspace: '/x', zooHubVersion: 't', clockOffsetMs: 0, tasks: [task('now', 'needs_approval'), task('wait', 'needs_answer', due), { ...task('auto', 'running'), stateSince: 2000 }] });
    await sleep(800);
    assert.equal(hostSeen.length, 1, 'nothing before the delay ends');
    await until(() => hostSeen.length === 2 && viewerSeen.length === 2, 4000, 'deferred alert when due');
    assert.match(hostSeen[1].key, /^wait:/);
    await sleep(1500);
    assert.deepEqual(hostSeen.map((n) => n.key.split(':')[0]), ['now', 'wait'], 'the auto-resolved ask never alerts');
    assert.deepEqual(viewerSeen.map((n) => n.key), hostSeen.map((n) => n.key));
  } finally { s.destroy(); viewer.stop(); host.stop(); }
});

test('alerts: a changed alertAfter moves the due time without a state change', async () => {
  const p = port();
  const host = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't' });
  host.start();
  await until(() => host.role === 'host', 3000, 'host');
  const seen = []; host.on('notify', (items) => seen.push(...items));
  const task = (alertAfter) => ({ taskId: 'q', state: 'needs_answer', stateSince: 1000, alertAfter, title: 'q' });
  const report = (alertAfter) => ({ type: 'window', windowId: 'w', workspace: '/x', zooHubVersion: 't', clockOffsetMs: 0, tasks: [task(alertAfter)] });
  const { s, write } = await uplinkTo(p, 'A', [{ windowId: 'w', workspace: '/x', zooHubVersion: 't', tasks: [] }]);
  try {
    await sleep(300);
    write(report(Date.now() + 60000));
    await sleep(500);
    assert.equal(seen.length, 0, 'not due yet');
    write(report(Date.now() + 700));
    await until(() => seen.length === 1, 3000, 'alert at the new due time');
    assert.match(seen[0].key, /^q:/);
  } finally { s.destroy(); host.stop(); }
});

test('alerts: re-reporting an unchanged deferred ask with another clock offset still alerts once when due', async () => {
  const p = port();
  const host = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't' });
  host.start();
  await until(() => host.role === 'host', 3000, 'host');
  const seen = []; host.on('notify', (items) => seen.push(...items));
  const due = Date.now() + 1500;
  const report = (offset) => ({ type: 'window', windowId: 'w', workspace: '/x', zooHubVersion: 't', clockOffsetMs: offset,
    tasks: [{ taskId: 'q', state: 'needs_answer', stateSince: 2000, alertAfter: due, title: 'q' }] });
  const { s, write } = await uplinkTo(p, 'A', [{ windowId: 'w', workspace: '/x', zooHubVersion: 't', tasks: [] }]);
  try {
    await sleep(300);
    write(report(0));
    await sleep(300);
    write(report(7));
    await until(() => seen.length === 1, 4000, 'alert when due');
    assert.equal(host.pending.size, 0);
    await sleep(1200);
    assert.equal(seen.length, 1);
  } finally { s.destroy(); host.stop(); }
});

test('alerts: a deferred ask at first sync is left out of the summary and alerted alone', async () => {
  const p = port();
  const host = new HubRole({ log: quiet, port: p, useTunnel: false, version: 't' });
  host.start();
  await until(() => host.role === 'host', 3000, 'host');
  const seen = []; host.on('notify', (items) => seen.push(...items));
  const due = Date.now() + 1200;
  const { s } = await uplinkTo(p, 'A', [{ windowId: 'w', workspace: '/x', tasks: [
    { taskId: 'q1', state: 'needs_answer', stateSince: 1 }, { taskId: 'q2', state: 'needs_answer', stateSince: 1, alertAfter: due }] }]);
  try {
    await until(() => seen.length === 1, 2000, 'summary');
    assert.match(seen[0].text, /1 task on A needs you/);
    await until(() => seen.length === 2, 4000, 'deferred ask alone');
    assert.match(seen[1].key, /^q2:/);
  } finally { s.destroy(); host.stop(); }
});

test('hub snapshot shows hub disconnected while its tunnel is not hosting; machines unchanged', async () => {
  const hub = new HubRole({ log: quiet, port: port(), useTunnel: false, version: 't' });
  hub.start();
  try {
    await until(() => hub.role === 'host', 3000, 'host');
    hub.model.hello('A', { heartbeatMs: 5000 }, Date.now());
    hub.useTunnel = true; hub.tunnel = { state: 'connecting' };
    const notified = []; hub.on('notify', (x) => notified.push(...x));
    const t0 = Date.now();
    for (let iter = 1; iter <= 120; iter++) hub.sweep(t0 + iter * 1000, iter * 1000);
    assert.equal(hub.snapshot().hubDisconnected, true);
    assert.equal(hub.snapshot().machines[0].status, 'online');
    assert.deepEqual(notified, []);
    const { buildTree } = require('../src/tree');
    const roots = buildTree(hub.snapshot(), {});
    assert.equal(roots.filter((r) => /Hub disconnected/.test(r.item.label)).length, 1);
  } finally { hub.stop(); }
});

test('windows needing reload: observed older windows listed, unseen ones never shown as current', async () => {
  const hub = new HubRole({ log: quiet, port: port(), useTunnel: false, version: '0.2.0' });
  hub.start();
  try {
    await until(() => hub.role === 'host', 3000, 'host');
    hub.model.hello('A', {}, 1);
    hub.model.sync('A', [{ windowId: 'old', workspace: '/a', zooHubVersion: '0.1.9', tasks: [] }, { windowId: 'new', workspace: '/b', zooHubVersion: '0.2.0', tasks: [] }, { windowId: 'disk:1', source: 'disk', tasks: [] }], 0, 1);
    assert.deepEqual(hub.outdatedWindows(), [{ machine: 'A', workspace: '/a', version: '0.1.9' }]);
  } finally { hub.stop(); }
});

test('toast: text reaches PowerShell only as base64 data; spawn failure and non-zero exit are logged', () => {
  const xmlOf = (script) => Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]*)'\)/.exec(script)[1], 'base64').toString('utf8');
  assert.match(xmlOf(toastScript('Zoo Hub', `Question: <it's> & "x"`)), /&lt;it&apos;s&gt; &amp; &quot;x&quot;/);
  assert.match(xmlOf(toastScript("it's", 'x')), /<text>it&apos;s<\/text>/);
  for (const quote of ['\u2018', '\u2019', '\u201A', '\u201B', "'"]) {
    const text = `x${quote}); Write-Output INJECTED; #`;
    const script = toastScript('Zoo Hub', text);
    if (quote !== "'") assert.equal(script.includes(quote), false, `U+${quote.charCodeAt(0).toString(16)} kept out of the script`);
    assert.equal(script.includes('INJECTED'), false);
    assert.match(xmlOf(script), new RegExp(`<text>x${quote === "'" ? '&apos;' : quote}\\); Write-Output INJECTED; #</text>`));
  }
  const logs = []; const log = { warn: (m) => logs.push(m) };
  const calls = [];
  const child = new EventEmitter();
  showToast('hi', log, (cmd, args, opts) => { calls.push([cmd, args, opts]); return child; });
  assert.equal(calls[0][0], 'powershell.exe');
  assert.deepEqual(calls[0][1].slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  assert.match(Buffer.from(calls[0][1][3], 'base64').toString('utf16le'), /ToastNotificationManager/);
  assert.equal(calls[0][2].windowsHide, true);
  child.emit('exit', 1);
  showToast('hi', log, () => { throw new Error('ENOENT'); });
  assert.equal(logs.length, 2);
});
