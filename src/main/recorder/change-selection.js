'use strict';

/**
 * Changes what the running recording is transcribed with, until Stop. The recorder writes the new request into its
 * capture and answers. Only then it counts here, so a crash, a stop and a quit all find the same one.
 */

const os = require('os');
const { resolveTranscriptionRequest } = require('../transcription-engine-resolver');

/** The request for `selection` on this computer: `{ ok, request }` or `{ ok: false, code, message }`. */
function resolveCaptureRequest(selection, getTranscriptionTargetOptions) {
  let targetOptions = null;
  try {
    targetOptions = getTranscriptionTargetOptions?.();
  } catch (_error) {
    targetOptions = null;
  }
  return resolveTranscriptionRequest(selection, targetOptions || {
    platform: process.platform, arch: process.arch, osRelease: os.release(),
  });
}

function createChangeSelection({ recorderState, assertTrustedRendererSender, getTranscriptionTargetOptions }) {
  const refuse = (code, message) => ({ success: false, code, message });
  const notActive = () => refuse('RECORDING_NOT_ACTIVE', 'The language can be changed only while a recording runs.');

  /** The recorder answers each line once, in the order of the lines. */
  function takeAnswer(payload) {
    const change = recorderState.selectionChanges.shift();
    if (!change) return;
    if (payload.saved !== true) {
      change.resolve(refuse('RECORDING_LANGUAGE_NOT_SAVED', 'The new language could not be saved. The recording keeps the one it had.'));
      return;
    }
    recorderState.activeCaptureTranscriptionRequest = change.request;
    change.resolve({ success: true, sessionId: recorderState.activeRecordingSessionId, transcriptionSelection: change.request });
  }

  async function changeSelection(event, options) {
    assertTrustedRendererSender(event);
    const proc = recorderState.pythonProcess;
    if (
      recorderState.publishedCaptureState.state !== 'recording'
      || recorderState.stopCommandSent || recorderState.cancelCommandSent
      || !proc || proc.killed || proc.exitCode != null || proc.signalCode != null
      || !proc.stdin || proc.stdin.destroyed || proc.stdin.writableEnded || proc.stdin.writable === false
    ) {
      return notActive();
    }
    if (!Number.isInteger(options?.sessionId) || options.sessionId !== recorderState.activeRecordingSessionId) {
      return refuse('RECORDING_SESSION_MISMATCH', 'Another recording runs now.');
    }
    const resolved = options.transcriptionSelection
      ? resolveCaptureRequest(options.transcriptionSelection, getTranscriptionTargetOptions)
      : { ok: false, code: 'INVALID_TRANSCRIPTION_REQUEST', message: 'Choose a language.' };
    if (!resolved.ok) return refuse(resolved.code, resolved.message);

    const answer = await new Promise((resolve) => {
      const entry = { request: resolved.request, resolve };
      recorderState.selectionChanges.push(entry);
      // The recorder reads its commands in the code page of the system, so the line holds only ASCII.
      const json = JSON.stringify(resolved.request)
        .replace(/[\u007f-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
      // A pipe that breaks ends the session, and clearRecordingRuntimeState then answers with null.
      try {
        proc.stdin.write(`set_transcription_selection ${json}\n`);
      } catch (_error) {
        const index = recorderState.selectionChanges.indexOf(entry);
        if (index !== -1) recorderState.selectionChanges.splice(index, 1);
        resolve(null);
      }
    });
    return answer || notActive();
  }

  return { changeSelection, takeAnswer };
}

module.exports = { createChangeSelection, resolveCaptureRequest };
