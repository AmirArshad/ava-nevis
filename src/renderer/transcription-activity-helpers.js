(function attachTranscriptionActivityHelpers(root) {
  /** Rows of "Recent recordings" on Home. Work and recordings that need the user are never cut off by it. */
  const RECENT_ROW_LIMIT = 10;
  const SOFT_QUEUE_DEPTH_WARNING = 3;
  const DEFAULT_MEETING_TITLE_RE = /^(?:Meeting|Recording) \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

  const ACTIVITY_CHIP_LABELS = Object.freeze({
    queued: 'Queued',
    transcribing: 'Transcribing',
    identifying_speakers: 'Identifying speakers',
    // Set after the job takes the compute slot, while main checks the saved request and
    // Speaker Identification before the engine starts. CPU jobs pass through it too.
    waiting_resource: 'Preparing to transcribe',
    persisting: 'Saving transcript',
    ready: 'Ready',
    failed: 'Failed',
    cancelled: 'Cancelled',
    unavailable: 'Can’t transcribe',
    not_transcribed: 'Not transcribed',
    // The resume at start-up leaves it: only the engine that the user picks in Settings can take it.
    waits_for_user: 'Not transcribed',
    // It has a transcript, and a new one would remove what the user made.
    waits_for_answer: 'Needs confirmation',
    audio_only: 'Audio only',
  });

  // Resolved lazily: these helpers load after this file in index.html.
  function getEngineHelpers() {
    return root.transcriptionEngineHelpers || require('./transcription-engine-helpers');
  }

  function getRetryHelpers() {
    return root.transcriptionRetryHelpers || require('./transcription-retry-helpers');
  }

  /** A cancelled transcription is stored as failed, and only its text says that a person ended it. */
  function wasCancelled(meeting) {
    const helpers = root.transcriptionErrorHelpers || require('./transcription-error-helpers');
    return meeting.transcriptionStatus === 'failed' && helpers.describeTranscriptionError(meeting.transcriptionError).endedByPerson;
  }

  function isAudioOnly(meeting) {
    const summaryHelpers = root.summaryUiHelpers
      || (typeof require === 'function' ? require('./summary-ui-helpers') : null);
    return Boolean(summaryHelpers && summaryHelpers.isAudioOnlyMeeting(meeting));
  }

  function resolveMeetingDurationSeconds(meeting = {}, fallback = 0) {
    const fromSeconds = Number(meeting && meeting.durationSeconds);
    if (Number.isFinite(fromSeconds) && fromSeconds >= 0) {
      return fromSeconds;
    }
    const rawDuration = meeting && meeting.duration;
    if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0) {
      return rawDuration;
    }
    const fallbackNum = Number(fallback);
    return Number.isFinite(fallbackNum) && fallbackNum >= 0 ? fallbackNum : 0;
  }

  function formatDurationLabel(durationSeconds) {
    const total = Math.max(0, Math.floor(Number(durationSeconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours > 0) {
      return `${hours}h ${String(minutes).padStart(2, '0')}m`;
    }
    if (minutes > 0) {
      return `${minutes} min`;
    }
    return `${seconds}s`;
  }

  function formatPercentLabel(percent) {
    if (percent == null || percent === '') {
      return '';
    }
    const pct = Number(percent);
    if (!Number.isFinite(pct)) {
      return '';
    }
    return `${Math.round(Math.max(0, Math.min(100, pct)))}%`;
  }

  function isCpuTranscriptionJob(job = {}, hostContext = {}) {
    if (!job || typeof job !== 'object') {
      return false;
    }
    const explicitDevice = String(job.executionDevice || job.device || '').trim().toLowerCase();
    if (explicitDevice === 'cpu') {
      return true;
    }
    if (explicitDevice === 'cuda' || explicitDevice === 'gpu' || explicitDevice === 'metal' || explicitDevice === 'mps') {
      return false;
    }
    const engine = String(
      job.engine || (job.transcriptionRequest && job.transcriptionRequest.engine) || '',
    ).trim().toLowerCase();
    if (engine === 'parakeet') {
      return false;
    }
    const platform = String(hostContext && hostContext.platform || '').trim().toLowerCase();
    const arch = String(hostContext && hostContext.arch || '').trim().toLowerCase();
    if (platform === 'darwin' && arch === 'arm64') {
      return false;
    }
    if (hostContext && hostContext.cudaInstalled === true) {
      return false;
    }
    if (platform === 'win32' || platform === 'linux') {
      return true;
    }
    return false;
  }

  function formatPacingDuration(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) {
      return '';
    }
    const total = Math.max(1, Math.round(value));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hours > 0) {
      return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    }
    if (minutes > 0) {
      return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
    }
    return `${secs}s`;
  }

  function buildActivityPacingDetail(job = {}, {
    nowMs = Date.now(),
    startedAtMs = null,
    hostContext = {},
  } = {}) {
    if (!job || typeof job !== 'object') {
      return '';
    }
    const status = String(job.status || '');
    const phase = String(job.phase || '');
    if (status !== 'active' || (phase && phase !== 'transcribing')) {
      return '';
    }
    if (!isCpuTranscriptionJob(job, hostContext)) {
      return '';
    }

    const percentLabel = formatPercentLabel(job.percent);
    const pct = Number(job.percent);
    const hasPercent = job.percent != null && job.percent !== '' && Number.isFinite(pct) && pct >= 0 && pct <= 100;
    const rawStart = job.startedAtMs != null ? job.startedAtMs : (job.startedAt != null ? job.startedAt : startedAtMs);
    const effectiveStartMs = rawStart != null && rawStart !== '' ? Number(rawStart) : NaN;
    const elapsedSec = Number.isFinite(effectiveStartMs) && effectiveStartMs > 0 && nowMs > effectiveStartMs
      ? Math.floor((nowMs - effectiveStartMs) / 1000)
      : null;
    const etaSec = elapsedSec != null && elapsedSec >= 5 && hasPercent && pct >= 5 && pct < 100
      ? Math.round(elapsedSec * ((100 - pct) / pct))
      : null;

    const timingParts = [];
    if (elapsedSec != null && elapsedSec >= 5) {
      timingParts.push(`Elapsed ${formatPacingDuration(elapsedSec)}`);
    }
    if (etaSec != null && etaSec >= 1) {
      timingParts.push(`~${formatPacingDuration(etaSec)} left`);
    }

    const headline = percentLabel
      ? `Transcribing on CPU · ${percentLabel}`
      : 'Transcribing on CPU';
    const calmNote = 'You can keep using AvaNevis.';
    return timingParts.length
      ? `${headline} (${timingParts.join(', ')}) — ${calmNote}`
      : `${headline} — ${calmNote}`;
  }

  function getActivityChipLabel(job = {}) {
    const status = String(job.status || '');
    const phase = String(job.phase || '');
    const percentLabel = formatPercentLabel(job.percent);
    if (status === 'queued' || phase === 'queued') {
      return ACTIVITY_CHIP_LABELS.queued;
    }
    if (status === 'cancelled' || phase === 'cancelled') {
      return ACTIVITY_CHIP_LABELS.cancelled;
    }
    if (status === 'failed' || phase === 'failed') {
      return ACTIVITY_CHIP_LABELS.failed;
    }
    if (status === 'ready' || phase === 'completed') {
      return ACTIVITY_CHIP_LABELS.ready;
    }
    if (phase === 'identifying_speakers') {
      return percentLabel
        ? `${ACTIVITY_CHIP_LABELS.identifying_speakers} · ${percentLabel}`
        : ACTIVITY_CHIP_LABELS.identifying_speakers;
    }
    if (phase === 'waiting_resource') {
      return ACTIVITY_CHIP_LABELS.waiting_resource;
    }
    if (phase === 'persisting') {
      return ACTIVITY_CHIP_LABELS.persisting;
    }
    if (status === 'active' || phase === 'transcribing') {
      return percentLabel
        ? `${ACTIVITY_CHIP_LABELS.transcribing} · ${percentLabel}`
        : ACTIVITY_CHIP_LABELS.transcribing;
    }
    return ACTIVITY_CHIP_LABELS.queued;
  }

  function countBusyTranscriptionJobs(jobs = []) {
    return (jobs || []).filter((job) => {
      const status = String(job && job.status || '');
      return status === 'queued' || status === 'active';
    }).length;
  }

  function shouldApplyTranscriptionQueueState(payload, lastAppliedSeq = 0) {
    const seq = Number(payload && payload.seq) || 0;
    return seq > (Number(lastAppliedSeq) || 0);
  }

  /**
   * Home status pill while capture is idle.
   * @returns {string}
   */
  function getIdleStatusPillText(queueState = {}) {
    const busy = countBusyTranscriptionJobs(queueState.jobs);
    if (busy <= 0) {
      return 'Ready';
    }
    return `Ready · ${busy} transcribing`;
  }

  /**
   * Record button label honesty — never "Transcribing…".
   */
  function getRecordButtonLabel(recordingState, stopProgressMessage = '') {
    if (recordingState === 'recording') {
      return 'Stop';
    }
    if (recordingState === 'stopping') {
      const message = String(stopProgressMessage || '').trim();
      if (message) {
        return message.length > 28 ? 'Saving…' : message;
      }
      return 'Saving…';
    }
    if (recordingState === 'starting') {
      return 'Starting…';
    }
    if (recordingState === 'countdown') {
      return null; // caller keeps countdown text
    }
    if (recordingState === 'initializing') {
      return 'Starting…';
    }
    return 'Start recording';
  }

  function buildResumePendingBannerView(pendingCount) {
    const count = Math.max(0, Number(pendingCount) || 0);
    if (count <= 0) {
      return { visible: false, count: 0, label: '', buttonLabel: '' };
    }
    const noun = count === 1 ? 'transcription' : 'transcriptions';
    return {
      visible: true,
      count,
      label: `${count} pending ${noun} ready to resume.`,
      // The count and what is resumed stand in the sentence beside the button.
      buttonLabel: count === 1 ? 'Resume' : 'Resume all',
    };
  }

  function countResumablePendingMeetings(meetings = [], queueState = {}, retryContext = {}) {
    // A session job supersedes a potentially stale History snapshot. Terminal
    // rows remain visible on Home while History refreshes asynchronously.
    const sessionJobIds = new Set(
      (queueState.jobs || [])
        .filter((job) => {
          const status = String(job && job.status || '');
          return ['queued', 'active', 'ready', 'failed', 'cancelled'].includes(status);
        })
        .map((job) => String(job.meetingId || '')),
    );
    return (meetings || []).filter((meeting) => {
      if (!meeting || !meeting.id || meeting.transcriptionResumeExcluded === true
        || String(meeting.transcriptionStatus || '') !== 'pending') {
        return false;
      }
      // Startup resume skips a language that the engine of the recording cannot
      // transcribe, so it is not offered as resumable work.
      if (!getEngineHelpers().resolveTranscriptionResumeAvailability(meeting).available) {
        return false;
      }
      if (getRetryHelpers().waitsForTranscribe(meeting, retryContext)) {
        return false;
      }
      return !sessionJobIds.has(String(meeting.id));
    }).length;
  }

  function looksLikeDefaultMeetingTitle(title) {
    return DEFAULT_MEETING_TITLE_RE.test(String(title || '').trim());
  }

  function buildCompletionToastView({ title = '', durationSeconds = 0 } = {}) {
    const cleanTitle = String(title || '').trim();
    if (cleanTitle && !looksLikeDefaultMeetingTitle(cleanTitle)) {
      return {
        visible: true,
        message: `"${cleanTitle}" is ready`,
      };
    }
    const durationLabel = formatDurationLabel(durationSeconds);
    if (Number(durationSeconds) > 0) {
      return {
        visible: true,
        message: `Your ${durationLabel} recording is ready`,
      };
    }
    return {
      visible: true,
      message: cleanTitle ? `"${cleanTitle}" is ready` : 'Recording is ready',
    };
  }

  function shouldShowBackgroundTranscriptionTip(settings = {}) {
    return !settings.backgroundTranscriptionTipSeen;
  }

  function buildBackgroundTranscriptionTipView(settings = {}) {
    if (!shouldShowBackgroundTranscriptionTip(settings)) {
      return { visible: false, message: '', dismissLabel: '' };
    }
    return {
      visible: true,
      message: 'You can start another recording while this one transcribes.',
      dismissLabel: 'Got it',
    };
  }

  function buildSoftQueueDepthWarningView(busyCount, threshold = SOFT_QUEUE_DEPTH_WARNING) {
    const count = Math.max(0, Number(busyCount) || 0);
    const limit = Math.max(1, Number(threshold) || SOFT_QUEUE_DEPTH_WARNING);
    if (count < limit) {
      return { visible: false, message: '' };
    }
    return {
      visible: true,
      message: `${count} recordings are queued for transcription. You can keep recording, or cancel any in Recent recordings.`,
    };
  }

  function activityRowFromQueueJob(job, pacingOptions = {}) {
    if (!job || !job.meetingId) {
      return null;
    }
    const status = String(job.status || '');
    const chip = getActivityChipLabel(job);
    const title = String(job.title || 'Untitled recording').trim() || 'Untitled recording';
    const actions = [];
    if (status === 'queued' || status === 'active') {
      actions.push('cancel');
    }
    if (status === 'failed' || status === 'cancelled') {
      actions.push('retry');
    }
    const meetingId = String(job.meetingId);
    const startedAtMap = pacingOptions && pacingOptions.jobStartedAtMap;
    const startedAtMs = startedAtMap && typeof startedAtMap.get === 'function'
      ? startedAtMap.get(meetingId)
      : null;
    const pacingDetail = buildActivityPacingDetail(job, {
      nowMs: pacingOptions && Number.isFinite(pacingOptions.nowMs) ? pacingOptions.nowMs : Date.now(),
      startedAtMs,
      hostContext: (pacingOptions && pacingOptions.hostContext) || {},
    });
    return {
      meetingId,
      title,
      durationSeconds: Number(job.durationSeconds) || 0,
      chip,
      pacingDetail,
      status,
      phase: job.phase || null,
      percent: job.percent != null && job.percent !== '' && Number.isFinite(Number(job.percent))
        ? Number(job.percent)
        : null,
      source: 'queue',
      actions,
    };
  }

  function meetingTitle(meeting) {
    return String(meeting.title || 'Untitled recording').trim() || 'Untitled recording';
  }

  /** A row of a saved recording that has nothing to say about a transcription job. */
  function savedRecordingRow(meeting, fields) {
    return {
      meetingId: String(meeting.id),
      title: meetingTitle(meeting),
      chip: '',
      pacingDetail: '',
      phase: null,
      percent: null,
      source: 'durable',
      actions: [],
      ...fields,
    };
  }

  /** Whether a saved recording has nothing that anyone waits for: a transcript, or audio only. */
  function isOrdinary(meeting) {
    const status = String(meeting.transcriptionStatus || '');
    return !status || status === 'completed' || ((status === 'pending' || status === 'failed') && isAudioOnly(meeting));
  }

  function activityRowFromDurableMeeting(meeting, retryContext) {
    if (!meeting || !meeting.id) {
      return null;
    }
    const status = String(meeting.transcriptionStatus || '');
    if (!status || status === 'completed') {
      return savedRecordingRow(meeting, { status: 'completed' });
    }
    if (status !== 'pending' && status !== 'failed') {
      return null;
    }
    if (isAudioOnly(meeting)) {
      // Stored as 'failed', but nothing failed. History has the one transcription button.
      return savedRecordingRow(meeting, { chip: ACTIVITY_CHIP_LABELS.audio_only, status: 'audio_only' });
    }
    const {
      canStillBeTranscribed, describeRetryUse, isUnsupportedLanguageCode, resolveTranscriptionRetryAvailability,
      waitsForReplacementAnswer, waitsForTranscribe,
    } = getRetryHelpers();
    const retry = resolveTranscriptionRetryAvailability(meeting, retryContext);
    const isResumable = status === 'pending' && getEngineHelpers().resolveTranscriptionResumeAvailability(meeting).available;
    const waitsForUser = status === 'pending' && waitsForTranscribe(meeting, retryContext);
    if (!canStillBeTranscribed(meeting, retry) || (waitsForUser && !retry.available)) {
      // Never silently "Queued": main refuses this language on every resume.
      return savedRecordingRow(meeting, {
        chip: ACTIVITY_CHIP_LABELS.unavailable,
        pacingDetail: `${isUnsupportedLanguageCode(retry.code) ? `${retry.engineLabel} can’t transcribe this language. ` : ''}Open the recording for details.`,
        status: 'failed',
        phase: 'failed',
        unavailableCode: retry.code,
      });
    }
    // Start-up resume skips a waiting recording that only the engine chosen in Settings can transcribe.
    const isWaiting = isResumable && !waitsForUser;
    const isCancelled = wasCancelled(meeting);
    const failedChip = isCancelled ? ACTIVITY_CHIP_LABELS.cancelled : ACTIVITY_CHIP_LABELS.failed;
    let chip = status === 'failed' ? failedChip : ACTIVITY_CHIP_LABELS.not_transcribed;
    let rowStatus = 'failed';
    const waitsForAnswer = waitsForReplacementAnswer(meeting, retryContext);
    if (isWaiting) {
      chip = ACTIVITY_CHIP_LABELS.queued;
      rowStatus = 'queued';
    } else if (waitsForUser || status === 'pending') {
      chip = ACTIVITY_CHIP_LABELS[waitsForAnswer ? 'waits_for_answer' : 'waits_for_user'];
      rowStatus = 'waits_for_user';
    }
    return savedRecordingRow(meeting, {
      chip,
      pacingDetail: isWaiting ? '' : describeRetryUse(retry),
      status: rowStatus,
      phase: isCancelled ? 'cancelled' : rowStatus,
      ...(waitsForAnswer ? { hasTranscript: true } : {}),
      actions: [isWaiting ? 'cancel' : 'retry'],
    });
  }

  /** The length as History shows it, "M:SS". The stored one wins over the length of the job; unknown is empty. */
  function recordingLengthOf(meeting, durationSeconds) {
    if (meeting && typeof meeting.duration === 'string' && /[^0:]/.test(meeting.duration)) {
      return meeting.duration;
    }
    const total = Math.round(resolveMeetingDurationSeconds(meeting || {}, durationSeconds) || Number(durationSeconds) || 0);
    return total > 0 ? `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}` : '';
  }

  function activityRowFromRecording(live) {
    const startedAt = new Date(live.startedAt || NaN);
    return {
      key: '',
      meetingId: '',
      title: 'New recording',
      chip: live.status === 'saving' ? 'Saving' : 'Recording',
      pacingDetail: '',
      status: 'recording',
      phase: null,
      percent: null,
      source: 'live',
      actions: [],
      dateIso: Number.isNaN(startedAt.getTime()) ? '' : startedAt.toISOString(),
      recordingLength: '',
    };
  }

  /** The row of a job. What the recording itself says wins, where the job does not know better. */
  function activityRowFromJob(job, matchedMeeting, pacingOptions, retryContext) {
    let effectiveJob = job;
    const hasExplicitEngine = Boolean(job.engine || (job.transcriptionRequest && job.transcriptionRequest.engine));
      if (!hasExplicitEngine && matchedMeeting) {
      const meetingEngine = (matchedMeeting.transcriptionRequest && matchedMeeting.transcriptionRequest.engine)
        || matchedMeeting.transcriptionEngine
        || '';
      if (meetingEngine) {
        effectiveJob = { ...job, engine: meetingEngine };
      }
    }
    const row = activityRowFromQueueJob(effectiveJob, pacingOptions);
    if (!row) {
      return null;
    }
    if (matchedMeeting) {
      row.title = matchedMeeting.title ? meetingTitle(matchedMeeting) : row.title;
      if (row.actions.includes('retry') && !row.pacingDetail) {
        const { describeRetryUse, resolveTranscriptionRetryAvailability } = getRetryHelpers();
        row.pacingDetail = describeRetryUse(resolveTranscriptionRetryAvailability(matchedMeeting, retryContext));
      }
    }
    return row;
  }

  /** The facts that every row has, whatever it was made from. */
  function completeRow(row, meeting) {
    row.key = row.meetingId;
    row.dateIso = String(meeting && meeting.date || '');
    row.recordingLength = recordingLengthOf(meeting, row.durationSeconds);
    delete row.durationSeconds;
    return row;
  }

  /** The row of one recording in History. It says the same as the one on Home. `job` is its job in the queue, if any. */
  function buildRecordingRow(meeting, job, {
    nowMs = Date.now(), jobStartedAtMap = null, hostContext = {}, retryContext = {},
  } = {}) {
    const row = (job && activityRowFromJob(job, meeting, { nowMs, jobStartedAtMap, hostContext }, retryContext))
      || activityRowFromDurableMeeting(meeting, retryContext)
      || savedRecordingRow(meeting, { status: 'completed' });
    return completeRow(row, meeting);
  }

  /**
   * The rows of "Recent recordings" on Home: a running capture, running and waiting jobs, then the
   * latest recordings by their own time. No recording stands twice, and a queue job wins over the
   * saved state. `deletedIds` are the recordings that were deleted in this window.
   */
  function buildActivityRows({
    live = null,
    queueState = {},
    meetings = [],
    deletedIds = new Set(),
    nowMs = Date.now(),
    jobStartedAtMap = null,
    hostContext = {},
    retryContext = {},
  } = {}) {
    const jobs = Array.isArray(queueState.jobs) ? queueState.jobs : [];
    const seen = new Set();
    const rows = [];
    const pacingOptions = { nowMs, jobStartedAtMap, hostContext };
    const meetingsById = new Map();
    // History lists meetings newest first, so the index says how old a recording is.
    const ageById = new Map();
    for (const [index, meeting] of (meetings || []).entries()) {
      const id = String(meeting && meeting.id || '');
      if (id) {
        meetingsById.set(id, meeting);
        ageById.set(id, index);
      }
    }

    for (const job of jobs) {
      const status = String(job && job.status || '');
      if (!['queued', 'active', 'ready', 'failed', 'cancelled'].includes(status)) {
        continue;
      }
      const jobId = String(job.meetingId || '');
      // A job that finished as its recording was deleted stays in the queue.
      if (status !== 'queued' && status !== 'active' && !meetingsById.has(jobId) && deletedIds.has(jobId)) {
        continue;
      }
      const row = activityRowFromJob(job, meetingsById.get(jobId), pacingOptions, retryContext);
      if (!row) {
        continue;
      }
      seen.add(row.meetingId);
      rows.push(row);
    }

    // The list shows no more ordinary recordings than its limit, and these come newest first. Every other one is looked at.
    let ordinary = 0;
    for (const meeting of meetings || []) {
      const id = String(meeting && meeting.id || '');
      if (!id || seen.has(id)) {
        continue;
      }
      if (isOrdinary(meeting)) {
        ordinary += 1;
        if (ordinary > RECENT_ROW_LIMIT) continue;
      }
      const row = activityRowFromDurableMeeting(meeting, retryContext);
      if (row) {
        seen.add(row.meetingId);
        rows.push(row);
      }
    }

    for (const row of rows) {
      completeRow(row, meetingsById.get(row.meetingId));
    }

    const active = rows.filter((row) => row.status === 'active');
    const waiting = rows.filter((row) => row.status === 'queued');
    const liveRows = live ? [activityRowFromRecording(live)] : [];
    const work = liveRows.concat(active, waiting);
    // A job whose recording is not in the list yet is the newest.
    const age = (row) => ageById.get(row.meetingId) ?? -1;
    const others = rows.filter((row) => row.status !== 'active' && row.status !== 'queued')
      .sort((a, b) => age(a) - age(b));
    const needsUser = (row) => ['failed', 'cancelled', 'waits_for_user'].includes(row.status);
    let free = Math.max(0, RECENT_ROW_LIMIT - work.length - others.filter(needsUser).length);
    const shown = others.filter((row) => needsUser(row) || free-- > 0);

    return work.concat(shown);
  }

  function getActivityEmptyStateText() {
    return 'Start a recording above or import a file to see it here.';
  }

  function formatQueuedTranscriptionBusyMessage(queuedCount, actionLabel = 'continuing') {
    const count = Math.max(0, Number(queuedCount) || 0);
    if (count <= 0) {
      return `Local AI work is still running. Finish or cancel it before ${actionLabel}.`;
    }
    const noun = count === 1 ? 'recording is' : 'recordings are';
    return `${count} ${noun} queued for transcription — finish or cancel them before ${actionLabel}.`;
  }

  function formatQuitPendingTranscriptionDetail(pendingCount) {
    const count = Math.max(0, Number(pendingCount) || 0);
    if (count <= 0) {
      return null;
    }
    const noun = count === 1 ? 'recording' : 'recordings';
    return `${count} ${noun} will finish transcribing next time you open AvaNevis.`;
  }

  const helpers = {
    RECENT_ROW_LIMIT,
    SOFT_QUEUE_DEPTH_WARNING,
    ACTIVITY_CHIP_LABELS,
    resolveMeetingDurationSeconds,
    formatDurationLabel,
    formatPercentLabel,
    isCpuTranscriptionJob,
    formatPacingDuration,
    buildActivityPacingDetail,
    getActivityChipLabel,
    countBusyTranscriptionJobs,
    shouldApplyTranscriptionQueueState,
    getIdleStatusPillText,
    getRecordButtonLabel,
    buildResumePendingBannerView,
    countResumablePendingMeetings,
    looksLikeDefaultMeetingTitle,
    buildCompletionToastView,
    shouldShowBackgroundTranscriptionTip,
    buildBackgroundTranscriptionTipView,
    buildSoftQueueDepthWarningView,
    buildActivityRows,
    buildRecordingRow,
    getActivityEmptyStateText,
    formatQueuedTranscriptionBusyMessage,
    formatQuitPendingTranscriptionDetail,
  };

  if (typeof module === 'object' && module.exports) {
    module.exports = helpers;
  }

  root.transcriptionActivityHelpers = helpers;
})(typeof globalThis !== 'undefined' ? globalThis : this);
