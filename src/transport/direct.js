'use strict';
const net = require('net');

function tryDirect(port, timeoutMs) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    const timer = setTimeout(() => { s.destroy(); resolve(null); }, timeoutMs);
    s.once('connect', () => { clearTimeout(timer); resolve(s); });
    s.once('error', () => { clearTimeout(timer); resolve(null); });
  });
}

/** Connects to the local hub listener; connect() resolves to a socket or null. */
function createDirectTransport({ port }) {
  return { id: 'direct', connect: () => tryDirect(port, 1500) };
}

module.exports = { tryDirect, createDirectTransport };
