'use strict';
const { quiet } = require('../testlib/hook');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { newTask, applyEvent, askDetail, askSuggestions, savedState, stateFromMessages } = require('../src/state');
const { fitWindow, MAX_LINE, QUESTION_TOO_LONG, TOO_LONG } = require('../src/protocol');
const { normTask } = require('../src/model');
const { buildTree, taskDocument } = require('../src/tree');
const { planNotifications } = require('../src/notify');
const { RooWatcher } = require('../src/roo');
const { DiskTasks } = require('../src/disk');

const question = `First paragraph ${'q'.repeat(600)}\n\nSecond paragraph`;
const suggest = [{ answer: 'Yes', mode: 'code' }, { answer: 'No\nreally', mode: null }, { answer: 'Maybe', mode: '' }];
const ask = (text, extra = {}) => ({ type: 'ask', ask: 'followup', text, ts: 1000, ...extra });
const followup = ask(JSON.stringify({ question, suggest }));
const expected = [{ answer: 'Yes', mode: 'code' }, { answer: 'No\nreally', mode: null }, { answer: 'Maybe', mode: null }];

test('follow-up question is whole and suggestions keep order and mode', () => {
  assert.equal(askDetail(followup), question.trim());
  assert.deepEqual(askSuggestions(followup), expected);
  assert.equal(askDetail({ type: 'ask', ask: 'tool', text: 'x'.repeat(500) }).length, 300, 'other asks stay cut');
});

test('malformed follow-ups give the whole text and no suggestions', () => {
  const plain = 'p'.repeat(700);
  assert.equal(askDetail(ask(plain)), plain);
  assert.equal(askSuggestions(ask(plain)), null);
  assert.equal(askSuggestions(ask(JSON.stringify({ suggest }))), null, 'no string question');
  assert.equal(askSuggestions(ask(JSON.stringify({ question: 'q', suggest: ['a', 1, null] }))), null);
  assert.equal(askSuggestions(ask(JSON.stringify({ question: 'q', suggest: [] }))), null);
  assert.equal(askSuggestions(ask(JSON.stringify({ question: 'q', suggest: 'x' }))), null);
});

test('live path publishes suggestions and clears them on other states', () => {
  const t = newTask('t1', 0);
  applyEvent(t, { name: 'message', message: followup }, 1);
  assert.equal(applyEvent(t, { name: 'taskInteractive' }, 2), true);
  assert.equal(t.state, 'needs_answer'); assert.equal(t.detail, question.trim()); assert.deepEqual(t.suggestions, expected);
  applyEvent(t, { name: 'message', message: followup }, 3);
  assert.equal(applyEvent(t, { name: 'taskInteractive' }, 4), false, 'equal content is not a change');
  applyEvent(t, { name: 'taskActive' }, 5);
  assert.equal(t.suggestions, null);
  applyEvent(t, { name: 'message', message: followup }, 6);
  applyEvent(t, { name: 'taskInteractive' }, 7);
  applyEvent(t, { name: 'taskCompleted' }, 8);
  assert.equal(t.state, 'done'); assert.equal(t.suggestions, null, 'detail-less transition clears too');
});

test('saved-file path matches the live path and nulls suggestions outside needs_answer', () => {
  const msgs = [{ type: 'say', say: 'text', text: 'title', ts: 1 }, followup];
  const d = savedState(msgs, {}, 1000, 100000);
  assert.equal(d.state, 'needs_answer'); assert.equal(d.detail, question.trim()); assert.deepEqual(d.suggestions, expected);
  assert.equal(savedState(msgs, { status: 'completed' }, 1000, 100000).suggestions, null);
  assert.equal(savedState(msgs, {}, 1000, 1500).suggestions, null, 'grace period');
  assert.equal(savedState([...msgs.slice(0, 1), { ...followup, isAnswered: true }], {}, 1000, 100000).suggestions, null);
  assert.equal(stateFromMessages([{ type: 'say', say: 'completion_result', text: 'x' }], 0, 0).suggestions, null);
});

test('fitter replaces an oversized follow-up whole and keeps it in question state', () => {
  const huge = 'h'.repeat(MAX_LINE);
  const w = { windowId: 'w', tasks: [
    { taskId: 'a', state: 'needs_answer', detail: 'small', suggestions: [{ answer: huge, mode: null }] },
    { taskId: 'b', state: 'needs_approval', detail: 'c'.repeat(400) },
  ] };
  const fitted = fitWindow(w);
  assert.equal(fitted.tasks[0].detail, QUESTION_TOO_LONG); assert.equal(fitted.tasks[0].suggestions, null);
  assert.equal(fitted.tasks[0].state, 'needs_answer');
  assert.notEqual(fitted.tasks[1].detail, TOO_LONG, 'replaced largest first and stopped');
});

test('hub normalization keeps suggestions only for questions', () => {
  const t = { taskId: 'a', state: 'needs_answer', detail: question, suggestions: [...suggest, 'bad'] };
  assert.deepEqual(normTask(t, 0, 0).suggestions, expected);
  assert.equal(normTask({ ...t, state: 'running' }, 0, 0).suggestions, null);
});

