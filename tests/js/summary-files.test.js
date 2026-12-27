'use strict';

// The files around a summary: the speaker file it reads, the files it writes, and which old ones it may remove.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./temp-dir');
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

/** Ends `update-ai` with an error, after `change` did to the row of the library what it had done until then. */
const failedUpdate = (change = () => {}) => (proc, { meeting, committed }) => {
  change(meeting, committed);
  proc.stderr.emit('data', Buffer.from('the pipe is broken'));
  proc.emit('close', 1);
};

test('a summary that the library names is kept and reported, although the save ended with an error', async () => {
  const h = createHarness({ onUpdate: failedUpdate((meeting, committed) => {
    // The library stores the path of the folder behind a link.
    meeting.ai = { summary: { ...committed, jsonPath: path.join('/other/disk', path.basename(committed.jsonPath)) } };
  }) });
  writeOld(h);
  const result = await start(h);
  assert.equal(result.meeting.ai.summary.markdownPath, result.markdownPath);
  assert.deepEqual(summaries(h), [result.jsonPath, result.markdownPath].map((file) => path.basename(file)).sort());
});

test('a summary that the library did not take is an error, and only the old one stays', async () => {
  const h = createHarness({ onUpdate: failedUpdate() });
  writeOld(h);
  await assert.rejects(start(h), /the pipe is broken/);
  assert.deepEqual(summaries(h), OLD);

  // The recording was deleted meanwhile, so nothing may stay of its text.
  const deleted = createHarness({ onUpdate: failedUpdate(), getAfterUpdate: { stderr: 'Meeting not found: meeting_1\n', code: 1 } });
  await assert.rejects(start(deleted), /the pipe is broken/);
  assert.deepEqual(summaries(deleted), []);
});

test('the files stay when nobody can tell whether the library took them', async () => {
  for (const [why, answer] of Object.entries({
    'the library is locked': { stderr: 'Could not lock the library', code: 1 },
    'the list was damaged': { stderr: 'Warning: meetings metadata was corrupt\nMeeting not found: meeting_1\n', code: 1 },
    'half an answer': { stdout: '{"id": "meet', code: 0 },
  })) {
    const h = createHarness({ onUpdate: failedUpdate(), getAfterUpdate: answer });
    writeOld(h);
    await assert.rejects(start(h), /the pipe is broken/, why);
    const { outputJson, outputMarkdown } = h.getGeneratedPaths();
    assert.deepEqual(summaries(h), [outputJson, outputMarkdown].map((file) => path.basename(file)).concat(OLD).sort(), why);
  }
});

const ATTEMPT = 'transcript-0d9f6c1e-5a43-4b57-9a10-6b1f0f2c7d11';
const NEWER = 'transcript-1d9f6c1e-5a43-4b57-9a10-6b1f0f2c7d11';

test('a new summary removes the one that was made from the transcript before', async () => {
  for (const linkedStore of [null, 'link', 'folder behind it']) {
    const previousNames = [`meeting.${ATTEMPT}.100-200-3.summary.json`, `meeting.${ATTEMPT}.100-200-3.summary.md`];
    const h = createHarness({ transcriptName: `meeting.${NEWER}.md`, previousNames, linkedStore });
    // Not named by the library, so nobody knows what it is.
    const unknown = `meeting.${ATTEMPT}.99-200-3.summary.md`;
    for (const name of [...previousNames, unknown]) fs.writeFileSync(path.join(h.recordingsDir, name), 'old');
    const { jsonPath, markdownPath } = await start(h);
    assert.deepEqual(summaries(h), [unknown, path.basename(jsonPath), path.basename(markdownPath)].sort(), linkedStore);
  }
});

test('files that the row names stay when they are not a summary of this recording', async () => {
  const outside = path.join(makeTempDir('avanevis-summary-outside-'), 'meeting.summary.md');
  fs.writeFileSync(outside, 'outside');
  for (const names of [
    // Of other recordings, also of one whose name begins with this one.
    ['other.summary.json', `meeting-2.${ATTEMPT}.100-200-3.summary.md`],
    ['meeting.two.summary.json', 'meeting.two.100-200-3.summary.md'],
    ['meeting.opus', 'meeting.md'],
    ['notes/meeting.summary.json', outside],
  ]) {
    const h = createHarness({ transcriptName: `meeting.${NEWER}.md`, previousNames: names });
    fs.mkdirSync(path.join(h.recordingsDir, 'notes'));
    // The last two are named with another folder, so the files of that name in this one are not known.
    const files = [...names, 'meeting.summary.json', 'meeting.summary.md'].map((name) => path.resolve(h.recordingsDir, name));
    for (const file of files) fs.writeFileSync(file, 'keep');
    await start(h);
    for (const file of files) assert.equal(fs.existsSync(file), true, path.basename(file));
  }
});

test('a new summary leaves the numbered summaries of other recordings alone', async () => {
  const h = createHarness();
  const others = ['other.100-200-300.summary.json', 'other.100-200-300.summary.md', 'meeting-2.100-200-300.summary.md', 'my.meeting.100-200-300.summary.md'];
  for (const name of others) fs.writeFileSync(path.join(h.recordingsDir, name), 'other');
  await start(h);
  for (const name of others) assert.equal(fs.existsSync(path.join(h.recordingsDir, name)), true, name);
});
