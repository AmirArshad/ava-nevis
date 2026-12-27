'use strict';

// The files around a summary: the speaker file it reads, the files it writes, and which old ones it may remove.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { confirmedOptions, createHarness } = require('./summary-service-harness');

const start = (h) => h.handlers['generate-summary']({ sender: {} }, confirmedOptions);
const summaries = (h) => fs.readdirSync(h.recordingsDir).filter((name) => name.includes('.summary.')).sort();
const OLD = ['meeting.summary.json', 'meeting.summary.md'];
const writeOld = (h) => { fs.writeFileSync(h.outputJson, '{}'); fs.writeFileSync(h.outputMarkdown, '# Old\n'); };
/** A disk where the rename of a file with this ending is refused as often as `times` says. */
function lockedFs(ending, times) {
  let refused = 0;
  const refuse = (to) => {
    if (!String(to).endsWith(ending) || refused >= times) return;
    refused += 1;
    throw Object.assign(new Error('EPERM: the file is locked'), { code: 'EPERM' });
  };
  const promises = Object.assign(Object.create(fs.promises), { rename: async (from, to) => { refuse(to); return fs.promises.rename(from, to); } });
  return Object.create(fs, { promises: { value: promises }, renameSync: { value: (from, to) => { refuse(to); fs.renameSync(from, to); } } });
}
const runnerArgs = (h) => h.getSpawnedArgs().find((args) => args.includes('summaries.summary_runner'));

test('a speaker file that is gone does not stop a summary, and one outside the folder does', async () => {
  const gone = createHarness({ speakersFile: 'meeting.speakers.json', speakerNames: { SPEAKER_00: 'Mina' } });
  assert.equal(fs.existsSync((await start(gone)).markdownPath), true);
  assert.equal(runnerArgs(gone).includes('--speakers-json'), false);
  assert.equal(runnerArgs(gone).at(runnerArgs(gone).indexOf('--speaker-names-json') + 1), '{"SPEAKER_00":"Mina"}');

  const there = createHarness({ speakersFile: 'meeting.speakers.json' });
  const file = path.join(there.recordingsDir, 'meeting.speakers.json');
  fs.writeFileSync(file, '{}');
  await start(there);
  assert.equal(runnerArgs(there).at(runnerArgs(there).indexOf('--speakers-json') + 1), file);

  for (const speakersFile of ['../meeting.speakers.json', 'meeting.speakers.txt']) {
    const outside = createHarness({ speakersFile });
    await assert.rejects(start(outside), /must be in the recordings directory/, speakersFile);
    assert.equal(runnerArgs(outside), undefined);
  }
});

test('a new summary file that is locked for a moment does not lose the summary', async () => {
  for (const ending of ['.summary.json', '.summary.md']) {
    const h = createHarness({ fsModule: lockedFs(ending, 1) });
    writeOld(h);
    const { jsonPath, markdownPath } = await start(h);
    assert.deepEqual(summaries(h), [jsonPath, markdownPath].map((file) => path.basename(file)).sort(), ending);
  }
});

test('a rename that never works leaves only the old summary', async () => {
  const h = createHarness({ fsModule: lockedFs('.summary.md', Infinity) });
  writeOld(h);
  await assert.rejects(start(h), /locked/);
  assert.deepEqual(summaries(h), OLD);
});
