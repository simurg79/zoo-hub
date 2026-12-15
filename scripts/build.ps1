<#
  Zoo Hub: build zoo-hub-<version>.vsix in the repo root from the recorded lockfile and the pinned vsce.
    powershell -ExecutionPolicy Bypass -File scripts\build.ps1
  Needs Node 22+ and npm. Deletes any zoo-hub-*.vsix in the repo root first. Writes only the package path to the
  pipeline; status lines go to the host; details in %TEMP%\zoohub-build.log. Exit code 0 only on success.
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$log = Join-Path $env:TEMP 'zoohub-build.log'
"== $(Get-Date -Format o) on $env:COMPUTERNAME" | Out-File $log -Encoding utf8
function Run([string]$what, [scriptblock]$cmd) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'  # npm/vsce warnings on stderr are not failures
  $global:LASTEXITCODE = 0
  $out = & $cmd 2>&1 | Out-String
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  $out | Out-File $log -Append -Encoding utf8
  if ($code -ne 0) {
    Write-Host "FAIL  build: $what (exit $code) - see $log"
    $out -split "`r?`n" | Where-Object { $_ -match '\S' } | Select-Object -Last 6 | ForEach-Object { Write-Host "      $_" }
    exit 1
  }
  Write-Host ("ok    build: {0} ({1:n0} s)" -f $what, $sw.Elapsed.TotalSeconds)
}
Push-Location $root
try {
  # Prevent install.ps1 or CI from picking up an older package after build failure.
  Get-ChildItem $root -Filter 'zoo-hub-*.vsix' | Remove-Item -Force
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Write-Host 'FAIL  build: npm not found (install Node.js 22 or later)'; exit 1 }
  $nodeVersion = "$(node --version 2>$null)"
  if ($nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 22) { Write-Host "FAIL  build: Node.js 22 or later required (found '$nodeVersion')"; exit 1 }
  $ver = (Get-Content package.json -Raw | ConvertFrom-Json).version
  $vsix = Join-Path $root "zoo-hub-$ver.vsix"
  Run 'npm ci' { npm ci --no-audit --no-fund --loglevel=error }
  Run 'package' { npm exec --no -- vsce package --out $vsix }
  if (-not (Test-Path $vsix)) { Write-Host "FAIL  build: package step did not write $vsix"; exit 1 }
  Write-Host "ok    built zoo-hub $ver"
  $vsix
} finally { Pop-Location }
