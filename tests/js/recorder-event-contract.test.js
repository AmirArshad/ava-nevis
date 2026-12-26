'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  ROOT,
  readUtf8,
} = require('./source-scan-helpers');
const { readAppSource } = require('./renderer-source-helpers');

const {
  parseRecorderMessageLine,
  parseRecorderStdoutChunk,
  findRecorderResultPayload,
  getRecorderResultAudioPath,
  normalizeRecordingStopPayload,
  parseRecordingStopResult,
  getRecorderEventAction,
} = require('../../src/main-process-helpers');

const WINDOWS_RECORDER = path.join(ROOT, 'backend', 'audio', 'windows_recorder.py');
const MACOS_RECORDER = path.join(ROOT, 'backend', 'audio', 'macos_recorder.py');
const LINUX_RECORDER = path.join(ROOT, 'backend', 'audio', 'linux_recorder.py');
const RECORDER_DIR = path.join(ROOT, 'src', 'main', 'recorder');
// The whole recorder service, so a stderr listener added to any of its files is seen.
const RECORDER_SERVICE_FILES = [
  path.join(ROOT, 'src', 'main', 'recorder-service.js'),
  ...fs.readdirSync(RECORDER_DIR).filter((name) => name.endsWith('.js')).sort().map((name) => path.join(RECORDER_DIR, name)),
];

function assertEmitterDefinesFinalKey(source, keyName) {
  // Match dict/object literals that emit the platform final-result key.
  const patterns = [
    new RegExp(`['"]${keyName}['"]\\s*:`),
    new RegExp(`"${keyName}"\\s*:`),
    new RegExp(`'${keyName}'\\s*:`),
  ];
  assert.ok(
    patterns.some((pattern) => pattern.test(source)),
    `emitter source must include final-result key ${keyName}`,
  );
}

test('recorder stdout message shapes parse as levels/event/warning/error', () => {
  const levels = parseRecorderMessageLine('{"type":"levels","mic":0.1,"desktop":0.2}');
  assert.equal(levels.kind, 'levels');
  assert.deepEqual(levels.payload, { type: 'levels', mic: 0.1, desktop: 0.2 });

  // How long microphone audio is overdue. A recorder may not say it, and no 0 is made up for it.
  const parsed = (value) => parseRecorderMessageLine(`{"type":"levels","mic":0.1,"desktop":0.2,"micOverdueMs":${value},"other":1}`).payload;
  for (const value of [0, 59, 5000.5]) {
    assert.deepEqual(parsed(value), { type: 'levels', mic: 0.1, desktop: 0.2, micOverdueMs: value });
  }
  for (const value of ['-1', 'null', '"6000"', 'true', '{}', '1e999']) {
    assert.deepEqual(parsed(value), { type: 'levels', mic: 0.1, desktop: 0.2 }, value);
  }

  const event = parseRecorderMessageLine(
    '{"type":"event","event":"recording_started","message":"Recording started"}',
  );
  assert.equal(event.kind, 'event');
  assert.equal(event.payload.event, 'recording_started');

  const warning = parseRecorderMessageLine(
    '{"type":"warning","code":"DESKTOP_AUDIO_DEGRADED","message":"Desktop audio weak"}',
  );
  assert.equal(warning.kind, 'warning');
  assert.equal(warning.payload.code, 'DESKTOP_AUDIO_DEGRADED');

  const error = parseRecorderMessageLine(
    '{"type":"error","code":"RECORDER_FAILED","message":"Recorder failed"}',
  );
  assert.equal(error.kind, 'error');
  assert.equal(error.payload.code, 'RECORDER_FAILED');
});

test('renderer scopes recording cancel calls to the known session', () => {
  const source = readAppSource();
  assert.equal(source.includes('window.electronAPI.cancelRecording()'), false);
  assert.match(
    source,
    /cancelRecording\(\{\s*sessionId:\s*recordingResult\.sessionId,?\s*\}\)/,
  );
  assert.match(
    source,
    /cancelRecording\(\{\s*sessionId:\s*activeRecordingSessionId,?\s*\}\)/,
  );
});

