'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  CAPTIONS_SCHEMA_VERSION,
  MIN_CUE_DURATION_MS,
  TRANSCRIPT_EXPORT_JSON_SCHEMA_VERSION,
  buildExportFormatOptions,
  convertTranscriptMarkdownToPlainText,
  formatSrtTimestamp,
  formatVttTimestamp,
  normalizeSubtitleCues,
  serializeCuesToSrt,
  serializeCuesToVtt,
  serializeTranscriptToJson,
  stripSpeakerPrefixesFromMarkdown,
  stripTimestampsFromTranscriptMarkdown,
  stripTimestampsFromTranscriptText,
  validateCaptionsSidecar,
} = require('../../src/renderer/subtitle-export-helpers');

function sha256Hash(text) {
  return `sha256:${crypto.createHash('sha256').update(String(text), 'utf8').digest('hex')}`;
}

test('formatSrtTimestamp uses comma decimal and clamps invalid/negative values', () => {
  assert.equal(formatSrtTimestamp(0), '00:00:00,000');
  assert.equal(formatSrtTimestamp(3723045), '01:02:03,045');
  assert.equal(formatSrtTimestamp(3723044.6), '01:02:03,045');
  assert.equal(formatSrtTimestamp(-1), '00:00:00,000');
  assert.equal(formatSrtTimestamp(-5000), '00:00:00,000');
  assert.equal(formatSrtTimestamp(Number.NaN), '00:00:00,000');
  assert.equal(formatSrtTimestamp(Number.POSITIVE_INFINITY), '00:00:00,000');
  assert.equal(formatSrtTimestamp(undefined), '00:00:00,000');
});

test('formatVttTimestamp uses dot decimal and clamps invalid/negative values', () => {
  assert.equal(formatVttTimestamp(0), '00:00:00.000');
  assert.equal(formatVttTimestamp(3723045), '01:02:03.045');
  assert.equal(formatVttTimestamp(-100), '00:00:00.000');
  assert.equal(formatVttTimestamp(Number.NaN), '00:00:00.000');
  assert.equal(formatVttTimestamp('not-a-number'), '00:00:00.000');
});

test('normalizeSubtitleCues enforces strict monotonic bounds, min duration, sanitization, and blank skipping', () => {
  const cues = normalizeSubtitleCues([
    null,
    'invalid',
    { startMs: 0, endMs: 500, text: '   \n\t  ' },
    { startMs: 2000, endMs: 2500, text: 'Second   line\r\nwith --> arrow', speaker: '  Speaker   2 ' },
    { startMs: 500, endMs: 1200, text: 'First cue' },
    { startMs: 1000, endMs: 1600, text: 'Overlaps first' },
    { startMs: 1600, endMs: 1620, text: 'Too short' },
    { start: 3.0, end: 4.5, text: 'From seconds' },
  ]);

  assert.equal(cues.length, 5);
  assert.deepEqual(cues[0], { startMs: 500, endMs: 1000, text: 'First cue' });
  assert.deepEqual(cues[1], { startMs: 1000, endMs: 1600, text: 'Overlaps first' });
  assert.deepEqual(cues[2], { startMs: 1600, endMs: 1600 + MIN_CUE_DURATION_MS, text: 'Too short' });
  assert.deepEqual(cues[3], {
    startMs: 2000,
    endMs: 2500,
    text: 'Second line with -> arrow',
    speaker: 'Speaker 2',
  });
  assert.deepEqual(cues[4], { startMs: 3000, endMs: 4500, text: 'From seconds' });

  for (let i = 0; i < cues.length; i += 1) {
    assert.ok(cues[i].endMs - cues[i].startMs >= MIN_CUE_DURATION_MS);
    if (i > 0) {
      assert.ok(cues[i].startMs >= cues[i - 1].endMs);
    }
  }
});

test('normalizeSubtitleCues shifts next cue start when previous cue cannot shrink below MIN_CUE_DURATION_MS', () => {
  const cues = normalizeSubtitleCues([
    { startMs: 100, endMs: 500, text: 'Cue A' },
    { startMs: 150, endMs: 400, text: 'Cue B' },
    { startMs: 900, endMs: 1200, text: 'Cue C' },
  ]);

  assert.deepEqual(cues, [
    { startMs: 100, endMs: 500, text: 'Cue A' },
    { startMs: 500, endMs: 500 + MIN_CUE_DURATION_MS, text: 'Cue B' },
    { startMs: 900, endMs: 1200, text: 'Cue C' },
  ]);
  assert.deepEqual(normalizeSubtitleCues([]), []);
  assert.deepEqual(normalizeSubtitleCues(null), []);
});

test('no exported caption ends after the last one of the source, and none is lost', () => {
  const short = [{ startMs: 200, endMs: 950, text: 'the' }, { startMs: 980, endMs: 1000, text: 'end' }];
  assert.deepEqual(normalizeSubtitleCues(short), [{ startMs: 200, endMs: 900, text: 'the' }, { startMs: 900, endMs: 1000, text: 'end' }]);
  assert.match(serializeCuesToSrt(short), /00:00:00,900 --> 00:00:01,000\nend/);
  assert.match(serializeCuesToVtt(short), /00:00:00\.900 --> 00:00:01\.000\nend/);
  assert.deepEqual(normalizeSubtitleCues([{ startMs: 0, endMs: 25, text: 'a' }, { startMs: 25, endMs: 50, text: 'b' }]),
    [{ startMs: 0, endMs: 25, text: 'a' }, { startMs: 25, endMs: 50, text: 'b' }]);
  // Without any length there is nothing to go by.
  assert.deepEqual(normalizeSubtitleCues([{ startMs: 0, endMs: 0, text: 'a' }]), [{ startMs: 0, endMs: MIN_CUE_DURATION_MS, text: 'a' }]);
});

