// What a person reads about a transcription that failed. A recording stores a code or the raw text of an
// error, and both stay as they are on disk: the sentences are made when the page shows them.

(function initTranscriptionErrorHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./error-message-helpers'));
    return;
  }

  root.transcriptionErrorHelpers = factory(root.errorMessageHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildTranscriptionErrorHelpers({ describeError, rawErrorText }) {
  const RETRY_OR_CHANGE = 'Retry this recording. If it fails again, choose another engine in Settings > Transcription.';
  const REPAIR_AND_RETRY = 'Open Settings > Transcription, run Repair, then retry this recording.';
  const FILE_IN_USE = 'AvaNevis could not open or save one of the files it needs. Close other programs that may use it, then retry this recording.';
  const CATALOG_DAMAGED = 'The list of Qwen3-ASR downloads that comes with AvaNevis is damaged. Update AvaNevis, then try again.';

  /** Codes that a job can leave on a recording. Each sentence follows "Transcription failed." */
  const JOB_SENTENCES = {
    PARAKEET_ARTIFACT_INVALID: `Parakeet v3 files are missing or damaged. ${REPAIR_AND_RETRY}`,
    PARAKEET_RUNTIME_INVALID: `The Parakeet v3 runtime is damaged or could not start. ${REPAIR_AND_RETRY}`,
    PARAKEET_CPU_UNAVAILABLE: `Parakeet v3 could not start on the CPU. ${REPAIR_AND_RETRY}`,
    PARAKEET_GPU_UNAVAILABLE: 'Parakeet v3 could not use the NVIDIA GPU, and it does not switch to CPU on its own. Check the GPU driver, then retry, or choose the CPU option in Settings > Transcription.',
    PARAKEET_SELECTION_UNAVAILABLE: 'The Parakeet v3 setup used for this recording is no longer installed. Set up Parakeet v3 again in Settings > Transcription, then retry this recording.',
    PARAKEET_NOT_INSTALLED: 'Parakeet v3 is not set up on this device. Set it up in Settings > Transcription, then retry this recording.',
    PARAKEET_UNSUPPORTED_LANGUAGE: 'Parakeet v3 can’t transcribe the language saved with this recording. It transcribes 25 European languages; existing transcripts stay readable.',
    PARAKEET_UNSUPPORTED_TARGET: 'Parakeet v3 does not run on this computer. It needs 64-bit Windows or Linux, or a Mac with Apple Silicon and macOS 14 or newer.',
    PARAKEET_OUT_OF_MEMORY: 'Parakeet ran out of memory. Close other applications and retry. Your recording and previous transcript are preserved.',
    PARAKEET_INVALID_OUTPUT: `Parakeet v3 did not return a transcript that can be used. ${RETRY_OR_CHANGE}`,
    PARAKEET_GUIDED_NO_WINDOWS: 'Speaker Identification found no speech that Parakeet v3 could use. Retry this recording.',
    PARAKEET_GUIDED_TEMP_FAILED: 'Parakeet v3 could not save its temporary files. Check that the disk has free space, then retry this recording.',

    QWEN3_ASR_ARTIFACT_INVALID: `Qwen3-ASR files are missing or damaged. ${REPAIR_AND_RETRY}`,
    QWEN3_ASR_RUNTIME_INVALID: `The Qwen3-ASR runtime is damaged or could not start. ${REPAIR_AND_RETRY}`,
    QWEN3_ASR_GPU_UNAVAILABLE: 'Qwen3-ASR could not use the GPU, and it does not switch to CPU on its own. Check the GPU driver, then retry, or choose another engine in Settings > Transcription.',
    QWEN3_ASR_SELECTION_UNAVAILABLE: 'The Qwen3-ASR setup used for this recording is no longer available. Set up Qwen3-ASR again in Settings > Transcription, then retry this recording.',
    QWEN3_ASR_UNSUPPORTED_LANGUAGE: 'Qwen3-ASR can’t transcribe the language saved with this recording. To try Parakeet v3, choose it in Settings > Transcription, then retry this recording.',
    QWEN3_ASR_UNSUPPORTED_TARGET: 'Qwen3-ASR does not run on this computer. Choose Parakeet v3 in Settings > Transcription, then retry this recording.',
    QWEN3_ASR_PATH_UNSAFE: `Qwen3-ASR did not start, because its folder for temporary files did not pass a safety check. ${RETRY_OR_CHANGE}`,
    QWEN3_ASR_PROCESS_FAILED: 'Qwen3-ASR stopped before it finished. Close other programs to free memory, then retry this recording. If it fails again, choose another engine in Settings > Transcription.',
    QWEN3_ASR_INVALID_OUTPUT: `Qwen3-ASR did not return a transcript that can be used. ${RETRY_OR_CHANGE}`,

    WHISPER_RETIRED: 'Whisper is no longer included, so transcribe this recording with {engine} instead. Existing transcripts stay readable.',
    STORE_RUNTIME_DOWNLOAD_DISABLED: 'The Microsoft Store version of AvaNevis can’t use this engine. Choose Parakeet v3 in Settings > Transcription, then retry this recording.',
    STORE_BUNDLED_RUNTIME_MISSING: 'A part of AvaNevis is missing or damaged. In Windows Settings, open Apps > Installed apps > AvaNevis > Advanced options and select Repair, then retry this recording.',
    AI_ADDON_SETUP_CANCELLED: 'The check of the transcription engine was stopped before it finished. Retry this recording.',
    PENDING_MEETING_PERSIST_FAILED: 'The request to transcribe was not saved. Check that the disk has free space, then retry this recording.',
    ENOSPC: 'The disk is full. Free some space, then retry this recording.',
    EACCES: FILE_IN_USE,
    EBUSY: FILE_IN_USE,
    EPERM: FILE_IN_USE,
    ENOENT: `A file that the transcription needs was not found. ${REPAIR_AND_RETRY}`,
  };

  /** Codes of a set-up, a repair or a removal. Settings shows them with the text of main. */
  const SETUP_SENTENCES = {
    PARAKEET_PATH_TOO_LONG: 'The folder of AvaNevis has a path that is too long for the Parakeet v3 GPU files. Turn on long paths in Windows, or choose the CPU option in Settings > Transcription.',
    PARAKEET_SETUP_BUSY: 'Parakeet v3 is in use or being set up. Wait until that has finished, then try again.',
    PARAKEET_SETUP_CANCELLED: 'The setup of Parakeet v3 was cancelled. Start it again in Settings > Transcription.',
    QWEN3_ASR_INSUFFICIENT_MEMORY: 'This computer does not have enough memory for this Qwen3-ASR model. Choose a smaller model or Parakeet v3 in Settings > Transcription.',
    QWEN3_ASR_REMOVE_REFUSED: 'Qwen3-ASR could not be removed. Close other programs that may use its files, then try again.',
    QWEN3_ASR_SETUP_BUSY: 'Qwen3-ASR is in use or being set up. Wait until that has finished, then try again.',
    QWEN3_ASR_SETUP_CANCELLED: 'The setup of Qwen3-ASR was cancelled. Start it again in Settings > Transcription.',
    QWEN3_ASR_SETUP_INVALID: 'Qwen3-ASR could not be set up, because its files or its folder did not pass a check. Run Repair in Settings > Transcription.',
    QWEN3_ASR_URL_DISALLOWED: CATALOG_DAMAGED,
    ...Object.fromEntries(['ARCHIVE', 'FILES', 'HASH', 'LICENSE', 'MODELS', 'PATH', 'REVISION', 'RUNTIMES', 'SCHEMA', 'SIZE', 'TARGET', 'URL']
      .map((part) => [`QWEN3_ASR_LOCK_${part}`, CATALOG_DAMAGED])),
  };

  const CANCELLED = 'This transcription was cancelled. The recording is still saved. Retry it when you are ready.';
  /** Codes whose sentence is the whole message, because "Transcription failed." would be untrue before it. */
  const WHOLE_SENTENCES = {
    TRANSCRIPTION_CANCELLED: CANCELLED,
    TRANSCRIPTION_DELETED: 'This recording was deleted before its transcription finished.',
    TRANSCRIPTION_ALREADY_IN_FLIGHT: 'This recording is already being transcribed. Wait until that has finished.',
    STALE_TRANSCRIPTION_ATTEMPT: 'This transcript is already saved.',
  };

  const TRANSCRIPTION_ERROR_SENTENCES = Object.freeze({ ...SETUP_SENTENCES, ...JOB_SENTENCES, ...WHOLE_SENTENCES });

  /**
   * Texts that main stores or throws without a code. `[pattern, sentence]`; without a sentence the text of
   * main is already plain and names the next step, so it stays.
   */
  const KNOWN_TEXTS = [
    [/^Parakeet ran out of memory\. /],
    // It is stored with the old name of the button, so only what is shown has the new one.
    [/^Speaker names or the transcript changed during transcription/, 'Speaker names or the transcript changed during transcription, so nothing was replaced. Select Transcribe again.'],
    [/^Set up (?:Parakeet v3|Qwen3-ASR) in Settings > Transcription first\./],
    [/^This recording was saved to use a graphics card \(GPU\), /],
    [/This recording was made for .+\. To use it, choose .+ in Settings > Transcription, then retry\.$/],
    [/^Audio file was not found\.$/, 'The audio file of this recording was not found. If you moved it, put it back in the recordings folder, then retry this recording.'],
    [/^Transcription request was not saved\.$/, JOB_SENTENCES.PENDING_MEETING_PERSIST_FAILED],
    [/transcription[\w -]* timed out after [^.]+\.$/i, 'It took longer than the time limit and was stopped. Close other programs, then retry this recording. If it fails again, choose another engine in Settings > Transcription.'],
    [/ was terminated because the app is quitting\.$/, 'AvaNevis was closed before the transcription finished. Retry this recording.'],
  ];
  const KNOWN_WHOLE_TEXTS = [
    [/^Cancelled by user\.?$/, CANCELLED],
    [/^A transcription job is already in progress for this meeting\.$/, WHOLE_SENTENCES.TRANSCRIPTION_ALREADY_IN_FLIGHT],
    [/^Meeting was deleted before transcription finished\.$/, WHOLE_SENTENCES.TRANSCRIPTION_DELETED],
    [/^This transcript is already saved\.$/],
  ];

  const OWN_TEXTS = [...KNOWN_WHOLE_TEXTS, ...KNOWN_TEXTS.slice(0, 2)];

  /**
   * `error` is what was stored or thrown. `lead` says what failed and stands before the sentence. `runLabel`
   * names the engine that a Retry would use. Returns `{ code, known, message, details }` as describeError does, and
   * `endedByPerson` when the person cancelled the transcription or deleted the recording.
   */
  function describeTranscriptionError(error, { lead = 'Transcription failed.', runLabel = '' } = {}) {
    const view = describeError(error, {
      sentences: TRANSCRIPTION_ERROR_SENTENCES, texts: [...KNOWN_WHOLE_TEXTS, ...KNOWN_TEXTS], fallback: RETRY_OR_CHANGE,
    });
    const whole = Object.prototype.hasOwnProperty.call(WHOLE_SENTENCES, view.code)
      || KNOWN_WHOLE_TEXTS.some(([pattern]) => pattern.test(rawErrorText(error)));
    const sentence = view.message.replace('{engine}', runLabel || 'a current transcription model');
    return {
      code: view.code,
      known: view.known,
      message: whole ? sentence : `${lead} ${sentence}`,
      // A text of the app that has its own sentence tells nothing more.
      details: OWN_TEXTS.some(([pattern]) => pattern.test(rawErrorText(error))) ? '' : view.details,
      endedByPerson: [CANCELLED, WHOLE_SENTENCES.TRANSCRIPTION_DELETED].includes(view.message),
    };
  }

  return { TRANSCRIPTION_ERROR_SENTENCES, describeTranscriptionError };
}));
