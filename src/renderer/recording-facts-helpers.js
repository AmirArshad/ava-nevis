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
  const PROCESSOR_NAMES = new Map([['cpu', 'CPU'], ['cuda', 'NVIDIA GPU (CUDA)'], ['mps', 'Apple Silicon (Metal)']]);

  const clean = (value) => String(value == null ? '' : value).trim();

  /** One row of the engine facts. `code` is the part of the value that is an identifier. */
  function buildFact(label, value, code = '') {
    if (!value) return { label, value: NOT_RECORDED, isMissing: true };
    return code ? { label, value, code } : { label, value };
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
        buildFact('Processor used', PROCESSOR_NAMES.get(device) || device),
      ],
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
