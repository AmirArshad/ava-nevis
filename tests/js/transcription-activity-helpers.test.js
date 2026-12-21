'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SESSION_READY_CAP,
  AUDIO_ONLY_ROW_CAP,
  SOFT_QUEUE_DEPTH_WARNING,
  getActivityChipLabel,
  isCpuTranscriptionJob,
  formatPacingDuration,
  buildActivityPacingDetail,
  countBusyTranscriptionJobs,
  shouldApplyTranscriptionQueueState,
  getIdleStatusPillText,
  getRecordButtonLabel,
  buildResumePendingBannerView,
  countResumablePendingMeetings,
  buildActivityRows,
  getActivityEmptyStateText,
  formatQueuedTranscriptionBusyMessage,
  formatQuitPendingTranscriptionDetail,
  resolveMeetingDurationSeconds,
  formatDurationLabel,
  buildCompletionToastView,
  buildBackgroundTranscriptionTipView,
  buildSoftQueueDepthWarningView,
  resolveActivityRenameCommit,
} = require('../../src/renderer/transcription-activity-helpers');

test('queue state sequence rejects stale init snapshots and duplicate pushes', () => {
  assert.equal(shouldApplyTranscriptionQueueState({ seq: 4 }, 3), true);
  assert.equal(shouldApplyTranscriptionQueueState({ seq: 4 }, 4), false);
  assert.equal(shouldApplyTranscriptionQueueState({ seq: 3 }, 4), false);
  assert.equal(shouldApplyTranscriptionQueueState({ jobs: [] }, 4), false);
});

test('status pill shows Ready or Ready · N transcribing', () => {
  assert.equal(getIdleStatusPillText({ jobs: [] }), 'Ready');
  assert.equal(getIdleStatusPillText({
    jobs: [
      { meetingId: 'a', status: 'active' },
      { meetingId: 'b', status: 'queued' },
      { meetingId: 'c', status: 'ready' },
    ],
  }), 'Ready · 2 transcribing');
});

test('record button never says Transcribing', () => {
  assert.equal(getRecordButtonLabel('recording'), 'Stop');
  assert.equal(getRecordButtonLabel('stopping'), 'Saving…');
  assert.equal(getRecordButtonLabel('stopping', 'Encoding audio…'), 'Encoding audio…');
  assert.equal(getRecordButtonLabel('idle'), 'Start Recording');
  assert.notEqual(getRecordButtonLabel('stopping'), 'Transcribing…');
});

test('activity chips map queue phases and optional percent', () => {
  assert.equal(getActivityChipLabel({ status: 'queued' }), 'Queued');
  assert.equal(getActivityChipLabel({ status: 'active', phase: 'transcribing' }), 'Transcribing');
  assert.equal(
    getActivityChipLabel({ status: 'active', phase: 'identifying_speakers', percent: 41.2 }),
    'Identifying speakers · 41%',
  );
  assert.equal(getActivityChipLabel({ status: 'active', phase: 'waiting_resource' }), 'Preparing to transcribe');
  // A CPU job passes through the same step, so the label must not promise a GPU.
  for (const job of [
    { status: 'active', phase: 'waiting_resource', executionDevice: 'cpu' },
    { status: 'active', phase: 'waiting_resource', engine: 'parakeet', device: 'cpu' },
  ]) {
    assert.doesNotMatch(getActivityChipLabel(job), /GPU|model setup/i);
  }
  const [cpuRow] = buildActivityRows({
    queueState: { jobs: [{ meetingId: 'm-cpu', status: 'active', phase: 'waiting_resource', executionDevice: 'cpu' }] },
    hostContext: { platform: 'win32', arch: 'x64', cudaInstalled: false },
  });
  assert.equal(cpuRow.chip, 'Preparing to transcribe');
  assert.equal(getActivityChipLabel({ status: 'ready', phase: 'completed' }), 'Ready');
  assert.equal(getActivityChipLabel({ status: 'failed' }), 'Failed');
  assert.equal(getActivityChipLabel({ status: 'failed', phase: 'cancelled' }), 'Cancelled');
  assert.equal(getActivityChipLabel({ status: 'active', phase: 'transcribing', percent: null }), 'Transcribing');
});

test('resume banner is explicit and hidden when empty', () => {
  assert.deepEqual(buildResumePendingBannerView(0), {
    visible: false,
    count: 0,
    label: '',
    buttonLabel: '',
  });
  const one = buildResumePendingBannerView(1);
  assert.equal(one.visible, true);
  assert.match(one.buttonLabel, /Resume 1 pending transcription/);
  const many = buildResumePendingBannerView(3);
  assert.match(many.buttonLabel, /Resume 3 pending transcriptions/);
});

