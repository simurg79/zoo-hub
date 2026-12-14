<# Zoo Hub: what each VS Code window on this machine reports (from %LOCALAPPDATA%\ZooHub\status). #>
$data = Join-Path $env:LOCALAPPDATA 'ZooHub'
$files = Get-ChildItem (Join-Path $data 'status') -Filter 'window-*.json' -ErrorAction SilentlyContinue
"{0}  hub enabled here: {1}  windows running Zoo Hub: {2}" -f $env:COMPUTERNAME, (Test-Path (Join-Path $data 'hub.enabled')), @($files).Count
foreach ($f in $files) {
  try { $s = Get-Content $f.FullName -Raw | ConvertFrom-Json } catch { continue }
  $age = [int]((Get-Date) - $f.LastWriteTime).TotalSeconds
  $ws = if ($s.workspace) { Split-Path -Leaf "$($s.workspace)" } else { '(no folder)' }
  $roo = if ($s.roo) { $st = @($s.roo.tasks | ForEach-Object { $_.state }) -join ','; "roo $($s.roo.version): $(@($s.roo.tasks).Count) live [$st]" } else { 'no Roo' }
  $link = if ($s.link) { $h = $s.link.hub; "machine link: $($s.link.role)" + $(if ($h) { " -> hub $($h.state) via $($h.via) rtt $($h.rttMs)ms $(if ($h.lastError) { '(' + $h.lastError + ')' })" } else { '' }) } else { '' }
  "  pid {0,-6} {1,3}s ago  {2,-18} {3}  {4}" -f $s.pid, $age, $ws, $roo, $link
  if ($s.hub) {
    "    HUB: $($s.hub.role), tunnel $($s.hub.tunnel.state) $($s.hub.tunnel.error)"
    foreach ($m in @($s.hub.machines)) { "      {0,-16} {1,-8} windows {2,-3} tasks {3}" -f $m.label, $(if ($m.online) { 'online' } else { 'OFFLINE' }), $m.windows, $m.tasks }
  }
}
