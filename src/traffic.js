'use strict';
const fs = require('fs');
const path = require('path');

function monthOf(date) { return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`; }

/** Zoo Hub message bytes over the relay this local month, kept in <data dir>/traffic.json across hub restarts. */
class TrafficCounter {
  constructor(file, clock = () => new Date()) {
    this.file = file; this.clock = clock;
    this.month = monthOf(clock()); this.sentBytes = 0; this.receivedBytes = 0; this.dirty = false;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved && saved.month === this.month) {
        this.sentBytes = Number(saved.sentBytes) || 0; this.receivedBytes = Number(saved.receivedBytes) || 0;
      }
    } catch { /* first use */ }
  }
  rollover() {
    const month = monthOf(this.clock());
    if (month !== this.month) { this.month = month; this.sentBytes = 0; this.receivedBytes = 0; }
  }
  sent(bytes) { this.rollover(); this.sentBytes += bytes; this.dirty = true; }
  received(bytes) { this.rollover(); this.receivedBytes += bytes; this.dirty = true; }
  save() {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ month: this.month, sentBytes: this.sentBytes, receivedBytes: this.receivedBytes }));
      fs.renameSync(temp, this.file);
    } catch { /* diagnostics only */ }
  }
  text() {
    this.rollover();
    const mb = (n) => (n / 1e6).toFixed(1);
    return `Relay traffic this month, measured by Zoo Hub at this hub (not the relay provider's quota): ${mb(this.sentBytes)} MB sent, ${mb(this.receivedBytes)} MB received`;
  }
}

module.exports = { TrafficCounter, monthOf };