test('resumable pending excludes busy queue jobs and never counts failed', () => {
  const meetings = [
    { id: 'a', transcriptionStatus: 'pending' },
    { id: 'b', transcriptionStatus: 'pending' },
    { id: 'c', transcriptionStatus: 'failed' },
    { id: 'd', transcriptionStatus: 'completed' },
  ];
  assert.equal(countResumablePendingMeetings(meetings, {
    jobs: [{ meetingId: 'a', status: 'active' }],
  }), 1);
  assert.equal(countBusyTranscriptionJobs([
    { status: 'queued' },
    { status: 'active' },
    { status: 'ready' },
  ]), 2);
});

test('resume banner ignores stale pending snapshots for terminal session jobs', () => {
  const meetings = ['ready', 'failed', 'cancelled', 'orphan'].map((id) => ({
    id, transcriptionStatus: 'pending',
  }));
  meetings.push({ id: 'excluded', transcriptionStatus: 'pending', transcriptionResumeExcluded: true });
  assert.equal(countResumablePendingMeetings(meetings, {
    jobs: [
      { meetingId: 'ready', status: 'ready' },
      { meetingId: 'failed', status: 'failed' },
      { meetingId: 'cancelled', status: 'failed', phase: 'cancelled' },
    ],
  }), 1);
});

test('buildActivityRows merges queue + durable, caps Ready, and exposes rename/delete', () => {
  const readyJobs = Array.from({ length: SESSION_READY_CAP + 2 }, (_, i) => ({
    meetingId: `ready_${i}`,
    status: 'ready',
    phase: 'completed',
    title: `Ready ${i}`,
    durationSeconds: 60,
  }));
  const rows = buildActivityRows({
    queueState: {
      jobs: [
        { meetingId: 'active_1', status: 'active', phase: 'transcribing', title: 'Live', durationSeconds: 120 },
        { meetingId: 'queued_1', status: 'queued', phase: 'queued', title: 'Next', durationSeconds: 30 },
        ...readyJobs,
      ],
    },
    meetings: [
      { id: 'pending_old', title: 'Old pending', transcriptionStatus: 'pending', duration: '0:10', durationSeconds: 10 },
      { id: 'failed_old', title: 'Old failed', transcriptionStatus: 'failed', duration: '0:10', durationSeconds: 10 },
      { id: 'active_1', title: 'dup', transcriptionStatus: 'pending', duration: 10 },
    ],
  });

  const ids = rows.map((row) => row.meetingId);
  assert.ok(ids.includes('active_1'));
  assert.ok(ids.includes('queued_1'));
  assert.ok(ids.includes('pending_old'));
  assert.ok(ids.includes('failed_old'));
  assert.equal(rows.filter((row) => row.status === 'ready').length, SESSION_READY_CAP);
  assert.equal(rows.find((row) => row.meetingId === 'active_1').actions.includes('cancel'), true);
  assert.equal(rows.find((row) => row.meetingId === 'active_1').actions.includes('rename'), true);
  assert.equal(rows.find((row) => row.meetingId === 'active_1').actions.includes('delete'), true);
  assert.equal(rows.find((row) => row.meetingId === 'failed_old').actions.includes('retry'), true);
  assert.equal(rows.find((row) => row.status === 'ready').actions.includes('open'), true);
  assert.equal(rows.find((row) => row.meetingId === 'pending_old').durationLabel, '10s');
});

test('a failed saved Parakeet request keeps the History recovery path available', () => {
  const [row] = buildActivityRows({
    queueState: { jobs: [] },
    meetings: [{
      id: 'parakeet-unavailable',
      title: 'Unavailable Parakeet meeting',
      transcriptionStatus: 'failed',
      transcriptionRequest: { engine: 'parakeet', language: 'en' },
      transcriptionError: 'PARAKEET_SELECTION_UNAVAILABLE',
    }],
  });

  assert.equal(row.meetingId, 'parakeet-unavailable');
  assert.ok(row.actions.includes('open'), 'History stays reachable to choose Retry with Whisper');
  assert.ok(row.actions.includes('retry'), 'ordinary retry stays available for the saved request');
});

test('duration helpers ignore display M:SS strings', () => {
  assert.equal(resolveMeetingDurationSeconds({ duration: '1:23', durationSeconds: 83 }), 83);
  assert.equal(formatDurationLabel(83), '1 min');
  assert.equal(formatDurationLabel(Number('1:23') || 0), '0s');
});

