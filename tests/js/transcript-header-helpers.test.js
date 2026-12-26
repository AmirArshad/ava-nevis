'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { splitTranscriptHeader } = require('../../src/renderer/transcript-header-helpers');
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
    assert.equal(split.engineLabel, engineLabel);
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
    assert.deepEqual(splitTranscriptHeader(markdown), { header: '', body: markdown, engineLabel: '' }, markdown);
  }
  assert.deepEqual(splitTranscriptHeader(null), { header: '', body: '', engineLabel: '' });
});

test('a transcript that is only a header has an empty body, and the main process reads it the same way', () => {
  for (const markdown of [header(), header().trimEnd(), header({ engine: '' })]) {
    assert.equal(splitTranscriptHeader(markdown).body.trim(), '');
    assert.equal(isTranscriptWithoutSpeech(markdown), true);
  }
});

test('a long text without a header is read quickly', () => {
  const started = process.hrtime.bigint();
  splitTranscriptHeader(`# Audio Transcript\n${'\n'.repeat(100_000)}${'**File:** a\n'.repeat(100_000)}`);
  splitTranscriptHeader(' '.repeat(200_000));
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 1000);
});
