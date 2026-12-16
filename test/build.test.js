'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const repositoryRoot = path.resolve(__dirname, '..');
const isWindows = process.platform === 'win32';

function findPython() {
  for (const candidate of ['python', 'python3']) {
    const probe = spawnSync(candidate, ['-c', 'import sys; assert sys.version_info >= (3, 10); print(sys.executable)'],
      { encoding: 'utf8', windowsHide: true });
    if (probe.status === 0) return probe.stdout.trim();
  }
  throw new Error('Python 3.10 or later is required to run the build tests');
}
const python = findPython();

function makeFixtureRoot(prefix) {
  const modulesDirectory = path.join(repositoryRoot, 'node_modules');
  if (!fs.existsSync(modulesDirectory)) throw new Error(`${modulesDirectory} is missing: run 'npm ci' first`);
  return fs.mkdtempSync(path.join(modulesDirectory, prefix));
}

// Cleanup intermittently hit EBUSY; cause unconfirmed (file scanner suspected).
function removeFixtureRoot(fixtureRoot) {
  fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const fakeTool = `'use strict';
const fs = require('node:fs');
const [name, ...args] = process.argv.slice(2);
const settings = JSON.parse(fs.readFileSync(process.env.BUILD_TEST_SETTINGS, 'utf8'));
fs.appendFileSync(process.env.BUILD_TEST_CALLS, name + ' ' + args.join(' ') + ' cwd=' + process.cwd() + '\\n');
if (name === 'node') { console.log(settings.nodeVersion); process.exit(0); }
console.log('fixture npm diagnostic');
if (args[0] === 'ci') process.exit(settings.ciExit);
if (settings.packageExit === 0 && !settings.omitOutput) fs.writeFileSync(args[args.length - 1], 'package');
process.exit(settings.packageExit);
`;

function writeTool(binDirectory, name, toolScript) {
  if (isWindows) {
    fs.writeFileSync(path.join(binDirectory, `${name}.cmd`),
      `@echo off\r\n"${process.execPath}" "${toolScript}" ${name} %*\r\nexit /b %ERRORLEVEL%\r\n`);
  } else {
    const file = path.join(binDirectory, name);
    fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${toolScript}" ${name} "$@"\n`);
    fs.chmodSync(file, 0o755);
  }
}

function runBuild(configuration = {}) {
  // realpath expands Windows 8.3 short names so cwd comparisons match.
  const fixtureRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'zoohub-build-test-')));
  try {
    const settings = { nodeVersion: 'v22.0.0', ciExit: 0, packageExit: 0, ...configuration };
    const checkout = path.join(fixtureRoot, settings.unicodeCheckout ? 'checkout-\u6d4b\u8bd5-\u03a9' : 'checkout');
    fs.mkdirSync(path.join(checkout, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(repositoryRoot, 'scripts', 'build.py'), path.join(checkout, 'scripts', 'build.py'));
    fs.copyFileSync(path.join(repositoryRoot, 'package.json'), path.join(checkout, 'package.json'));
    fs.writeFileSync(path.join(checkout, 'zoo-hub-old.vsix'), 'stale package');
    const binDirectory = path.join(fixtureRoot, 'bin');
    fs.mkdirSync(binDirectory);
    const toolScript = path.join(fixtureRoot, 'fake-tool.js');
    fs.writeFileSync(toolScript, fakeTool);
    if (!settings.nodeMissing) writeTool(binDirectory, 'node', toolScript);
    if (!settings.npmMissing) writeTool(binDirectory, 'npm', toolScript);
    const settingsFile = path.join(fixtureRoot, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    const calls = path.join(fixtureRoot, 'calls.txt');
    const temp = path.join(fixtureRoot, 'temp');
    fs.mkdirSync(temp);
    const systemPath = isWindows ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')] : [];
    const environment = {
      ...process.env, PATH: [binDirectory, ...systemPath].join(path.delimiter),
      TEMP: temp, TMP: temp, TMPDIR: temp, BUILD_TEST_SETTINGS: settingsFile, BUILD_TEST_CALLS: calls,
      PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'ascii', PYTHONUTF8: '0',
    };
    delete environment.Path;
    const result = spawnSync(python, [path.join(checkout, 'scripts', 'build.py')], {
      cwd: fixtureRoot, env: environment, encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    assert.ifError(result.error);
    return {
      status: result.status, stdout: result.stdout, stderr: result.stderr, checkout,
      calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '',
      log: fs.existsSync(path.join(temp, 'zoohub-build.log')),
      stale: fs.existsSync(path.join(checkout, 'zoo-hub-old.vsix')),
      built: fs.existsSync(path.join(checkout, 'zoo-hub-0.1.0.vsix')),
    };
  } finally { removeFixtureRoot(fixtureRoot); }
}

test('build uses locked install then local packaging, removes stale output and prints only the package path', () => {
  const result = runBuild();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, /node --version/);
  const checkoutPattern = result.checkout.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(result.calls, new RegExp(`npm ci --no-audit --no-fund --loglevel=error cwd=${checkoutPattern}`, 'i'));
  assert.match(result.calls, /npm exec --no -- vsce package --out .*zoo-hub-0\.1\.0\.vsix/);
  assert.equal(result.stale, false);
  assert.equal(result.built, true);
  assert.equal(path.resolve(result.stdout.trim()).toLowerCase(),
    path.join(result.checkout, 'zoo-hub-0.1.0.vsix').toLowerCase());
  assert.match(result.stderr, /ok    built zoo-hub 0\.1\.0/);
  assert.equal(result.log, true);
});

test('build prints a non-ANSI checkout path as UTF-8 even with ASCII redirected stdout', () => {
  const result = runBuild({ unicodeCheckout: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), path.join(result.checkout, 'zoo-hub-0.1.0.vsix'));
  assert.equal(result.built, true);
  assert.equal(result.stale, false);
});

for (const [description, configuration, message] of [
  ['missing npm', { npmMissing: true }, /npm not found/],
  ['missing Node', { nodeMissing: true }, /Node\.js 22 or later required \(found ''\)/],
  ['old Node', { nodeVersion: 'v20.11.0' }, /Node\.js 22 or later required \(found 'v20\.11\.0'\)/],
  ['dependency acquisition', { ciExit: 5 }, /npm ci \(exit 5\) - see .*zoohub-build\.log/],
  ['packaging', { packageExit: 6 }, /package \(exit 6\)/],
  ['missing packaging output', { omitOutput: true }, /package step did not write/],
]) {
  test(`failed ${description} exits 1, names the step and leaves no package`, () => {
    const result = runBuild(configuration);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /FAIL  build: /);
    assert.match(result.stderr, message);
    assert.equal(result.stdout, '');
    assert.equal(result.stale, false);
    assert.equal(result.built, false);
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
  assert.match(packageJob, /actions\/setup-python/);
  assert.match(packageJob, /run: python scripts\/build\.py/);
  assert.match(packageJob, /path: zoo-hub-\*\.vsix\s+if-no-files-found: error/);
  assert.doesNotMatch(packageJob, /npx|npm install/);
  assert.doesNotMatch(workflow, /\.ps1|shell: powershell/);
});

const nodeMajor = Number(process.versions.node.split('.')[0]);
const packagerSupported = {
  skip: nodeMajor < 22 && 'the pinned vsce and its dependencies declare Node 22 or later',
};
test('real pinned packager excludes synthetic private files from the archive', packagerSupported, () => {
  const fixtureRoot = makeFixtureRoot('.build-package-');
  try {
    for (const filename of ['package.json', 'README.md', 'LICENSE.txt', '.vscodeignore', 'package-lock.json']) {
      fs.copyFileSync(path.join(repositoryRoot, filename), path.join(fixtureRoot, filename));
    }
    for (const directory of ['src', 'media']) {
      fs.cpSync(path.join(repositoryRoot, directory), path.join(fixtureRoot, directory), { recursive: true });
    }
    for (const directory of ['.tmp', '.roo', 'myplans', 'myscripts', 'scripts', 'test', 'testlib']) {
      fs.mkdirSync(path.join(fixtureRoot, directory));
      fs.writeFileSync(path.join(fixtureRoot, directory, 'build-sentinel.txt'), 'synthetic private fixture');
    }
    for (const filename of ['.env', '.env.build', '.roomodes', '.clinerules', 'CODE_OF_CONDUCT.md']) {
      fs.writeFileSync(path.join(fixtureRoot, filename), 'BUILD_SYNTHETIC=true');
    }
    const packagePath = path.join(fixtureRoot, 'result.vsix');
    const packaged = spawnSync(process.execPath, [
      path.join(repositoryRoot, 'node_modules/@vscode/vsce/vsce'),
      'package', '--no-dependencies', '--out', packagePath,
    ], { cwd: fixtureRoot, encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.ifError(packaged.error);
    assert.equal(packaged.status, 0, packaged.stdout + packaged.stderr);
    const listing = spawnSync(python, ['-c',
      'import sys, zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', packagePath,
    ], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    assert.ifError(listing.error);
    assert.equal(listing.status, 0, listing.stderr);
    const entries = listing.stdout.trim().split(/\r?\n/);
    assert.ok(entries.includes('extension/package.json'));
    assert.ok(entries.includes('extension/src/extension.js'));
    assert.ok(entries.includes('extension/media/hub.svg'));
    for (const entry of entries) {
      assert.match(entry, /^(extension\.vsixmanifest|\[Content_Types\]\.xml|extension\/(src\/|media\/|package\.json$|README\.md$|LICENSE\.txt$))/i);
      assert.doesNotMatch(entry, /build-sentinel|\.env|\.tmp|package-lock|CODE_OF_CONDUCT/);
    }
  } finally { removeFixtureRoot(fixtureRoot); }
});