test('completion toast prefers renamed titles and duration otherwise', () => {
  assert.match(
    buildCompletionToastView({ title: 'Sprint planning', durationSeconds: 120 }).message,
    /Sprint planning/,
  );
  assert.match(
    buildCompletionToastView({ title: 'Meeting 2026-07-16 11:42', durationSeconds: 120 }).message,
    /2 min/,
  );
  assert.match(
    buildCompletionToastView({ title: 'Recording 2026-07-16 11:42', durationSeconds: 120 }).message,
    /2 min/,
  );
});

test('first-run tip and soft queue-depth warning helpers', () => {
  assert.equal(buildBackgroundTranscriptionTipView({}).visible, true);
  assert.equal(buildBackgroundTranscriptionTipView({ backgroundTranscriptionTipSeen: true }).visible, false);
  assert.equal(buildSoftQueueDepthWarningView(SOFT_QUEUE_DEPTH_WARNING - 1).visible, false);
  assert.equal(buildSoftQueueDepthWarningView(SOFT_QUEUE_DEPTH_WARNING).visible, true);
});

test('activity rename commit skips empty/unchanged titles (no window.prompt)', () => {
  assert.deepEqual(
    resolveActivityRenameCommit({ draft: '  ', original: 'Old' }),
    { action: 'cancel' },
  );
  assert.deepEqual(
    resolveActivityRenameCommit({ draft: 'Old', original: 'Old' }),
    { action: 'cancel' },
  );
  assert.deepEqual(
    resolveActivityRenameCommit({ draft: '  Sprint planning  ', original: 'Old' }),
    { action: 'save', title: 'Sprint planning' },
  );
});

test('empty state and fail-fast / quit copy helpers', () => {
  assert.match(getActivityEmptyStateText(), /transcribe/i);
  assert.match(formatQueuedTranscriptionBusyMessage(2, 'installing'), /2 recordings are queued/);
  assert.match(formatQuitPendingTranscriptionDetail(1), /next time you open AvaNevis/);
});

test('CPU pacing helpers surface calm, honest progress without alarming non-GPU warnings', () => {
  assert.equal(isCpuTranscriptionJob({ executionDevice: 'cpu' }), true);
  assert.equal(isCpuTranscriptionJob({ device: 'cuda' }, { platform: 'win32', cudaInstalled: false }), false);
  assert.equal(isCpuTranscriptionJob({ engine: 'parakeet' }, { platform: 'linux', cudaInstalled: false }), false);
  assert.equal(isCpuTranscriptionJob({}, { platform: 'win32', cudaInstalled: false }), true);
  assert.equal(isCpuTranscriptionJob({}, { platform: 'linux', cudaInstalled: true }), false);
  assert.equal(isCpuTranscriptionJob({}, { platform: 'darwin', arch: 'arm64' }), false);

  assert.equal(formatPacingDuration(27), '27s');
  assert.equal(formatPacingDuration(90), '1m 30s');
  assert.equal(formatPacingDuration(3660), '1h 1m');

  const nowMs = 1_000_000;
  const withTiming = buildActivityPacingDetail(
    { status: 'active', phase: 'transcribing', percent: 42, executionDevice: 'cpu' },
    { nowMs, startedAtMs: nowMs - 60_000 },
  );
  assert.match(withTiming, /Transcribing on CPU · 42%/);
  assert.match(withTiming, /Elapsed 1m/);
  assert.match(withTiming, /~1m 23s left/);
  assert.match(withTiming, /runs locally, longer recordings take a few minutes/i);
  assert.match(withTiming, /keep using AvaNevis or start another recording/i);
  assert.doesNotMatch(withTiming, /warning|error|missing gpu|slow gpu/i);

  const withoutTiming = buildActivityPacingDetail(
    { status: 'active', phase: 'transcribing' },
    { nowMs, hostContext: { platform: 'linux', cudaInstalled: false } },
  );
  assert.match(withoutTiming, /^Transcribing on CPU — /);

  assert.equal(
    buildActivityPacingDetail(
      { status: 'active', phase: 'transcribing', percent: 50, executionDevice: 'cuda' },
      { nowMs, startedAtMs: nowMs - 60_000 },
    ),
    '',
  );
  assert.equal(
    buildActivityPacingDetail(
      { status: 'active', phase: 'identifying_speakers', percent: 50, executionDevice: 'cpu' },
      { nowMs, startedAtMs: nowMs - 60_000 },
    ),
    '',
  );

  const rows = buildActivityRows({
    queueState: {
      jobs: [{ meetingId: 'cpu-1', status: 'active', phase: 'transcribing', percent: 25, title: 'Standup', durationSeconds: 600 }],
    },
    meetings: [],
    nowMs,
    jobStartedAtMap: new Map([['cpu-1', nowMs - 30_000]]),
    hostContext: { platform: 'win32', cudaInstalled: false },
  });
  assert.match(rows[0].pacingDetail, /Transcribing on CPU · 25%/);
  assert.match(rows[0].pacingDetail, /Elapsed 30s/);

  // Parakeet job whose engine is only on meeting metadata must NOT show "Transcribing on CPU"
  const parakeetRows = buildActivityRows({
    queueState: {
      jobs: [{ meetingId: 'pk-1', status: 'active', phase: 'transcribing', percent: 30, title: 'Parakeet Call', durationSeconds: 600 }],
    },
    meetings: [{ id: 'pk-1', transcriptionRequest: { engine: 'parakeet' } }],
    nowMs,
    jobStartedAtMap: new Map([['pk-1', nowMs - 20_000]]),
    hostContext: { platform: 'win32', cudaInstalled: false },
  });
  assert.equal(parakeetRows[0].pacingDetail, '');
});

