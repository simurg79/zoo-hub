<#
  Zoo Hub: install a package into desktop VS Code on this Windows computer.
    powershell -ExecutionPolicy Bypass -File scripts\install.ps1                        # build from this checkout, then install
    powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Vsix zoo-hub-0.1.0.vsix   # install a supplied package, no build
    add -Hub on the one computer that shows all machines; add -NewWindow to open one new, empty VS Code window
  For WSL use, run this on Windows. Running VS Code windows are not reloaded: they load Zoo Hub on their next reload.
  Output: ok/FAIL/warn lines; details in %TEMP%\zoohub-install.log
#>
param([string]$Vsix, [switch]$Hub, [switch]$NewWindow)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$log = Join-Path $env:TEMP 'zoohub-install.log'
"== $(Get-Date -Format o) on $env:COMPUTERNAME" | Out-File $log -Encoding utf8
function Run([string]$what, [scriptblock]$cmd) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $global:LASTEXITCODE = 0
  $out = & $cmd 2>&1 | Out-String
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  $out | Out-File $log -Append -Encoding utf8
  if ($code -ne 0) {
    Write-Host "FAIL  $what (exit $code) - see $log"
    $out -split "`r?`n" | Where-Object { $_ -match '\S' } | Select-Object -Last 6 | ForEach-Object { Write-Host "      $_" }
    exit 1
  }
  Write-Host ("ok    {0} ({1:n0} s)" -f $what, $sw.Elapsed.TotalSeconds)
}
# Under 'Stop', PowerShell 5.1 turns any native stderr line into a terminating error, even with 2>$null.
function Probe([scriptblock]$cmd) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $global:LASTEXITCODE = 0
  try { $out = @(& $cmd 2>$null); $exitCode = $LASTEXITCODE } catch { $out = @(); $exitCode = -1 }
  $ErrorActionPreference = $prev
  @{ Out = $out; Ok = ($exitCode -eq 0) }
}
function Read-Manifest([string]$path) {
  try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($path)
    try {
      $entry = $zip.GetEntry('extension/package.json')
      if (-not $entry) { throw 'no extension/package.json inside' }
      $reader = New-Object IO.StreamReader($entry.Open())
      try { $manifest = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    } finally { $zip.Dispose() }
  } catch { Write-Host "FAIL  $path is not a valid extension package: $($_.Exception.Message)"; exit 1 }
  if ($manifest.name -ne 'zoo-hub') { Write-Host "FAIL  $path is not a Zoo Hub package (name '$($manifest.name)')"; exit 1 }
  $manifest
}
function Min-Version([string]$engines) {
  if ($engines -notmatch '(\d+\.\d+\.\d+)') { Write-Host "FAIL  unreadable engines.vscode '$engines'"; exit 1 }
  [version]$Matches[1]
}

# Resolve against the caller's directory, not the script's.
if ($Vsix) {
  $Vsix = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Vsix)
  if (-not (Test-Path -LiteralPath $Vsix -PathType Leaf)) { Write-Host "FAIL  package not found: $Vsix"; exit 1 }
  $manifest = Read-Manifest $Vsix
  $engines = $manifest.engines.vscode
} else {
  # No package yet: the checkout's requirement gates the build; the built manifest is checked after.
  $engines = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).engines.vscode
}
$minCode = Min-Version $engines

# Desktop VS Code, not a remote or WSL server CLI.
$cands = @()
Get-Process Code -ErrorAction SilentlyContinue | Where-Object { $_.Path } | ForEach-Object { $cands += Join-Path (Split-Path $_.Path) 'bin\code.cmd' }
$cands += "$env:LOCALAPPDATA\Programs\Microsoft VS Code\bin\code.cmd", "$env:ProgramFiles\Microsoft VS Code\bin\code.cmd"
$code = $cands | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $code) { Write-Host 'FAIL  desktop VS Code not found: install VS Code for Windows, then run this again'; exit 1 }
$codeVer = $null
$versionProbe = Probe { & $code --version }
try { $codeVer = [version](($versionProbe.Out | Select-Object -First 1).Trim()) } catch { }
if (-not $codeVer) { Write-Host "FAIL  could not read the VS Code version from $code"; exit 1 }
if ($codeVer -lt $minCode) { Write-Host "FAIL  VS Code $codeVer is older than the required $minCode`: update VS Code, then run this again"; exit 1 }
Write-Host "ok    VS Code $codeVer ($code)"

# Readiness only: warnings never stop the install.
$extProbe = Probe { & $code --list-extensions }
$exts = $extProbe.Out
if (-not $extProbe.Ok) { Write-Host 'warn  could not list VS Code extensions, so Roo Code and an old Roo Hub build were not checked' }
elseif (-not ($exts | Where-Object { $_ -eq 'rooveterinaryinc.roo-cline' })) { Write-Host 'warn  Roo Code is not installed in desktop VS Code (Roo inside WSL is not checked): install Roo Code' }
else { Write-Host 'ok    Roo Code installed' }
if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  Write-Host "warn  Azure CLI not found: install it and run 'az login', or use 'Zoo Hub: Sign in with your Microsoft account'"
} else {
  if (-not (Probe { & az account show }).Ok) { Write-Host "warn  Azure CLI is not signed in: run 'az login', or use 'Zoo Hub: Sign in with your Microsoft account'" }
  else { Write-Host 'ok    Azure CLI signed in' }
}

if (-not $Vsix) {
  $global:LASTEXITCODE = 0
  $Vsix = & (Join-Path $PSScriptRoot 'build.ps1') | Select-Object -Last 1
  if ($LASTEXITCODE -ne 0 -or -not $Vsix) { Write-Host 'FAIL  build failed; nothing installed'; exit 1 }
  $manifest = Read-Manifest $Vsix
}
$ver = $manifest.version

# Remove the former Roo Hub build so both names don't run side by side.
foreach ($old in @($exts | Where-Object { $_ -like '*.roo-hub' })) {
  Run "remove the old Roo Hub build ($old)" { & $code --uninstall-extension $old }
}
Run "install zoo-hub $ver into $code" { & $code --install-extension $Vsix --force }
$data = Join-Path $env:LOCALAPPDATA 'ZooHub'
New-Item -ItemType Directory -Force $data | Out-Null
if ($Hub) { "enabled $(Get-Date -Format o) by install.ps1" | Set-Content (Join-Path $data 'hub.enabled'); Write-Host 'ok    hub enabled on this computer' }
if ($NewWindow) { Start-Process -FilePath $code -ArgumentList '-n' -WindowStyle Hidden; Write-Host 'ok    opened a new VS Code window running Zoo Hub' }
Write-Host "done  installed zoo-hub $ver. Existing windows load it on their next reload. Check: scripts\status.ps1"
