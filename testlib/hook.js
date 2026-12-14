'use strict';
const Module = require('module');
const path = require('path');
const stub = path.join(__dirname, 'vscode-stub.js');
const orig = Module._resolveFilename;
Module._resolveFilename = function resolve(request, ...rest) { return request === 'vscode' ? stub : orig.call(this, request, ...rest); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`); await sleep(50); } }
module.exports = { until, sleep, quiet: { info() {}, warn() {}, error(m) { console.error(m); } } };
