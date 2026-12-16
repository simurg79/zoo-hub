'use strict';
const { until, quiet } = require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { HubRole } = require('../src/hub');
const { MachineLink } = require('../src/uplink');

const PORT = 47900 + Math.floor(Math.random() * 50);
const task = (id, state) => ({ taskId: id, state, title: id, stateSince: Date.now(), lastActivityAt: Date.now() });
const link = (pipe, machine, wid, ws, tasks) => new MachineLink({
  log: quiet, pipe, identity: { machineId: machine, machineLabel: machine, host: machine },
  getOwnWindow: () => ({ windowId: wid, workspace: ws, rooVersion: '3.53.7', tasks }),
  hubOptions: { port: PORT, useTunnel: false, heartbeatMs: 200, version: 'test' },
});
// Keep production ratios (Late at 3 intervals, Offline at 10); bypass the 5 s floor for the 200 ms heartbeat.
const hubRole = () => new HubRole({ log: quiet, port: PORT, useTunnel: false, version: 'test', minHeartbeatMs: 100 });

test('one uplink per machine, uplink takeover, offline detection, hub failover on the same computer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zoohub-e2e-'));
  // Windows: named pipes (Node can't listen on a plain file path there). Elsewhere: unix sockets in the temp folder.
  const ep = (n) => (process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}-${n}` : path.join(dir, `${n}.sock`));
  const pipeA = ep('a'); const pipeB = ep('b');
  const hub = hubRole(); hub.start();
  await until(() => hub.role === 'host', 3000, 'hub hosting');
  const trs = []; hub.on('transitions', (x) => trs.push(...x));
  const a1 = link(pipeA, 'A', 'a1', '/w/pg', [task('t1', 'running')]);
  a1.start(); await until(() => a1.role === 'uplink', 3000, 'first window becomes the uplink');
  const a2 = link(pipeA, 'A', 'a2', '/w/vec', [task('t2', 'needs_answer')]);
  const a3 = link(pipeA, 'A', 'a3', '/w/tpcc', []);
  const b1 = link(pipeB, 'B', 'b1', '/w/x', [task('t3', 'done')]);
  a2.start(); a3.start(); b1.start();
  const m = (h, id) => (((h.snapshot() || {}).machines) || []).find((x) => x.machineId === id);
  await until(() => m(hub, 'A') && m(hub, 'A').windows.length === 3 && m(hub, 'B') && m(hub, 'B').windows.length === 1, 5000, 'all 4 windows at the hub');
  assert.equal(a2.role, 'member'); assert.equal(a3.role, 'member');
  assert.equal(hub.owners.size, 2, 'exactly one hub connection per machine');

  // The uplink window closes: another window takes over; the machine never shows offline; the closed window disappears.
  a1.stop();
  await until(() => [a2, a3].some((l) => l.role === 'uplink') && m(hub, 'A').windows.length === 2 && m(hub, 'A').online, 8000, 'takeover');
  await until(() => [a2, a3].every((l) => l.role !== 'starting'), 4000, 'election settled');
  assert.deepEqual(trs.filter((t) => t.kind === 'offline' && t.machineId === 'A'), [], 'no false offline during takeover');
  assert.deepEqual(m(hub, 'A').windows.map((w) => w.windowId).sort(), ['a2', 'a3']);

  // Machine B disappears: Late, then Offline, without alerts.
  const notes = []; hub.on('notify', (x) => notes.push(...x));
  b1.stop();
  await until(() => m(hub, 'B') && m(hub, 'B').status === 'late', 3000, 'B late');
  await until(() => m(hub, 'B') && !m(hub, 'B').online, 5000, 'B offline');
  assert.deepEqual(notes, [], 'no alert for Late or Offline');

  // A second VS Code window on the hub computer: becomes a viewer of the same state.
  const hub2 = hubRole(); hub2.start();
  await until(() => hub2.role === 'viewer' && m(hub2, 'A'), 3000, 'viewer gets state');
  // The hosting window closes: the viewer takes over hosting and machine A reconnects to it.
  hub.stop();
  await until(() => hub2.role === 'host' && m(hub2, 'A') && m(hub2, 'A').online && m(hub2, 'A').windows.length === 2, 10000, 'hub failover');
  for (const l of [a2, a3]) l.stop();
  hub2.stop();
});
