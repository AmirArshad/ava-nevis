'use strict';

// The files around a summary: the speaker file it reads, the files it writes, and which old ones it may remove.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AI_ADDON_CANCEL_CODE } = require('../../src/ai-addon-setup');
const { AI_COMPUTE_TIMEOUT_MS } = require('../../src/main-process/compute-timeout-helpers');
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

/** Lets the library take the summary, after `during` did something while the save runs. */
const savedUpdate = (during) => async (proc, { meeting, committed }) => {
  proc.kill = () => { proc.killed = true; };
  await during(proc);
  meeting.ai = { summary: committed };
  proc.stdout.emit('data', Buffer.from(JSON.stringify(meeting)));
  proc.emit('close', 0);
};
const cancel = (h) => h.handlers['cancel-summary-generation']({ sender: {} }, { meetingId: 'meeting_1' });

test('a cancel while the summary is saved is refused, and the summary stays', async () => {
  let save; let answer;
  const h = createHarness({ onUpdate: savedUpdate(async (proc) => { save = proc; answer = await cancel(h); h.service.abortActiveSummaryForQuit(); }) });
  const result = await start(h);
  assert.deepEqual([answer.canceled, Boolean(save.killed)], [false, false]);
  assert.deepEqual([result.jsonPath, result.markdownPath].map((file) => fs.existsSync(file)), [true, true]);
});

test('the time limit does not end a save that is running, and the summary stays', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let save;
  const h = createHarness({ onUpdate: savedUpdate(async (proc) => { save = proc; t.mock.timers.tick(AI_COMPUTE_TIMEOUT_MS.summary); }) });
  await assert.rejects(start(h), /timed out/);
  assert.equal(Boolean(save.killed), false);
  const { outputJson, outputMarkdown } = h.getGeneratedPaths();
  assert.deepEqual([outputJson, outputMarkdown].map((file) => fs.existsSync(file)), [true, true]);
});

test('a save that answers after the time limit does not delete the summary that was made since', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const turn = () => new Promise((resolve) => { setImmediate(resolve); });
  let answer;
  let saves = 0;
  const late = new Promise((resolve) => { answer = resolve; });
  const h = createHarness({ onUpdate: savedUpdate(() => { saves += 1; return saves === 1 ? late : undefined; }) });
  const first = assert.rejects(start(h), /timed out/);
  while (saves === 0) await turn();
  t.mock.timers.tick(AI_COMPUTE_TIMEOUT_MS.summary);
  for (let i = 0; i < 20; i += 1) { await turn(); t.mock.timers.tick(60_000); }
  await first;
  const second = await start(h);
  answer();
  for (let i = 0; i < 50; i += 1) await turn();
  assert.deepEqual([second.jsonPath, second.markdownPath].map((file) => fs.existsSync(file)), [true, true]);
});

test('a cancel just before the save keeps the old summary and saves nothing', async () => {
  let waits = 0;
  const h = createHarness({ waitForLibraryCommands: async () => {
    waits += 1;
    if (waits === 2) assert.equal((await cancel(h)).canceled, true);
  } });
  writeOld(h);
  await assert.rejects(start(h), { code: AI_ADDON_CANCEL_CODE });
  assert.equal(waits, 2);
  assert.equal(h.getSpawnedArgs().some((args) => args.includes('update-ai')), false);
  assert.deepEqual(summaries(h), OLD);
});

test('an error after the save does not delete the summary that the library names', async () => {
  const promises = Object.assign(Object.create(fs.promises), {
    rm: (file, options) => {
      if (path.basename(file) === OLD[1]) throw new Error('something unexpected');
      return fs.promises.rm(file, options);
    },
  });
  const h = createHarness({ fsModule: Object.create(fs, { promises: { value: promises } }) });
  writeOld(h);
  await assert.rejects(start(h), /something unexpected/);
  const { outputJson, outputMarkdown } = h.getGeneratedPaths();
  assert.deepEqual([outputJson, outputMarkdown].map((file) => fs.existsSync(file)), [true, true]);
});

test('the summary program gets no access token and stays offline', async (t) => {
  for (const name of ['HF_TOKEN', 'HUGGINGFACE_HUB_TOKEN', 'HF_HUB_OFFLINE']) {
    const before = process.env[name];
    process.env[name] = name === 'HF_HUB_OFFLINE' ? '0' : 'hf_of_the_user';
    t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  }
  let env = null;
  await start(createHarness({ onSpawn: (args, options) => { if (args.includes('summaries.summary_runner')) env = options.env; } }));
  assert.deepEqual(['HF_TOKEN', 'HUGGINGFACE_HUB_TOKEN', 'HUGGING_FACE_HUB_TOKEN', 'HF_TOKEN_PATH', 'HF_HUB_OFFLINE'].map((name) => env[name]),
    ['', '', '', os.devNull, '1']);
});
