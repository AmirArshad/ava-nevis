'use strict';

// The files around a summary: the speaker file it reads, the files it writes, and which old ones it may remove.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { confirmedOptions, createHarness } = require('./summary-service-harness');

const start = (h) => h.handlers['generate-summary']({ sender: {} }, confirmedOptions);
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
