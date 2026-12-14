'use strict';
const { ATTENTION } = require('./state');
const { STATE_TEXT, oneLine, baseName } = require('./ui');

/**
 * Turn hub transitions into notifications.
 * cfg = { attention, done, offline } booleans. Tasks seen for the first time when a machine connects
 * ("initial") are summarised per machine instead of one toast each; finished tasks only notify on a real change.
 */
function planNotifications(transitions, cfg) {
  const out = [];
  const initial = new Map();
  for (const tr of transitions) {
    if (tr.kind === 'offline') {
      if (cfg.offline && tr.onlineForMs >= 60000) out.push({ level: 'warn', text: `Zoo Hub: ${tr.label} is offline (${tr.reason}).`, key: `off:${tr.machineId}:${tr.at || ''}` });
      continue;
    }
    if (tr.kind !== 'task') continue;
    const t = tr.task;
    const where = `${tr.label}${tr.workspace ? ` · ${baseName(tr.workspace)}` : ''}`;
    if (ATTENTION.has(t.state)) {
      if (!cfg.attention) continue;
      if (tr.initial) { initial.set(tr.label, (initial.get(tr.label) || 0) + 1); continue; }
      const detail = t.detail ? ` — ${oneLine(t.detail, 140)}` : '';
      out.push({ level: 'warn', text: `${STATE_TEXT[t.state]}: ${oneLine(t.title || 'Roo task', 80)} (${where})${detail}`, key: `${t.taskId}:${t.state}:${t.stateSince}` });
    } else if (t.state === 'done' && cfg.done && !tr.initial && tr.from && tr.from !== 'done' && !t.parentTaskId) { // subtasks finishing is routine
      out.push({ level: 'info', text: `Done: ${oneLine(t.title || 'Roo task', 80)} (${where})`, key: `${t.taskId}:done:${t.stateSince}` });
    }
  }
  for (const [label, n] of initial) {
    out.push({ level: 'warn', text: `Zoo Hub: ${n} task${n === 1 ? '' : 's'} on ${label} need${n === 1 ? 's' : ''} you.`, key: `init:${label}:${n}:${Math.floor(Date.now() / 60000)}` });
  }
  return out;
}

module.exports = { planNotifications };
