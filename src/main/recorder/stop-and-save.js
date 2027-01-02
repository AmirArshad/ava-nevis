'use strict';

/**
 * Stop and save as one job of main, for a window that only waits for the answer. Tag, language and "audio only" are
 * taken from what main knows, so a window that dies in between takes nothing with it.
 */
function createStopAndSave({ recorderState, getChosenTag, finalizeRecordingTranscription, deliverStop }) {
  /** The job that runs, and the recording that it is for. */
  let running = null;

  /** In the library, also when its transcription could not be queued. */
  const isInLibrary = (saved) => saved?.success !== false || Boolean(saved.meeting);

  async function save(result, tag) {
    const selection = result.transcriptionSelection || null;
    const saving = Promise.resolve().then(() => finalizeRecordingTranscription({
      audioPath: result.audioPath,
      duration: Number(result.duration) || 0,
      language: selection?.language || 'auto',
      transcriptionSelection: selection,
      tag,
      transcriptionErrorNote: result.success === false
        ? (result.message || result.code || 'Recording saved with processing errors.') : '',
    }));
    // A quit waits for it, and asks when the library refuses.
    const pending = saving.then((saved) => {
      if (!isInLibrary(saved)) throw Object.assign(new Error(saved.error), { code: saved.code });
    });
    recorderState.pendingHistorySaves.add(pending);
    try {
      await pending;
      return await saving;
    } catch (error) {
      console.warn('The stopped recording could not be added to the library:', error?.message || error);
      return { success: false, code: error?.code || 'PENDING_MEETING_PERSIST_FAILED', error: String(error?.message || error) };
    } finally {
      recorderState.pendingHistorySaves.delete(pending);
    }
  }

  async function run(sessionId) {
    const result = await deliverStop();
    // Nothing was recorded, or a quit or the end of the recorder has saved it.
    if (!result?.audioPath || result.cancelled || result.alreadyPersistedForQuit) return result;
    // Nothing may wait between the answer of the recorder and this save: a quit in that moment would see neither.
    return { ...result, saved: await save(result, getChosenTag(sessionId)) };
  }

  /** The answer of `stop-recording`, with what the library said as `saved` when there was something to save. */
  return function stopAndSave() {
    const sessionId = recorderState.activeRecordingSessionId;
    if (running && (sessionId === null || sessionId === running.sessionId)) return running.promise;
    const job = { sessionId, promise: run(sessionId) };
    running = job;
    const forget = () => { if (running === job) running = null; };
    job.promise.then(forget, forget);
    return job.promise;
  };
}

module.exports = { createStopAndSave };
