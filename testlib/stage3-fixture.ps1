param([string]$FixtureRoot, [string]$RepositoryRoot, [string]$Mode)
$ErrorActionPreference = 'Stop'
$configuration = Get-Content (Join-Path $FixtureRoot 'configuration.json') -Raw | ConvertFrom-Json
$env:TEMP = $FixtureRoot
$env:LOCALAPPDATA = Join-Path $FixtureRoot 'local'
$env:ProgramFiles = Join-Path $FixtureRoot 'programs'
$env:PATH = "$env:SystemRoot\System32"
$env:VSCODE_IPC_HOOK_CLI = 'test-remote-hook'
$env:VSCODE_CLI_AUTHORITY = 'wsl+test-distro'
$env:STAGE3_CALLS = Join-Path $FixtureRoot 'calls.txt'
$env:STAGE3_VERSION = $configuration.codeVersion
$env:STAGE3_LIST_EXIT = [string]$configuration.listExit
$env:STAGE3_INSTALL_EXIT = [string]$configuration.installExit
$env:STAGE3_LEGACY = [string]$configuration.legacy
$env:STAGE3_ROO = [string]$configuration.roo
$env:STAGE3_VERSION_EXIT = [string]$configuration.versionExit
$env:STAGE3_UNINSTALL_EXIT = [string]$configuration.uninstallExit
Add-Type -AssemblyName System.IO.Compression.FileSystem
function New-Package([string]$PackagePath, [string]$Name = 'zoo-hub', [string]$Version = '9.8.7') {
  $archive = [IO.Compression.ZipFile]::Open($PackagePath, 'Create')
  try {
    $entryName = 'extension/package.json'
    if ($configuration.packageKind -eq 'missing-manifest') { $entryName = 'other.json' }
    $entry = $archive.CreateEntry($entryName)
    $writer = New-Object IO.StreamWriter($entry.Open())
    try {
      $manifest = @{ name = $Name; version = $Version; engines = @{ vscode = $configuration.engines } }
      $writer.Write(($manifest | ConvertTo-Json -Compress))
    } finally { $writer.Dispose() }
  } finally { $archive.Dispose() }
}
function Get-Process { @() }
function Start-Process {
  param($FilePath, $ArgumentList, $WindowStyle)
  "window $FilePath $ArgumentList" | Add-Content $env:STAGE3_CALLS
}
function npm {
  $arguments = @($args)
  "npm $($arguments -join ' ') cwd=$((Get-Location).Path)" | Add-Content $env:STAGE3_CALLS
  if ($arguments[0] -eq 'ci') {
    $global:LASTEXITCODE = $configuration.ciExit
  } else {
    $global:LASTEXITCODE = $configuration.packageExit
    if ($global:LASTEXITCODE -eq 0 -and -not $configuration.omitOutput) {
      New-Package $arguments[-1] 'zoo-hub' '0.1.0'
    }
  }
  'fixture npm diagnostic'
}
function node {
  "node $($args -join ' ')" | Add-Content $env:STAGE3_CALLS
  if ($configuration.nodeVersion) { $configuration.nodeVersion } else { 'v22.0.0' }
}
if (-not $configuration.azMissing) {
  function az {
    'az account show' | Add-Content $env:STAGE3_CALLS
    if ($configuration.azExit -ne 0) {
      & "$env:SystemRoot\System32\cmd.exe" /d /c 'echo fixture signed-out diagnostic 1>&2 & exit /b 1'
    } else { $global:LASTEXITCODE = 0; '{}' }
  }
}
if ($configuration.npmMissing) { Remove-Item function:npm }
$scriptDirectory = Join-Path $FixtureRoot 'checkout\scripts'
New-Item $scriptDirectory -ItemType Directory -Force | Out-Null
Copy-Item (Join-Path $RepositoryRoot 'scripts\install.ps1') $scriptDirectory
Copy-Item (Join-Path $RepositoryRoot 'scripts\build.ps1') $scriptDirectory
Copy-Item (Join-Path $RepositoryRoot 'package.json') (Split-Path $scriptDirectory)
$packagePath = Join-Path $FixtureRoot 'supplied package.vsix'
# Only supplied mode reads it.
if ($Mode -eq 'supplied' -and $configuration.packageKind -eq 'invalid') { 'not a zip' | Set-Content $packagePath }
elseif ($Mode -eq 'supplied' -and $configuration.packageKind -ne 'missing') {
  $packageName = 'zoo-hub'
  if ($configuration.packageKind -eq 'wrong-name') { $packageName = 'another-extension' }
  New-Package $packagePath $packageName
}
if ($configuration.enabled) {
  New-Item (Join-Path $env:LOCALAPPDATA 'ZooHub') -ItemType Directory -Force | Out-Null
  'original enabled flag' | Set-Content (Join-Path $env:LOCALAPPDATA 'ZooHub\hub.enabled')
}
if ($configuration.stale) {
  'stale package' | Set-Content (Join-Path (Split-Path $scriptDirectory) 'zoo-hub-old.vsix')
}
Set-Location $FixtureRoot
if ($Mode -eq 'build') {
  $output = @(& (Join-Path $scriptDirectory 'build.ps1'))
  $output | ConvertTo-Json -Compress | Set-Content (Join-Path $FixtureRoot 'pipeline.json')
  (Get-Location).Path | Set-Content (Join-Path $FixtureRoot 'location.txt')
  exit $LASTEXITCODE
}
$parameters = @{}
if ($Mode -eq 'supplied') { $parameters.Vsix = '.\supplied package.vsix' }
if ($configuration.hub) { $parameters.Hub = $true }
if ($configuration.newWindow) { $parameters.NewWindow = $true }
& (Join-Path $scriptDirectory 'install.ps1') @parameters
exit $LASTEXITCODE
