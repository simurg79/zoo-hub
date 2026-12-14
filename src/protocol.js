'use strict';
const os = require('os');
const path = require('path');

const SCHEMA = 1;
const DEFAULT_HUB_PORT = 47116;
const DEFAULT_TUNNEL_LABEL = 'zoohub-ext';
const DEVTUNNELS_RESOURCE = '46da2f7e-b5ef-422a-88d4-2a7f9de6a0b2';
const MAX_LINE = 1024 * 1024;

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
 */
function ndjson(stream, onMessage, onError) {
  let buf = '';
  if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (buf.length > MAX_LINE && buf.indexOf('\n') < 0) { buf = ''; stream.destroy(new Error('message too large')); return; }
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function median(arr) { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }
function pushCapped(arr, v, cap) { arr.push(v); if (arr.length > cap) arr.shift(); }

module.exports = { SCHEMA, DEFAULT_HUB_PORT, DEFAULT_TUNNEL_LABEL, DEVTUNNELS_RESOURCE, localEndpoint, ndjson, sleep, median, pushCapped };
