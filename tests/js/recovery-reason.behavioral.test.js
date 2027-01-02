'use strict';

/** A recovery that is refused or fails says why, in plain words. The raw text goes to the log and behind Details. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

/** Two or more interrupted recordings and the banner. `recovery` is what main says about them. */
async function open({ names = ['a'], recover = async () => ({ success: true }), recovery = () => ({}) } = {}) {
  const main = { recover, recovery };
  const said = { toasts: [], log: [] };
  const { page, byId, set } = loadRendererPage({
    electronAPI: {
      listMeetings: async () => [],
      recoverRecording: async () => main.recover(),
      getRecordingRecoveryState: async () => ({
        status: 'available', failed: [], promptEligible: false, activeCandidateIndex: null,
        candidates: names.map((name) => ({ captureName: `${name}.capture`, approxBytes: 900 })),
        totals: { count: names.length, approxBytes: 900 },
        ...main.recovery(),
      }),
    },
  });
  page.showAppToast = (message, variant, _time, more) => { said.toasts.push([variant, message, more?.details || '']); return () => {}; };
  page.addLog = (message) => { said.log.push(message); };
  set({ recordingState: 'idle' });
  await page.queryRecordingRecoveryState();
  return {
    said,
    async recoverAll() { await page.handleRecoverRecordingAction(); await settle(); },
    banner: () => byId('recording-recovery-banner-text').textContent,
  };
}

const failure = (message, candidateIndex = 0, code = 'RECOVERY_FAILED') => ({ candidateIndex, code, message });
const failedState = (failed, more = {}) => () => ({ status: 'error', failed, lastBatchSize: failed.length, lastSuccessCount: 0, ...more });

test('a refused "Recover" says why', async () => {
  const page = await open({
    recover: async () => ({ success: false, code: 'RECORDINGS_MAINTENANCE_IN_PROGRESS', message: 'Recordings maintenance is in progress.' }),
  });
  await page.recoverAll();
  assert.deepEqual(page.said.toasts, [[
    'error', 'AvaNevis is still working in the recordings folder. Wait a moment, then try again.', 'Recordings maintenance is in progress.',
  ]]);
  assert.ok(page.said.log.includes('Recordings maintenance is in progress.'));
});

test('a "Recover" that cannot be asked keeps the files and says to try again', async () => {
  const raw = "Error invoking remote method 'recover-recording': Error: spawn C:\\Users\\Robin\\AvaNevis\\python.exe EPERM";
  const page = await open({ recover: async () => { throw new Error(raw); } });
  await page.recoverAll();
  assert.deepEqual(page.said.toasts, [[
    'error', 'The audio could not be recovered. Its files are kept. Try again.', 'spawn ~\\AvaNevis\\python.exe EPERM',
  ]]);
  assert.ok(page.said.log.includes(raw), 'the log keeps the text as it came');
});

test('the banner of a failed recovery carries the plain reason, not the raw one', async () => {
  const raw = "Traceback (most recent call last):\n  File \"[path]\", line 4\nOSError: [Errno 28] No space left on device";
  const page = await open({ recover: async () => ({ success: false }), recovery: failedState([failure(raw)]) });
  await page.recoverAll();
  assert.equal(page.banner(), 'The disk is full. Free some space, then try again. The audio is kept.');
  assert.deepEqual(page.said.toasts, [], 'the banner says it');
  assert.ok(page.said.log.some((line) => line.includes(raw)));
});

test('a batch that failed in part says how far it got and the reason that the failures share', async () => {
  const state = failedState([failure('Capture recovery timed out.', 1, 'RECOVERY_TIMEOUT')], { lastBatchSize: 2, lastSuccessCount: 1 });
  const page = await open({ names: ['a', 'b'], recovery: state });
  assert.equal(page.banner(),
    '1 of 2 recordings recovered. 1 couldn’t be recovered yet. Recovering took too long and was stopped. The audio is kept. Try again.');
});

test('failures with different or unknown reasons keep the general banner', async () => {
  const two = failedState([failure('Capture recovery timed out.', 0, 'RECOVERY_TIMEOUT'), failure('[Errno 28] No space left', 1)]);
  assert.equal((await open({ names: ['a', 'b'], recovery: two })).banner(),
    '2 recordings couldn’t be recovered yet. Your audio files were kept.');
  assert.equal((await open({ recovery: failedState([failure('list index out of range')]) })).banner(),
    "Couldn't finish recovering — your audio files were kept.");
});