test('serializeCuesToSrt emits 1-based blocks and toggles speaker prefixes', () => {
  const cues = [
    { startMs: 0, endMs: 1250, text: 'Hello there.', speaker: 'Speaker 1' },
    { startMs: 1500, endMs: 3723045, text: 'General Kenobi.' },
  ];

  const withSpeakers = serializeCuesToSrt(cues, { includeSpeakers: true });
  assert.equal(
    withSpeakers,
    [
      '1',
      '00:00:00,000 --> 00:00:01,250',
      'Speaker 1: Hello there.',
      '',
      '2',
      '00:00:01,500 --> 01:02:03,045',
      'General Kenobi.',
      '',
    ].join('\n'),
  );

  const withoutSpeakers = serializeCuesToSrt(cues, { includeSpeakers: false });
  assert.equal(
    withoutSpeakers,
    [
      '1',
      '00:00:00,000 --> 00:00:01,250',
      'Hello there.',
      '',
      '2',
      '00:00:01,500 --> 01:02:03,045',
      'General Kenobi.',
      '',
    ].join('\n'),
  );

  assert.equal(serializeCuesToSrt([]), '');
});

test('serializeCuesToVtt formats WEBVTT header, plain speaker prefixes, and sanitized <v> voice tags', () => {
  assert.equal(serializeCuesToVtt([]), 'WEBVTT\n');

  const cues = [
    { startMs: 0, endMs: 1200, text: 'Welcome everyone.', speaker: 'Speaker <1> & "Host"\r\n' },
    { startMs: 1500, endMs: 2600, text: 'Ready to begin.', speaker: '<>&' },
  ];

  const plainVtt = serializeCuesToVtt(cues, { includeSpeakers: true, useVoiceTags: false });
  assert.equal(
    plainVtt,
    [
      'WEBVTT',
      '',
      '00:00:00.000 --> 00:00:01.200',
      'Speaker &lt;1&gt; &amp; "Host": Welcome everyone.',
      '',
      '00:00:01.500 --> 00:00:02.600',
      '&lt;&gt;&amp;: Ready to begin.',
      '',
    ].join('\n'),
  );

  const voicedVtt = serializeCuesToVtt(cues, { includeSpeakers: true, useVoiceTags: true });
  assert.equal(
    voicedVtt,
    [
      'WEBVTT',
      '',
      '00:00:00.000 --> 00:00:01.200',
      '<v Speaker &lt;1&gt; &amp; "Host">Welcome everyone.',
      '',
      '00:00:01.500 --> 00:00:02.600',
      '<v &lt;&gt;&amp;>Ready to begin.',
      '',
    ].join('\n'),
  );

  const noSpeakerVtt = serializeCuesToVtt(cues, { includeSpeakers: false, useVoiceTags: true });
  assert.equal(
    noSpeakerVtt,
    [
      'WEBVTT',
      '',
      '00:00:00.000 --> 00:00:01.200',
      'Welcome everyone.',
      '',
      '00:00:01.500 --> 00:00:02.600',
      'Ready to begin.',
      '',
    ].join('\n'),
  );
});

test('convertTranscriptMarkdownToPlainText strips Markdown formatting and normalizes timestamps', () => {
  const markdown = [
    '# Weekly Sync',
    '',
    '**Date:** 2026-11-20',
    '**Language:** en',
    '',
    '---',
    '',
    '## Transcript',
    '',
    '**[00:00 - 00:13]** **Speaker 1:** We should **ship** this today.',
    '**[01:02:03 - 01:02:15]** Sounds good.',
    '***',
    '___',
    '### Notes',
    'Follow-up with **Alex** tomorrow.',
  ].join('\r\n');

  const plain = convertTranscriptMarkdownToPlainText(markdown);
  assert.equal(
    plain,
    [
      'Weekly Sync',
      '',
      'Date: 2026-11-20',
      'Language: en',
      '',
      'Transcript',
      '',
      '[00:00 - 00:13] Speaker 1: We should ship this today.',
      '[01:02:03 - 01:02:15] Sounds good.',
      'Notes',
      'Follow-up with Alex tomorrow.',
      '',
    ].join('\n'),
  );
});