test('tree row, tooltip, detail view and alerts handle questions and answers', () => {
  const task = { taskId: 'abcdefgh1', state: 'needs_answer', detail: question, suggestions: expected, stateSince: 0, lastActivityAt: 0, title: 'T' };
  const state = { machines: [{ machineId: 'm', label: 'box', online: true, status: 'online', windows: [{ windowId: 'w', workspace: '/w', tasks: [task] }] }] };
  const item = buildTree(state, {}, 0)[0].children[0].children[0].item;
  const expectedPreview = `First paragraph ${'q'.repeat(64)}`;
  assert.equal(item.description, `Question · just now · ${expectedPreview}`);
  assert.ok(!item.description.includes('\n'));
  assert.ok(!item.description.includes('q'.repeat(65)), 'row preview is capped at 80 characters');
  assert.ok(!item.description.includes('Yes'), 'no suggestions in the row');
  const tip = item.tooltip.value;
  assert.match(tip, /Suggested answers/); assert.match(tip, /1\. Yes \\\(switches to mode: code\\\)/);
  assert.match(tip, /2\. No really/); assert.ok(!tip.includes('```'));
  const doc = taskDocument(item.command.arguments[0]);
  assert.match(doc, /Question:\n/); assert.ok(doc.includes(question));
  assert.match(doc, /1\. Yes \(switches to mode: code\)\n2\. No\nreally\n3\. Maybe\n/);
  const bare = taskDocument({ ...item.command.arguments[0], suggestions: null });
  assert.ok(!bare.includes('Suggested answers'));
  const approval = taskDocument({ ...item.command.arguments[0], taskState: 'needs_approval' });
  assert.ok(!approval.includes('Question:'));
  const oversized = { ...task, detail: QUESTION_TOO_LONG, suggestions: null };
  const oversizedItem = buildTree({ machines: [{ machineId: 'm', label: 'box', online: true, status: 'online', windows: [{ windowId: 'w', workspace: '/w', tasks: [oversized] }] }] }, {}, 0)[0].children[0].children[0].item;
  assert.match(oversizedItem.tooltip.value, /\\\(question too long to send\\\)/);
  assert.ok(!oversizedItem.tooltip.value.includes('Suggested answers'));
  const oversizedDoc = taskDocument(oversizedItem.command.arguments[0]);
  assert.ok(oversizedDoc.includes(QUESTION_TOO_LONG));
  assert.ok(!oversizedDoc.includes('Suggested answers'));
  const { items } = planNotifications([{ kind: 'task', machineId: 'm', label: 'box', workspace: '/w', task, initial: false }], { attention: true, done: false }, 0);
  assert.equal(items.length, 1);
  assert.ok(!items[0].text.includes('\n'), 'alert stays single-line');
  assert.ok(items[0].text.includes('First paragraph'));
  assert.ok(!items[0].text.includes('Second paragraph'), 'alert truncates long question');
  assert.ok(!items[0].text.includes('Yes'), 'alert omits suggested answers');
});

test('RooWatcher and DiskTasks producers preserve full questions and suggestions across live, saved and reseed paths', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zoohub-qprod-'));
  const writeSaved = (taskId, messages) => {
    const taskDir = path.join(dir, taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'ui_messages.json'), JSON.stringify(messages));
    fs.writeFileSync(path.join(taskDir, 'history_item.json'), JSON.stringify({ workspace: '/work/q' }));
  };
  try {
    const savedTime = Date.now() - 60000;
    const savedFollowup = { type: 'ask', ask: 'followup', text: JSON.stringify({ question, suggest }), ts: savedTime };
    writeSaved('saved1', [{ type: 'say', say: 'text', text: 'Saved Q', ts: savedTime - 1000 }, savedFollowup]);

    // 1. DiskTasks.load()
    const disk = new DiskTasks({ dir, log: quiet, rescanMs: 60000 });
    await disk.fullScan();
    const diskTask = disk.tasks.get('saved1').t;
    assert.equal(diskTask.state, 'needs_answer');
    assert.equal(diskTask.detail, question.trim());
    assert.deepEqual(diskTask.suggestions, expected);

    // 2. RooWatcher readSaved(), snapshot(), and reseed() with same question text but different answers
    let autoApprove = false;
    const api = Object.assign(new EventEmitter(), {
      getCurrentTaskStack: () => ['saved1'],
      getConfiguration: () => (autoApprove ? { autoApprovalEnabled: true, alwaysAllowFollowupQuestions: true, followupAutoApproveTimeoutMs: 90000 } : {}),
    });
    const watcher = new RooWatcher({ log: quiet, tasksDir: dir });
    await watcher.start({ api, version: '3.53.0' });
    try {
      const [seeded] = watcher.snapshot();
      assert.equal(seeded.taskId, 'saved1');
      assert.equal(seeded.state, 'needs_answer');
      assert.equal(seeded.detail, question.trim());
      assert.deepEqual(seeded.suggestions, expected);

      const unchanged = await watcher.reseed('saved1');
      assert.equal(unchanged, false, 'reseed with identical question and answers reports no change');

      const updatedSuggest = [{ answer: 'Ship it', mode: 'architect' }, { answer: 'Wait', mode: null }];
      writeSaved('saved1', [{ type: 'say', say: 'text', text: 'Saved Q', ts: savedTime - 1000 }, { ...savedFollowup, text: JSON.stringify({ question, suggest: updatedSuggest }) }]);
      const changed = await watcher.reseed('saved1');
      assert.equal(changed, true, 'reseed detects changed suggestions even when question text is identical');
      assert.deepEqual(watcher.snapshot()[0].suggestions, updatedSuggest);

      // 3. RooWatcher deferredAsk() + snapshot()
      autoApprove = true;
      api.emit('taskCreated', 'live1');
      api.emit('message', { taskId: 'live1', message: { ...followup, partial: false } });
      const [liveTask] = watcher.snapshot();
      assert.equal(liveTask.taskId, 'live1');
      assert.equal(liveTask.state, 'needs_answer');
      assert.equal(liveTask.detail, question.trim());
      assert.deepEqual(liveTask.suggestions, expected);
    } finally { watcher.dispose(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
