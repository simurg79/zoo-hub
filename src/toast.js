'use strict';
const { spawn } = require('child_process');

const POWERSHELL_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

function xmlEscape(s) {
  return String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
}

function toastScript(title, text) {
  const xml = `<toast><visual><binding template="ToastGeneric"><text>${xmlEscape(title)}</text><text>${xmlEscape(text)}</text></binding></visual></toast>`;
  // Pass only base64 data: typographic quotes also end PowerShell strings.
  const data = Buffer.from(xml, 'utf8').toString('base64');
  return [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
    '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
    `$doc.LoadXml([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')))`,
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${POWERSHELL_APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($doc))`,
  ].join('\n');
}

/** Spawn powershell.exe for one Windows toast. Log failures without retrying. */
function showToast(text, log, spawnFn = spawn) {
  if (process.platform !== 'win32' && spawnFn === spawn) return;
  const encoded = Buffer.from(toastScript('Zoo Hub', text), 'utf16le').toString('base64');
  let child;
  try {
    child = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, detached: true, stdio: 'ignore' });
  } catch (e) { log.warn(`toast: could not start powershell.exe (${e.message})`); return; }
  child.on('error', (e) => log.warn(`toast: could not start powershell.exe (${e.message})`));
  child.on('exit', (code) => { if (code) log.warn(`toast: powershell.exe exited with ${code}`); });
}

module.exports = { showToast, toastScript, xmlEscape };
