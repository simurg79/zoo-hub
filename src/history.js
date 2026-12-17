'use strict';
const fs = require('fs');

const WHOLE_MAX = 512 * 1024;
const TAIL_START = 256 * 1024;
const TAIL_MAX = 4 * 1024 * 1024;
// Roo writes ui_messages.json as one array line; inside strings every quote is escaped, so this occurs only between messages.
const BOUNDARY = ',{"ts":';

async function readTail(file, size, length) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8', 0, bytesRead);
  } finally { await handle.close(); }
}

/**
 * Saved Roo messages with bounded reads.
 * 1. Small file (up to 512 KiB): read and parsed whole; a parse failure throws.
 * 2. Larger file: the last 256 KiB, cut at the first message boundary. A tail with no boundary or that
 *    fails to parse doubles, up to 4 MiB.
 * Returns { messages, tail } (tail: only recent messages were read), or { tooLarge: true }.
 */
async function readMessages(file) {
  const { size } = await fs.promises.stat(file);
  if (size <= WHOLE_MAX) return { messages: JSON.parse(await fs.promises.readFile(file, 'utf8')), tail: false };
  for (let length = TAIL_START; length <= TAIL_MAX; length *= 2) {
    if (length >= size) {
      try { return { messages: JSON.parse(await fs.promises.readFile(file, 'utf8')), tail: false }; } catch { return { tooLarge: true }; }
    }
    const text = await readTail(file, size, length);
    const start = text.indexOf(BOUNDARY);
    if (start < 0) continue;
    try { return { messages: JSON.parse(`[${text.slice(start + 1)}`), tail: true }; } catch { /* torn or cut inside a huge message */ }
  }
  return { tooLarge: true };
}

module.exports = { readMessages, TAIL_MAX };