test('validateCaptionsSidecar validates schema-v1 payloads and reports exact failure codes', () => {
  const expectedHash = sha256Hash('# Meeting\n\n## Transcript\n\nHello world');
  const validPayload = {
    schemaVersion: CAPTIONS_SCHEMA_VERSION,
    sourceTranscriptHash: expectedHash,
    engine: 'faster-whisper',
    timingPrecision: 'segment',
    cues: [
      { startMs: 0, endMs: 1000, text: 'Hello world', speaker: 'Speaker 1' },
      { startMs: 1000, endMs: 2200, text: 'Second cue' },
    ],
  };

  assert.equal(validateCaptionsSidecar({ ...validPayload, engine: 'qwen3-asr' }, expectedHash).valid, true);

  const okResult = validateCaptionsSidecar(validPayload, expectedHash);
  assert.equal(okResult.valid, true);
  assert.equal(okResult.code, 'ok');
  assert.equal(okResult.engine, 'faster-whisper');
  assert.equal(okResult.timingPrecision, 'segment');
  assert.equal(okResult.cues.length, 2);

  assert.equal(validateCaptionsSidecar(null, expectedHash).code, 'CAPTIONS_MISSING');
  assert.equal(validateCaptionsSidecar(undefined, expectedHash).code, 'CAPTIONS_MISSING');
  assert.equal(validateCaptionsSidecar([], expectedHash).code, 'CAPTIONS_INVALID');
  assert.equal(
    validateCaptionsSidecar({ ...validPayload, schemaVersion: 2 }, expectedHash).code,
    'CAPTIONS_INVALID',
  );
  assert.equal(
    validateCaptionsSidecar({ ...validPayload, sourceTranscriptHash: 'sha256:bad' }, expectedHash).code,
    'CAPTIONS_INVALID',
  );
  assert.equal(
    validateCaptionsSidecar({ ...validPayload, engine: 'not a name' }, expectedHash).code,
    'CAPTIONS_INVALID',
  );
  assert.equal(
    validateCaptionsSidecar({ ...validPayload, timingPrecision: 'char' }, expectedHash).code,
    'CAPTIONS_INVALID',
  );
  assert.equal(
    validateCaptionsSidecar({ ...validPayload, cues: 'not-array' }, expectedHash).code,
    'CAPTIONS_INVALID',
  );
  assert.equal(
    validateCaptionsSidecar({
      ...validPayload,
      cues: [
        { startMs: 1000, endMs: 2000, text: 'A' },
        { startMs: 1500, endMs: 2500, text: 'B' },
      ],
    }, expectedHash).code,
    'CAPTIONS_INVALID',
  );
  for (const [name, cue] of [
    ['it ends before it starts', { startMs: 2000, endMs: 1000, text: 'A' }],
    ['it has no length', { startMs: 1000, endMs: 1000, text: 'A' }],
    ['it starts between two milliseconds', { startMs: 0.5, endMs: 1000, text: 'A' }],
    ['it ends between two milliseconds', { startMs: 0, endMs: 1000.5, text: 'A' }],
    ['a time is text', { startMs: '0', endMs: 1000, text: 'A' }],
    ['the entry is empty', null],
    ['the entry is a list', []],
  ]) {
    const result = validateCaptionsSidecar({ ...validPayload, cues: [cue] }, expectedHash);
    assert.deepEqual([result.valid, result.code, result.cues], [false, 'CAPTIONS_INVALID', []], name);
  }
  assert.equal(
    validateCaptionsSidecar({
      ...validPayload,
      cues: [{ startMs: 0, endMs: 1000, text: '   ' }],
    }, expectedHash).code,
    'CAPTIONS_INVALID',
  );
  assert.equal(
    validateCaptionsSidecar({
      ...validPayload,
      cues: [{ startMs: 0, endMs: 1000, text: 'Hi', speaker: '   ' }],
    }, expectedHash).code,
    'CAPTIONS_INVALID',
  );
  assert.equal(
    validateCaptionsSidecar({
      ...validPayload,
      cues: [{ startMs: 0, endMs: 1000, text: 'Hi', speaker: 123 }],
    }, expectedHash).code,
    'CAPTIONS_INVALID',
  );
  assert.equal(
    validateCaptionsSidecar(validPayload, sha256Hash('different transcript')).code,
    'CAPTIONS_STALE',
  );
  assert.equal(
    validateCaptionsSidecar({ ...validPayload, cues: [] }, expectedHash).code,
    'CAPTIONS_MISSING',
  );
});

