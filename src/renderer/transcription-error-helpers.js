// What a person reads about a transcription that failed. A recording stores a code or the raw text of an
// error, and both stay as they are on disk: the sentences are made when the page shows them.

(function initTranscriptionErrorHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./error-message-helpers'), require('./app-repair-helpers'), () => require('./platform-selection-helpers'));
    return;
  }

  // The page loads the platform helpers after this file.
  root.transcriptionErrorHelpers = factory(root.errorMessageHelpers, root.appRepairHelpers, () => root.platformSelectionHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildTranscriptionErrorHelpers({ DOWNLOAD_FAULT_TEXTS, describeError, rawErrorText }, { MICROSOFT_STORE_ADVICE, getAppRepairAdvice, isStoreVersion }, getPlatformHelpers) {
  /** Sentences that several engines share. */
  function buildSharedSentences(repairAndRetry) {
    const REPAIR_AFTER_UPDATE = 'Speech files need a one-time repair after updating. Repair them in Settings > Transcription, then retry.';
    const FILES_DAMAGED = `Speech files are missing or damaged. ${repairAndRetry}`;
    const NOT_SET_UP = 'Speech files aren’t set up yet. Set them up, then retry.';
    const DID_NOT_START = 'Transcription couldn’t start. Repair speech files in Settings > Transcription, then retry.';
    const STOPPED_EARLY = 'Transcription stopped early. Close other apps to free memory, then retry.';
    const UNUSABLE = 'Transcription gave an unusable result. Retry, or choose another model.';
    const SELECTION_GONE = 'The saved speech setup is gone. Set it up in Settings > Transcription, then retry.';
    const OTHER_LANGUAGE = 'This setup can’t transcribe the saved language. Select Choose another model.';
    const TEMP_UNSAFE = 'The temporary folder failed a safety check. Retry, or choose another model.';
    return {
      REPAIR_AFTER_UPDATE, FILES_DAMAGED, NOT_SET_UP, DID_NOT_START, STOPPED_EARLY, UNUSABLE, SELECTION_GONE, OTHER_LANGUAGE, TEMP_UNSAFE,
    };
  }

  // The open recording and the menu of its row have this button after a failure.
  const RETRY_OR_CHANGE = 'Retry the transcription. If it still fails, select Choose another model.';
  const REPAIR_AND_RETRY = 'Repair them in Settings > Transcription, then retry.';
  const {
    REPAIR_AFTER_UPDATE, FILES_DAMAGED, NOT_SET_UP, DID_NOT_START, STOPPED_EARLY, UNUSABLE, SELECTION_GONE, OTHER_LANGUAGE, TEMP_UNSAFE,
  } = buildSharedSentences(REPAIR_AND_RETRY);
  const FILE_IN_USE = 'A needed file couldn’t be opened or saved. Close other apps, then retry.';
  const CATALOG_DAMAGED = 'The app’s download list is damaged. Update AvaNevis and try again.';

  /** The sentences of TinyASR: `job` and `setup` by code, `texts` for what main throws without one, `engine` for a set-up. */
  function buildTinyAsrErrorTexts() {
    const job = {
      TINYASR_NOT_INSTALLED: NOT_SET_UP,
      TINYASR_ARTIFACT_INVALID: FILES_DAMAGED,
      TINYASR_RUNTIME_INVALID: DID_NOT_START,
      TINYASR_PROGRAM_INVALID: 'A part of AvaNevis is missing or damaged. {repairApp} Then retry the transcription.',
      TINYASR_SELECTION_UNAVAILABLE: 'The model chosen for this recording isn’t in this version of AvaNevis. Retry to use the current one.',
      TINYASR_UNSUPPORTED_LANGUAGE: OTHER_LANGUAGE,
      TINYASR_LANGUAGE_REQUIRED: 'No language is saved for this recording. Select Choose another model, then choose the language.',
      TINYASR_AUDIO_INVALID: 'Couldn’t read this recording’s audio. Check that it plays and the disk has space, then retry.',
      TINYASR_PATH_UNSAFE: TEMP_UNSAFE,
      TINYASR_PROCESS_FAILED: STOPPED_EARLY,
      TINYASR_INVALID_OUTPUT: UNUSABLE,
    };
    return {
      job,
      setup: {
        TINYASR_REMOVE_REFUSED: 'TinyASR could not be removed. Close other programs that may use its files, then try again.',
        TINYASR_SETUP_BUSY: 'TinyASR is in use or being set up. Wait until that has finished, then try again.',
        TINYASR_SETUP_INVALID: 'TinyASR could not be set up, because its files or its folder did not pass a check. Run Repair in Settings > Transcription.',
      },
      engine: {
        TINYASR_NOT_INSTALLED: 'Its files are not on this computer. Select Download.',
        TINYASR_AUDIO_INVALID: 'Its test did not give a result that can be used. Try again.',
        TINYASR_INVALID_OUTPUT: 'Its test did not give a result that can be used. Try again.',
        TINYASR_PATH_UNSAFE: 'Its folder for temporary files did not pass a safety check. Restart the computer, then try again.',
        TINYASR_PROCESS_FAILED: 'Its test stopped early. Close other programs to free memory, then try again.',
        TINYASR_PROGRAM_INVALID: 'A part of AvaNevis is missing or damaged. {repairApp}',
        TINYASR_REMOVE_REFUSED: 'Close other programs that may use its files, then try again.',
        TINYASR_SELECTION_UNAVAILABLE: 'This version of AvaNevis does not have this model. Update AvaNevis, then try again.',
        TINYASR_SETUP_INVALID: 'Its folder or its files did not pass a check. Restart AvaNevis, then try again.',
      },
      texts: [
        [/^TinyASR does not support the requested language\.$/, job.TINYASR_UNSUPPORTED_LANGUAGE],
        [/^TinyASR cannot detect the language, /, job.TINYASR_LANGUAGE_REQUIRED],
        [/^(?:Exact saved|Saved|Unknown) TinyASR /, job.TINYASR_SELECTION_UNAVAILABLE],
        [/^The TinyASR program that ships with AvaNevis /, job.TINYASR_PROGRAM_INVALID],
        [/^TinyASR model is not on this (?:device|computer)\.$/, job.TINYASR_NOT_INSTALLED],
        [/^TinyASR model /, job.TINYASR_ARTIFACT_INVALID],
        [/^TinyASR (?:runtime |validation returned )/, job.TINYASR_RUNTIME_INVALID],
        [/^TinyASR (?:job )?temp directory /, job.TINYASR_PATH_UNSAFE],
        [/^TinyASR returned invalid /, job.TINYASR_INVALID_OUTPUT],
      ],
    };
  }

  const TINYASR = buildTinyAsrErrorTexts();

  /** Codes that a job can leave on a recording. Which model it was stands in Details. */
  const JOB_SENTENCES = {
    PARAKEET_ARTIFACT_INVALID: FILES_DAMAGED,
    PARAKEET_REPAIR_NEEDED: REPAIR_AFTER_UPDATE,
    PARAKEET_RUNTIME_INVALID: DID_NOT_START,
    PARAKEET_CPU_UNAVAILABLE: 'Transcription couldn’t start on the processor. Repair speech files in Settings > Transcription, then retry.',
    PARAKEET_GPU_UNAVAILABLE: 'Couldn’t use the NVIDIA card. Update the driver and restart, or switch to processor in Settings, then retry.',
    PARAKEET_SELECTION_UNAVAILABLE: SELECTION_GONE,
    PARAKEET_NOT_INSTALLED: NOT_SET_UP,
    PARAKEET_UNSUPPORTED_LANGUAGE: OTHER_LANGUAGE,
    PARAKEET_UNSUPPORTED_TARGET: 'Transcription needs 64-bit Windows or Linux.',
    PARAKEET_OUT_OF_MEMORY: 'Ran out of memory. Close other apps and retry. Your recording is still saved, and any earlier transcript was kept.',
    PARAKEET_INVALID_OUTPUT: UNUSABLE,
    PARAKEET_GUIDED_NO_WINDOWS: 'Speaker Identification found no usable speech. Retry the transcription.',
    PARAKEET_GUIDED_TEMP_FAILED: 'Couldn’t save temporary files. Check free disk space, then retry.',

    QWEN3_ASR_ARTIFACT_INVALID: FILES_DAMAGED,
    QWEN3_ASR_REPAIR_NEEDED: REPAIR_AFTER_UPDATE,
    QWEN3_ASR_RUNTIME_INVALID: DID_NOT_START,
    QWEN3_ASR_GPU_UNAVAILABLE: 'Couldn’t use the NVIDIA card. Update the driver and restart, then retry. Or select Choose another model.',
    QWEN3_ASR_SELECTION_UNAVAILABLE: SELECTION_GONE,
    QWEN3_ASR_UNSUPPORTED_LANGUAGE: OTHER_LANGUAGE,
    QWEN3_ASR_UNSUPPORTED_TARGET: 'This model doesn’t run on this computer. Select Choose another model.',
    QWEN3_ASR_PATH_UNSAFE: TEMP_UNSAFE,
    QWEN3_ASR_PROCESS_FAILED: STOPPED_EARLY,
    QWEN3_ASR_INVALID_OUTPUT: UNUSABLE,

    ...TINYASR.job,

    WHISPER_RETIRED: 'Whisper was retired. Retry to transcribe with {engine}. Existing transcripts stay readable.',
    STORE_RUNTIME_DOWNLOAD_DISABLED: 'The Microsoft Store version can’t use this model. Select Choose another model.',
    STORE_BUNDLED_RUNTIME_MISSING: `A part of AvaNevis is missing or damaged. ${MICROSOFT_STORE_ADVICE} Then retry the transcription.`,
    MODEL_JOB_STILL_RUNNING: 'Earlier AI work is still running. Restart your computer, then retry.',
    MODEL_JOB_CHECK_FAILED: 'Couldn’t check for earlier AI work. Close apps that use AvaNevis files, then retry.',
    RECORDING_PARTLY_READABLE: 'Damaged audio would leave gaps, so the existing transcript was kept.',
    AI_ADDON_SETUP_CANCELLED: 'The transcription check was stopped early. Retry the transcription.',
    PENDING_MEETING_PERSIST_FAILED: 'The request to transcribe was not saved. Check free disk space, then retry.',
    ENOSPC: 'The disk is full. Free some space, then retry.',
    ...Object.fromEntries(['EACCES', 'EBUSY', 'EPERM'].map((code) => [code, FILE_IN_USE])),
    ENOENT: 'A needed file was not found. Repair speech files in Settings > Transcription, then retry.',
  };

  /** Only the Store version uses the CUDA that a person installs; the direct version downloads its own. */
  const STORE_GPU_CHECK = 'Check the driver, CUDA 13 and cuDNN 9 in Settings > GPU Acceleration';
  const STORE_SENTENCES = new Map([JOB_SENTENCES.PARAKEET_GPU_UNAVAILABLE, JOB_SENTENCES.QWEN3_ASR_GPU_UNAVAILABLE]
    .map((sentence) => [sentence, sentence.replace('Update the driver and restart', STORE_GPU_CHECK)]));

  const MAC_SENTENCES = buildMacSentences();
  /** What a Mac says instead: it has no NVIDIA driver, no CUDA, and no CPU option. */
  function buildMacSentences() {
    return new Map([
      [JOB_SENTENCES.PARAKEET_UNSUPPORTED_TARGET, 'Transcription needs Apple Silicon and macOS 15 or newer.'],
      [JOB_SENTENCES.PARAKEET_GPU_UNAVAILABLE, 'Couldn’t use this Mac’s graphics. Restart AvaNevis, then retry.'],
      [JOB_SENTENCES.QWEN3_ASR_GPU_UNAVAILABLE, 'Couldn’t use this Mac’s graphics. Restart AvaNevis, then retry. Or select Choose another model.'],
    ]);
  }

  /** Codes of a set-up, a repair or a removal. Settings shows them with the text of main. */
  const SETUP_SENTENCES = {
    PARAKEET_PATH_TOO_LONG: 'The AvaNevis folder path is too long for graphics files. Switch to processor in Settings > Transcription.',
    PARAKEET_SETUP_BUSY: 'Parakeet v3 is in use or being set up. Wait until that has finished, then try again.',
    PARAKEET_SETUP_CANCELLED: 'Parakeet v3 setup was cancelled. Start it again in Settings > Transcription.',
    QWEN3_ASR_INSUFFICIENT_MEMORY: 'This computer does not have enough memory for this model. Choose a smaller one in Settings > Transcription.',
    QWEN3_ASR_REMOVE_REFUSED: 'Qwen3-ASR could not be removed. Close other programs that may use its files, then try again.',
    QWEN3_ASR_SETUP_BUSY: 'Qwen3-ASR is in use or being set up. Wait until that has finished, then try again.',
    QWEN3_ASR_SETUP_CANCELLED: 'Qwen3-ASR setup was cancelled. Start it again in Settings > Transcription.',
    QWEN3_ASR_SETUP_INVALID: 'Qwen3-ASR could not be set up, because its files or its folder did not pass a check. Run Repair in Settings > Transcription.',
    ...TINYASR.setup,
    QWEN3_ASR_URL_DISALLOWED: CATALOG_DAMAGED,
    ...Object.fromEntries(['ARCHIVE', 'FILES', 'HASH', 'LICENSE', 'MODELS', 'PATH', 'REVISION', 'RUNTIMES', 'SCHEMA', 'SIZE', 'TARGET', 'URL']
      .map((part) => [`QWEN3_ASR_LOCK_${part}`, CATALOG_DAMAGED])),
  };

  // A cancel can come too late to say for certain that the transcript from before is in place, so it does not say so.
  const CANCELLED = 'Transcription cancelled. Your recording is still saved. Retry anytime.';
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
    [/^Speaker names or the transcript changed during transcription/, 'Speaker names or the transcript changed during transcription, so nothing was replaced. Select Retry.'],
    [/^Set up (?:Parakeet v3|Qwen3-ASR) in Settings > Transcription first\./],
    [/^(?:Set up|Repair) TinyASR .+ in Settings > Transcription first\./],
    [/^Parakeet v3 is not ready on the NVIDIA graphics card\. /],
    [/^This recording was saved to use a graphics card \(GPU\), /],
    [/\bThis recording was made for /],
    [/^A model from an earlier start of AvaNevis /, JOB_SENTENCES.MODEL_JOB_STILL_RUNNING],
    [/^AvaNevis could not check whether a model from an earlier start is still running\. /, JOB_SENTENCES.MODEL_JOB_CHECK_FAILED],
    [/^Only a part of this recording can be read, /, JOB_SENTENCES.RECORDING_PARTLY_READABLE],
    [/^Audio file was not found\.$/, 'Audio file not found. It may have been moved or deleted. If you moved it, put it back in the recordings folder, then retry.'],
    [/^Transcription request was not saved\.$/, JOB_SENTENCES.PENDING_MEETING_PERSIST_FAILED],
    [/transcription[\w -]* (?:timed out after [^.]+|deadline expired)\.$/i, 'Transcription timed out. Close other apps and retry, or choose another model.'],
    [/ was (?:terminated|skipped) because the app is quitting\.$/, 'AvaNevis was closed before the transcription finished. Retry the transcription.'],
    [/^Audio file must be in the recordings directory\.$/, 'This recording points to an audio file outside the recordings folder, so AvaNevis can’t use it.'],
    [/^Meeting transcript file was not found\.$/, 'Transcript file not found. It may have been moved or deleted. If you moved it, put it back in the recordings folder, then retry.'],
    [/^Meeting transcript must be a Markdown file in the recordings directory\.$/, 'This recording points to a transcript file outside the recordings folder, so AvaNevis can’t use it.'],
    [/^Meeting is missing audio or transcript path\.$/, 'AvaNevis does not know where the audio file or the transcript file of this recording is, so it can’t transcribe it.'],
    [/^Meeting not found(?:\.|: \S+)$/, 'This recording is no longer in Library.'],

    // The first pattern that fits counts, so a mismatch stands before the damaged files of the same engine.
    [/^(?:Whisper has been replaced by |Saved Whisper selection )/, JOB_SENTENCES.WHISPER_RETIRED],
    [/^(?:Parakeet|Qwen3-ASR|TinyASR) (?:setup|verification|validation) was cancelled\.$/, JOB_SENTENCES.AI_ADDON_SETUP_CANCELLED],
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
    [/^Qwen3-ASR (?:returned invalid |candidate transcript )/, JOB_SENTENCES.QWEN3_ASR_INVALID_OUTPUT],
    ...TINYASR.texts,
  ];
  const KNOWN_WHOLE_TEXTS = [
    [/^(?:Cancelled by user\.?|Parakeet transcription was cancelled\.)$/, CANCELLED],
    [/^A transcription job is already in progress for this meeting\.$/, WHOLE_SENTENCES.TRANSCRIPTION_ALREADY_IN_FLIGHT],
    [/^Meeting was deleted before transcription finished\.$/, WHOLE_SENTENCES.TRANSCRIPTION_DELETED],
    [/^This transcript is already saved\.$/],
  ];

  // Earlier versions stored this at the end of a refusal, and the choice in Settings is no longer the way.
  const MADE_FOR_ENGINE_RE = /(\bThis recording was made for (.+)\. To use it, )choose .+ in Settings > Transcription, then retry\.$/;

  const OWN_TEXTS = [...KNOWN_WHOLE_TEXTS, ...KNOWN_TEXTS.slice(0, 2), KNOWN_TEXTS.find(([, said]) => said === JOB_SENTENCES.RECORDING_PARTLY_READABLE)];

  function sayInWindow(sentence) {
    // The Retranscribe window has the models above and no "Retry" or "Choose another model", so it names neither.
    return [
      [/select Choose another model, then (.+)\.$/, 'choose $1 above.'],
      [/Or select Choose another model\./g, 'Or choose another model above.'],
      [/Select Choose another model/g, 'Choose another model above'],
      [/select Choose another model/g, 'choose another model above'],
      [/Select Retry\./g, 'Try again.'],
      [/Retry the transcription/g, 'Try again'],
      [/Retry, or choose another model\./g, 'Try again, or choose another model above.'],
      [/Retry anytime\./g, 'Try again anytime.'],
      [/Retry to /g, 'Try again to '],
      [/then retry\./g, 'then try again.'],
      [/and retry\b/g, 'and try again'],
      [/retry the transcription/g, 'try again'],
    ].reduce((text, [pattern, words]) => text.replace(pattern, words), sentence);
  }
  const getHostFamily = () => getPlatformHelpers().inferRendererHostFamily(typeof navigator === 'undefined' ? '' : navigator.platform);

  /**
   * `error` is what was stored or thrown. `lead` stands before the sentence. `runLabel` names the engine that would run
   * next, `missingModel` says what a TinyASR model that is not there needs, `platform` is the system it runs on. Returns
   * `{ code, known, message, details }` as describeError does, and `endedByPerson` when the person cancelled the
   * transcription or deleted the recording.
   */
  function describeTranscriptionError(error, {
    lead = 'Transcription failed.', runLabel = '', missingModel = '',
    platform = getHostFamily(), isStoreBuild = isStoreVersion(), inWindow = false,
  } = {}) {
    const view = describeError(error, {
      sentences: TRANSCRIPTION_ERROR_SENTENCES, texts: [...KNOWN_WHOLE_TEXTS, ...KNOWN_TEXTS], fallback: RETRY_OR_CHANGE,
    });
    const whole = Object.prototype.hasOwnProperty.call(WHOLE_SENTENCES, view.code)
      || KNOWN_WHOLE_TEXTS.some(([pattern]) => pattern.test(rawErrorText(error)));
    const said = (platform === 'darwin' && MAC_SENTENCES.get(view.message))
      || (isStoreBuild && STORE_SENTENCES.get(view.message)) || view.message;
    const shown = said.replace(MADE_FOR_ENGINE_RE, '$1select Choose another model, then $2.');
    const { TINYASR_NOT_INSTALLED, TINYASR_ARTIFACT_INVALID } = TINYASR.job;
    const sentence = ([TINYASR_NOT_INSTALLED, TINYASR_ARTIFACT_INVALID].includes(view.message) && missingModel) || shown.replace('{engine}', runLabel || 'a current transcription model')
      .replace('{repairApp}', () => getAppRepairAdvice());
    const isOwnText = OWN_TEXTS.some(([pattern]) => pattern.test(rawErrorText(error)));
    return {
      code: view.code,
      known: view.known,
      message: (inWindow ? sayInWindow : String)(whole || !lead ? sentence : `${lead} ${sentence}`),
      // A text of the app that has its own sentence tells nothing more.
      details: isOwnText ? '' : (view.details || (shown === said ? '' : said)),
      endedByPerson: [CANCELLED, WHOLE_SENTENCES.TRANSCRIPTION_DELETED].includes(view.message),
    };
  }

  const ENGINE_CANCEL_CODES = ['AI_ADDON_SETUP_CANCELLED', 'PARAKEET_SETUP_CANCELLED', 'QWEN3_ASR_SETUP_CANCELLED'];
  const ENGINE_LABELS = { parakeet: 'Parakeet v3', 'qwen3-asr': 'Qwen3-ASR', tinyasr: 'TinyASR', 'language-detector': 'The language check' }; // The last by its model ID.
  /** What did not happen. An action that is not listed has no such sentence, for a place that already says it. */
  const ENGINE_LEADS = {
    install: '{engine} was not set up.',
    repair: '{engine} was not repaired.',
    validate: 'The check of {engine} did not succeed.',
    remove: '{engine} was not removed.',
    status: 'AvaNevis could not check {engine}.',
  };
  const ENGINE_FALLBACK = 'Try again. If it still fails, restart AvaNevis.';
  const DOWNLOAD_AGAIN = 'The downloaded files did not pass a check, so they were not used. Try again.';
  const NOT_STARTED = 'It could not start on this computer. Restart AvaNevis, then try again.';

  /** Why, and what to do. The text of main counts before its code, because it often knows more. */
  const ENGINE_TEXTS = [
    ...DOWNLOAD_FAULT_TEXTS,
    // Main could not read how old the GPU is, which says nothing about its age.
    [/could not be verified as compatible|GPU (?:status could not be checked|check failed)\.$|^(?:The NVIDIA GPU could not be checked|NVIDIA GPU and CUDA readiness have not)/, 'Couldn’t check the NVIDIA card. Restart your computer and try again.{orCpu}'],
    [/is older than CUDA 13 supports|is not supported by CUDA 13|requires a Turing or newer/, 'It needs a GTX 16, RTX 20 or newer NVIDIA card (Turing or newer).{orCpu}'],
    [/NVIDIA driver .*(?:is too old|does not support CUDA 13)/, 'The NVIDIA driver is too old. Update it, restart your computer and try again.'],
    [/^No NVIDIA GPU /, 'No NVIDIA GPU was found.{orCpu}'],
    [/timed out|did not end in time|deadline/i, 'It took too long and was stopped. Close other programs, then try again.'],
    [/^An earlier Parakeet (?:model|runtime) is installed\./, 'AvaNevis was updated, so {engine} needs a one-time repair. Select Repair.'],
    [/is not in the pinned catalog|^Unknown transcription engine/, 'This version of AvaNevis does not know it. Update AvaNevis, then try again.'],
    [/^Wait for active transcription or setup work to finish /, 'It is in use or being set up. Wait until that has finished, then try again.'],
    [/^(?:The Parakeet runtime that ships with AvaNevis |The Qwen3-ASR runtime that ships |The TinyASR program that ships )/, 'A part of AvaNevis is missing or damaged. {repairApp}'],
  ];

  const BUSY = 'A transcription engine is in use or being set up. Wait until that has finished, then try again.';
  const ENGINE_CODES = {
    PARAKEET_NOT_INSTALLED: 'It is not set up on this computer. Set it up in Settings > Transcription.',
    PARAKEET_SELECTION_UNAVAILABLE: 'This version of it is not available for this computer. Choose another one in Settings > Transcription.',
    PARAKEET_OUT_OF_MEMORY: 'This computer ran out of memory. Close other programs, then try again.',
    PARAKEET_PATH_TOO_LONG: 'The AvaNevis folder path is too long for graphics files. Switch to processor in Settings > Transcription.',
    PARAKEET_SETUP_BUSY: BUSY,
    PARAKEET_DOWNLOAD_CONSENT_REQUIRED: 'More files are needed, but their size is not known, so nothing was downloaded. Restart AvaNevis, then try again.',
    PARAKEET_INVALID_OUTPUT: 'Its test did not give a result that can be used. Try again.',
    QWEN3_ASR_INSUFFICIENT_MEMORY: 'This computer does not have enough memory for this model. Choose a smaller one.',
    QWEN3_ASR_INVALID_OUTPUT: 'Its test did not give a result that can be used. Try again.',
    QWEN3_ASR_PATH_UNSAFE: 'Its folder for temporary files did not pass a safety check. Restart the computer, then try again.',
    QWEN3_ASR_PROCESS_FAILED: 'Its test stopped early. Close other programs to free memory, then try again.',
    QWEN3_ASR_REMOVE_REFUSED: 'Close other programs that may use its files, then try again.',
    QWEN3_ASR_SELECTION_UNAVAILABLE: 'This version of it is not available for this computer. Choose another one in Settings > Transcription.',
    QWEN3_ASR_SETUP_BUSY: BUSY,
    QWEN3_ASR_SETUP_INVALID: 'Its folder or its files did not pass a check. Restart AvaNevis, then try again.',
    ...TINYASR.engine,
    TINYASR_SETUP_BUSY: BUSY,
    STORE_RUNTIME_DOWNLOAD_DISABLED: 'The Microsoft Store version of AvaNevis can’t download this engine. Use Parakeet v3 instead.',
    STORE_BUNDLED_RUNTIME_MISSING: 'A part of AvaNevis is missing or damaged. {repairApp}',
    QUIT_IN_PROGRESS: 'AvaNevis was closing. Open it again, then try again.',
    UNKNOWN_ENGINE: 'This version of AvaNevis does not know it. Update AvaNevis, then try again.',
    MODEL_JOB_STILL_RUNNING: 'A model from an earlier start of AvaNevis is still running and could not be stopped. Restart the computer, then try again.',
    MODEL_JOB_CHECK_FAILED: 'AvaNevis could not check whether a model from an earlier start is still running. Restart the computer, then try again.',
    GPU_RUNTIME_ACTION_BUSY: BUSY,
  };
  const REPAIR_FILES = 'Its files are missing or damaged. Select Repair.';
  // The same code is about fresh downloads during a set-up, and about the installed files otherwise.
  const INSTALLED_CODES = {
    PARAKEET_ARTIFACT_INVALID: REPAIR_FILES,
    PARAKEET_REPAIR_NEEDED: 'AvaNevis was updated, so {engine} needs a one-time repair. Select Repair.',
    PARAKEET_RUNTIME_INVALID: 'It is damaged or could not start. Select Repair.',
    QWEN3_ASR_ARTIFACT_INVALID: REPAIR_FILES,
    QWEN3_ASR_REPAIR_NEEDED: 'AvaNevis was updated, so {engine} needs a one-time repair. Select Repair.',
    QWEN3_ASR_RUNTIME_INVALID: 'It is damaged or could not start. Select Repair.',
    TINYASR_ARTIFACT_INVALID: REPAIR_FILES,
    TINYASR_RUNTIME_INVALID: 'It is damaged or could not start. Select Repair.',
  };
  const SETUP_CODES = {
    PARAKEET_ARTIFACT_INVALID: DOWNLOAD_AGAIN,
    PARAKEET_RUNTIME_INVALID: NOT_STARTED,
    QWEN3_ASR_ARTIFACT_INVALID: DOWNLOAD_AGAIN,
    QWEN3_ASR_RUNTIME_INVALID: NOT_STARTED,
    TINYASR_ARTIFACT_INVALID: DOWNLOAD_AGAIN,
    TINYASR_RUNTIME_INVALID: NOT_STARTED,
  };

  function describeGpuFault(engine, { platform, isStoreBuild }) {
    if (platform === 'darwin') return 'It could not use this Mac’s graphics. Restart AvaNevis, then try again.';
    const step = isStoreBuild ? STORE_GPU_CHECK : 'Update the driver, restart your computer';
    return `It could not use the NVIDIA card. ${step}, then try again.{orCpu}`;
  }

  /** A Mac has no NVIDIA GPU, so what says something about one is about its own. */
  const getMacSentence = (sentence, gpuFault) => MAC_SENTENCES.get(sentence) || (/NVIDIA/.test(sentence) ? gpuFault : sentence);

  /**
   * A failed set-up, repair, check or removal of a transcription engine, or its status. `error` is what main
   * returned, sent or threw. An empty `action` is a status, whose sentence stands alone. Returns
   * `{ code, known, message, details, isCancelled }`; a cancelled job is no error.
   */
  function describeEngineError(error, {
    engine = 'parakeet', action = 'install', platform = getHostFamily(), isStoreBuild = isStoreVersion(),
  } = {}) {
    const isSetup = action === 'install' || action === 'repair';
    const gpuFault = describeGpuFault(engine, { platform, isStoreBuild });
    const byText = describeError(error, { texts: ENGINE_TEXTS, fallback: ENGINE_FALLBACK });
    const found = byText.known ? byText : describeError(error, {
      sentences: {
        ...ENGINE_CODES,
        ...INSTALLED_CODES,
        ...(isSetup ? SETUP_CODES : {}),
        ...Object.fromEntries(Object.keys(SETUP_SENTENCES).filter((code) => code.startsWith('QWEN3_ASR_LOCK_') || code === 'QWEN3_ASR_URL_DISALLOWED')
          .map((code) => [code, CATALOG_DAMAGED])),
        PARAKEET_GPU_UNAVAILABLE: gpuFault,
        QWEN3_ASR_GPU_UNAVAILABLE: gpuFault,
        PARAKEET_UNSUPPORTED_TARGET: JOB_SENTENCES.PARAKEET_UNSUPPORTED_TARGET,
        QWEN3_ASR_UNSUPPORTED_TARGET: 'Qwen3-ASR does not run on this computer. Choose Parakeet v3 instead.',
      },
      // An error without a code that a transcription can meet too.
      texts: [[/^Parakeet (?:requires|is not available)/, JOB_SENTENCES.PARAKEET_UNSUPPORTED_TARGET],
        [/^Qwen3-ASR (?:requires|is not available)/, 'Qwen3-ASR does not run on this computer. Choose Parakeet v3 instead.']],
      fallback: ENGINE_FALLBACK,
    });
    const view = platform === 'darwin' ? { ...found, message: getMacSentence(found.message, gpuFault) } : found;
    const orCpu = engine === 'parakeet' && platform !== 'darwin' ? ' You can also switch to processor in Settings > Transcription.' : '';
    const fill = (text) => text.replaceAll('{engine}', ENGINE_LABELS[error?.modelId] || ENGINE_LABELS[engine] || 'The transcription engine')
      .replace('{orCpu}', orCpu).replace('{repairApp}', () => getAppRepairAdvice());
    const lead = ENGINE_LEADS[action];
    const text = lead ? `${lead} ${view.message}` : view.message.replace(/^It(?:s)? /, '{engine} ');
    return {
      code: view.code,
      known: view.known,
      message: fill(text),
      details: view.details,
      isCancelled: ENGINE_CANCEL_CODES.includes(view.code) || /^(?:Parakeet|Qwen3-ASR|TinyASR) \w+ was cancelled\.$/.test(rawErrorText(error)),
    };
  }

  return { TRANSCRIPTION_ERROR_SENTENCES, describeEngineError, describeTranscriptionError };
}));
