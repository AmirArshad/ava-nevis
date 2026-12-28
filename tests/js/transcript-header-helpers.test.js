'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readEndedRecordingNote, splitTranscriptHeader } = require('../../src/renderer/transcript-header-helpers');
const { isTranscriptWithoutSpeech } = require('../../src/main-process/transcript-speech');

const FIELDS = [
  '**File:** budget_review.opus',
  '**Date:** 2026-12-14 15:15:02',
  '**Duration:** 1:02:03',
  '**Language:** English',
];
const header = ({ title = '# Audio Transcript', fields = FIELDS, engine = 'Parakeet v3' } = {}) => [
  title, '', ...fields, ...(engine ? [`**Transcribed with:** ${engine}`] : []), '', '---', '', '## Transcript', '', '',
].join('\n');
const SPOKEN = '**[00:00 - 00:06]** **Speaker 1:**\nCan we start?\n';

test('the header the app writes is split off, with and without its engine line', () => {
  for (const [engine, engineLabel] of [['Parakeet v3', 'Parakeet v3'], ['', '']]) {
    const markdown = header({ engine }) + SPOKEN;
    const split = splitTranscriptHeader(markdown);
    assert.equal(split.header + split.body, markdown);
    assert.equal(split.body.trim(), SPOKEN.trim());
    assert.deepEqual([split.engineLabel, split.isNote], [engineLabel, false]);
  }
});

test('the title of older versions and Windows line endings are known too', () => {
  const older = header({ title: '# Meeting Transcription', engine: 'Diarization-guided Whisper' }) + SPOKEN;
  for (const markdown of [older, older.replace(/\n/g, '\r\n'), `\uFEFF${older}`, `\n${older}`]) {
    const split = splitTranscriptHeader(markdown);
    assert.equal(split.body.replace(/\r/g, '').trim(), SPOKEN.trim());
    assert.equal(split.engineLabel, 'Diarization-guided Whisper');
  }
});

test('a spoken line that looks like a header line stays in the text', () => {
  const spoken = '**Date:** we said the 14th\n\n**File:** the blue one\n';
  assert.equal(splitTranscriptHeader(header() + spoken).body.trim(), spoken.trim());
});

test('a transcript that does not start with the whole header loses nothing', () => {
  const kept = [
    '',
    SPOKEN,
    'Plain words.',
    '**Date:** we said the 14th\n\nPlain words.',
    `${FIELDS.join('\n')}\n\n---\n\n## Transcript\n\n${SPOKEN}`,
    `Imported.\n\n${header()}${SPOKEN}`,
    `# My notes\n\n## Transcript\n\n${SPOKEN}`,
    `# My notes\n\n**Date:** we said the 14th\n\n## Transcript\n\n${SPOKEN}`,
    header({ title: '# My notes' }) + SPOKEN,
    header({ fields: FIELDS.slice(1) }) + SPOKEN,
    header({ fields: [...FIELDS, '**Date:** we said the 14th'] }) + SPOKEN,
    header({ fields: [...FIELDS, 'Mina joined late.'] }) + SPOKEN,
    header().replace('## Transcript', '## Notes') + SPOKEN,
  ];
  for (const markdown of kept) {
    assert.deepEqual(splitTranscriptHeader(markdown), { header: '', body: markdown, engineLabel: '', isNote: false }, markdown);
  }
  assert.deepEqual(splitTranscriptHeader(null), { header: '', body: '', engineLabel: '', isNote: false });
});

test('a transcript that is only a header has an empty body, and the main process reads it the same way', () => {
  for (const markdown of [header(), header().trimEnd(), header({ engine: '' })]) {
    assert.equal(splitTranscriptHeader(markdown).body.trim(), '');
    assert.equal(isTranscriptWithoutSpeech(markdown), true);
  }
});

const LINES = '**Date:** 2026-06-03T08:09:10.000Z\n**Duration:** 0:12\n';
const NOTES = [
  ['Saved Before Quit', LINES, 'Transcription was not completed because the app quit while recording was active.\nOpen AvaNevis again to keep this recording in history.\n'],
  ['Saved Before Quit', LINES, 'Transcription was not completed because the app quit while recording was active.\nOpen Meeting Transcriber again to keep this recording in history.\n'],
  ['Ended Early', LINES, 'Desktop audio was lost, so the recording ended early. The audio up to that moment was saved.\nOpen History to continue with this recording.\n'],
  ['Recovered After Unexpected Exit', LINES, 'The recorder exited unexpectedly, but the audio file was recovered.\nOpen History to continue with this recording.\n'],
  // Written by the versions of May to July 2026.
  ['Awaiting Transcription', `${LINES}**Status:** Transcription failed\n`, 'The recording was saved successfully, but transcription failed.\nUse Retry transcription in AvaNevis History to generate a transcript.\n'],
].map(([heading, lines, sentences]) => ({ top: `# Recording ${heading}\n\n${lines}\n`, sentences }));

test('a note the app leaves in place of a transcript keeps its sentences and is known as a note', () => {
  for (const { top, sentences } of NOTES) {
    for (const added of ['', '\n**[00:01 - 00:02]**\nTyped by hand.\n']) {
      assert.deepEqual(splitTranscriptHeader(top + sentences + added), { header: top, body: sentences + added, engineLabel: '', isNote: true });
      const windows = splitTranscriptHeader((top + sentences + added).replace(/\n/g, '\r\n'));
      assert.deepEqual([windows.isNote, windows.body.replace(/\r/g, '')], [true, sentences + added]);
    }
  }
});

test('why the app ended a recording is read from its whole note, without the way to a place where the reader already is', () => {
  const reasons = NOTES.map(({ top, sentences }) => readEndedRecordingNote(top + sentences));
  assert.deepEqual(reasons, [
    'Transcription was not completed because the app quit while recording was active.',
    '', // From the time of the app's old name. Python takes it for a transcript too.
    'Desktop audio was lost, so the recording ended early. The audio up to that moment was saved.',
    'The recorder exited unexpectedly, but the audio file was recovered.',
    '',
  ]);
  const { top, sentences } = NOTES[2];
  assert.equal(readEndedRecordingNote((top + sentences).replace(/\n/g, '\r\n')), reasons[2]);
  for (const text of [`${top}${sentences}\nTyped by hand.\n`, `Typed.\n${top}${sentences}`, `${top}Desktop audio was lost, so the recording ended early.\n`, header(), '', null]) {
    assert.equal(readEndedRecordingNote(text), '', text);
  }
});

test('a text that only resembles such a note loses nothing', () => {
  const { top, sentences } = NOTES[0];
  for (const markdown of [
    `${top}We talked about the budget.\n`, `Imported.\n\n${top}${sentences}`, top.replace('Saved Before Quit', 'of Monday') + sentences,
    top.replace('**Date:**', '**Mina:** hello\n**Date:**') + sentences, top.replace(/\*\*Date.*\n/, '') + sentences, top,
  ]) assert.deepEqual(splitTranscriptHeader(markdown), { header: '', body: markdown, engineLabel: '', isNote: false }, markdown);
});

test('a long text without a header is read quickly', () => {
  const started = process.hrtime.bigint();
  splitTranscriptHeader(`# Audio Transcript\n${'\n'.repeat(100_000)}${'**File:** a\n'.repeat(100_000)}`);
  splitTranscriptHeader(' '.repeat(200_000));
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 1000);
});