test('buildExportFormatOptions sets format availability, notices, and canRetranscribe correctly', () => {
  const ready = buildExportFormatOptions({
    captionsAvailable: true,
    captionsStatus: 'ready',
    hasAudio: true,
  });
  assert.equal(ready.defaultFormat, 'md');
  assert.equal(ready.captionsUnavailableNotice, '');
  assert.equal(ready.canRetranscribe, false);
  assert.deepEqual(
    ready.options.map((opt) => ({ format: opt.format, available: opt.available })),
    [
      { format: 'md', available: true },
      { format: 'txt', available: true },
      { format: 'json', available: true },
      { format: 'srt', available: true },
      { format: 'vtt', available: true },
    ],
  );
  const jsonOpt = ready.options.find((opt) => opt.format === 'json');
  assert.deepEqual(jsonOpt, {
    format: 'json',
    label: 'Structured JSON',
    extLabel: '.json',
    description: 'Recording details, transcript with speaker names, timings, and summary.',
    available: true,
    disabledReason: '',
  });

  const missingWithAudio = buildExportFormatOptions({
    captionsAvailable: false,
    captionsStatus: 'missing',
    hasAudio: true,
  });
  assert.equal(missingWithAudio.canRetranscribe, true);
  assert.match(missingWithAudio.captionsUnavailableNotice, /exact segment timings/i);
  // The button under the notice replaces the transcript, so the notice says what that costs.
  assert.match(missingWithAudio.captionsUnavailableNotice, /replaces this transcript: speaker names and text edits will be lost\.$/);
  assert.deepEqual(
    missingWithAudio.options.map((opt) => ({ format: opt.format, available: opt.available })),
    [
      { format: 'md', available: true },
      { format: 'txt', available: true },
      { format: 'json', available: true },
      { format: 'srt', available: false },
      { format: 'vtt', available: false },
    ],
  );
  assert.ok(missingWithAudio.options.find((opt) => opt.format === 'srt').disabledReason);
  assert.ok(missingWithAudio.options.find((opt) => opt.format === 'vtt').disabledReason);

  const staleWithoutAudio = buildExportFormatOptions({
    captionsAvailable: false,
    captionsStatus: 'stale',
    hasAudio: false,
  });
  assert.equal(staleWithoutAudio.canRetranscribe, false);
  // Without audio there is no such button, and nothing to say about it.
  assert.equal(staleWithoutAudio.captionsUnavailableNotice, 'This transcript changed after its subtitle timings were created.');
  assert.equal(staleWithoutAudio.options.find((opt) => opt.format === 'md').available, true);
  assert.equal(staleWithoutAudio.options.find((opt) => opt.format === 'txt').available, true);
  assert.equal(staleWithoutAudio.options.find((opt) => opt.format === 'json').available, true);
  assert.equal(staleWithoutAudio.options.find((opt) => opt.format === 'srt').available, false);
  assert.equal(staleWithoutAudio.options.find((opt) => opt.format === 'vtt').available, false);
});

test('speaker overlays are applied to markdown and subtitle formats without changing inputs', () => {
  const helpers = require('../../src/renderer/subtitle-export-helpers');
  const names = { 'Speaker 1': 'Alice' };
  const markdown = '**[00:01 - 00:02]**\n**Speaker 1:** Hello';
  assert.equal(helpers.applySpeakerNamesToMarkdown(markdown, names), '**[00:01 - 00:02]**\n**Alice:** Hello');
  const cues = [{ startMs: 1000, endMs: 2000, speaker: 'Speaker 1', text: 'Hello' }];
  assert.match(helpers.serializeCuesToSrt(cues, { speakerNames: names }), /Alice: Hello/);
  assert.match(helpers.serializeCuesToVtt(cues, { speakerNames: names, useVoiceTags: true }), /<v Alice>Hello/);
  assert.equal(cues[0].speaker, 'Speaker 1');
});

test('speaker replacement only touches label positions and escapes output markup', () => {
  const helpers = require('../../src/renderer/subtitle-export-helpers');
  const source = '**[00:01 - 00:02]** **Speaker 1:** Mention **Speaker 1:** in speech.\n**Speaker 1:** More';
  const names = { 'Speaker 1': 'A_[x]<tag>&' };
  const result = helpers.applySpeakerNamesToMarkdown(source, names);
  assert.match(result, /Mention \*\*Speaker 1:\*\*/);
  assert.match(result, /A\\_\\\[x\\\]\\<tag\\>&/);
  assert.match(helpers.convertTranscriptMarkdownToPlainText(result), /A_\[x\]<tag>&: Mention/);
  const cues = [{ startMs: 0, endMs: 1000, speaker: 'Speaker 1', text: 'Hi' }];
  assert.match(helpers.serializeCuesToSrt(cues, { speakerNames: names }), /A_\[x\]<tag>&: Hi/);
  assert.doesNotMatch(helpers.serializeCuesToVtt(cues, { speakerNames: names, useVoiceTags: true }), /<tag>/);
});


test('speaker exports handle unbolded timestamps, nested arrows and inherited names', () => {
  const { applySpeakerNamesToMarkdown } = require('../../src/renderer/subtitle-export-helpers');
  const transcript = '[00:01 - 00:03] **Speaker 1:** Hello';
  const named = applySpeakerNamesToMarkdown(transcript, { 'Speaker 1': 'A--->->B' });
  assert.equal(named, '[00:01 - 00:03] **AB:** Hello');
  assert.equal(convertTranscriptMarkdownToPlainText(named), '[00:01 - 00:03] AB: Hello\n');
  assert.equal(applySpeakerNamesToMarkdown(transcript, Object.create({ 'Speaker 1': 'Inherited' })), transcript);
  const cues = [{ start: 0, end: 1, text: 'Hi', speaker: 'Speaker 1' }];
  assert.match(serializeCuesToVtt(cues, { useVoiceTags: true, speakerNames: { 'Speaker 1': 'A--->->B' } }), /<v AB>Hi/);
  assert.match(serializeCuesToSrt(cues, { speakerNames: Object.create({ 'Speaker 1': 'Inherited' }) }), /Speaker 1: Hi/);
  assert.match(serializeCuesToVtt([{ ...cues[0], speaker: 'A--->->B' }], { useVoiceTags: true }), /<v A-&gt;-&gt;B>Hi/);
});