test('a recording in a language Parakeet v3 cannot transcribe is shown as unavailable, not queued (H-2)', () => {
  const meetings = [
    { id: 'zh-pending', title: 'Weekly sync', transcriptionStatus: 'pending', transcriptionRequest: { engine: 'whisper', language: 'zh' } },
    { id: 'ja-failed', title: 'Review', transcriptionStatus: 'failed', language: 'ja' },
    { id: 'fr-pending', title: 'Planning', transcriptionStatus: 'pending', transcriptionRequest: { engine: 'whisper', language: 'fr' } },
  ];
  // Startup resume skips the Chinese row, so it is not offered as resumable.
  assert.equal(countResumablePendingMeetings(meetings, { jobs: [] }), 1);

  const rows = buildActivityRows({ queueState: { jobs: [] }, meetings, nowMs: 0 });
  const byId = new Map(rows.map((row) => [row.meetingId, row]));
  for (const id of ['zh-pending', 'ja-failed']) {
    const row = byId.get(id);
    assert.equal(row.chip, 'Can’t transcribe', id);
    assert.equal(row.status, 'failed', id);
    assert.equal(row.unavailableCode, 'PARAKEET_UNSUPPORTED_LANGUAGE', id);
    assert.deepEqual(row.actions, ['rename', 'delete', 'open'], id);
    assert.match(row.pacingDetail, /Parakeet v3/);
  }
  assert.equal(byId.get('fr-pending').chip, 'Queued');
  assert.ok(byId.get('fr-pending').actions.includes('cancel'));
});

test('audio-only recordings are neutral rows until they are transcribed', () => {
  const audioOnly = (id, extra = {}) => ({
    id, title: id, duration: 60, transcriptionStatus: 'failed', transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED', ...extra,
  });
  const build = (meetings, jobs = []) => buildActivityRows({ queueState: { jobs }, meetings });

  // A language Parakeet cannot transcribe is explained in History, as its badge is there too.
  for (const meeting of [audioOnly('m1'), audioOnly('m1', { language: 'zh' })]) {
    const [row] = build([meeting]);
    assert.equal(row.chip, 'Audio only');
    assert.equal(row.status, 'audio_only');
    assert.deepEqual(row.actions, ['rename', 'delete', 'open']);
  }
  assert.equal(countResumablePendingMeetings([audioOnly('m1')], { jobs: [] }), 0);

  // Once transcription is asked for, the row follows its job, then the saved result.
  for (const [status, chip, action] of [['queued', 'Queued', 'cancel'], ['active', 'Transcribing', 'cancel'], ['failed', 'Failed', 'retry']]) {
    const rows = build([audioOnly('m1')], [{ meetingId: 'm1', title: 'm1', status }]);
    assert.equal(rows.length, 1, status);
    assert.equal(rows[0].chip, chip);
    assert.ok(rows[0].actions.includes(action), status);
  }
  const [failed] = build([audioOnly('m1', { transcriptionError: 'PARAKEET_RUNTIME_INVALID' })]);
  assert.equal(failed.chip, 'Failed');
  assert.ok(failed.actions.includes('retry'));

  // Work comes first, and only the newest audio-only recordings are listed.
  const many = Array.from({ length: AUDIO_ONLY_ROW_CAP + 2 }, (_, i) => audioOnly(`a${i}`));
  const ids = build([...many, { id: 'p1', transcriptionStatus: 'pending' }], [{ meetingId: 'r1', status: 'ready' }])
    .map((row) => row.meetingId);
  assert.deepEqual(ids, ['p1', ...many.slice(0, AUDIO_ONLY_ROW_CAP).map((m) => m.id), 'r1']);
});
