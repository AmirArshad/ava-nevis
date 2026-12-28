// What a person reads about a transcription that failed. A recording stores a code or the raw text of an
// error, and both stay as they are on disk: the sentences are made when the page shows them.

(function initTranscriptionErrorHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./error-message-helpers'), require('./app-repair-helpers'), () => require('./platform-selection-helpers'));
    return;
  }

  // The page loads the platform helpers after this file.
  root.transcriptionErrorHelpers = factory(root.errorMessageHelpers, root.appRepairHelpers, () => root.platformSelectionHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildTranscriptionErrorHelpers({ describeError, rawErrorText }, { MICROSOFT_STORE_ADVICE }, getPlatformHelpers) {
  const RETRY_OR_CHANGE = 'Retry the transcription. If it still fails, choose another engine in Settings > Transcription.';
  const REPAIR_AND_RETRY = 'Open Settings > Transcription, select Repair, then retry the transcription.';
  const repairAfterUpdate = (engine) => `AvaNevis was updated, so ${engine} needs a one-time repair. ${REPAIR_AND_RETRY}`;
  const FILE_IN_USE = 'AvaNevis could not open or save one of the files it needs. Close other programs that may use it, then retry the transcription.';
  const CATALOG_DAMAGED = 'The list of Qwen3-ASR downloads that comes with AvaNevis is damaged. Update AvaNevis, then try again.';

  /** Codes that a job can leave on a recording. Each sentence follows "Transcription failed." */
  const JOB_SENTENCES = {
    PARAKEET_ARTIFACT_INVALID: `Parakeet v3 files are missing or damaged. ${REPAIR_AND_RETRY}`,
    PARAKEET_REPAIR_NEEDED: repairAfterUpdate('Parakeet v3'),
    PARAKEET_RUNTIME_INVALID: `Parakeet v3 is damaged or could not start. ${REPAIR_AND_RETRY}`,
    PARAKEET_CPU_UNAVAILABLE: `Parakeet v3 could not start on the CPU. ${REPAIR_AND_RETRY}`,
    PARAKEET_GPU_UNAVAILABLE: 'Parakeet v3 could not use the NVIDIA GPU and does not switch to CPU on its own. Check the NVIDIA driver and CUDA 13 in Settings > GPU Acceleration, or choose the CPU option in Settings > Transcription. Then retry the transcription.',
    PARAKEET_SELECTION_UNAVAILABLE: 'The Parakeet v3 setup used for this recording is no longer installed. Set up Parakeet v3 in Settings > Transcription, then retry the transcription.',
    PARAKEET_NOT_INSTALLED: 'Parakeet v3 is not set up on this device. Set it up in Settings > Transcription, then retry the transcription.',
    PARAKEET_UNSUPPORTED_LANGUAGE: 'Parakeet v3 can’t transcribe the language saved with this recording. It transcribes 25 European languages; existing transcripts stay readable.',
    PARAKEET_UNSUPPORTED_TARGET: 'Parakeet v3 does not run on this computer. It needs 64-bit Windows or Linux, or a Mac with Apple Silicon and macOS 15 or newer.',
    PARAKEET_OUT_OF_MEMORY: 'Parakeet v3 ran out of memory. Close other programs, then retry the transcription. Your recording is still saved, and any earlier transcript was kept.',
    PARAKEET_INVALID_OUTPUT: `Parakeet v3 did not return a transcript that can be used. ${RETRY_OR_CHANGE}`,
    PARAKEET_GUIDED_NO_WINDOWS: 'Speaker Identification found no speech that Parakeet v3 could use. Retry the transcription.',
    PARAKEET_GUIDED_TEMP_FAILED: 'Parakeet v3 could not save its temporary files. Check that the disk has free space, then retry the transcription.',

    QWEN3_ASR_ARTIFACT_INVALID: `Qwen3-ASR files are missing or damaged. ${REPAIR_AND_RETRY}`,
    QWEN3_ASR_REPAIR_NEEDED: repairAfterUpdate('Qwen3-ASR'),
    QWEN3_ASR_RUNTIME_INVALID: `Qwen3-ASR is damaged or could not start. ${REPAIR_AND_RETRY}`,
    QWEN3_ASR_GPU_UNAVAILABLE: 'Qwen3-ASR could not use the NVIDIA GPU and does not switch to CPU on its own. Check the NVIDIA driver and CUDA 13 in Settings > GPU Acceleration, or choose another engine in Settings > Transcription. Then retry the transcription.',
    QWEN3_ASR_SELECTION_UNAVAILABLE: 'The Qwen3-ASR setup used for this recording is no longer available. Set up Qwen3-ASR in Settings > Transcription, then retry the transcription.',
    QWEN3_ASR_UNSUPPORTED_LANGUAGE: 'Qwen3-ASR can’t transcribe the language saved with this recording. To try Parakeet v3, choose it in Settings > Transcription, then retry the transcription.',
    QWEN3_ASR_UNSUPPORTED_TARGET: 'Qwen3-ASR does not run on this computer. Choose Parakeet v3 in Settings > Transcription, then retry the transcription.',
    QWEN3_ASR_PATH_UNSAFE: `Qwen3-ASR did not start, because its folder for temporary files did not pass a safety check. ${RETRY_OR_CHANGE}`,
    QWEN3_ASR_PROCESS_FAILED: 'Qwen3-ASR stopped before it finished. Close other programs to free memory, then retry the transcription. If it still fails, choose another engine in Settings > Transcription.',
    QWEN3_ASR_INVALID_OUTPUT: `Qwen3-ASR did not return a transcript that can be used. ${RETRY_OR_CHANGE}`,

    WHISPER_RETIRED: 'Whisper is no longer included, so transcribe this recording with {engine} instead. Existing transcripts stay readable.',
    STORE_RUNTIME_DOWNLOAD_DISABLED: 'The Microsoft Store version of AvaNevis can’t use this engine. Choose Parakeet v3 in Settings > Transcription, then retry the transcription.',
    STORE_BUNDLED_RUNTIME_MISSING: `A part of AvaNevis is missing or damaged. ${MICROSOFT_STORE_ADVICE} Then retry the transcription.`,
    MODEL_JOB_STILL_RUNNING: 'A model from an earlier start of AvaNevis is still running and could not be stopped. Restart the computer, then retry the transcription.',
    MODEL_JOB_CHECK_FAILED: 'AvaNevis could not check whether a model from an earlier start is still running. Close other programs using its files, then retry the transcription.',
    AI_ADDON_SETUP_CANCELLED: 'The check of the transcription engine was stopped early. Retry the transcription.',
    PENDING_MEETING_PERSIST_FAILED: 'The request to transcribe was not saved. Check that the disk has free space, then retry the transcription.',
    ENOSPC: 'The disk is full. Free some space, then retry the transcription.',
    EACCES: FILE_IN_USE,
    EBUSY: FILE_IN_USE,
    EPERM: FILE_IN_USE,
    ENOENT: `A file that the transcription needs was not found. ${REPAIR_AND_RETRY}`,
  };

  /** What a Mac says instead: it has no NVIDIA driver, no CUDA, and no CPU option. */
  const MAC_SENTENCES = new Map([
    [JOB_SENTENCES.PARAKEET_GPU_UNAVAILABLE, 'Parakeet v3 could not use this Mac’s GPU. Restart AvaNevis, then retry the transcription.'],
    [JOB_SENTENCES.QWEN3_ASR_GPU_UNAVAILABLE, 'Qwen3-ASR could not use this Mac’s GPU. Restart AvaNevis, then retry the transcription, or choose another engine in Settings > Transcription.'],
  ]);

  /** Codes of a set-up, a repair or a removal. Settings shows them with the text of main. */
  const SETUP_SENTENCES = {
    PARAKEET_PATH_TOO_LONG: 'The AvaNevis folder path is too long for the Parakeet v3 GPU files. Turn on long paths in Windows, or choose the CPU option in Settings > Transcription.',
    PARAKEET_SETUP_BUSY: 'Parakeet v3 is in use or being set up. Wait until that has finished, then try again.',
    PARAKEET_SETUP_CANCELLED: 'Parakeet v3 setup was cancelled. Start it again in Settings > Transcription.',
    QWEN3_ASR_INSUFFICIENT_MEMORY: 'This computer does not have enough memory for this Qwen3-ASR model. Choose a smaller model or Parakeet v3 in Settings > Transcription.',
    QWEN3_ASR_REMOVE_REFUSED: 'Qwen3-ASR could not be removed. Close other programs that may use its files, then try again.',
    QWEN3_ASR_SETUP_BUSY: 'Qwen3-ASR is in use or being set up. Wait until that has finished, then try again.',
    QWEN3_ASR_SETUP_CANCELLED: 'Qwen3-ASR setup was cancelled. Start it again in Settings > Transcription.',
    QWEN3_ASR_SETUP_INVALID: 'Qwen3-ASR could not be set up, because its files or its folder did not pass a check. Run Repair in Settings > Transcription.',
    QWEN3_ASR_URL_DISALLOWED: CATALOG_DAMAGED,
    ...Object.fromEntries(['ARCHIVE', 'FILES', 'HASH', 'LICENSE', 'MODELS', 'PATH', 'REVISION', 'RUNTIMES', 'SCHEMA', 'SIZE', 'TARGET', 'URL']
      .map((part) => [`QWEN3_ASR_LOCK_${part}`, CATALOG_DAMAGED])),
  };

  // A cancel can come too late to say for certain that the transcript from before is in place, so it does not say so.
  const CANCELLED = 'This transcription was cancelled. The recording is still saved. Retry the transcription when you are ready.';
  /** Codes whose sentence is the whole message, because "Transcription failed." would be untrue before it. */
  const WHOLE_SENTENCES = {
    TRANSCRIPTION_CANCELLED: CANCELLED,
    TRANSCRIPTION_DELETED: 'This recording was deleted before its transcription finished.',
    TRANSCRIPTION_ALREADY_IN_FLIGHT: 'This recording is already being transcribed. Wait until that has finished.',
    STALE_TRANSCRIPTION_ATTEMPT: 'This transcript is already saved.',
  };

  const TRANSCRIPTION_ERROR_SENTENCES = Object.freeze({ ...SETUP_SENTENCES, ...JOB_SENTENCES, ...WHOLE_SENTENCES });

  /**
   * Texts that main stores without a code, or throws: a code does not pass from main to the page.
   * `[pattern, sentence]`; without a sentence the text of main is already plain and names the next step, so it
   * stays. Main also matches or stores some of these texts, so a new sentence here never means a new text there.
   */
  const KNOWN_TEXTS = [
    [/^Parakeet ran out of memory\. /, JOB_SENTENCES.PARAKEET_OUT_OF_MEMORY],
    [/^Speaker names or the transcript changed during transcription/, 'Speaker names or the transcript changed during transcription, so nothing was replaced. Select Retry transcription.'],
    [/^Set up (?:Parakeet v3|Qwen3-ASR) in Settings > Transcription first\./],
    [/^This recording was saved to use a graphics card \(GPU\), /],
    [/\bThis recording was made for /],
    [/^A model from an earlier start of AvaNevis /, JOB_SENTENCES.MODEL_JOB_STILL_RUNNING],
    [/^AvaNevis could not check whether a model from an earlier start is still running\. /, JOB_SENTENCES.MODEL_JOB_CHECK_FAILED],
    [/^Audio file was not found\.$/, 'The audio file for this recording could not be found. It may have been moved or deleted. If it was moved, put it back in the recordings folder, then retry the transcription.'],
    [/^Transcription request was not saved\.$/, JOB_SENTENCES.PENDING_MEETING_PERSIST_FAILED],
    [/transcription[\w -]* (?:timed out after [^.]+|deadline expired)\.$/i, 'Transcription took too long and was stopped. Close other programs, then retry the transcription. If it still fails, choose another engine in Settings > Transcription.'],
    [/ was (?:terminated|skipped) because the app is quitting\.$/, 'AvaNevis was closed before the transcription finished. Retry the transcription.'],
    [/^Audio file must be in the recordings directory\.$/, 'This recording points to an audio file outside the recordings folder, so AvaNevis can’t use it.'],
    [/^Meeting transcript file was not found\.$/, 'The transcript file for this recording could not be found. It may have been moved or deleted. If it was moved, put it back in the recordings folder, then retry the transcription.'],
    [/^Meeting transcript must be a Markdown file in the recordings directory\.$/, 'This recording points to a transcript file outside the recordings folder, so AvaNevis can’t use it.'],
    [/^Meeting is missing audio or transcript path\.$/, 'AvaNevis does not know where the audio file or the transcript file of this recording is, so it can’t transcribe it.'],
    [/^Meeting not found(?:\.|: \S+)$/, 'This recording is no longer in History.'],

    // The first pattern that fits counts, so a mismatch stands before the damaged files of the same engine.
    [/^(?:Whisper has been replaced by |Saved Whisper selection )/, JOB_SENTENCES.WHISPER_RETIRED],
    [/^(?:Parakeet|Qwen3-ASR) (?:setup|verification|validation) was cancelled\.$/, JOB_SENTENCES.AI_ADDON_SETUP_CANCELLED],
    [/^Parakeet (?:requires (?:Apple Silicon|macOS|Windows|Linux) |is not available on )/, JOB_SENTENCES.PARAKEET_UNSUPPORTED_TARGET],
    [/^Parakeet v3 transcribes 25 European languages /, JOB_SENTENCES.PARAKEET_UNSUPPORTED_LANGUAGE],
    [/^Set up Parakeet before transcribing\.$/, JOB_SENTENCES.PARAKEET_NOT_INSTALLED],
    [/^(?:The Parakeet GPU is unavailable |Parakeet requires its GPU runtime\.|NVIDIA CUDA 13 Toolkit .* required for Parakeet )/, JOB_SENTENCES.PARAKEET_GPU_UNAVAILABLE],
    [/^(?:(?:The exact saved|Exact saved|Saved|Requested|Unsupported) Parakeet |.* does not match the (?:installed Parakeet revision|requested device)\.$)/, JOB_SENTENCES.PARAKEET_SELECTION_UNAVAILABLE],
    [/^Parakeet needs Repair after /, JOB_SENTENCES.PARAKEET_REPAIR_NEEDED],
    [/^Parakeet (?:install is missing |model files |pinned file |file content )/, JOB_SENTENCES.PARAKEET_ARTIFACT_INVALID],
    [/^(?:(?:The |Bundled )?Parakeet (?:CPU )?runtime |Parakeet could not |(?:Store )?Parakeet requires an isolated |A timed-out Parakeet child )/, JOB_SENTENCES.PARAKEET_RUNTIME_INVALID],
    [/^Parakeet (?:returned invalid |candidate transcript |temporary directory path )/, JOB_SENTENCES.PARAKEET_INVALID_OUTPUT],
    [/^Speaker Identification produced no usable transcription windows\.$/, JOB_SENTENCES.PARAKEET_GUIDED_NO_WINDOWS],
    [/^Could not create speaker-guided turns directory\.$/, JOB_SENTENCES.PARAKEET_GUIDED_TEMP_FAILED],
    [/^Qwen3-ASR (?:requires (?:Apple Silicon|macOS|Windows|Linux) |is not available on )/, JOB_SENTENCES.QWEN3_ASR_UNSUPPORTED_TARGET],
    [/^Qwen3-ASR runtime downloads are not available in Microsoft Store builds\.$/, JOB_SENTENCES.STORE_RUNTIME_DOWNLOAD_DISABLED],
    [/^Qwen3-ASR does not support the requested language\.$/, JOB_SENTENCES.QWEN3_ASR_UNSUPPORTED_LANGUAGE],
    [/^Qwen3-ASR (?:(?:CUDA|Metal) acceleration |could not use the graphics card )/, JOB_SENTENCES.QWEN3_ASR_GPU_UNAVAILABLE],
    [/^(?:(?:The exact saved|Exact saved|Saved|Unknown|Unsupported) Qwen3-ASR |Qwen3-ASR (?:artifact revision|boundary policy|runtime) does not match )/, JOB_SENTENCES.QWEN3_ASR_SELECTION_UNAVAILABLE],
    [/^Qwen3-ASR needs Repair after /, JOB_SENTENCES.QWEN3_ASR_REPAIR_NEEDED],
    [/^Qwen3-ASR model /, JOB_SENTENCES.QWEN3_ASR_ARTIFACT_INVALID],
    [/^Qwen3-ASR (?:runtime |validation returned )/, JOB_SENTENCES.QWEN3_ASR_RUNTIME_INVALID],
    [/^Qwen3-ASR (?:job )?temp directory /, JOB_SENTENCES.QWEN3_ASR_PATH_UNSAFE],
    [/^(?:Qwen3-ASR (?:returned invalid |candidate transcript )|Invalid candidate captions path\.$)/, JOB_SENTENCES.QWEN3_ASR_INVALID_OUTPUT],
  ];
  const KNOWN_WHOLE_TEXTS = [
    [/^(?:Cancelled by user\.?|Parakeet transcription was cancelled\.)$/, CANCELLED],
    [/^A transcription job is already in progress for this meeting\.$/, WHOLE_SENTENCES.TRANSCRIPTION_ALREADY_IN_FLIGHT],
    [/^Meeting was deleted before transcription finished\.$/, WHOLE_SENTENCES.TRANSCRIPTION_DELETED],
    [/^This transcript is already saved\.$/],
  ];

  // Main adds this to a refusal whose own words vary, so only the ending is shown in other words.
  const MADE_FOR_ENGINE_RE = /(\bThis recording was made for .+\. To use it, choose .+ in Settings > Transcription), then retry\.$/;

  const OWN_TEXTS = [...KNOWN_WHOLE_TEXTS, ...KNOWN_TEXTS.slice(0, 2)];

  /**
   * `error` is what was stored or thrown. `lead` says what failed and stands before the sentence. `runLabel`
   * names the engine that the next transcription would use, `platform` the system it runs on. Returns
   * `{ code, known, message, details }` as describeError does, and `endedByPerson` when the person cancelled the
   * transcription or deleted the recording.
   */
  function describeTranscriptionError(error, {
    lead = 'Transcription failed.', runLabel = '',
    platform = getPlatformHelpers().inferRendererHostFamily(typeof navigator === 'undefined' ? '' : navigator.platform),
  } = {}) {
    const view = describeError(error, {
      sentences: TRANSCRIPTION_ERROR_SENTENCES, texts: [...KNOWN_WHOLE_TEXTS, ...KNOWN_TEXTS], fallback: RETRY_OR_CHANGE,
    });
    const whole = Object.prototype.hasOwnProperty.call(WHOLE_SENTENCES, view.code)
      || KNOWN_WHOLE_TEXTS.some(([pattern]) => pattern.test(rawErrorText(error)));
    const said = (platform === 'darwin' && MAC_SENTENCES.get(view.message)) || view.message;
    const shown = said.replace(MADE_FOR_ENGINE_RE, '$1, then retry the transcription.');
    const sentence = shown.replace('{engine}', runLabel || 'a current transcription model');
    const isOwnText = OWN_TEXTS.some(([pattern]) => pattern.test(rawErrorText(error)));
    return {
      code: view.code,
      known: view.known,
      message: whole ? sentence : `${lead} ${sentence}`,
      // A text of the app that has its own sentence tells nothing more.
      details: isOwnText ? '' : (view.details || (shown === said ? '' : said)),
      endedByPerson: [CANCELLED, WHOLE_SENTENCES.TRANSCRIPTION_DELETED].includes(view.message),
    };
  }

  return { TRANSCRIPTION_ERROR_SENTENCES, describeTranscriptionError };
}));
