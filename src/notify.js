'use strict';
const { ATTENTION } = require('./state');
const { STATE_TEXT, oneLine, baseName } = require('./ui');

function machineName(tr) {
  if (typeof tr.wslDistro !== 'string') return tr.label;
  return `${tr.label} WSL${tr.wslDistro ? ` ${tr.wslDistro}` : ''}`;
}

function attentionItem(tr) {
  const t = tr.task;
  const where = `${machineName(tr)}${tr.workspace ? ` · ${baseName(tr.workspace)}` : ''}`;
  const detail = t.detail ? ` — ${oneLine(t.detail, 140)}` : '';
  return { level: 'warn', text: `${STATE_TEXT[t.state]}: ${oneLine(t.title || 'Roo task', 80)} (${where})${detail}`, key: `${t.taskId}:${t.state}:${t.stateSince}` };
}

/** cfg = { attention, done } booleans. Return attention tasks with a future alertAfter as `deferred` with their location.
 * Summarise other first-sync attention tasks per machine. Machine status changes never notify. */
function planNotifications(transitions, cfg, now = Date.now()) {
  const items = [];
  const deferred = [];
  const initial = new Map();
  for (const tr of transitions) {
    if (tr.kind !== 'task') continue;
    const t = tr.task;
    if (ATTENTION.has(t.state)) {
      if (!cfg.attention) continue;
      if (typeof t.alertAfter === 'number' && t.alertAfter > now) {
        deferred.push({ ...attentionItem(tr), machineId: tr.machineId, windowId: tr.windowId, taskId: t.taskId, state: t.state, localSince: t.localSince });
        continue;
      }
      if (tr.initial) {
        const g = initial.get(tr.machineId) || { name: machineName(tr), count: 0 };
        g.count++; initial.set(tr.machineId, g);
        continue;
      }
      items.push(attentionItem(tr));
    } else if (t.state === 'done' && cfg.done && !tr.initial && tr.from && tr.from !== 'done' && !t.parentTaskId && !t.isSubtask) {
      const where = `${machineName(tr)}${tr.workspace ? ` · ${baseName(tr.workspace)}` : ''}`;
      items.push({ level: 'info', text: `Done: ${oneLine(t.title || 'Roo task', 80)} (${where})`, key: `${t.taskId}:done:${t.stateSince}` });
    }
  }
  for (const [machineId, { name, count }] of initial) {
    items.push({ level: 'warn', text: `Zoo Hub: ${count} task${count === 1 ? '' : 's'} on ${name} need${count === 1 ? 's' : ''} you.`, key: `init:${machineId}:${count}:${Math.floor(now / 60000)}` });
  }
  return { items, deferred };
}

module.exports = { planNotifications, machineName };
