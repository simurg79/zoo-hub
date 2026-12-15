'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const repositoryRoot = path.resolve(__dirname, '..');
const windowsOnly = { skip: process.platform !== 'win32' && 'Windows PowerShell 5.1 required' };
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function makeFixtureRoot(prefix) {
  const modulesDirectory = path.join(repositoryRoot, 'node_modules');
  if (!fs.existsSync(modulesDirectory)) throw new Error(`${modulesDirectory} is missing: run 'npm ci' first`);
  return fs.mkdtempSync(path.join(modulesDirectory, prefix));
}

// The drive-letter case of __dirname follows the caller's working directory; PowerShell's may differ.
function assertSamePath(actual, expected) {
  assert.equal(path.resolve(actual).toLowerCase(), path.resolve(expected).toLowerCase());
}

// Cleanup intermittently failed with EBUSY; cause unconfirmed (a file scanner is suspected).
function removeFixtureRoot(fixtureRoot) {
  fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function runFixture(configuration = {}, mode = 'supplied') {
  const fixtureRoot = makeFixtureRoot('.stage3-test-');
  try {
    const settings = {
      codeVersion: '1.100.0', versionExit: 0, listExit: 0, installExit: 0,
      azExit: 0, ciExit: 0, packageExit: 0, roo: true,
      engines: '^1.90.0', ...configuration,
    };
    fs.writeFileSync(path.join(fixtureRoot, 'configuration.json'), JSON.stringify(settings));
    const codeDirectory = path.join(fixtureRoot, 'local', 'Programs', 'Microsoft VS Code', 'bin');
    fs.mkdirSync(codeDirectory, { recursive: true });
    if (!settings.codeMissing) fs.writeFileSync(path.join(codeDirectory, 'code.cmd'), [
      '@echo off',
      'echo code %*>>"%STAGE3_CALLS%"',
      'if "%~1"=="--version" (echo %STAGE3_VERSION% & exit /b %STAGE3_VERSION_EXIT%)',
      'if "%~1"=="--list-extensions" goto extensions',
      'if "%~1"=="--install-extension" exit /b %STAGE3_INSTALL_EXIT%',
      'exit /b 99',
      ':extensions',
      'if "%STAGE3_ROO%"=="True" echo rooveterinaryinc.roo-cline',
      'if "%STAGE3_LEGACY%"=="True" echo example.roo-hub',
      'if not "%STAGE3_LIST_EXIT%"=="0" echo fixture extension-list diagnostic 1>&2',
      'exit /b %STAGE3_LIST_EXIT%',
    ].join('\r\n'));
    const result = spawnSync(powershell, [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(repositoryRoot, 'testlib', 'stage3-fixture.ps1'),
      '-FixtureRoot', fixtureRoot, '-RepositoryRoot', repositoryRoot, '-Mode', mode,
    ], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    assert.ifError(result.error);
    const read = filename => fs.existsSync(path.join(fixtureRoot, filename))
      ? fs.readFileSync(path.join(fixtureRoot, filename), 'utf8').trim() : '';
    return {
      status: result.status, output: result.stdout + result.stderr, calls: read('calls.txt'),
      flag: read('local/ZooHub/hub.enabled'), pipeline: read('pipeline.json'),
      location: read('location.txt'), fixtureRoot,
      stale: fs.existsSync(path.join(fixtureRoot, 'checkout', 'zoo-hub-old.vsix')),
      built: fs.existsSync(path.join(fixtureRoot, 'checkout', 'zoo-hub-0.1.0.vsix')),
    };
  } finally { removeFixtureRoot(fixtureRoot); }
}

function succeeded(result) {
  assert.equal(result.status, 0, result.output);
  assert.match(result.calls, /code --install-extension .*supplied package\.vsix.* --force/);
  assert.doesNotMatch(result.calls, /npm /);
  assert.match(result.output, /installed zoo-hub 9\.8\.7/);
}

for (const packageKind of ['missing', 'invalid', 'wrong-name', 'missing-manifest']) {
  test(`supplied package rejects ${packageKind} without build or install`, windowsOnly, () => {
    const result = runFixture({ packageKind });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /FAIL/);
    assert.equal(result.calls, '');
  });
}

// Desktop code.cmd is selected by path only. Its --list-extensions output was unchanged with
// VSCODE_IPC_HOOK_CLI set or cleared, so the variable stays.
test('supplied relative package needs no npm, picks desktop code.cmd by path, and leaves options off', windowsOnly, () => {
  const result = runFixture({ npmMissing: true, azMissing: true });
  succeeded(result);
  assert.equal(result.flag, '');
  assert.doesNotMatch(result.calls, /window |--remote|wsl|--uninstall-extension/);
  assert.match(result.output, /Azure CLI not found.*az login.*Microsoft account/);
  assert.match(result.output, /Existing windows load it on their next reload/);
});

test('omitted hub option preserves an existing enabled flag', windowsOnly, () => {
  const result = runFixture({ enabled: true });
  succeeded(result);
  assert.equal(result.flag, 'original enabled flag');
});

for (const [description, configuration, message] of [
  ['missing VS Code', { codeMissing: true }, /desktop VS Code not found/],
  ['old VS Code', { codeVersion: '1.89.9' }, /older than the required 1\.90\.0/],
  ['unreadable VS Code', { codeVersion: 'unreadable' }, /could not read the VS Code version/],
]) {
  test(`preflight stops ${description} before build and mutation`, windowsOnly, () => {
    const result = runFixture(configuration, 'source');
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, message);
    assert.doesNotMatch(result.calls, /npm |--install-extension|--uninstall-extension|window /);
  });
}

