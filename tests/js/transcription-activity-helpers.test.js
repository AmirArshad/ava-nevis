'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  RECENT_ROW_LIMIT,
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
  assert.equal(getRecordButtonLabel('idle'), 'Start recording');
  assert.notEqual(getRecordButtonLabel('stopping'), 'Transcribing…');
});

test('activity chips map queue phases and optional percent', () => {
  assert.equal(getActivityChipLabel({ status: 'queued' }), 'Waiting');
  assert.equal(getActivityChipLabel({ status: 'active', phase: 'transcribing' }), 'Transcribing');
  assert.equal(
    getActivityChipLabel({ status: 'active', phase: 'identifying_speakers', percent: 41.2 }),
    'Finding speakers · 41%',
  );
  assert.equal(getActivityChipLabel({ status: 'active', phase: 'waiting_resource' }), 'Preparing…');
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
  assert.equal(cpuRow.chip, 'Preparing…');
  assert.equal(getActivityChipLabel({ status: 'ready', phase: 'completed' }), 'Transcript ready');
  assert.equal(getActivityChipLabel({ status: 'failed' }), 'Couldn’t transcribe');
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
  assert.match(one.buttonLabel, /^Resume$/);
  const many = buildResumePendingBannerView(3);
  assert.match(many.buttonLabel, /^Resume all$/);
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

const saved = (id, extra = {}) => ({
  id, title: id, date: `2026-12-${id}`, duration: '1:05', transcriptionStatus: 'completed', ...extra,
});
const ids = (input) => buildActivityRows(input).map((row) => row.meetingId);

test('rows stand as running capture, running jobs, waiting ones, then everything else by recording time', () => {
  // History lists the newest first.
  const meetings = [
    saved('done'), saved('failed', { transcriptionStatus: 'failed' }),
    saved('pending', { transcriptionStatus: 'pending' }), saved('ready'), saved('queued'), saved('active'),
    saved('old', { transcriptionStatus: undefined }),
  ];
  const jobs = [
    { meetingId: 'ready', status: 'ready' },
    { meetingId: 'queued', status: 'queued' },
    { meetingId: 'active', status: 'active' },
    { meetingId: 'unlisted', status: 'failed', title: 'Just saved' },
  ];
  const rows = buildActivityRows({ live: { status: 'recording', startedAt: Date.UTC(2026, 11, 20) }, queueState: { jobs }, meetings });
  // 'pending' waits for the start-up resume, so it is waiting work too.
  assert.deepEqual(rows.map((row) => row.meetingId),
    ['', 'active', 'queued', 'pending', 'unlisted', 'done', 'failed', 'ready', 'old']);
  assert.deepEqual(rows.map((row) => row.actions), [[], ['cancel'], ['cancel'], ['cancel'], ['retry'], [], ['retry'], [], []]);
  assert.deepEqual(rows.map((row) => row.chip).slice(5), ['', 'Couldn’t transcribe', 'Transcript ready', '']);
  assert.deepEqual(rows[5], {
    key: 'done', meetingId: 'done', title: 'done', chip: '', pacingDetail: '', status: 'completed', phase: null,
    percent: null, source: 'durable', actions: [], dateIso: '2026-12-done', recordingLength: '1:05',
  });
});

test('the live row names the capture and has nothing to press', () => {
  const [row] = buildActivityRows({ live: { status: 'recording', startedAt: Date.UTC(2026, 11, 20, 9) } });
  assert.deepEqual([row.key, row.meetingId, row.source, row.status, row.chip, row.title, row.actions, row.dateIso],
    ['', '', 'live', 'recording', 'Recording', 'New recording', [], '2026-12-20T09:00:00.000Z']);
  const [saving] = buildActivityRows({ live: { status: 'saving', startedAt: null } });
  assert.deepEqual([saving.chip, saving.dateIso], ['Saving', '']);
});

test('the length is the saved one, then the job’s, and unknown is left out', () => {
  const job = (meetingId, durationSeconds) => ({ meetingId, status: 'ready', durationSeconds });
  const rows = buildActivityRows({
    queueState: { jobs: [job('a', 3723), job('b', 0), job('c', 65)] },
    meetings: [saved('a', { duration: '0:00' }), saved('b', { duration: '0:00' }), saved('c', { duration: '2:00' })],
  });
  assert.deepEqual(rows.map((row) => row.recordingLength), ['62:03', '', '2:00']);
});

test('the limit keeps work and recordings that need the user, and gives the rest to the newest', () => {
  const done = Array.from({ length: 25 }, (_, i) => saved(`d${i}`));
  const failed = (count) => Array.from({ length: count }, (_, i) => saved(`f${i}`, { transcriptionStatus: 'failed' }));
  assert.equal(RECENT_ROW_LIMIT, 20);
  assert.deepEqual(ids({ meetings: done }), done.slice(0, 20).map((m) => m.id));
  // Three old failed ones stay, and the rows stay sorted by time.
  assert.deepEqual(ids({ meetings: [...done, ...failed(3)] }),
    [...done.slice(0, 17), ...failed(3)].map((m) => m.id));
  assert.deepEqual(ids({ meetings: [...done, ...failed(22)] }), failed(22).map((m) => m.id));
  const jobs = [{ meetingId: 'd24', status: 'active' }];
  assert.deepEqual(ids({ live: { status: 'recording', startedAt: 1 }, queueState: { jobs }, meetings: done }),
    ['', 'd24', ...done.slice(0, 18).map((m) => m.id)]);
  // Running and waiting jobs stand first, also when there are more of them than the limit.
  const many = done.map(({ id }, index) => ({ meetingId: id, status: index === 24 ? 'active' : 'queued' }));
  assert.deepEqual(ids({ queueState: { jobs: many }, meetings: done }), ['d24', ...done.slice(0, 24).map((m) => m.id)]);
});

test('no recording stands twice, and a finished job shows the current title', () => {
  const meetings = [saved('a', { title: 'Renamed', transcriptionStatus: 'pending' })];
  for (const status of ['queued', 'active', 'ready', 'failed', 'cancelled']) {
    assert.deepEqual(ids({ queueState: { jobs: [{ meetingId: 'a', status, title: 'Old name' }] }, meetings }), ['a'], status);
  }
  const ready = { jobs: [{ meetingId: 'a', status: 'ready', title: 'Old name' }] };
  assert.equal(buildActivityRows({ queueState: ready, meetings })[0].title, 'Renamed');
  assert.equal(buildActivityRows({ queueState: ready })[0].title, 'Old name');
});

test('a finished job of a deleted recording goes, and comes back with a restored one', () => {
  const jobs = ['ready', 'failed', 'cancelled'].map((status) => ({ meetingId: status, status }));
  const deletedIds = new Set(['ready', 'failed', 'cancelled']);
  assert.deepEqual(ids({ queueState: { jobs }, deletedIds }), []);
  assert.equal(ids({ queueState: { jobs } }).length, 3, 'not yet in the list is not deleted');
  assert.deepEqual(ids({ queueState: { jobs }, deletedIds, meetings: [saved('ready')] }), ['ready']);
});

test('the saved row takes the place of the live one', () => {
  const meetings = [saved('new', { transcriptionStatus: 'pending' })];
  const jobs = [{ meetingId: 'new', status: 'queued' }];
  assert.deepEqual(ids({ live: null, queueState: { jobs }, meetings }), ['new']);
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

test('empty state and fail-fast / quit copy helpers', () => {
  assert.equal(getActivityEmptyStateText(), 'Start a recording above or import a file to see it here.');
  assert.match(formatQueuedTranscriptionBusyMessage(2, 'installing'), /2 recordings are waiting to be transcribed/);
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
  assert.match(withTiming, /Transcribing · 42%/);
  assert.match(withTiming, /Elapsed 1m/);
  assert.match(withTiming, /~1m 23s left/);
  assert.match(withTiming, /— You can keep using AvaNevis\.$/);
  assert.doesNotMatch(withTiming, /warning|error|missing gpu|slow gpu/i);

  const withoutTiming = buildActivityPacingDetail(
    { status: 'active', phase: 'transcribing' },
    { nowMs, hostContext: { platform: 'linux', cudaInstalled: false } },
  );
  assert.match(withoutTiming, /^Transcribing — /);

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
  assert.match(rows[0].pacingDetail, /Transcribing · 25%/);
  assert.match(rows[0].pacingDetail, /Elapsed 30s/);

  // Parakeet job whose engine is only on meeting metadata must NOT show "Transcribing"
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

test('a recording that Parakeet v3 cannot take waits for the user, and only one that no model can take is unavailable (H-2)', () => {
  const meetings = [
    { id: 'zh-pending', title: 'Weekly sync', transcriptionStatus: 'pending', transcriptionRequest: { engine: 'whisper', language: 'zh' } },
    { id: 'ja-failed', title: 'Review', transcriptionStatus: 'failed', language: 'ja' },
    { id: 'xx-pending', title: 'Unknown', transcriptionStatus: 'pending', transcriptionRequest: { engine: 'whisper', language: 'xx' } },
    { id: 'fr-pending', title: 'Planning', transcriptionStatus: 'pending', transcriptionRequest: { engine: 'whisper', language: 'fr' } },
  ];
  // Startup resume leaves the Chinese row alone, so it is not offered as resumable.
  assert.equal(countResumablePendingMeetings(meetings, { jobs: [] }), 1);

  const rows = buildActivityRows({ queueState: { jobs: [] }, meetings, nowMs: 0 });
  const byId = new Map(rows.map((row) => [row.meetingId, row]));
  for (const [id, chip] of [['zh-pending', 'Not transcribed yet'], ['ja-failed', 'Couldn’t transcribe']]) {
    assert.equal(byId.get(id).chip, chip, id);
    assert.ok(byId.get(id).actions.includes('retry'), id);
  }
  const unavailable = byId.get('xx-pending');
  assert.deepEqual([unavailable.chip, unavailable.status, unavailable.unavailableCode, unavailable.actions],
    ['Can’t transcribe', 'failed', 'PARAKEET_UNSUPPORTED_LANGUAGE', []]);
  assert.match(unavailable.pacingDetail, /Parakeet v3/);
  assert.equal(byId.get('fr-pending').chip, 'Waiting');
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
    assert.deepEqual(row.actions, []);
  }
  assert.equal(countResumablePendingMeetings([audioOnly('m1')], { jobs: [] }), 0);

  // Once transcription is asked for, the row follows its job, then the saved result.
  for (const [status, chip, action] of [['queued', 'Waiting', 'cancel'], ['active', 'Transcribing', 'cancel'], ['failed', 'Couldn’t transcribe', 'retry']]) {
    const rows = build([audioOnly('m1')], [{ meetingId: 'm1', title: 'm1', status }]);
    assert.equal(rows.length, 1, status);
    assert.equal(rows[0].chip, chip);
    assert.ok(rows[0].actions.includes(action), status);
  }
  const [failed] = build([audioOnly('m1', { transcriptionError: 'PARAKEET_RUNTIME_INVALID' })]);
  assert.equal(failed.chip, 'Couldn’t transcribe');
  assert.ok(failed.actions.includes('retry'));
});

test('a large library makes rows only for what the list can show, and an old recording that needs someone still stands in it', () => {
  let titles = 0;
  const recording = (index, extra) => ({ id: `m${index}`, get title() { titles += 1; return `R${index}`; }, transcriptionStatus: 'completed', ...extra });
  const meetings = Array.from({ length: 3000 }, (_, index) => recording(index, index % 2 && { transcriptionStatus: 'failed', transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' }));
  meetings.push(recording(3000), recording(3001));
  Object.assign(meetings[2990], { transcriptionStatus: 'failed' });
  Object.assign(meetings[2992], { transcriptionStatus: 'pending', transcriptionRequest: { engine: 'parakeet', language: 'en' } });
  titles = 0;
  const jobs = [{ meetingId: 'm1', status: 'ready' }, { meetingId: 'm2995', status: 'active' }];
  assert.deepEqual(ids({ queueState: { jobs }, meetings }), ['m2995', 'm2992', ...Array.from({ length: 17 }, (_, index) => `m${index}`), 'm2990']);
  assert.ok(titles < 60, `${titles} titles were read`);
});
