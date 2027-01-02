'use strict';

/**
 * Saves a recovered recording to History and stages its capture-time transcription
 * request, or excludes the recording when the request cannot be saved.
 */

const { isDeepStrictEqual } = require('node:util');
const {
  AUDIO_ONLY_TRANSCRIPTION_ERROR,
  buildTranscriptionPlaceholderMarkdown,
} = require('../../main-process/transcription-placeholder');
const { writeTranscriptNote } = require('../transcript-note');

function createRecoveredRecordings(context) {
  const {
    path,
    fs,
    addMeetingToHistory,
    formatDurationForTranscript,
    listMeetings,
    stageTranscriptionRequest,
    excludeIncompleteTranscription,
    recorderState,
    runCaptureRecoveryPython,
  } = context;

  async function persistRecoveredRecording(recordingInfo, {
    title = 'Recording saved before quit',
    heading = 'Recording Saved Before Quit',
    body = 'Transcription was not completed because the app quit while recording was active.\nOpen AvaNevis again to keep this recording in history.',
  } = {}) {
    const audioPath = recordingInfo.audioPath;
    const audioFile = path.basename(audioPath);
    const recordingsDir = path.dirname(audioPath);
    const transcriptPath = path.join(
      recordingsDir,
      `${path.basename(audioFile, path.extname(audioFile))}.md`
    );

    const audioOnly = recordingInfo.audioOnly === true;
    if (!fs.existsSync(transcriptPath)) {
      const transcriptContent = audioOnly ? buildTranscriptionPlaceholderMarkdown({
        audioPath,
        duration: recordingInfo.duration || 0,
        audioOnly: true,
      }) : [
        `# ${heading}`,
        '',
        `**Date:** ${new Date().toISOString()}`,
        `**Duration:** ${formatDurationForTranscript(recordingInfo.duration || 0)}`,
        '',
        body,
        '',
      ].join('\n');

      await writeTranscriptNote(fs, transcriptPath, transcriptContent, { keepExisting: true });
    }

    const selection = recordingInfo.transcriptionSelection;
    const savedMeeting = await addMeetingToHistory({
      audioPath,
      transcriptPath,
      duration: recordingInfo.duration || 0,
      durationMeasured: true,
      language: selection?.language || 'unknown',
      model: selection?.engine === 'parakeet'
        ? (selection.modelId || 'parakeet-tdt-0.6b-v2')
        : (selection?.modelSize || 'not-transcribed'),
      title,
      ...(recordingInfo.tag ? { tag: recordingInfo.tag } : {}),
      ...(audioOnly
        ? { transcriptionStatus: 'failed', transcriptionError: AUDIO_ONLY_TRANSCRIPTION_ERROR }
        : (selection ? { transcriptionStatus: 'pending', transcriptionRequest: selection } : {})),
    });
    // The user asked for no transcript, so there is no request to save and nothing to queue.
    if (audioOnly) {
      return savedMeeting;
    }
    const requestSaved = Boolean(
      selection
      && savedMeeting?.transcriptionRequest?.attemptId
      && savedMeeting.transcriptionRequest.attemptId === selection.attemptId
    );
    if (selection && savedMeeting?.id && !requestSaved) {
      let staged = false;
      if (typeof stageTranscriptionRequest === 'function') {
        try {
          const stagedMeeting = await stageTranscriptionRequest(savedMeeting.id, selection);
          staged = stagedMeeting?.transcriptionRequest?.attemptId === selection.attemptId;
        } catch (error) {
          staged = false;
        }
      }
      if (!staged && typeof excludeIncompleteTranscription === 'function') {
        try {
          await excludeIncompleteTranscription(savedMeeting.id);
        } catch (error) {
          console.warn(
            'Could not exclude an incomplete transcription request. Audio was kept and transcription was not queued:',
            error?.message || error,
          );
        }
      } else if (!staged) {
        console.warn(
          'Could not stage the capture-time transcription request. Audio was kept and transcription was not queued.',
        );
      }
    }
    return savedMeeting;
  }

  function recoveredSelectionKey(item) {
    const attemptId = item?.transcriptionSelection?.attemptId;
    if (attemptId) {
      return `attempt:${attemptId}`;
    }
    return `audio:${path.resolve(String(item.audioPath))}`;
  }

  function mergeRecoveredSelections(existing, incoming) {
    const merged = new Map();
    for (const item of [...(existing || []), ...(incoming || [])]) {
      if (!item?.audioPath || !item.transcriptionSelection || typeof item.transcriptionSelection !== 'object') {
        continue;
      }
      merged.set(recoveredSelectionKey(item), item);
    }
    return [...merged.values()];
  }

  /** Without the requests whose handoff file is gone: a scan stored them, and the user may have retried since. */
  function withoutSettledHandoffs(items) {
    return (items || []).filter((item) => {
      if (!item?.recoveryHandoff) return true;
      const { dir, name } = path.parse(String(item.audioPath));
      return fs.existsSync(path.join(dir, `${name}.recovery-request.json`));
    });
  }

  function recoveredSelectionPersistError(message) {
    const error = new Error(message || 'Recovered transcription requests were not saved.');
    error.code = 'PENDING_MEETING_PERSIST_FAILED';
    return error;
  }

  async function recoveredSelectionIsDurable(meeting, selection) {
    // A replay after metadata commit must not reset a completed attempt to pending.
    if (meeting.transcriptionRequest && isDeepStrictEqual(meeting.transcriptionRequest, selection)) {
      return true;
    }
    let stagedMeeting = null;
    try {
      stagedMeeting = await stageTranscriptionRequest(meeting.id, selection);
    } catch (error) {
      stagedMeeting = null;
    }
    if (stagedMeeting?.transcriptionRequest?.attemptId === selection.attemptId) {
      return true;
    }
    if (typeof excludeIncompleteTranscription !== 'function') {
      return false;
    }
    try {
      const excluded = await excludeIncompleteTranscription(meeting.id);
      if (excluded?.transcriptionRequest?.attemptId === selection.attemptId) {
        return true;
      }
      return excluded?.transcriptionResumeExcluded === true;
    } catch (error) {
      return false;
    }
  }

  async function stageRecoveredTranscriptionRequests(recoveredItems) {
    const selected = withoutSettledHandoffs(mergeRecoveredSelections([], recoveredItems));
    recorderState.pendingRecoveredSelections = selected.slice();
    if (selected.length === 0) {
      return;
    }
    if (typeof listMeetings !== 'function' || typeof stageTranscriptionRequest !== 'function') {
      throw recoveredSelectionPersistError('Recovered transcription requests could not be saved.');
    }

    let meetings = [];
    try {
      meetings = await listMeetings();
    } catch (error) {
      throw recoveredSelectionPersistError(
        error?.message || 'Could not list meetings for recovered transcription requests.',
      );
    }

    const meetingsByAudioName = new Map();
    for (const meeting of Array.isArray(meetings) ? meetings : []) {
      if (meeting?.audioPath && meeting.id) {
        meetingsByAudioName.set(path.basename(meeting.audioPath), meeting);
      }
    }

    const stillPending = [];
    for (const item of selected) {
      const meeting = meetingsByAudioName.get(path.basename(item.audioPath));
      let saved = meeting
        ? await recoveredSelectionIsDurable(meeting, item.transcriptionSelection)
        : false;
      if (saved && item.recoveryHandoff) {
        try {
          const { code, result } = await runCaptureRecoveryPython(['--ack-handoff', item.audioPath]);
          saved = code === 0 && result?.success === true;
        } catch (_) {
          saved = false;
        }
      }
      if (!saved) {
        stillPending.push(item);
      }
    }
    recorderState.pendingRecoveredSelections = stillPending;
    if (stillPending.length > 0) {
      throw recoveredSelectionPersistError('Recovered transcription requests were not saved.');
    }
  }

  return { mergeRecoveredSelections, withoutSettledHandoffs, stageRecoveredTranscriptionRequests, persistRecoveredRecording };
}

module.exports = { createRecoveredRecordings };
