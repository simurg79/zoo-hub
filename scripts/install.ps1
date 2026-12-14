<#
  Zoo Hub: build the extension from this folder and install it into desktop VS Code on this machine.
    powershell -ExecutionPolicy Bypass -File scripts\install.ps1          # every machine
    powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Hub     # also show all machines on THIS computer
    add -NewWindow to start Zoo Hub right away in one new, empty VS Code window
  Running VS Code windows are not reloaded: they load Zoo Hub on their next reload. Until then, the Zoo Hub window
  reports their tasks from Roo's saved task files. Output: one line per step; details in %TEMP%\zoohub-install.log
#>
param([switch]$Hub, [switch]$NewWindow)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$log = Join-Path $env:TEMP 'zoohub-install.log'
"== $(Get-Date -Format o) on $env:COMPUTERNAME" | Out-File $log -Encoding utf8
function Run([string]$what, [scriptblock]$cmd) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'  # npm/vsce warnings on stderr are not failures
  $global:LASTEXITCODE = 0
  $out = & $cmd 2>&1 | Out-String
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  $out | Out-File $log -Append -Encoding utf8
  if ($code -ne 0) { Write-Host "FAIL  $what (exit $code) - see $log"; ($out -split "`r?`n" | Where-Object { $_ -match '\S' } | Select-Object -Last 6) | ForEach-Object { Write-Host "      $_" }; exit 1 }
  Write-Host ("ok    {0} ({1:n0} s)" -f $what, $sw.Elapsed.TotalSeconds)
}
$ver = (Get-Content package.json -Raw | ConvertFrom-Json).version
# All files must match MANIFEST.txt (SHA-256) when present: catches a partial or mixed copy or sync.
if (Test-Path MANIFEST.txt) {
  $bad = Get-Content MANIFEST.txt | Where-Object { $_ -match '\S' } | ForEach-Object { $h, $f = $_ -split '  ', 2; if (-not (Test-Path $f) -or (Get-FileHash $f -Algorithm SHA256).Hash -ne $h) { $f } }
  if ($bad) { Write-Host "FAIL  files differ from MANIFEST.txt: $($bad -join ', ') (copy or sync incomplete)"; exit 1 }
  Write-Host "ok    all files match MANIFEST.txt"
}
# Every local module that the sources require must exist (catches a partial copy or sync).
$missing = Select-String -Path src\*.js -Pattern "require\('\./([\w-]+)'\)" -AllMatches | ForEach-Object { $_.Matches } | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique | Where-Object { -not (Test-Path "src\$_.js") }
if ($missing) { Write-Host "FAIL  source files missing: $($missing -join ', ') (copy or sync incomplete)"; exit 1 }
Write-Host "ok    sources complete ($(@(Get-ChildItem src -Filter *.js).Count) files)"
$vsix = Join-Path $root "zoo-hub-$ver.vsix"
Run 'npm install' { npm install --omit=dev --no-audit --no-fund --loglevel=error }
Run 'package' { npx --yes @vscode/vsce@3 package --allow-missing-repository --out $vsix }
# Desktop VS Code's command line (not the remote CLI that a tunnel terminal puts on PATH).
$cands = @()
Get-Process Code -ErrorAction SilentlyContinue | Where-Object { $_.Path } | ForEach-Object { $cands += Join-Path (Split-Path $_.Path) 'bin\code.cmd' }
$cands += "$env:LOCALAPPDATA\Programs\Microsoft VS Code\bin\code.cmd", "$env:ProgramFiles\Microsoft VS Code\bin\code.cmd"
$code = $cands | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $code) { Write-Host "FAIL  desktop VS Code not found"; exit 1 }
Remove-Item Env:VSCODE_IPC_HOOK_CLI -ErrorAction SilentlyContinue
# This project was called Roo Hub before: remove that build so the two don't run side by side.
foreach ($old in @(& $code --list-extensions | Where-Object { $_ -like '*.roo-hub' })) {
  Run "remove the old Roo Hub build ($old)" { & $code --uninstall-extension $old }
}
Run "install into $code" { & $code --install-extension $vsix --force }
$data = Join-Path $env:LOCALAPPDATA 'ZooHub'
New-Item -ItemType Directory -Force $data | Out-Null
if ($Hub) { "enabled $(Get-Date -Format o) by install.ps1" | Set-Content (Join-Path $data 'hub.enabled'); Write-Host 'ok    hub enabled on this computer' }
if ($NewWindow) { Start-Process -FilePath $code -ArgumentList '-n' -WindowStyle Hidden; Write-Host 'ok    opened a new VS Code window running Zoo Hub' }
Write-Host "done  zoo-hub $ver. Existing windows load it on their next reload. Check: scripts\status.ps1"