test('exports read the times of a recording of 100 hours and more', () => {
  const helpers = require('../../src/renderer/subtitle-export-helpers');
  const source = '**[100:00:01 - 100:00:04]** **Speaker 1:** Hello';
  assert.equal(helpers.applySpeakerNamesToMarkdown(source, { 'Speaker 1': 'Mina' }), '**[100:00:01 - 100:00:04]** **Mina:** Hello');
  assert.equal(JSON.parse(serializeTranscriptToJson({ transcriptMarkdown: source })).speakers.count, 1);
  assert.equal(stripSpeakerPrefixesFromMarkdown(source), '**[100:00:01 - 100:00:04]** Hello');
  assert.equal(stripTimestampsFromTranscriptMarkdown(source), '**Speaker 1:** Hello');
  assert.equal(convertTranscriptMarkdownToPlainText(source), '[100:00:01 - 100:00:04] Speaker 1: Hello\n');
  assert.equal(convertTranscriptMarkdownToPlainText(source, { includeTimestamps: false }), 'Speaker 1: Hello\n');
});

test('stripSpeakerPrefixesFromMarkdown removes speaker labels without touching header metadata or speech', () => {
  const markdown = [
    '# Audio Transcript',
    '',
    '**File:** meeting.opus',
    '**Date:** 2026-11-25 10:00:00',
    '**Duration:** 00:42',
    '**Language:** en',
    '',
    '---',
    '',
    '## Transcript',
    '',
    '**[00:00 - 00:05]** **Speaker 1:** Mention **Speaker 1:** in speech.',
    '[00:05 - 00:10] **SPEAKER_02:** Second turn.',
    '**[00:10 - 00:15]** **Speaker 3:**',
    'Split line text.',
    '**[00:15 - 00:20]**',
    '**Speaker 4:** Next line label.',
    '**Speaker 5:** Untimed label.',
  ].join('\n');

  assert.equal(
    stripSpeakerPrefixesFromMarkdown(markdown),
    [
      '# Audio Transcript',
      '',
      '**File:** meeting.opus',
      '**Date:** 2026-11-25 10:00:00',
      '**Duration:** 00:42',
      '**Language:** en',
      '',
      '---',
      '',
      '## Transcript',
      '',
      '**[00:00 - 00:05]** Mention **Speaker 1:** in speech.',
      '[00:05 - 00:10] Second turn.',
      '**[00:10 - 00:15]**',
      'Split line text.',
      '**[00:15 - 00:20]**',
      'Next line label.',
      'Untimed label.',
    ].join('\n'),
  );
});

