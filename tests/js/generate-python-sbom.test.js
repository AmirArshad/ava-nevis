const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { mergePackages, parsePinnedRequirements, pipLicenseTable } = require('../../scripts/generate-python-sbom');

const VENV_PYTHON = { win32: ['.venv', 'Scripts', 'python.exe'], darwin: ['.venv', 'bin', 'python'], linux: ['.venv', 'bin', 'python'] };

/** A checkout in a folder whose name a shell would change, with the .venv layout of a platform. */
function oddCheckout(t, platform, { name = "a $HOME & 'b' $(c)", python = '' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-sbom-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, name);
  const pythonPath = path.join(repoRoot, ...VENV_PYTHON[platform]);
  fs.mkdirSync(path.dirname(pythonPath), { recursive: true });
  fs.writeFileSync(pythonPath, python, { mode: 0o755 });
  return { repoRoot, pythonPath };
}

const exited = (status) => Object.assign(new Error(`Command failed with ${status}`), { status });

test('parsePinnedRequirements extracts name==version pins', () => {
  const packages = parsePinnedRequirements(__filename.replace('generate-python-sbom.test.js', '../../requirements-windows-build.txt'));
  const numpy = packages.find((pkg) => pkg.name === 'numpy');
  assert.ok(numpy);
  assert.equal(numpy.version, '2.5.5');
});

test('mergePackages deduplicates requirements across platform build files', () => {
  const merged = mergePackages([
    { name: 'numpy', version: '1.26.4', source: 'requirements-windows-build.txt' },
    { name: 'numpy', version: '1.26.4', source: 'requirements-macos-build.txt' },
    { name: 'torch', version: '2.8.0', source: 'requirements-windows-build.txt' },
    { name: 'torch', version: '2.12.0', source: 'requirements-macos-build.txt' },
  ]);

  assert.equal(merged.length, 2);
  const torch = merged.find((pkg) => pkg.name === 'torch');
  assert.match(torch.versionNote, /platform-specific/);
});

test('mergePackages normalizes PEP 503 underscores and hyphens into one entry', () => {
  const merged = mergePackages([
    { name: 'huggingface-hub', version: '1.33.0', source: 'requirements-macos-build.txt' },
    { name: 'huggingface_hub', version: '1.33.0', source: 'macos-metal.lock.json' },
    { name: 'typing_extensions', version: '4.15.0', source: 'macos-metal.lock.json' },
    { name: 'typing-extensions', version: '4.15.0', source: 'requirements-windows-build.txt' },
  ]);

  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map((pkg) => pkg.name), ['huggingface-hub', 'typing-extensions']);
  assert.deepEqual(merged[0].sources, ['requirements-macos-build.txt', 'macos-metal.lock.json']);
});

for (const platform of Object.keys(VENV_PYTHON)) {
  test(`the license scan on ${platform} starts the Python of the checkout by its exact path`, (t) => {
    const { repoRoot, pythonPath } = oddCheckout(t, platform);
    const calls = [];
    const table = pipLicenseTable(repoRoot, (file, args, options) => {
      assert.ok(Array.isArray(args) && !options.shell);
      calls.push([file, ...args]);
      return '| licenses |\n';
    });
    assert.equal(table, '| licenses |');
    assert.deepEqual(calls, [
      [pythonPath, '-m', 'pip', 'show', 'pip-licenses'],
      [pythonPath, '-m', 'piplicenses', '--from=mixed', '--format=markdown', '--with-urls'],
    ]);
  });
}

test('the license scan is left out only when pip-licenses is not installed', (t) => {
  const { repoRoot } = oddCheckout(t, 'linux');
  const run = (pipShow, scan) => (_file, args) => {
    const error = args[1] === 'pip' ? pipShow : scan;
    if (error) throw error;
    return '';
  };
  assert.equal(pipLicenseTable(path.join(repoRoot, 'no-venv'), run()), null);
  assert.equal(pipLicenseTable(repoRoot, run(exited(1))), null);
  for (const failure of [run(exited(103)), run(Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })), run(null, exited(1))]) {
    assert.throws(() => pipLicenseTable(repoRoot, failure), /^Error: Could not list the licenses of the Python packages: /);
  }
});

test('the script writes the license section from a path with a double quote and a dollar sign, and stops when the scan fails', {
  skip: process.platform === 'win32' && 'a shell script stands in for Python, and Windows allows no double quote in a path',
}, (t) => {
  const name = 'a "quoted" $HOME & `b` $(c)';
  for (const [scan, status, section] of [['echo "| licenses |"', 0, true], ['exit 3', 1, false]]) {
    const { repoRoot } = oddCheckout(t, process.platform, {
      name, python: `#!/bin/sh\nif [ "$2" = piplicenses ]; then ${scan}; fi\n`,
    });
    fs.mkdirSync(path.join(repoRoot, 'scripts'));
    const script = path.join(repoRoot, 'scripts', 'generate-python-sbom.js');
    fs.copyFileSync(require.resolve('../../scripts/generate-python-sbom'), script);
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
    const output = path.join(repoRoot, 'legal', 'PYTHON-BUNDLED-PACKAGES.md');
    assert.equal(fs.existsSync(output) && fs.readFileSync(output, 'utf8').includes('| licenses |'), section);
  }
});
