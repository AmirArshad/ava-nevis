'use strict';

/** Quitting while an audio import runs that does not end, as one from a disk that no longer answers. Time is fake. */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createQuitDrain } = require('../../src/main/quit-drain');

function startQuit(t, { saving }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const queue = { hasPendingWork: () => false, drain: async () => {} };
  const run = { ended: false, importEnds: null, aborted: 0 };
  const drain = createQuitDrain({
    appState: { aiAddonIpc: { abortInFlightAiSetup: () => { run.aborted += 1; }, aiAddonActionQueue: queue } },
    summaryProcessSlot: { hasOutstandingProcess: () => false, ensureExited: async () => {} },
    aiComputeActionQueue: queue, gpuResourceActionQueue: queue, sendToRenderer() {},
    audioImportService: {
      hasActive: () => true, isSaving: () => saving, drain: () => new Promise((resolve) => { run.importEnds = resolve; }),
    },
  });
  void drain.drainAiWorkBeforeQuit().then(() => { run.ended = true; });
  run.pass = async (milliseconds) => {
    t.mock.timers.tick(milliseconds);
    await new Promise((resolve) => { setImmediate(resolve); });
  };
  return run;
}

for (const { saving, limit } of [{ saving: false, limit: 30_000 }, { saving: true, limit: 90_000 }]) {
  test(`a quit waits ${limit / 1000} seconds for an import that is ${saving ? 'being saved' : 'converting'}, and no longer`, async (t) => {
    const run = startQuit(t, { saving });
    await run.pass(limit - 1);
    assert.equal(run.ended, false);
    assert.equal(run.aborted, 1, 'the other work is stopped meanwhile');
    await run.pass(1);
    assert.equal(run.ended, true);
  });
}

test('a quit goes on as soon as the import has ended', async (t) => {
  const run = startQuit(t, { saving: true });
  await run.pass(1000);
  assert.equal(run.ended, false);
  run.importEnds();
  await run.pass(0);
  assert.equal(run.ended, true);
});
