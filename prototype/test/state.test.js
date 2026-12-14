import { test } from 'node:test';
import assert from 'node:assert/strict';
import { State, newTask, applyEvent, classifyAsk, stateFromMessages, mergeReports } from '../src/state.js';

const msg = (m) => ({ name: 'message', message: m });

test('followup ask -> needs_answer only after Roo debounced event', () => {
  const t = newTask('t1', 0);
  applyEvent(t, msg({ type: 'ask', ask: 'followup', text: 'Which DB?', partial: false }), 1);
  assert.equal(t.state, State.Running);
  applyEvent(t, { name: 'taskInteractive' }, 2001);
  assert.equal(t.state, State.NeedsAnswer);
  assert.equal(t.detail, 'Which DB?');
  assert.equal(t.stateSince, 2001);
});

test('partial (streaming) messages are ignored', () => {
  const t = newTask('t1', 0);
  applyEvent(t, msg({ type: 'ask', ask: 'command', partial: true }), 1);
  applyEvent(t, { name: 'taskInteractive' }, 2);
  assert.equal(t.state, State.NeedsApproval);
  assert.equal(t.lastAsk, null);
});

test('command/tool/mcp -> needs_approval; answering returns to running', () => {
  for (const ask of ['command', 'tool', 'use_mcp_server']) {
    const t = newTask('t', 0);
    applyEvent(t, msg({ type: 'ask', ask, partial: false }), 1);
    applyEvent(t, { name: 'taskInteractive' }, 2);
    assert.equal(t.state, State.NeedsApproval, ask);
    applyEvent(t, { name: 'taskActive' }, 3);
    applyEvent(t, { name: 'taskAskResponded' }, 3);
    assert.equal(t.state, State.Running, ask);
  }
});

test('idle asks split into done vs stuck', () => {
  const cases = { completion_result: State.Done, resume_completed_task: State.Done, api_req_failed: State.Stuck, mistake_limit_reached: State.Stuck, auto_approval_max_req_reached: State.Stuck };
  for (const [ask, want] of Object.entries(cases)) {
    const t = newTask('t', 0);
    applyEvent(t, msg({ type: 'ask', ask, partial: false }), 1);
    applyEvent(t, { name: 'taskIdle' }, 2);
    assert.equal(t.state, want, ask);
  }
});

test('resume_task -> interrupted; command_output ignored', () => {
  const t = newTask('t', 0);
  applyEvent(t, msg({ type: 'ask', ask: 'resume_task', partial: false }), 1);
  applyEvent(t, { name: 'taskResumable' }, 2);
  assert.equal(t.state, State.Interrupted);
  assert.equal(classifyAsk('command_output'), null);
});

test('completed / aborted / paused', () => {
  const t = newTask('t', 0);
  applyEvent(t, { name: 'taskPaused' }, 1); assert.equal(t.state, State.WaitingSubtask);
  applyEvent(t, { name: 'taskUnpaused' }, 2); assert.equal(t.state, State.Running);
  applyEvent(t, { name: 'taskCompleted' }, 3); assert.equal(t.state, State.Done);
  const u = newTask('u', 0); applyEvent(u, { name: 'taskAborted' }, 1); assert.equal(u.state, State.Aborted);
});

test('stateSince only changes on real transitions', () => {
  const t = newTask('t', 0);
  applyEvent(t, { name: 'taskActive' }, 50);
  assert.equal(t.stateSince, 0);
});

test('disk reconciler: last non-partial message decides', () => {
  const now = 1_000_000;
  assert.equal(stateFromMessages([{ type: 'say', say: 'text' }, { type: 'ask', ask: 'followup', text: 'Q?' }], now, now).state, State.NeedsAnswer);
  assert.equal(stateFromMessages([{ type: 'ask', ask: 'command' }, { type: 'ask', ask: 'command_output' }], now, now).state, State.NeedsApproval);
  assert.equal(stateFromMessages([{ type: 'say', say: 'text' }], now - 10_000, now).state, State.Running);
  assert.equal(stateFromMessages([{ type: 'say', say: 'text' }], now - 600_000, now).state, State.Unknown);
  assert.equal(stateFromMessages([{ type: 'say', say: 'text', partial: true }], now, now).state, State.Unknown);
});

test('merge: api beats disk, else newest wins', () => {
  const api = { source: 'api', state: State.Running, stateSince: 1 };
  const disk = { source: 'disk', state: State.Done, stateSince: 9 };
  assert.equal(mergeReports(api, disk), api);
  assert.equal(mergeReports(disk, api), api);
  const d2 = { source: 'disk', state: State.Stuck, stateSince: 10 };
  assert.equal(mergeReports(disk, d2), d2);
});