test('preflight rejects a valid VS Code version from a failed probe before build and mutation', windowsOnly, () => {
  const result = runFixture({ codeVersion: '1.100.0', versionExit: 7 }, 'source');
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /^FAIL  could not read the VS Code version from .+code\.cmd\r?$/m);
  assert.match(result.calls, /code --version/);
  assert.doesNotMatch(result.calls, /node |npm |--install-extension|--uninstall-extension|window /);
  assert.equal(result.built, false);
});

test('supplied package engine requirement overrides checkout requirement', windowsOnly, () => {
  const result = runFixture({ engines: '^1.110.0' });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /required 1\.110\.0/);
  assert.doesNotMatch(result.calls, /--install-extension/);
});

test('signed-out Azure stderr warns under Stop and does not prevent installation', windowsOnly, () => {
  const result = runFixture({ azExit: 1 });
  succeeded(result);
  assert.match(result.output, /warn.*not signed in.*az login.*Microsoft account/);
});

test('missing Roo warns with WSL detection limitation', windowsOnly, () => {
  const result = runFixture({ roo: false });
  succeeded(result);
  assert.match(result.output, /warn.*Roo inside WSL is not checked.*install Roo Code/);
});

test('failed extension listing warns that Roo Code was not checked', windowsOnly, () => {
  const result = runFixture({ listExit: 1 });
  succeeded(result);
  assert.match(result.output, /^warn  could not list VS Code extensions, so Roo Code was not checked\r?$/m);
});

test('listed Roo Hub is not uninstalled and requested hub and one window follow installation', windowsOnly, () => {
  const result = runFixture({ legacy: true, hub: true, newWindow: true });
  succeeded(result);
  assert.doesNotMatch(result.calls, /--uninstall-extension/);
  assert.match(result.calls, /--install-extension[\s\S]*window .* -n/);
  assert.equal((result.calls.match(/window /g) || []).length, 1);
  assert.match(result.flag, /^enabled /);
});

for (const [description, configuration] of [
  ['installation', { installExit: 7 }],
]) {
  test(`failed ${description} prevents success and optional actions`, windowsOnly, () => {
    const result = runFixture({ ...configuration, hub: true, newWindow: true });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /FAIL/);
    assert.doesNotMatch(result.output, /done  installed/);
    assert.equal(result.flag, '');
    assert.doesNotMatch(result.calls, /window /);
  });
}

test('build uses locked install then local packaging, removes stale output, and restores location', windowsOnly, () => {
  const result = runFixture({ stale: true }, 'build');
  assert.equal(result.status, 0, result.output);
  assert.match(result.calls, /node --version/);
  assert.match(result.calls, /npm ci --no-audit --no-fund --loglevel=error cwd=.*checkout/);
  assert.match(result.calls, /npm exec --no vsce package --out .*zoo-hub-0\.1\.0\.vsix/);
  const buildScript = fs.readFileSync(path.join(repositoryRoot, 'scripts/build.ps1'), 'utf8');
  assert.match(buildScript, /npm exec --no -- vsce package --out \$vsix/);
  assert.equal(result.stale, false);
  assert.equal(result.built, true);
  assertSamePath(JSON.parse(result.pipeline), path.join(result.fixtureRoot, 'checkout', 'zoo-hub-0.1.0.vsix'));
  assertSamePath(result.location, result.fixtureRoot);
  assert.doesNotMatch(result.calls, /code |az /);
});

test('source installation consumes the fresh successful build', windowsOnly, () => {
  const result = runFixture({ stale: true }, 'source');
  assert.equal(result.status, 0, result.output);
  assert.match(result.calls, /npm ci[\s\S]*npm exec[\s\S]*--install-extension .*checkout\\zoo-hub-0\.1\.0\.vsix --force/);
  assert.match(result.output, /installed zoo-hub 0\.1\.0/);
  assert.equal(result.stale, false);
});

