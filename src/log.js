'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

function dataDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'ZooHub');
}

/** Logs to the "Zoo Hub" output channel and to %LOCALAPPDATA%\ZooHub\logs\<name>-<pid>.log (capped at 5 MB). */
class Logger {
  constructor(channel, name) {
    this.channel = channel;
    this.bytes = 0;
    this.stream = null;
    const dir = path.join(dataDir(), 'logs');
    this.file = path.join(dir, `${name}-${process.pid}.log`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const cutoff = Date.now() - 3 * 86400000;
      for (const f of fs.readdirSync(dir)) {
        try { const p = path.join(dir, f); if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch { /* ignore */ }
      }
      this.stream = fs.createWriteStream(this.file, { flags: 'a' });
      this.stream.on('error', () => { this.stream = null; });
    } catch { this.stream = null; }
  }
  write(level, msg) {
    const line = `${new Date().toISOString()} ${level} ${msg}`;
    try { if (this.channel) this.channel.appendLine(line); } catch { /* ignore */ }
    if (this.stream && this.bytes < 5 * 1024 * 1024) { this.stream.write(line + '\n'); this.bytes += line.length + 1; }
  }
  info(m) { this.write('INFO ', m); }
  warn(m) { this.write('WARN ', m); }
  error(m) { this.write('ERROR', m); }
  dispose() { try { if (this.stream) this.stream.end(); } catch { /* ignore */ } }
}

module.exports = { Logger, dataDir };