test('serializeTranscriptToJson emits schema v1, resolves speakers, handles missing/stale captions, and omits host paths', () => {
  const rawMarkdown = [
    '# Weekly Sync',
    '',
    '**Date:** 2026-11-25',
    '',
    '## Transcript',
    '',
    '**[00:00 - 00:05]** **Speaker 1:** Welcome everyone.',
    '**[00:05 - 00:10]** **Speaker 2:** Ready to start.',
    '',
  ].join('\r\n');
  const transcriptHash = sha256Hash(rawMarkdown.replace(/\r\n/g, '\n'));
  const namesHash = sha256Hash('{"Speaker 1": "Alice", "Speaker 2": "Bob"}');

  const jsonText = serializeTranscriptToJson({
    exportedAt: '2026-11-25T12:00:00.000Z',
    recording: {
      id: '20261125_120000',
      title: 'Weekly Sync',
      date: '2026-11-25T12:00:00',
      duration: '0:00',
      durationSeconds: 0,
      tag: 'meeting',
      language: 'en',
      model: 'large-v3',
      engine: 'faster-whisper',
      transcriptionStatus: 'completed',
      transcriptionDevice: 'cuda',
      transcriptionComputeType: 'float16',
      audioPath: '/Users/secret/recordings/meeting_20261125_120000.opus',
      transcriptPath: '/Users/secret/recordings/meeting_20261125_120000.md',
      captionsPath: '/Users/secret/recordings/meeting_20261125_120000.captions.json',
      ai: {
        diarization: {
          speakerCount: 2,
          segmentsPath: '/Users/secret/recordings/meeting_20261125_120000.speakers.json',
        },
        summary: {
          jsonPath: '/Users/secret/recordings/meeting_20261125_120000.summary.json',
          markdownPath: '/Users/secret/recordings/meeting_20261125_120000.summary.md',
        },
      },
    },
    includeSpeakers: true,
    speakerNames: { 'Speaker 2': 'Bob', 'Speaker 1': 'Alice' },
    speakerNamesHash: namesHash,
    transcriptMarkdown: rawMarkdown,
    sourceTranscriptHash: transcriptHash,
    captions: {
      available: true,
      status: 'ready',
      engine: 'faster-whisper',
      timingPrecision: 'word',
      cues: [
        { startMs: 0, endMs: 2500, speaker: 'Speaker 1', text: 'Welcome everyone.' },
        { startMs: 5000, endMs: 8000, speaker: 'Speaker 2', text: 'Ready to start.' },
      ],
    },
    summary: {
      status: 'completed',
      markdown: '# Summary\n\nTeam aligned.\n',
      structured: { summary: 'Team aligned.', decisions: [{ decision: 'Ship v3.2' }] },
      language: 'en',
      languageSource: 'chosen',
      transcriptLanguage: 'it',
      languageCheck: 'unsure',
      modelId: 'gemma-3-4b',
      model: 'Gemma 3 4B',
      modelProfile: 'balanced',
      tag: 'meeting',
      template: 'meeting',
      templateVersion: '1',
      generatedAt: '2026-11-25T12:05:00Z',
      sourceTranscriptHash: transcriptHash,
      speakerNamesHash: namesHash,
      stale: false,
      jsonPath: '/Users/secret/recordings/summary-leak.json',
      markdownPath: '/Users/secret/recordings/summary-leak.md',
    },
  });

  assert.equal(jsonText.endsWith('\n'), true);
  assert.doesNotMatch(jsonText, /\/Users\/secret/);
  for (const forbiddenKey of ['audioPath', 'transcriptPath', 'captionsPath', 'segmentsPath', 'jsonPath', 'markdownPath']) {
    assert.equal(jsonText.includes(forbiddenKey), false, `must not serialize ${forbiddenKey}`);
  }

  const parsed = JSON.parse(jsonText);
  assert.equal(parsed.schemaVersion, TRANSCRIPT_EXPORT_JSON_SCHEMA_VERSION);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.format, 'avanevis-transcript');
  assert.equal(parsed.exportedAt, '2026-11-25T12:00:00.000Z');
  assert.deepEqual(parsed.recording, {
    id: '20261125_120000',
    title: 'Weekly Sync',
    date: '2026-11-25T12:00:00',
    duration: '0:00',
    durationSeconds: 0,
    tag: 'meeting',
    language: 'en',
    model: 'large-v3',
    engine: 'faster-whisper',
    transcriptionStatus: 'completed',
    transcriptionDevice: 'cuda',
    transcriptionComputeType: 'float16',
  });
  assert.deepEqual(parsed.speakers, {
    included: true,
    names: { 'Speaker 1': 'Alice', 'Speaker 2': 'Bob' },
    speakerNamesHash: namesHash,
    count: 2,
  });
  assert.match(parsed.transcript.markdown, /\*\*\[00:00 - 00:05\]\*\* \*\*Alice:\*\* Welcome everyone\./);
  assert.match(parsed.transcript.plainText, /\[00:00 - 00:05\] Alice: Welcome everyone\./);
  assert.equal(parsed.transcript.sourceTranscriptHash, transcriptHash);
  assert.deepEqual(parsed.captions, {
    available: true,
    status: 'ready',
    engine: 'faster-whisper',
    timingPrecision: 'word',
    cues: [
      { index: 1, startMs: 0, endMs: 2500, speaker: 'Alice', text: 'Welcome everyone.' },
      { index: 2, startMs: 5000, endMs: 8000, speaker: 'Bob', text: 'Ready to start.' },
    ],
  });
  assert.deepEqual(parsed.summary, {
    status: 'completed',
    markdown: '# Summary\n\nTeam aligned.\n',
    structured: { summary: 'Team aligned.', decisions: [{ decision: 'Ship v3.2' }] },
    language: 'en',
    languageSource: 'chosen',
    transcriptLanguage: 'it',
    languageCheck: 'unsure',
    modelId: 'gemma-3-4b',
    model: 'Gemma 3 4B',
    modelProfile: 'balanced',
    tag: 'meeting',
    template: 'meeting',
    templateVersion: '1',
    generatedAt: '2026-11-25T12:05:00Z',
    sourceTranscriptHash: transcriptHash,
    speakerNamesHash: namesHash,
    stale: false,
  });

  // includeSpeakers: false strips speaker prefixes, nulls cue speakers, zeroes speaker metadata
  const noSpeakerParsed = JSON.parse(serializeTranscriptToJson({
    recording: { id: '20261125_120000' },
    includeSpeakers: false,
    speakerNames: { 'Speaker 1': 'Alice', 'Speaker 2': 'Bob' },
    speakerNamesHash: namesHash,
    speakerCount: 2,
    transcriptMarkdown: rawMarkdown,
    sourceTranscriptHash: transcriptHash,
    captions: {
      available: true,
      status: 'ready',
      engine: 'faster-whisper',
      timingPrecision: 'segment',
      cues: [{ startMs: 0, endMs: 2500, speaker: 'Speaker 1', text: 'Welcome everyone.' }],
    },
    summary: { status: 'error', error: 'model failed' },
  }));
  assert.deepEqual(noSpeakerParsed.speakers, {
    included: false,
    names: {},
    speakerNamesHash: null,
    count: 0,
  });
  assert.doesNotMatch(noSpeakerParsed.transcript.markdown, /\*\*Speaker 1:\*\*/);
  assert.doesNotMatch(noSpeakerParsed.transcript.plainText, /Speaker 1:|Alice:/);
  assert.deepEqual(noSpeakerParsed.captions.cues, [
    { index: 1, startMs: 0, endMs: 2500, speaker: null, text: 'Welcome everyone.' },
  ]);
  assert.equal(noSpeakerParsed.summary, null);

  // Stale / missing captions degrade without failing
  const staleCaptionsParsed = JSON.parse(serializeTranscriptToJson({
    transcriptMarkdown: 'Hello',
    captions: {
      available: false,
      status: 'stale',
      engine: 'parakeet',
      timingPrecision: 'segment',
      cues: [{ startMs: 0, endMs: 1000, text: 'Old' }],
    },
  }));
  assert.deepEqual(staleCaptionsParsed.captions, {
    available: false,
    status: 'stale',
    engine: null,
    timingPrecision: null,
    cues: [],
  });
  assert.equal(staleCaptionsParsed.recording.id, null);
  assert.equal(staleCaptionsParsed.recording.durationSeconds, null);
});

