'use strict';
const os = require('os');
const path = require('path');

const SCHEMA = 5;
const ANSWER_DELIVERY_TIMEOUT_MS = 30000;
const MAX_ANSWER_ROUTES = 200;
const DEFAULT_HUB_PORT = 47116;
const DEFAULT_TUNNEL_LABEL = 'zoohub-ext';
const DEVTUNNELS_RESOURCE = '46da2f7e-b5ef-422a-88d4-2a7f9de6a0b2';
const MAX_LINE = 1024 * 1024;           // any link that may cross the relay
const LOCAL_MAX_LINE = 8 * 1024 * 1024; // local-only links
const TOO_LONG = '(command too long to send)';
const QUESTION_TOO_LONG = '(question too long to send)';
const SHORT_DETAIL = 300;
const ENVELOPE_BYTES = 256;

function safeUser() {
  let u = 'user';
  try { u = os.userInfo().username || u; } catch { /* ignore */ }
  return u.replace(/[^\w.-]/g, '_');
}

/** Per-user local endpoint: a Windows named pipe (or a unix socket elsewhere, used by tests). */
function localEndpoint(name) {
  const id = `zoohub-${name}-${safeUser()}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${id}` : path.join(os.tmpdir(), `${id}.sock`);
}

/**
 * Newline-delimited JSON over a stream. onMessage(obj, bytes) runs once per line.
 * Returns a writer that sends one object and returns the bytes written (0 when the stream is gone).
 * maxLine is compared with string length; senders measure UTF-8 bytes, which are never fewer.
 */
function ndjson(stream, onMessage, onError, maxLine = MAX_LINE) {
  let buf = '';
  if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (buf.length > maxLine && buf.indexOf('\n') < 0) { buf = ''; stream.destroy(new Error('message too large')); return; }
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      try { onMessage(msg, Buffer.byteLength(line) + 1); } catch (e) { if (onError) onError(e); }
    }
  });
  return (obj) => {
    if (stream.destroyed || stream.writableEnded) return 0;
    const s = JSON.stringify(obj) + '\n';
    try { stream.write(s); } catch { return 0; }
    return Buffer.byteLength(s);
  };
}

const byteSize = (obj) => Buffer.byteLength(JSON.stringify(obj));

/**
 * The window as one message within MAX_LINE, or null if it cannot fit. Only commands and follow-up
 * questions (with their suggestions) exceed SHORT_DETAIL; they are replaced whole, largest first.
 * Nothing is cut mid-text.
 */
function fitWindow(w) {
  const budget = MAX_LINE - ENVELOPE_BYTES;
  if (byteSize(w) <= budget) return w;
  const tasks = (w.tasks || []).map((t) => ({ ...t }));
  const fitted = { ...w, tasks };
  const question = (t) => t.state === 'needs_answer';
  const size = (t) => (typeof t.detail === 'string' ? t.detail.length : 0)
    + (question(t) && t.suggestions ? JSON.stringify(t.suggestions).length : 0);
  const long = tasks.filter((t) => size(t) > SHORT_DETAIL).sort((a, b) => size(b) - size(a));
  for (const t of long) {
    if (question(t)) { t.detail = QUESTION_TOO_LONG; t.suggestions = null; } else t.detail = TOO_LONG;
    if (byteSize(fitted) <= budget) return fitted;
  }
  return null;
}

/** An `answer` message small enough that no relay link closes for size (B7). */
const answerFits = (message) => byteSize(message) <= MAX_LINE - ENVELOPE_BYTES;

/** Remember which link a request came on; drops the oldest entry past the cap. */
function addRoute(routes, id, value) {
  routes.set(id, value);
  if (routes.size > MAX_ANSWER_ROUTES) routes.delete(routes.keys().next().value);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function median(arr) { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }
function pushCapped(arr, v, cap) { arr.push(v); if (arr.length > cap) arr.shift(); }

module.exports = {
  SCHEMA, DEFAULT_HUB_PORT, DEFAULT_TUNNEL_LABEL, DEVTUNNELS_RESOURCE, MAX_LINE, LOCAL_MAX_LINE, TOO_LONG, QUESTION_TOO_LONG,
  ANSWER_DELIVERY_TIMEOUT_MS, ENVELOPE_BYTES, localEndpoint, ndjson, fitWindow, answerFits, addRoute, sleep, median, pushCapped,
};
