'use strict';

// Another account on the same computer can list the arguments of a process, so the names of the speakers reach the
// summary runner in a file that only this account can read.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./temp-dir');
const { confirmedOptions, createHarness } = require('./summary-service-harness');

const NAMES = { SPEAKER_00: 'Mina Example', SPEAKER_01: 'مینا‌جان' };

/** Runs one summary and notes what the runner got at its start. */
function harnessWithNames(t, options = {}) {
  const tempBaseDir = makeTempDir('avanevis-speaker-names-');
  const said = [];
  for (const method of ['log', 'info', 'warn', 'error']) {
    t.mock.method(console, method, (...parts) => { said.push(parts.map(String).join(' ')); });
  }
  const runs = [];
  const harness = createHarness({
    speakerNames: NAMES,
    ...options,
    tempBaseDir,
    onSpawn(args, spawnOptions) {
      if (!args.includes('summaries.summary_runner')) return;
      const file = args[args.indexOf('--speaker-names-file') + 1];
      runs.push({
        args,
        env: spawnOptions.env,
        file: args.includes('--speaker-names-file') ? file : null,
        text: args.includes('--speaker-names-file') ? fs.readFileSync(file, 'utf8') : null,
        mode: args.includes('--speaker-names-file') ? fs.statSync(file).mode & 0o777 : null,
        dirMode: args.includes('--speaker-names-file') ? fs.statSync(path.dirname(file)).mode & 0o777 : null,
      });
      options.onRunner?.(harness);
    },
  });
  const run = () => harness.handlers['generate-summary']({ sender: {} }, confirmedOptions);
  return { harness, run, runs, said, tempBaseDir };
}

function assertNoNames(value) {
  const text = JSON.stringify(value);
  for (const name of Object.values(NAMES)) assert.equal(text.includes(name), false, 'a name is where others can read it');
}

test('the runner gets the names in a private file, and no name is in its arguments, environment or the log', async (t) => {
  const { harness, run, runs, said, tempBaseDir } = harnessWithNames(t);
  await run();
  await run();

  assert.equal(runs.length, 2);
  for (const { args, env, file, text, mode, dirMode } of runs) {
    assertNoNames([args, env]);
    assert.deepEqual(JSON.parse(text), NAMES);
    assert.equal(path.dirname(path.dirname(file)), tempBaseDir);
    if (process.platform !== 'win32') assert.deepEqual([mode, dirMode], [0o600, 0o700]);
  }
  assert.notEqual(runs[0].file, runs[1].file);
  assertNoNames([said, harness.getSpawnedArgs()]);
  assert.deepEqual(fs.readdirSync(tempBaseDir), []);
});

test('the names are gone after a summary that failed and after one that was cancelled', async (t) => {
  const failed = harnessWithNames(t, { summaryExitCode: 1 });
  await assert.rejects(failed.run);
  assert.equal(failed.runs.length, 1);
  assert.notEqual(failed.runs[0].file, null);
  assert.deepEqual(fs.readdirSync(failed.tempBaseDir), []);

  const cancelled = harnessWithNames(t, {
    summaryExitCode: 1,
    onRunner: (harness) => { setImmediate(() => harness.handlers['cancel-summary-generation']({ sender: {} }, {})); },
  });
  await assert.rejects(cancelled.run, /cancell?ed/);
  assert.notEqual(cancelled.runs[0].file, null);
  assert.deepEqual(fs.readdirSync(cancelled.tempBaseDir), []);
});

test('a summary whose names cannot be handed over does not start, and leaves nothing behind', async (t) => {
  const promises = Object.assign(Object.create(fs.promises), {
    writeFile: async (file, ...rest) => {
      if (path.basename(String(file)) !== 'speaker-names.json') return fs.promises.writeFile(file, ...rest);
      fs.writeFileSync(file, '{"SPEAKER_00":"Mi');
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    },
  });
  const { run, runs, tempBaseDir } = harnessWithNames(t, { fsModule: Object.create(fs, { promises: { value: promises } }) });
  await assert.rejects(run, /speaker names/);
  assert.equal(runs.length, 0);
  assert.deepEqual(fs.readdirSync(tempBaseDir), []);
});

test('a recording without names starts the runner without a names file', async (t) => {
  const { run, runs } = harnessWithNames(t, { speakerNames: null });
  await run();
  assert.equal(runs[0].file, null);
});