test('serializeTranscriptToJson detects summary speaker-name staleness from recording.speakerNamesHash regardless of includeSpeakers', () => {
  const transcriptMarkdown = '# Sync\n\n**[00:00 - 00:02]** **Speaker 1:** Hello.\n';
  const transcriptHash = sha256Hash(transcriptMarkdown);
  const oldNamesHash = sha256Hash('{"Speaker 1": "Alice"}');
  const currentNamesHash = sha256Hash('{"Speaker 1": "Alicia"}');
  const recording = {
    id: '20261125_120100',
    speakerNamesHash: currentNamesHash,
    ai: {
      diarization: { speakerNames: { 'Speaker 1': 'Alicia' } },
      summary: {
        status: 'completed',
        markdown: '# Summary\n\nAlice spoke.\n',
        sourceTranscriptHash: transcriptHash,
        speakerNamesHash: oldNamesHash,
      },
    },
  };

  const staleWithSpeakers = JSON.parse(serializeTranscriptToJson({
    recording,
    includeSpeakers: true,
    transcriptMarkdown,
    sourceTranscriptHash: transcriptHash,
  }));
  assert.equal(staleWithSpeakers.summary.stale, true);

  const staleWithoutSpeakers = JSON.parse(serializeTranscriptToJson({
    recording,
    includeSpeakers: false,
    transcriptMarkdown,
    sourceTranscriptHash: transcriptHash,
    summary: {
      ...recording.ai.summary,
      structured: {
        summary: 'Summary text',
        transcriptPath: '/Users/secret/recordings/leak.md',
        items: [{ note: 'ok', audioPath: '/Users/secret/recordings/leak.opus' }],
      },
    },
  }));
  assert.equal(staleWithoutSpeakers.summary.stale, true);
  assert.equal(staleWithoutSpeakers.summary.speakerNamesHash, null);
  assert.deepEqual(staleWithoutSpeakers.summary.structured, {
    summary: 'Summary text',
    items: [{ note: 'ok' }],
  });

  const freshParsed = JSON.parse(serializeTranscriptToJson({
    recording: {
      ...recording,
      ai: {
        ...recording.ai,
        summary: {
          ...recording.ai.summary,
          speakerNamesHash: currentNamesHash,
        },
      },
    },
    includeSpeakers: false,
    transcriptMarkdown,
    sourceTranscriptHash: transcriptHash,
  }));
  assert.equal(freshParsed.summary.stale, false);
});

test('stripTimestampsFromTranscriptMarkdown and convertTranscriptMarkdownToPlainText strip timestamps when includeTimestamps is false', () => {
  const markdown = [
    '# Weekly Sync',
    '',
    '**Date:** 2026-11-20',
    '**Note:** Meet at 10:30 AM [inaudible]',
    '',
    '---',
    '',
    '## Transcript',
    '',
    '**[00:00 - 00:13]** **Speaker 1:** We should **ship** this today.',
    '**[01:02:03 - 01:02:15]** Sounds good.',
    '[00:45] **Speaker 2:** Noted.',
    '**[02:03:04]**',
    '**Speaker 1:** Standalone timestamp above.',
    'Inline [00:50] check [01:00:05].',
  ].join('\n');

  const strippedMd = stripTimestampsFromTranscriptMarkdown(markdown);
  assert.equal(
    strippedMd,
    [
      '# Weekly Sync',
      '',
      '**Date:** 2026-11-20',
      '**Note:** Meet at 10:30 AM [inaudible]',
      '',
      '---',
      '',
      '## Transcript',
      '',
      '**Speaker 1:** We should **ship** this today.',
      'Sounds good.',
      '**Speaker 2:** Noted.',
      '**Speaker 1:** Standalone timestamp above.',
      // Bracketed times inside spoken text are content, not app markers.
      'Inline [00:50] check [01:00:05].',
    ].join('\n'),
  );

  // Plain-text default preserves timestamps (100% backward compatible).
  const plainWithTs = convertTranscriptMarkdownToPlainText(markdown);
  assert.match(plainWithTs, /\[00:00 - 00:13\] Speaker 1: We should ship this today\./);
  assert.match(plainWithTs, /\[01:02:03 - 01:02:15\] Sounds good\./);

  // Plain-text with includeTimestamps: false strips all timestamp markers cleanly.
  const plainWithoutTs = convertTranscriptMarkdownToPlainText(markdown, { includeTimestamps: false });
  assert.equal(
    plainWithoutTs,
    [
      'Weekly Sync',
      '',
      'Date: 2026-11-20',
      'Note: Meet at 10:30 AM [inaudible]',
      '',
      'Transcript',
      '',
      'Speaker 1: We should ship this today.',
      'Sounds good.',
      'Speaker 2: Noted.',
      'Speaker 1: Standalone timestamp above.',
      'Inline [00:50] check [01:00:05].',
      '',
    ].join('\n'),
  );

  assert.equal(
    stripTimestampsFromTranscriptText('[00:10] Hello [01:02:03] world'),
    'Hello [01:02:03] world',
  );
  // App-written guided layout: marker line, then body text on the next line.
  assert.equal(
    stripTimestampsFromTranscriptMarkdown('**[00:05 - 00:09]** **Speaker 1:**\nPlease see [10:30] in the doc.\n**[00:09 - 00:12]**  \nOk.'),
    '**Speaker 1:**\nPlease see [10:30] in the doc.\nOk.',
  );
  assert.equal(
    convertTranscriptMarkdownToPlainText('**[00:05 - 00:09]** **Speaker 1:** See [10:30] in the doc.', { includeTimestamps: false }),
    'Speaker 1: See [10:30] in the doc.\n',
  );
});

