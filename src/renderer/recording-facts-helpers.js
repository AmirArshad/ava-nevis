(function initRecordingFactsHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./formatters'),
      require('./summary-language-helpers'),
      require('./transcript-header-helpers'),
    );
    return;
  }

  root.recordingFactsHelpers = factory(root.formatters, root.summaryLanguageHelpers, root.transcriptHeaderHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildRecordingFactsHelpers(
  { formatDate, formatDayMonthYear, formatRecordingLength },
  { resolveLanguageDisplayName },
  { splitTranscriptHeader },
) {
  const NOT_RECORDED = 'Not recorded';
  const MODEL_ENGINE_NAMES = new Map([
    ['parakeet-tdt-0.6b-v3', 'Parakeet v3'],
    ['parakeet-tdt-0.6b-v2', 'Parakeet v2'],
    ['qwen3-asr-0.6b', 'Qwen3-ASR 0.6B'],
    ['qwen3-asr-1.7b', 'Qwen3-ASR 1.7B'],
  ]);
  const ENGINE_NAMES = new Map([['parakeet', 'Parakeet'], ['qwen3-asr', 'Qwen3-ASR'], ['whisper', 'Whisper']]);
  // A request says "metal" where the result says "mps".
  const PROCESSOR_NAMES = new Map([
    ['cpu', 'CPU'], ['cuda', 'NVIDIA GPU (CUDA)'], ['mps', 'Apple Silicon (Metal)'], ['metal', 'Apple Silicon (Metal)'],
  ]);
  const BUILD_FIELDS = new Map([['parakeet', 'adapterId'], ['qwen3-asr', 'runtimeId']]);
  const PRECISION_NAMES = new Map([['int8', '8-bit integer'], ['float16', '16-bit float'], ['float32', '32-bit float']]);

  const clean = (value) => String(value == null ? '' : value).trim();

  /** One row of the engine facts. `code` is the part of the value that is an identifier. */
  function buildFact(label, value, code = '') {
    if (!value) return { label, value: NOT_RECORDED, isMissing: true };
    return code ? { label, value, code } : { label, value };
  }

  const nameProcessor = (device) => PROCESSOR_NAMES.get(device) || device;
  const nameLanguage = (code) => resolveLanguageDisplayName(code) || code;

  /** The further facts, each only when it is stored. Who chose the language is stored nowhere, so nothing here says it. */
  function buildMoreEngineFacts(result, storedRequest) {
    // The stored request is the one of the latest attempt, which can be a later one that failed.
    const attemptId = clean(result.attemptId);
    const request = attemptId && storedRequest && clean(storedRequest.attemptId) === attemptId ? storedRequest : {};
    const language = clean(request.language);
    const precision = clean(result.computeType);
    const precisionName = PRECISION_NAMES.get(precision);
    // The words a person typed, as the run was asked to use them. Only Qwen3-ASR takes any.
    const typedWords = clean(result.engine) === 'qwen3-asr' ? clean(request.contextTerms) : '';
    const build = clean(result[BUILD_FIELDS.get(clean(result.engine))]);
    return [
      buildFact('Language asked for', language === 'auto' ? 'Automatic' : nameLanguage(language)),
      buildFact('Detected language', nameLanguage(clean(result.detectedLanguage))),
      buildFact('Processor asked for', nameProcessor(clean(request.device))),
      buildFact('Model precision', precisionName ? `${precisionName} (${precision})` : precision, precision),
      buildFact('Engine build', build, build),
      { ...buildFact('Custom vocabulary', typedWords), isTyped: true },
    ].filter((fact) => !fact.isMissing);
  }

  /** What the stored result says about the transcription. Settings of today never count here. */
  function buildEngineFacts(meeting) {
    const result = meeting.transcriptionResult || {};
    const storedEngine = clean(result.engine);
    const model = clean(result.modelId || result.modelSize);
    const revision = clean(result.artifactRevision);
    const device = clean(result.device);
    // "unknown" is what the library writes for a recording from before the engine was stored.
    const engine = storedEngine && storedEngine !== 'unknown'
      ? MODEL_ENGINE_NAMES.get(model) || ENGINE_NAMES.get(storedEngine) || storedEngine
      : splitTranscriptHeader(meeting.transcript).engineLabel;
    return {
      text: engine || 'Engine not recorded',
      accessibleName: engine ? `Transcribed with ${engine}` : '',
      rows: [
        buildFact('Engine', engine),
        buildFact('Model', model, model),
        buildFact('Revision', revision, revision),
        buildFact('Processor used', nameProcessor(device)),
      ],
      more: buildMoreEngineFacts(result, meeting.transcriptionRequest),
    };
  }

  /**
   * The facts under the title of a recording. `items` are the texts of the row. `engine` is null for a
   * recording that was never transcribed. `audioLength` stands in for a length that was not stored.
   */
  function buildRecordingFacts(meeting, { hasTranscript = false, audioLength = '' } = {}) {
    const recording = meeting || {};
    const day = formatDayMonthYear(recording.date);
    const storedEngine = clean(recording.transcriptionResult && recording.transcriptionResult.engine);
    const wasTranscribed = (storedEngine && storedEngine !== 'unknown')
      || (hasTranscript && !splitTranscriptHeader(recording.transcript).isNote);
    return {
      items: [
        { kind: 'date', text: day, title: day && formatDate(recording.date) },
        { kind: 'length', text: formatRecordingLength(recording.duration) || formatRecordingLength(audioLength) },
        { kind: 'language', text: resolveLanguageDisplayName(recording.language) || 'Language not recorded' },
      ].filter((item) => item.text),
      engine: wasTranscribed ? buildEngineFacts(recording) : null,
    };
  }

  return { buildRecordingFacts };
}));
