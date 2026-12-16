'use strict';

const EXTENSION_KIND_UI = 1; // vscode.ExtensionKind.UI

/** Remote UI hosts (SSH, container, tunnel, WSL without Zoo Hub) and hand-installed non-WSL workspace hosts are unsupported.
 * WSL workspace hosts report as their distribution. Local windows also report; only local Windows windows host or view the hub. */
function windowRole({ platform, remoteName, extensionKind }) {
  if (remoteName) {
    if (extensionKind === EXTENSION_KIND_UI) {
      const text = remoteName === 'wsl'
        ? 'Zoo Hub is not supported in this WSL window: install Zoo Hub inside this WSL distribution'
        : `Zoo Hub is not supported in "${remoteName}" remote windows`;
      return { participate: false, hub: false, wsl: false, unsupported: text };
    }
    if (remoteName === 'wsl') return { participate: true, hub: false, wsl: true, unsupported: null };
    return { participate: false, hub: false, wsl: false, unsupported: `Zoo Hub is not supported on a "${remoteName}" server` };
  }
  return { participate: true, hub: platform === 'win32', wsl: false, unsupported: null };
}

module.exports = { windowRole, EXTENSION_KIND_UI };