test('serializeTranscriptToJson exports an unidentified ("auto") recording language as null', () => {
  const build = (language) => JSON.parse(serializeTranscriptToJson({
    exportedAt: '2026-11-25T12:00:00.000Z',
    recording: { id: 'r1', title: 'T', language },
    transcriptMarkdown: '# T\n',
  }));
  assert.equal(build('auto').recording.language, null);
  assert.equal(build('de').recording.language, 'de');
});

/** The cues of a subtitle file as a player reads them: WebVTT text knows markup and escapes, SRT text does not. */
function readSubtitles(file) {
  const isVtt = file.startsWith('WEBVTT');
  const decode = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return file.trim().split('\n\n').slice(isVtt ? 1 : 0).map((block) => {
    const lines = block.split('\n').slice(isVtt ? 0 : 1);
    assert.match(lines[0], /^\d\d:\d\d:\d\d[.,]\d{3} --> \d\d:\d\d:\d\d[.,]\d{3}$/);
    const body = lines.slice(1).join('\n');
    assert.doesNotMatch(body, /-->/, 'an arrow in the text would start a new cue');
    if (!isVtt) return { text: body };
    const [, voice, text] = /^(?:<v ([^>]*)>)?([^]*)$/.exec(body);
    assert.doesNotMatch(text, /[<>]|&(?!lt;|gt;|amp;)/, 'WebVTT would read this as markup');
    return { text: decode(text), ...(voice === undefined ? {} : { voice: decode(voice) }) };
  });
}

test('any text reads back as the same words in SRT and WebVTT', () => {
  const said = ['one ---> two', 'a < b and b > a', 'R&D', 'x --> y ----> z', '<i>not markup</i>', '&lt; as spoken', '-- > and ->'];
  const read = ['one -> two', 'a < b and b > a', 'R&D', 'x -> y -> z', '<i>not markup</i>', '&lt; as spoken', '-- > and ->'];
  const cues = said.map((text, index) => ({ startMs: index * 1000, endMs: index * 1000 + 900, text, speaker: 'Speaker 1' }));
  const speakerNames = { 'Speaker 1': 'R&D <lab>' };
  const texts = (file) => readSubtitles(file).map((cue) => cue.text);
  const named = read.map((text) => `R&D <lab>: ${text}`);
  assert.deepEqual(texts(serializeCuesToSrt(cues, { includeSpeakers: false })), read);
  assert.deepEqual(texts(serializeCuesToVtt(cues, { includeSpeakers: false })), read);
  assert.deepEqual(texts(serializeCuesToSrt(cues, { speakerNames })), named);
  assert.deepEqual(texts(serializeCuesToVtt(cues, { speakerNames })), named);
  assert.deepEqual(readSubtitles(serializeCuesToVtt(cues, { speakerNames, useVoiceTags: true })),
    read.map((text) => ({ text, voice: 'R&D <lab>' })));
  // A label that comes from the file itself, not from a name the user entered.
  const odd = [{ startMs: 0, endMs: 900, text: 'Hi', speaker: 'A ---> B' }];
  assert.deepEqual(texts(serializeCuesToSrt(odd)), ['A -> B: Hi']);
});

test('subtitles with one start keep their order', () => {
  const cues = [{ startMs: 1000, endMs: 4000, text: 'Yes.' }, { startMs: 1000, endMs: 2400, text: 'Sir.' }];
  const srt = serializeCuesToSrt(cues);
  assert.ok(srt.indexOf('Yes.') < srt.indexOf('Sir.'), srt);
});

test('timings of any well-formed engine name are read, and other names are refused', () => {
  const { readable, refused } = require('../fixtures/caption-engine-names.json');
  const { validateCaptionsPayloadStructure } = require('../../src/main/meetings/normalize-records');
  const payload = (engine) => ({
    schemaVersion: CAPTIONS_SCHEMA_VERSION, sourceTranscriptHash: sha256Hash('text'), engine, timingPrecision: 'segment',
    cues: [{ startMs: 0, endMs: 1000, text: 'Hello' }],
  });
  for (const [names, expected] of [[readable, true], [refused, false]]) {
    for (const name of names) {
      const label = JSON.stringify(name);
      assert.equal(validateCaptionsSidecar(payload(name)).valid, expected, `export: ${label}`);
      assert.equal(validateCaptionsPayloadStructure(payload(name)), expected, `library: ${label}`);
    }
  }
});
