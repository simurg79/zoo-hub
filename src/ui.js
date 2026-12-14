'use strict';
const STATE_TEXT = {
  running: 'Running', needs_answer: 'Question', needs_approval: 'Needs approval', done: 'Done', stuck: 'Stuck',
  interrupted: 'Interrupted', aborted: 'Aborted', waiting_subtask: 'Waiting on subtask', unknown: 'Unknown',
};
const STATE_ICON = {
  running: { id: 'sync~spin' },
  needs_answer: { id: 'question', color: 'charts.yellow' },
  needs_approval: { id: 'shield', color: 'charts.yellow' },
  stuck: { id: 'error', color: 'charts.red' },
  done: { id: 'pass', color: 'charts.green' },
  interrupted: { id: 'debug-pause', color: 'charts.orange' },
  aborted: { id: 'circle-slash' },
  waiting_subtask: { id: 'type-hierarchy-sub' },
  unknown: { id: 'circle-outline' },
};
function fmtAge(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}
function oneLine(s, n) { return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : ''; }
function baseName(p) { if (typeof p !== 'string' || !p) return ''; const parts = p.split(/[\\/]+/).filter(Boolean); return parts.length ? parts[parts.length - 1] : p; }
module.exports = { STATE_TEXT, STATE_ICON, fmtAge, oneLine, baseName };
