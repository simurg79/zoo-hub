'use strict';

/** Dev Tunnels adapter for tunnel.js. Reads tokenSource on each call. */
function createDevTunnelsTransport(options) {
  const tunnel = () => require('../tunnel');
  const base = () => ({ tokenSource: options.tokenSource, label: options.label, port: options.port, version: options.version });
  return {
    id: 'tunnel',
    connect: () => tunnel().connectClient(base()),
    host: ({ onEnded }) => {
      const tunnelModule = tunnel();
      return tunnelModule.hostTunnel({
        ...base(), log: options.log,
        onStatus: (status, previous, reason) => {
          if (status === 'disconnected') onEnded({ displaced: reason === tunnelModule.TOO_MANY_CONNECTIONS, reason });
        },
      });
    },
    probe: (hello, { answerTimeoutMs, connectTimeoutMs }) => tunnel().askHub({ ...base(), hello, answerTimeoutMs, connectTimeoutMs }),
    clearStale: () => {
      const { tokenSource, label, version } = base();
      return tunnel().clearEndpoints({ tokenSource, label, version, log: options.log });
    },
  };
}

module.exports = { createDevTunnelsTransport };
