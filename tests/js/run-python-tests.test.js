const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { interpreters, runPythonScript } = require('../../scripts/lib/python-interpreter');
const { buildPytestArgs, main, pythonWorkerCount } = require('../../scripts/run-python-tests');

const GB = 1024 ** 3;
const PARALLEL = ['-n', '4', '--dist', 'worksteal', '--max-worker-restart=0'];

test('the number of test processes follows the processors and the memory', () => {
  const count = (processors, memoryGb, limitGb = 0) => pythonWorkerCount({
    processors, totalMemory: memoryGb * GB, memoryLimit: limitGb * GB,
  });
  assert.equal(count(2, 4), 2);
  assert.equal(count(2, 3.8), 2, 'a machine shows a little less than it has');
  assert.equal(count(4, 16), 4);
  assert.equal(count(16, 32), 8);
  assert.equal(count(64, 256), 8);
  assert.equal(count(8, 8), 5, 'memory for five');
  assert.equal(count(1, 64), 1);
  assert.equal(count(16, 1), 1);
  assert.equal(count(16, 64, 3), 2, 'a container with 3 GB on a large machine');
  assert.equal(count(16, 64, 2 ** 33), 8, 'a container without a limit gives a huge number');
  assert.equal(count(0, 64), 1);
  assert.equal(count(16, 0), 1);
  assert.equal(count(16, 0, 6), 4);
  assert.equal(pythonWorkerCount({ processors: 16, totalMemory: 64 * GB }), 8);
  assert.equal(pythonWorkerCount({}), 1);
  assert.equal(pythonWorkerCount({ processors: NaN, totalMemory: NaN, memoryLimit: NaN }), 1);
});

test('a full run uses several processes, also with a filter', () => {
  assert.deepEqual(buildPytestArgs([], 4), [...PARALLEL, 'tests/python']);
  assert.deepEqual(buildPytestArgs(['-k', 'one thing'], 4), [...PARALLEL, 'tests/python', '-k', 'one thing']);
  assert.deepEqual(buildPytestArgs(['-rs', '--junitxml', 'out.xml'], 4), [...PARALLEL, 'tests/python', '-rs', '--junitxml', 'out.xml']);
  assert.deepEqual(buildPytestArgs([], 1), ['tests/python']);
});

const SLOW = 'tests/python/test_recorder_process.py';
const QUICK = 'tests/python/test_text_language.py';
const onMac = (args, addopts = '') => buildPytestArgs(args, 4, { platform: 'darwin', addopts });

test('a named slow file, or a folder with one, uses several processes on macOS', () => {
  for (const args of [
    [SLOW],
    ['tests/python/test_saved_length.py'],
    [path.resolve(SLOW), '-x'],
    ['-k', 'name', SLOW],
    ['-x', '--', SLOW],
    [QUICK, SLOW],
    [`${QUICK}::test_one`, SLOW],
    ['tests/python'],
    ['./tests/python/'],
    ['tests'],
  ]) {
    assert.deepEqual(onMac(args), [...PARALLEL, ...args]);
    assert.deepEqual(buildPytestArgs(args, 1, { platform: 'darwin', addopts: '' }), args, 'a small computer');
    for (const platform of ['win32', 'linux']) {
      assert.deepEqual(buildPytestArgs(args, 4, { platform, addopts: '' }), args, platform);
    }
  }
});

test('another named path keeps one process', () => {
  for (const args of [[QUICK], [`${SLOW}::test_one`, '-x'], ['tests/python/test_missing.py'], ['tests/js'], ['tests/python/recorder_process.py']]) {
    assert.deepEqual(onMac(args), args);
  }
});

test('the caller chooses the processes, and what needs one process gets one', () => {
  for (const args of [['-n', '0'], ['-n', '3'], ['-n0'], ['-nauto'], ['-n=2'], ['-xn4'], ['--numprocesses=2'], ['--numprocesses', '2'],
    ['--dist=load'], ['--dist', 'no'], ['-d'], ['--tx', '2*popen'], ['-p', 'no:xdist'], ['-pno:xdist'], ['--disable-plugin-autoload'],
    ['--pdb'], ['--trace'], ['-s'], ['-vs'], ['-sv'], ['--capture=no'], ['--capture', 'no'], ['--capture=tee-sys'],
    ['--sw'], ['--stepwise'], ['--stepwise-skip'], ['-f'], ['--looponfail']]) {
    assert.deepEqual(onMac(args), ['tests/python', ...args]);
    assert.deepEqual(onMac([SLOW, ...args]), [SLOW, ...args]);
    assert.deepEqual(onMac([...args, SLOW]), [...args, SLOW]);
    assert.deepEqual(onMac([SLOW], `-q ${args.join(' ')}`), [SLOW], 'in PYTEST_ADDOPTS');
  }
  for (const args of [['-k', '-s'], ['-rs'], ['-rfEs'], ['-ksome'], ['--capture=sys'], ['--capture', 'fd'], ['-p', 'no:randomly'], ['-vv'], ['-x']]) {
    assert.deepEqual(onMac([SLOW, ...args]), [...PARALLEL, SLOW, ...args]);
  }
  assert.deepEqual(onMac([SLOW], '-q -rs'), [...PARALLEL, SLOW]);
});

test('the interpreter of .venv comes first, where each system keeps it', () => {
  const names = (platform, exists) => interpreters(platform, () => exists).map(({ command, args }) => [command, ...args].join(' '));
  const root = path.resolve(__dirname, '../..');
  assert.deepEqual(names('win32', true), [path.join(root, '.venv', 'Scripts', 'python.exe'), 'py -3.14', 'python']);
  assert.deepEqual(names('linux', true), [path.join(root, '.venv', 'bin', 'python'), 'python3.14', 'python3', 'python']);
  assert.deepEqual(names('darwin', false), ['python3.14', 'python3', 'python']);
});

test('the arguments of the caller reach pytest, and its exit code comes back', () => {
  const runs = [];
  const spawn = (command, args) => {
    if (args.includes('-c')) return { status: 0 }; // The interpreter starts.
    runs.push(args.slice(args.indexOf('pytest') + 1));
    return { status: 5 };
  };
  assert.equal(main(['tests/python/test_x.py', '-k', 'one thing'], spawn), 5);
  assert.deepEqual(runs, [['tests/python/test_x.py', '-k', 'one thing']]);
  const killed = (_command, args) => ({ status: args.includes('-c') ? 0 : null });
  assert.equal(main(['tests/python'], killed), 1, 'a run that a signal ended');
});

test('a script runs with the first interpreter that starts, and its exit code comes back', () => {
  const runs = [];
  const spawn = (command, args) => {
    if (args.includes('-c')) return command === 'python' ? { status: 0 } : { error: new Error('not found') };
    runs.push([command, ...args]);
    return { status: 3 };
  };
  assert.equal(runPythonScript('benchmark.py', ['--help'], spawn), 3);
  assert.deepEqual(runs, [['python', 'benchmark.py', '--help']]);
  assert.equal(runPythonScript('benchmark.py', [], () => ({ status: 9 })), 1, 'none starts');
});