for (const [description, configuration] of [
  ['missing npm', { npmMissing: true }],
  ['old Node', { nodeVersion: 'v20.11.0' }],
  ['dependency acquisition', { ciExit: 5 }],
  ['packaging', { packageExit: 6 }],
  ['missing packaging output', { omitOutput: true }],
]) {
  test(`failed ${description} never installs stale output`, windowsOnly, () => {
    const result = runFixture({ ...configuration, stale: true }, 'source');
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /FAIL.*build/);
    assert.doesNotMatch(result.calls, /--install-extension|--uninstall-extension|window /);
    assert.equal(result.stale, false);
  });
}

test('CI shares the local build and lockfile pins public-registry packaging inputs', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'package.json')));
  const lock = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'package-lock.json')));
  assert.equal(manifest.devDependencies['@vscode/vsce'], '4.1.1');
  assert.equal(lock.packages['node_modules/@vscode/vsce'].version, '4.1.1');
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  assert.deepEqual(lock.packages[''].devDependencies, manifest.devDependencies);
  for (const dependency of Object.values(lock.packages)) {
    if (dependency.resolved) assert.equal(new URL(dependency.resolved).hostname, 'registry.npmjs.org');
  }
  const workflow = fs.readFileSync(path.join(repositoryRoot, '.github/workflows/ci.yml'), 'utf8');
  const packageJob = workflow.slice(workflow.indexOf('\n  package:'));
  assert.match(packageJob, /runs-on: windows-latest/);
  assert.match(packageJob, /node-version: 22/);
  assert.match(packageJob, /shell: powershell\s+run: scripts\\build\.ps1/);
  assert.match(packageJob, /path: zoo-hub-\*\.vsix\s+if-no-files-found: error/);
  assert.doesNotMatch(packageJob, /npx|npm install/);
});

const nodeMajor = Number(process.versions.node.split('.')[0]);
const packagerSupported = {
  skip: windowsOnly.skip || (nodeMajor < 22 && 'the pinned vsce and its dependencies declare Node 22 or later'),
};
test('real pinned packager excludes synthetic private files from the archive', packagerSupported, () => {
  const fixtureRoot = makeFixtureRoot('.stage3-package-');
  try {
    for (const filename of ['package.json', 'README.md', 'LICENSE.txt', '.vscodeignore', 'package-lock.json']) {
      fs.copyFileSync(path.join(repositoryRoot, filename), path.join(fixtureRoot, filename));
    }
    for (const directory of ['src', 'media']) {
      fs.cpSync(path.join(repositoryRoot, directory), path.join(fixtureRoot, directory), { recursive: true });
    }
    for (const directory of ['.tmp', '.roo', 'myplans', 'myscripts', 'test', 'testlib']) {
      fs.mkdirSync(path.join(fixtureRoot, directory));
      fs.writeFileSync(path.join(fixtureRoot, directory, 'stage3-sentinel.txt'), 'synthetic private fixture');
    }
    for (const filename of ['.env', '.env.stage3', '.roomodes', '.clinerules', 'CODE_OF_CONDUCT.md']) {
      fs.writeFileSync(path.join(fixtureRoot, filename), 'STAGE3_SYNTHETIC=true');
    }
    const packagePath = path.join(fixtureRoot, 'result.vsix');
    const packaged = spawnSync(process.execPath, [
      path.join(repositoryRoot, 'node_modules/@vscode/vsce/vsce'),
      'package', '--no-dependencies', '--out', packagePath,
    ], { cwd: fixtureRoot, encoding: 'utf8', timeout: 20000, windowsHide: true });
    assert.ifError(packaged.error);
    assert.equal(packaged.status, 0, packaged.stdout + packaged.stderr);
    const escapedPath = packagePath.replace(/'/g, "''");
    const listing = spawnSync(powershell, ['-NoProfile', '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
      `$archive = [IO.Compression.ZipFile]::OpenRead('${escapedPath}'); ` +
      `try { $archive.Entries.FullName } finally { $archive.Dispose() }`,
    ], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    assert.ifError(listing.error);
    assert.equal(listing.status, 0, listing.stderr);
    const entries = listing.stdout.trim().split(/\r?\n/);
    assert.ok(entries.includes('extension/package.json'));
    assert.ok(entries.includes('extension/src/extension.js'));
    assert.ok(entries.includes('extension/media/hub.svg'));
    for (const entry of entries) {
      assert.match(entry, /^(extension\.vsixmanifest|\[Content_Types\]\.xml|extension\/(src\/|media\/|package\.json$|README\.md$|LICENSE\.txt$))/i);
      assert.doesNotMatch(entry, /stage3-sentinel|\.env|\.tmp|package-lock|CODE_OF_CONDUCT/);
    }
  } finally { removeFixtureRoot(fixtureRoot); }
});
