'use strict';
const Module = require('module');
const path = require('path');
const net = require('net');
const stub = path.join(__dirname, 'vscode-stub.js');
const orig = Module._resolveFilename;
Module._resolveFilename = function resolve(request, ...rest) { return request === 'vscode' ? stub : orig.call(this, request, ...rest); };

// Port collisions must not connect fixtures to the user's hub.
const fixtureServers = new Set();
const createServer = net.createServer;
const connect = net.connect;
net.createServer = (...args) => {
  const server = createServer(...args);
  server.on('listening', () => fixtureServers.add(server));
  server.on('close', () => fixtureServers.delete(server));
  return server;
};
net.connect = (target, ...args) => {
  const endpoint = typeof target === 'object' ? (target.path ?? target.port) : target;
  if ([...fixtureServers].some((server) => {
    const address = server.address();
    return address !== null && (typeof address === 'string' ? address : address.port) === endpoint;
  })) return connect(target, ...args);
  const socket = new net.Socket();
  setImmediate(() => socket.destroy(Object.assign(new Error('No fixture listener'), { code: 'ECONNREFUSED' })));
  return socket;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`); await sleep(50); } }
module.exports = { until, sleep, quiet: { info() {}, warn() {}, error(m) { console.error(m); } } };
