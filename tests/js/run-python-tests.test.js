const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { buildPytestArgs, interpreters } = require('../../scripts/run-python-tests');

test('a named path stays as it is, and without one the whole suite runs', () => {
  for (const args of [
    ['tests/python/test_x.py'],
    ['tests/python/test_x.py::test_one', '-x'],
    ['-k', 'name', 'tests/python/test_x.py'],
    ['-x', '--', 'tests/python/test_x.py'],
  ]) {
    assert.deepEqual(buildPytestArgs(args), args);
  }
  for (const args of [[], ['-k', 'one thing'], ['-rs', '--junitxml', 'out.xml']]) {
    assert.deepEqual(buildPytestArgs(args), ['tests/python', ...args]);
  }
});

test('the interpreter of .venv comes first, where each system keeps it', () => {
  const names = (platform, exists) => interpreters(platform, () => exists).map(({ command, args }) => [command, ...args].join(' '));
  const root = path.resolve(__dirname, '../..');
  assert.deepEqual(names('win32', true), [path.join(root, '.venv', 'Scripts', 'python.exe'), 'py -3.14', 'python']);
  assert.deepEqual(names('linux', true), [path.join(root, '.venv', 'bin', 'python'), 'python3.14', 'python3', 'python']);
  assert.deepEqual(names('darwin', false), ['python3.14', 'python3', 'python']);
});