test('Windows recorder emitter uses audioPath in the final result payload', () => {
  const source = readUtf8(WINDOWS_RECORDER);
  assertEmitterDefinesFinalKey(source, 'audioPath');
  assert.equal(/['"]outputPath['"]\s*:/.test(source), false);

  // The final success payload near main() must keep the Windows spelling.
  assert.match(
    source,
    /recording_info\s*=\s*with_transcription_selection\(\{[\s\S]*?["']audioPath["']\s*:/,
  );
});

test('Linux recorder emitter uses outputPath in the final result payload', () => {
  const source = readUtf8(LINUX_RECORDER);
  assertEmitterDefinesFinalKey(source, 'outputPath');
  assert.match(
    source,
    /['"]outputPath['"]\s*:\s*recovered_path(?:\s+or\s+args\.output)?/,
  );
  assert.match(source, /result\[['\"]outputPath['\"]\]\s*=\s*recovered_path/);
});

test('JS stop-result helpers accept both audioPath and outputPath spellings', () => {
  const windowsPayload = findRecorderResultPayload(
    '{"success":true,"audioPath":"C:\\\\recordings\\\\meeting.opus","duration":8.25}',
  );
  assert.equal(getRecorderResultAudioPath(windowsPayload), 'C:\\recordings\\meeting.opus');
  assert.deepEqual(
    normalizeRecordingStopPayload(windowsPayload, {
      existsSync: (filePath) => filePath === 'C:\\recordings\\meeting.opus',
    }),
    {
      success: true,
      audioPath: 'C:\\recordings\\meeting.opus',
      duration: 8.25,
      desktopDiagnostics: undefined,
    },
  );

  const macPayload = findRecorderResultPayload(
    '{"success":true,"outputPath":"/Users/me/recordings/meeting.opus","duration":12.5}',
  );
  assert.equal(getRecorderResultAudioPath(macPayload), '/Users/me/recordings/meeting.opus');
  assert.deepEqual(
    normalizeRecordingStopPayload(macPayload, { existsSync: () => true }),
    {
      success: true,
      audioPath: '/Users/me/recordings/meeting.opus',
      duration: 12.5,
      desktopDiagnostics: undefined,
    },
  );
});

test('JS stop-result helpers accept cancelled discard payloads without audioPath', () => {
  const cancelled = findRecorderResultPayload('{"success":true,"cancelled":true}');
  assert.deepEqual(cancelled, { success: true, cancelled: true });
  assert.deepEqual(
    normalizeRecordingStopPayload(cancelled, { existsSync: () => false }),
    { success: true, cancelled: true },
  );
  assert.deepEqual(
    parseRecordingStopResult('{"success":true,"cancelled":true}\n', {
      existsSync: () => false,
    }),
    { success: true, cancelled: true },
  );
});

test('structured stdout events drive control actions; stderr text is not a control channel', () => {
  const started = getRecorderEventAction({
    event: 'recording_started',
    message: 'Recording started',
  });
  assert.ok(started);

  const classified = parseRecorderStdoutChunk(
    '{"type":"event","event":"recording_started","message":"Recording started"}\n',
  );
  assert.ok(classified.messages.some((message) => message.kind === 'event'));

  const recorderServiceSource = RECORDER_SERVICE_FILES.map(readUtf8).join('\n');
  // stderr chunks append to debug/log buffers; they must not call getRecorderEventAction.
  assert.match(recorderServiceSource, /stderr\.on\(\s*['"]data['"]/);
  assert.equal(
    /stderr\.on\(\s*['"]data['"][\s\S]{0,400}getRecorderEventAction/.test(recorderServiceSource),
    false,
    'stderr data handler must not drive getRecorderEventAction',
  );
  assert.equal(
    /stderr\.on\(\s*['"]data['"][\s\S]{0,400}parseRecorderMessageLine/.test(recorderServiceSource),
    false,
    'stderr data handler must not parse structured recorder control messages',
  );
});

test('Windows, macOS, and Linux recorders emit structured stdout helpers for levels/event/warning/error', () => {
  for (const filePath of [WINDOWS_RECORDER, MACOS_RECORDER, LINUX_RECORDER]) {
    const source = readUtf8(filePath);
    assert.match(source, /def _send_event_message/);
    assert.match(source, /def _send_warning_message/);
    assert.match(source, /def _send_error_message/);
    assert.match(source, /["']type["']\s*:\s*["']levels["']/);
    assert.match(source, /print\(.*file=sys\.stderr/);
  }
});

test('Windows and macOS recorders emit structured stop-stage stdout events', () => {
  const requiredStages = [
    'post_processing_started',
    'audio_normalizing',
    'audio_mixing',
    'audio_encoding',
    'post_processing_complete',
  ];

  // Bounded finalization owns the stage sequence; recorders forward via progress_callback.
  const sppPath = path.join(ROOT, 'backend', 'audio', 'streaming_post_processor.py');
  const spp = readUtf8(sppPath);
  let lastPos = -1;
  for (const stage of requiredStages) {
    const pos = spp.indexOf(`"${stage}"`);
    assert.notEqual(pos, -1, `streaming_post_processor.py must emit ${stage}`);
    assert.ok(pos > lastPos, `streaming_post_processor.py stages must stay ordered (${stage})`);
    lastPos = pos;
  }

  for (const filePath of [WINDOWS_RECORDER, MACOS_RECORDER, LINUX_RECORDER]) {
    const source = readUtf8(filePath);
    assert.match(source, /finalize_capture/);
    assert.match(source, /progress_callback/);
    assert.match(source, /_send_event_message\(stage/);
  }

  for (const stage of requiredStages) {
    const action = getRecorderEventAction({
      event: stage,
      message: `stage:${stage}`,
    });
    assert.equal(action.progressMessage, `stage:${stage}`);
    assert.equal(action.recordingStartedMessage, null);
    assert.equal(action.initProgress, null);
  }
});

test('Linux stdout chunks can fragment across levels, events, and outputPath results', () => {
  const first = parseRecorderStdoutChunk(
    '{"type":"levels","mic":0.2,"desktop":0.4}\n{"type":"event","event":"recording_started","message":"Recording started!"}\n{"success":true,"outputPath":"/home/me/recordin',
  );
  assert.deepEqual(first.messages.map((message) => message.kind), ['levels', 'event']);
  assert.equal(first.remainder.startsWith('{"success":true,"outputPath":'), true);

  const second = parseRecorderStdoutChunk('g.opus","duration":8.5}\n', first.remainder);
  assert.equal(second.messages.length, 1);
  assert.equal(getRecorderResultAudioPath(second.messages[0].payload), '/home/me/recording.opus');
  assert.equal(second.remainder, '');
});

test('source_mute_changed stdout event parses as structured event without spamming progress', () => {
  const line = JSON.stringify({
    type: 'event',
    event: 'source_mute_changed',
    source: 'mic',
    muted: true,
    micMuted: true,
    desktopMuted: false,
    message: 'Microphone muted.',
  });
  const parsed = parseRecorderMessageLine(line);
  assert.equal(parsed.kind, 'event');
  const action = getRecorderEventAction(parsed.payload);
  assert.equal(action.progressMessage, null);
  assert.equal(action.initProgress, null);
  assert.equal(action.warning, null);
  assert.equal(action.recordingStartedMessage, null);
  assert.deepEqual(action.muteState, {
    source: 'mic',
    muted: true,
    micMuted: true,
    desktopMuted: false,
  });

  // All three recorders implement exact-token mute dispatch and source_mute_changed emission.
  for (const filePath of [WINDOWS_RECORDER, MACOS_RECORDER, LINUX_RECORDER]) {
    const source = readUtf8(filePath);
    assert.match(source, /def set_source_muted/);
    assert.match(source, /source_mute_changed/);
    assert.match(source, /parse_recorder_stdin_control/);
  }
});
