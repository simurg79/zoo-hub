'use strict';
// Minimal stand-in for the VS Code API, enough to load and exercise Zoo Hub outside VS Code.
class EventEmitter { constructor() { this.l = []; this.event = (f) => { this.l.push(f); return { dispose() {} }; }; } fire(v) { for (const f of this.l) f(v); } dispose() { this.l = []; } }
class TreeItem { constructor(label, state) { this.label = label; this.collapsibleState = state; } }
class ThemeIcon { constructor(id, color) { this.id = id; this.color = color; } }
class ThemeColor { constructor(id) { this.id = id; } }
class MarkdownString { constructor() { this.value = ''; } appendMarkdown(s) { this.value += s; return this; } appendText(s) { this.value += s.replace(/[\\`*_{}[\]()#+\-.!<>|]/g, '\\$&').replace(/\n/g, '\n\n'); return this; } appendCodeblock(s) { this.value += `\n\`\`\`\n${s}\n\`\`\`\n`; return this; } }
const state = { commands: new Map(), contexts: {}, messages: [], config: {}, extensions: {}, treeProviders: {}, statusItems: [], views: {}, contentProviders: {}, shownDocuments: [], webviewPanels: [] };
/** Records html and posted messages; deliver(message) plays a message from the webview. */
function createWebviewPanel(viewType, title) {
  const received = new EventEmitter(); const disposed = new EventEmitter(); const viewState = new EventEmitter();
  const panel = {
    viewType, title, posted: [], revealed: 0, disposed: false, visible: true,
    webview: { html: '', cspSource: 'stub-csp', postMessage(m) { panel.posted.push(m); return Promise.resolve(true); }, onDidReceiveMessage: received.event },
    onDidDispose: disposed.event, onDidChangeViewState: viewState.event,
    setVisible(visible) { panel.visible = visible; viewState.fire({ webviewPanel: panel }); },
    reveal() { panel.revealed++; },
    dispose() { if (!panel.disposed) { panel.disposed = true; disposed.fire(); } },
    deliver(m) { return received.l.map((f) => f(m)); },
    lastView() { const views = panel.posted.filter((p) => p.type === 'view'); return views.length ? views[views.length - 1].view : null; },
  };
  state.webviewPanels.push(panel);
  return panel;
}
module.exports = {
  __state: state, EventEmitter, TreeItem, ThemeIcon, ThemeColor, MarkdownString,
  ExtensionKind: { UI: 1, Workspace: 2 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { Active: -1, One: 1 },
  env: { machineId: 'stub-machine', remoteName: undefined },
  window: {
    createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, dispose() {} }),
    createTreeView: (id, o) => { state.treeProviders[id] = o.treeDataProvider; const v = { badge: undefined, dispose() {} }; state.views[id] = v; return v; },
    createStatusBarItem: () => { const it = { text: '', tooltip: '', visible: false, show() { it.visible = true; }, hide() { it.visible = false; }, dispose() {} }; state.statusItems.push(it); return it; },
    showInformationMessage: (t) => { state.messages.push(['info', t]); return Promise.resolve(undefined); },
    showWarningMessage: (t) => { state.messages.push(['warn', t]); return Promise.resolve(undefined); },
    showErrorMessage: (t) => { state.messages.push(['error', t]); return Promise.resolve(undefined); },
    showInputBox: () => Promise.resolve(undefined),
    showTextDocument: (doc) => { state.shownDocuments.push(doc); return Promise.resolve(); },
    createWebviewPanel,
  },
  Uri: { parse: (s) => { const i = s.indexOf(':'); return { scheme: s.slice(0, i), path: s.slice(i + 1), toString: () => s }; } },
  commands: {
    registerCommand: (id, fn) => { state.commands.set(id, fn); return { dispose() { state.commands.delete(id); } }; },
    executeCommand: (id, ...a) => { if (id === 'setContext') { state.contexts[a[0]] = a[1]; return Promise.resolve(); } const f = state.commands.get(id); return Promise.resolve(f ? f(...a) : undefined); },
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/work/proj-a' } }], name: 'proj-a',
    getConfiguration: (section) => ({ get: (k, d) => { const v = state.config[`${section}.${k}`]; return v === undefined ? d : v; } }),
    registerTextDocumentContentProvider: (scheme, p) => { state.contentProviders[scheme] = p; return { dispose() { delete state.contentProviders[scheme]; } }; },
    openTextDocument: (uri) => Promise.resolve({ uri, getText: () => state.contentProviders[uri.scheme].provideTextDocumentContent(uri) }),
  },
  extensions: { getExtension: (id) => state.extensions[id] },
  authentication: { getSession: () => Promise.resolve(undefined) },
};
