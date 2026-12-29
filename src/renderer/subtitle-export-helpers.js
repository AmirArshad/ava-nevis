(function initSubtitleExportHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./speaker-label-helpers'));
    return;
  }

  root.subtitleExportHelpers = factory(root.speakerLabelHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSubtitleExportHelpers({ normalizeSpeakerName }) {
  const CAPTIONS_SCHEMA_VERSION = 1;
  const TRANSCRIPT_EXPORT_JSON_SCHEMA_VERSION = 1;
  const VALID_EXPORT_FORMATS = Object.freeze(['md', 'txt', 'json', 'srt', 'vtt']);
  // The engines that this app writes. Another device can have used one that does not run here, and its timings
  // are just as good, so reading takes any well-formed name (also normalize-records.js and captions.py).
  const VALID_CAPTION_ENGINES = new Set(['faster-whisper', 'mlx-whisper', 'parakeet', 'qwen3-asr']);
  const CAPTION_ENGINE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
  // Text with this arrow would read as the timing line of a cue.
  const ARROW_RE = /--+>/g;
  const VALID_TIMING_PRECISIONS = new Set(['segment', 'word']);
  const MIN_CUE_DURATION_MS = 100;
  // Follows every reason why a recording has no usable timings. New ones only come with a new transcript.
  const NEW_TIMINGS_COST = 'Retrying the transcription makes new timings, but replaces this transcript: speaker names and text edits will be lost.';
  const SHA256_HASH_RE = /^sha256:[a-f0-9]{64}$/;
  const SPEAKER_LABEL_PATTERN_SOURCE = '(?:Speaker (?:[1-9]|[1-9]\\d)|SPEAKER_\\d{2})';
  const CANONICAL_SPEAKER_KEY_RE = new RegExp(`^${SPEAKER_LABEL_PATTERN_SOURCE}$`);

  function padNumber(value, width) {
    return String(Math.max(0, Math.floor(value))).padStart(width, '0');
  }

  function formatSubtitleTimestamp(ms, decimalSeparator) {
    const safeMs = Number.isFinite(Number(ms)) ? Math.max(0, Math.round(Number(ms))) : 0;
    const hours = Math.floor(safeMs / 3600000);
    const minutes = Math.floor((safeMs % 3600000) / 60000);
    const seconds = Math.floor((safeMs % 60000) / 1000);
    const millis = safeMs % 1000;
    return `${padNumber(hours, 2)}:${padNumber(minutes, 2)}:${padNumber(seconds, 2)}${decimalSeparator}${padNumber(millis, 3)}`;
  }

  function formatSrtTimestamp(ms) {
    return formatSubtitleTimestamp(ms, ',');
  }

  function formatVttTimestamp(ms) {
    return formatSubtitleTimestamp(ms, '.');
  }

  function sanitizeCueText(text) {
    return String(text || '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(ARROW_RE, '->')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** WebVTT reads these as markup. SRT knows no escapes, so its text stays as it is. */
  function escapeVttText(text) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function parseCueBoundMs(cue, msKey, secKey, fallbackMs = 0) {
    if (cue && cue[msKey] != null && Number.isFinite(Number(cue[msKey]))) {
      return Math.max(0, Math.round(Number(cue[msKey])));
    }
    if (cue && cue[secKey] != null && Number.isFinite(Number(cue[secKey]))) {
      return Math.max(0, Math.round(Number(cue[secKey]) * 1000));
    }
    return Math.max(0, fallbackMs);
  }

  function normalizeSubtitleCues(cues) {
    if (!Array.isArray(cues) || cues.length === 0) {
      return [];
    }

    const parsed = [];
    for (let index = 0; index < cues.length; index += 1) {
      const cue = cues[index];
      if (!cue || typeof cue !== 'object') {
        continue;
      }
      const text = sanitizeCueText(cue.text);
      if (!text) {
        continue;
      }
      const startMs = parseCueBoundMs(cue, 'startMs', 'start', 0);
      const endMs = Math.max(startMs, parseCueBoundMs(cue, 'endMs', 'end', startMs));
      const speaker = typeof cue.speaker === 'string' ? cue.speaker.replace(/\s+/g, ' ').trim() : '';
      parsed.push({
        startMs,
        endMs,
        text,
        speaker,
        index,
      });
    }

    parsed.sort((a, b) => (a.startMs - b.startMs) || (a.endMs - b.endMs) || (a.index - b.index));

    const normalized = [];
    let prevEndMs = 0;
    for (const item of parsed) {
      let startMs = item.startMs;
      let endMs = item.endMs;
      if (normalized.length > 0 && startMs < prevEndMs) {
        const prev = normalized[normalized.length - 1];
        if (startMs - prev.startMs >= MIN_CUE_DURATION_MS) {
          prev.endMs = startMs;
          prevEndMs = startMs;
        } else {
          startMs = prevEndMs;
        }
      }
      if (endMs < startMs + MIN_CUE_DURATION_MS) {
        endMs = startMs + MIN_CUE_DURATION_MS;
      }
      const entry = {
        startMs,
        endMs,
        text: item.text,
      };
      if (item.speaker) {
        entry.speaker = item.speaker;
      }
      normalized.push(entry);
      prevEndMs = endMs;
    }

    // Only the end of the last source cue is known here, not that of the recording. The least length must not
    // carry a cue past it, so the last ones move back (as in backend/transcription/captions.py).
    let limitMs = parsed.reduce((latest, item) => Math.max(latest, item.endMs), 0);
    const shortestMs = Math.min(MIN_CUE_DURATION_MS, Math.floor(limitMs / Math.max(1, normalized.length)));
    for (let index = normalized.length - 1; shortestMs > 0 && index >= 0 && normalized[index].endMs > limitMs; index -= 1) {
      const cue = normalized[index];
      cue.endMs = limitMs;
      cue.startMs = Math.min(cue.startMs, limitMs - shortestMs);
      limitMs = cue.startMs;
    }

    return normalized;
  }

  function formatCueBodyText(cue, { includeSpeakers = true, useVoiceTags = false, escape = (text) => text } = {}) {
    const text = escape(cue.text);
    const speaker = includeSpeakers && cue.speaker ? escape(cue.speaker.replace(ARROW_RE, '->')) : '';
    if (!speaker) {
      return text;
    }
    return useVoiceTags ? `<v ${speaker}>${text}` : `${speaker}: ${text}`;
  }

  function applySpeakerNamesToCues(cues, names) {
    return (Array.isArray(cues) ? cues : []).map((cue) => {
      if (!cue || typeof cue !== 'object') return cue;
      const name = names && Object.hasOwn(names, cue.speaker) && names[cue.speaker];
      const safeName = typeof name === 'string' ? normalizeSpeakerName(name) : '';
      return safeName ? { ...cue, speaker: safeName } : cue;
    });
  }

  function applySpeakerNamesToMarkdown(markdown, names) {
    const pattern = new RegExp(
      `^(\\s*(?:(?:\\*\\*)?\\[\\d{1,3}:\\d{2}(?::\\d{2})?\\s+-\\s+\\d{1,3}:\\d{2}(?::\\d{2})?\\](?:\\*\\*)?\\s*)?)\\*\\*(${SPEAKER_LABEL_PATTERN_SOURCE}):\\*\\*`,
      'gm',
    );
    return String(markdown || '').replace(pattern, (match, prefix, speaker) => {
      const name = names && Object.hasOwn(names, speaker) && names[speaker];
      const safeName = typeof name === 'string' ? normalizeSpeakerName(name) : '';
      return safeName ? `${prefix}**${safeName.replace(/([\\`_{}\[\]<>!#~|])/g, '\\$1')}:**` : match;
    });
  }

  function stripSpeakerPrefixesFromMarkdown(markdown) {
    const pattern = new RegExp(
      `^([ \\t]*(?:(?:\\*\\*)?\\[\\d{1,3}:\\d{2}(?::\\d{2})?\\s+-\\s+\\d{1,3}:\\d{2}(?::\\d{2})?\\](?:\\*\\*)?[ \\t]*)?)\\*\\*${SPEAKER_LABEL_PATTERN_SOURCE}:\\*\\*[ \\t]*([^\\r\\n]*)`,
      'gm',
    );
    return String(markdown || '').replace(pattern, (_match, prefix, rest) => {
      const trimmedPrefix = prefix.trimEnd();
      if (trimmedPrefix && rest) {
        return `${trimmedPrefix} ${rest}`;
      }
      if (trimmedPrefix) {
        return trimmedPrefix;
      }
      return rest;
    });
  }

  function serializeCuesToSrt(cues, { includeSpeakers = true, speakerNames = {} } = {}) {
    const normalized = normalizeSubtitleCues(applySpeakerNamesToCues(cues, speakerNames));
    if (normalized.length === 0) {
      return '';
    }

    const blocks = normalized.map((cue, index) => {
      const start = formatSrtTimestamp(cue.startMs);
      const end = formatSrtTimestamp(cue.endMs);
      const body = formatCueBodyText(cue, { includeSpeakers });
      return `${index + 1}\n${start} --> ${end}\n${body}`;
    });
    return `${blocks.join('\n\n')}\n`;
  }

  function serializeCuesToVtt(cues, { includeSpeakers = true, useVoiceTags = false, speakerNames = {} } = {}) {
    const normalized = normalizeSubtitleCues(applySpeakerNamesToCues(cues, speakerNames));
    if (normalized.length === 0) {
      return 'WEBVTT\n';
    }

    const blocks = normalized.map((cue) => {
      const start = formatVttTimestamp(cue.startMs);
      const end = formatVttTimestamp(cue.endMs);
      const body = formatCueBodyText(cue, { includeSpeakers, useVoiceTags, escape: escapeVttText });
      return `${start} --> ${end}\n${body}`;
    });
    return `WEBVTT\n\n${blocks.join('\n\n')}\n`;
  }

  const TIMESTAMP_MARKER_SOURCE = '(?:\\*\\*)?\\[\\d{1,3}:\\d{2}(?::\\d{2})?(?:\\s*-\\s*\\d{1,3}:\\d{2}(?::\\d{2})?)?\\](?:\\*\\*)?';
  const STANDALONE_TIMESTAMP_LINE_RE = new RegExp(`^[ \\t]*${TIMESTAMP_MARKER_SOURCE}[ \\t]*$`);
  const LEADING_TIMESTAMP_RE = new RegExp(`^([ \\t]*)${TIMESTAMP_MARKER_SOURCE}[ \\t]+`);
  // Only the markers AvaNevis writes are removed: a timestamp at the start of a
  // transcript line (optionally bold-wrapped) or alone on its own line.
  // Bracketed times inside spoken text, e.g. "see [10:30] in the doc", are
  // transcript content and are preserved.
  function stripTimestampsFromTranscriptText(text) {
    const source = String(text || '');
    if (!source) {
      return '';
    }
    const eol = /\r\n/.test(source) ? '\r\n' : '\n';
    const lines = source.split(/\r?\n/);
    const output = [];

    for (const line of lines) {
      if (STANDALONE_TIMESTAMP_LINE_RE.test(line)) {
        continue;
      }
      output.push(line.replace(LEADING_TIMESTAMP_RE, '$1'));
    }

    return output.join(eol);
  }

  function stripTimestampsFromTranscriptMarkdown(markdown) {
    return stripTimestampsFromTranscriptText(markdown);
  }

  function convertTranscriptMarkdownToPlainText(markdown, { includeTimestamps = true } = {}) {
    const source = includeTimestamps === false
      ? stripTimestampsFromTranscriptMarkdown(markdown)
      : markdown;
    const lines = String(source || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const output = [];

    for (const sourceLine of lines) {
      const rawLine = sourceLine.replace(/^(\s*(?:(?:\*\*)?\[[^\n]+?\](?:\*\*)?\s*)?\*\*)([^*\n]+)(:\*\*)/, (match, prefix, label, suffix) => `${prefix}${label.replace(/\\([\\`_{}\[\]<>!#~|])/g, '$1')}${suffix}`);
      const trimmed = rawLine.trim();
      if (trimmed === '---' || trimmed === '***' || trimmed === '___') {
        continue;
      }
      const headingMatch = /^#{1,6}\s+(.*)$/.exec(trimmed);
      if (headingMatch) {
        output.push(headingMatch[1].trim());
        continue;
      }
      const tsMatch = /^(?:\*\*)?\[(\d{1,3}:\d{2}(?::\d{2})?(?:\s*-\s*\d{1,3}:\d{2}(?::\d{2})?)?)\](?:\*\*)?\s*(.*)$/.exec(trimmed);
      if (tsMatch) {
        const rest = tsMatch[2].replace(/\*\*([^*]+)\*\*/g, '$1').trim();
        if (includeTimestamps === false) {
          if (rest) {
            output.push(rest);
          }
          continue;
        }
        const range = `[${tsMatch[1]}]`;
        output.push(rest ? `${range} ${rest}` : range);
        continue;
      }
      const metaMatch = /^\*\*([^*]+):\*\*\s*(.*)$/.exec(trimmed);
      if (metaMatch) {
        const label = metaMatch[1].trim();
        const value = metaMatch[2].replace(/\*\*([^*]+)\*\*/g, '$1').trim();
        output.push(value ? `${label}: ${value}` : `${label}:`);
        continue;
      }
      output.push(rawLine.replace(/\*\*([^*]+)\*\*/g, '$1').trimEnd());
    }

    return `${output.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
  }

  function validateCaptionsSidecar(payload, expectedTranscriptHash = null) {
    if (!payload) {
      return {
        valid: false,
        code: 'CAPTIONS_MISSING',
        reason: `Subtitles require exact segment timings. ${NEW_TIMINGS_COST}`,
        cues: [],
      };
    }

    if (typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        valid: false,
        code: 'CAPTIONS_INVALID',
        reason: `Saved subtitle timing data is invalid. ${NEW_TIMINGS_COST}`,
        cues: [],
      };
    }

    if (payload.schemaVersion !== CAPTIONS_SCHEMA_VERSION) {
      return {
        valid: false,
        code: 'CAPTIONS_INVALID',
        reason: `Saved subtitle timing format is unsupported. ${NEW_TIMINGS_COST}`,
        cues: [],
      };
    }

    if (typeof payload.sourceTranscriptHash !== 'string' || !SHA256_HASH_RE.test(payload.sourceTranscriptHash)) {
      return {
        valid: false,
        code: 'CAPTIONS_INVALID',
        reason: `Saved subtitle timing data is missing a transcript checksum. ${NEW_TIMINGS_COST}`,
        cues: [],
      };
    }

    if (typeof payload.engine !== 'string' || !CAPTION_ENGINE_NAME_RE.test(payload.engine) || !VALID_TIMING_PRECISIONS.has(payload.timingPrecision)) {
      return {
        valid: false,
        code: 'CAPTIONS_INVALID',
        reason: `Saved subtitle timing metadata is invalid. ${NEW_TIMINGS_COST}`,
        cues: [],
      };
    }

    if (!Array.isArray(payload.cues)) {
      return {
        valid: false,
        code: 'CAPTIONS_INVALID',
        reason: `Saved subtitle timing entries are invalid. ${NEW_TIMINGS_COST}`,
        cues: [],
      };
    }

    let prevEndMs = 0;
    for (let index = 0; index < payload.cues.length; index += 1) {
      const cue = payload.cues[index];
      if (!cue || typeof cue !== 'object' || Array.isArray(cue)) {
        return {
          valid: false,
          code: 'CAPTIONS_INVALID',
          reason: `Saved subtitle timing data is damaged. ${NEW_TIMINGS_COST}`,
          cues: [],
        };
      }
      if (!Number.isInteger(cue.startMs) || !Number.isInteger(cue.endMs)
        || cue.startMs < 0 || cue.endMs <= cue.startMs || cue.startMs < prevEndMs) {
        return {
          valid: false,
          code: 'CAPTIONS_INVALID',
          reason: `Saved subtitle timestamps are invalid. ${NEW_TIMINGS_COST}`,
          cues: [],
        };
      }
      if (typeof cue.text !== 'string' || !cue.text.trim()) {
        return {
          valid: false,
          code: 'CAPTIONS_INVALID',
          reason: `Saved subtitle text is invalid. ${NEW_TIMINGS_COST}`,
          cues: [],
        };
      }
      if (cue.speaker !== undefined && cue.speaker !== null && (typeof cue.speaker !== 'string' || !cue.speaker.trim())) {
        return {
          valid: false,
          code: 'CAPTIONS_INVALID',
          reason: `Saved subtitle speaker label is invalid. ${NEW_TIMINGS_COST}`,
          cues: [],
        };
      }
      prevEndMs = cue.endMs;
    }

    if (expectedTranscriptHash && payload.sourceTranscriptHash !== expectedTranscriptHash) {
      return {
        valid: false,
        code: 'CAPTIONS_STALE',
        reason: `This transcript changed after its subtitle timings were created. ${NEW_TIMINGS_COST}`,
        cues: [],
      };
    }

    const normalizedCues = normalizeSubtitleCues(payload.cues);
    if (normalizedCues.length === 0) {
      return {
        valid: false,
        code: 'CAPTIONS_MISSING',
        reason: `Subtitles require exact segment timings. ${NEW_TIMINGS_COST}`,
        cues: [],
      };
    }

    return {
      valid: true,
      code: 'ok',
      reason: '',
      cues: normalizedCues,
      engine: payload.engine,
      timingPrecision: payload.timingPrecision,
    };
  }

  // `auto` (and similar placeholders) means detection was requested but did
  // not identify a language; export it as absent rather than as a code.
  const UNIDENTIFIED_LANGUAGE_RE = /^(?:auto|und|unknown|none)$/i;

  function normalizeIdentifiedLanguage(value) {
    const normalized = normalizeOptionalString(value);
    return normalized && !UNIDENTIFIED_LANGUAGE_RE.test(normalized) ? normalized : null;
  }

  function normalizeOptionalString(value) {
    if (value === null || value === undefined) {
      return null;
    }
    if (typeof value !== 'string' && typeof value !== 'number') {
      return null;
    }
    const trimmed = String(value).trim();
    return trimmed ? trimmed : null;
  }

  function normalizeOptionalNumber(value) {
    if (value === null || value === undefined || typeof value === 'boolean') {
      return null;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) {
        return null;
      }
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    }
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }
    return null;
  }

  function normalizeLfText(value) {
    return String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }

  function normalizeExportSpeakerNamesMap(names) {
    if (!names || typeof names !== 'object' || Array.isArray(names)) {
      return {};
    }
    const normalized = {};
    for (const key of Object.keys(names).sort()) {
      if (!CANONICAL_SPEAKER_KEY_RE.test(key) || typeof names[key] !== 'string') {
        continue;
      }
      const clean = normalizeSpeakerName(names[key]);
      if (clean) {
        normalized[key] = clean;
      }
    }
    return normalized;
  }

  function extractDistinctSpeakerLabelsFromMarkdown(markdown) {
    const labels = new Set();
    const pattern = new RegExp(
      `^(\\s*(?:(?:\\*\\*)?\\[\\d{1,3}:\\d{2}(?::\\d{2})?\\s+-\\s+\\d{1,3}:\\d{2}(?::\\d{2})?\\](?:\\*\\*)?\\s*)?)\\*\\*(${SPEAKER_LABEL_PATTERN_SOURCE}):\\*\\*`,
      'gm',
    );
    for (const match of String(markdown || '').matchAll(pattern)) {
      if (match[2]) {
        labels.add(match[2]);
      }
    }
    return labels;
  }

  function normalizeCaptionsExportStatus(status, available) {
    if (available) {
      return 'ready';
    }
    const raw = String(status || '').trim().toLowerCase();
    if (raw === 'stale' || raw === 'captions_stale') {
      return 'stale';
    }
    if (raw === 'invalid' || raw === 'captions_invalid') {
      return 'invalid';
    }
    return 'missing';
  }

  function buildCaptionsExportSection(captions, { includeSpeakers, speakerNames }) {
    const raw = captions && typeof captions === 'object' && !Array.isArray(captions) ? captions : null;
    const rawStatus = String(raw?.status || '').trim().toLowerCase();
    const isMarkedAvailable = Boolean(
      raw
      && raw.available !== false
      && (!rawStatus || rawStatus === 'ready' || rawStatus === 'ok')
    );
    const rawCues = Array.isArray(raw?.cues) ? raw.cues : [];

    if (!isMarkedAvailable || rawCues.length === 0) {
      return {
        available: false,
        status: normalizeCaptionsExportStatus(raw?.status, false),
        engine: null,
        timingPrecision: null,
        cues: [],
      };
    }

    const overlaidCues = includeSpeakers ? applySpeakerNamesToCues(rawCues, speakerNames) : rawCues;
    const normalizedCues = normalizeSubtitleCues(overlaidCues);
    if (normalizedCues.length === 0) {
      return {
        available: false,
        status: normalizeCaptionsExportStatus(raw?.status, false),
        engine: null,
        timingPrecision: null,
        cues: [],
      };
    }

    return {
      available: true,
      status: 'ready',
      engine: normalizeOptionalString(raw.engine),
      timingPrecision: normalizeOptionalString(raw.timingPrecision),
      cues: normalizedCues.map((cue, index) => ({
        index: index + 1,
        startMs: cue.startMs,
        endMs: cue.endMs,
        speaker: includeSpeakers ? (normalizeOptionalString(cue.speaker) || null) : null,
        text: cue.text,
      })),
    };
  }

  function stripExportPathFields(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object') {
      return value;
    }
    if (seen.has(value)) {
      return null;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => stripExportPathFields(item, seen));
    }
    const cleaned = {};
    for (const [key, entry] of Object.entries(value)) {
      if (/(?:^path$|Path$)/i.test(key)) {
        continue;
      }
      cleaned[key] = stripExportPathFields(entry, seen);
    }
    return cleaned;
  }

  function buildSummaryExportSection(summary, {
    rec,
    resolvedTranscriptHash,
    speakerNamesHash,
    includeSpeakers = true,
  }) {
    const rawSummary = summary !== undefined
      ? summary
      : (rec?.ai?.summary || (typeof rec?.summary === 'string' && rec.summary.trim()
        ? { status: 'completed', markdown: rec.summary }
        : null));

    if (!rawSummary || typeof rawSummary !== 'object' || Array.isArray(rawSummary)) {
      return null;
    }

    const rawMarkdown = typeof rawSummary.markdown === 'string'
      ? normalizeLfText(rawSummary.markdown)
      : (typeof rec?.summary === 'string' ? normalizeLfText(rec.summary) : '');
    const structured = rawSummary.structured && typeof rawSummary.structured === 'object' && !Array.isArray(rawSummary.structured)
      ? stripExportPathFields(rawSummary.structured)
      : null;

    if (rawSummary.status && rawSummary.status !== 'completed') {
      return null;
    }
    if (!rawSummary.status && !rawMarkdown.trim() && !structured) {
      return null;
    }

    const summarySourceHash = normalizeOptionalString(rawSummary.sourceTranscriptHash);
    const summarySpeakersHash = normalizeOptionalString(rawSummary.speakerNamesHash);
    const transcriptStale = Boolean(
      summarySourceHash
      && resolvedTranscriptHash
      && summarySourceHash !== resolvedTranscriptHash
    );
    const speakerNamesStale = typeof speakerNamesHash === 'string'
      ? (summarySpeakersHash || '') !== speakerNamesHash
      : false;
    const stale = typeof rawSummary.stale === 'boolean'
      ? rawSummary.stale
      : Boolean(rec?.summaryStale || transcriptStale || speakerNamesStale);

    return {
      status: 'completed',
      markdown: rawMarkdown.trim() ? rawMarkdown : null,
      structured,
      language: normalizeOptionalString(rawSummary.language),
      languageSource: normalizeOptionalString(rawSummary.languageSource),
      transcriptLanguage: normalizeOptionalString(rawSummary.transcriptLanguage),
      languageCheck: normalizeOptionalString(rawSummary.languageCheck),
      modelId: normalizeOptionalString(rawSummary.modelId),
      model: normalizeOptionalString(rawSummary.model),
      modelProfile: normalizeOptionalString(rawSummary.modelProfile ?? rawSummary.profile),
      tag: normalizeOptionalString(rawSummary.tag),
      template: normalizeOptionalString(rawSummary.template ?? structured?.template),
      templateVersion: normalizeOptionalString(rawSummary.templateVersion),
      generatedAt: normalizeOptionalString(rawSummary.generatedAt),
      sourceTranscriptHash: summarySourceHash,
      speakerNamesHash: includeSpeakers ? summarySpeakersHash : null,
      stale,
    };
  }

  /**
   * Serialize recording metadata, speaker overlays, transcript, validated cues,
   * and summary data into schema-v1 `avanevis-transcript` JSON.
   * Never emits raw host filesystem paths.
   */
  function serializeTranscriptToJson(options = {}) {
    const {
      exportedAt = null,
      recording = null,
      meeting = null,
      includeSpeakers = true,
      speakerNames = undefined,
      speakerNamesHash = undefined,
      speakerCount = undefined,
      transcriptMarkdown = undefined,
      transcript = undefined,
      sourceTranscriptHash = undefined,
      captions = null,
      summary = undefined,
    } = options || {};

    const rec = recording && typeof recording === 'object'
      ? recording
      : (meeting && typeof meeting === 'object' ? meeting : {});
    const includeSpeakerLabels = includeSpeakers !== false;

    const rawSpeakerNames = speakerNames !== undefined
      ? speakerNames
      : (meeting?.ai?.diarization?.speakerNames || rec?.ai?.diarization?.speakerNames || {});
    const normalizedNames = normalizeExportSpeakerNamesMap(rawSpeakerNames);

    let rawMarkdownInput = '';
    if (typeof transcriptMarkdown === 'string') {
      rawMarkdownInput = transcriptMarkdown;
    } else if (typeof transcript === 'string') {
      rawMarkdownInput = transcript;
    } else if (transcript && typeof transcript === 'object' && typeof transcript.markdown === 'string') {
      rawMarkdownInput = transcript.markdown;
    }
    const rawMarkdownLf = normalizeLfText(rawMarkdownInput);
    const resolvedTranscriptHash = normalizeOptionalString(
      sourceTranscriptHash !== undefined
        ? sourceTranscriptHash
        : (transcript && typeof transcript === 'object' ? transcript.sourceTranscriptHash : null),
    );

    const resolvedMarkdown = includeSpeakerLabels
      ? applySpeakerNamesToMarkdown(rawMarkdownLf, normalizedNames)
      : stripSpeakerPrefixesFromMarkdown(rawMarkdownLf);
    const plainText = resolvedMarkdown.trim()
      ? convertTranscriptMarkdownToPlainText(resolvedMarkdown)
      : '';

    const captionsSection = buildCaptionsExportSection(captions, {
      includeSpeakers: includeSpeakerLabels,
      speakerNames: normalizedNames,
    });

    const effectiveSpeakerNamesHash = speakerNamesHash !== undefined
      ? speakerNamesHash
      : (typeof rec?.speakerNamesHash === 'string' ? rec.speakerNamesHash : undefined);

    let speakersSection;
    if (!includeSpeakerLabels) {
      speakersSection = {
        included: false,
        names: {},
        speakerNamesHash: null,
        count: 0,
      };
    } else {
      const distinctSpeakers = extractDistinctSpeakerLabelsFromMarkdown(rawMarkdownLf);
      for (const key of Object.keys(normalizedNames)) {
        distinctSpeakers.add(key);
      }
      if (captionsSection.available) {
        for (const cue of captions.cues) {
          const cueSpeaker = normalizeOptionalString(cue?.speaker);
          if (cueSpeaker) {
            distinctSpeakers.add(cueSpeaker);
          }
        }
      }
      const explicitCount = normalizeOptionalNumber(
        speakerCount !== undefined
          ? speakerCount
          : (meeting?.ai?.diarization?.speakerCount ?? rec?.ai?.diarization?.speakerCount),
      );
      const safeExplicitCount = explicitCount !== null && explicitCount >= 0
        ? Math.floor(explicitCount)
        : 0;
      const resolvedNamesHash = normalizeOptionalString(effectiveSpeakerNamesHash);
      speakersSection = {
        included: true,
        names: normalizedNames,
        speakerNamesHash: resolvedNamesHash,
        count: Math.max(safeExplicitCount, distinctSpeakers.size),
      };
    }

    const summarySection = buildSummaryExportSection(summary, {
      rec,
      resolvedTranscriptHash,
      speakerNamesHash: effectiveSpeakerNamesHash,
      includeSpeakers: includeSpeakerLabels,
    });

    const payload = {
      schemaVersion: TRANSCRIPT_EXPORT_JSON_SCHEMA_VERSION,
      format: 'avanevis-transcript',
      exportedAt: normalizeOptionalString(exportedAt) || new Date().toISOString(),
      recording: {
        id: normalizeOptionalString(rec.id),
        title: normalizeOptionalString(rec.title),
        date: normalizeOptionalString(rec.date),
        duration: normalizeOptionalString(rec.duration),
        durationSeconds: normalizeOptionalNumber(rec.durationSeconds),
        tag: normalizeOptionalString(rec.tag),
        language: normalizeIdentifiedLanguage(rec.language ?? rec.transcriptionResult?.language),
        model: normalizeOptionalString(
          rec.model ?? rec.transcriptionResult?.modelSize ?? rec.transcriptionResult?.modelId,
        ),
        engine: normalizeOptionalString(rec.engine ?? rec.transcriptionResult?.engine),
        transcriptionStatus: normalizeOptionalString(rec.transcriptionStatus),
        transcriptionDevice: normalizeOptionalString(
          rec.transcriptionDevice ?? rec.transcriptionResult?.device,
        ),
        transcriptionComputeType: normalizeOptionalString(
          rec.transcriptionComputeType ?? rec.transcriptionResult?.computeType,
        ),
      },
      speakers: speakersSection,
      transcript: {
        markdown: resolvedMarkdown,
        plainText,
        sourceTranscriptHash: resolvedTranscriptHash,
      },
      captions: captionsSection,
      summary: summarySection,
    };

    return `${JSON.stringify(payload, null, 2)}\n`;
  }

  function buildExportFormatOptions({
    captionsAvailable = false,
    captionsStatus = 'missing',
    hasAudio = false,
  } = {}) {
    const subtitlesReady = Boolean(captionsAvailable);
    // Without saved audio nothing can be transcribed again, so the notice does not offer it.
    const why = captionsStatus === 'stale'
      ? 'This transcript changed after its subtitle timings were created.'
      : 'Subtitles require exact segment timings.';
    const unavailableReason = hasAudio ? `${why} ${NEW_TIMINGS_COST}` : why;

    return {
      defaultFormat: 'md',
      captionsUnavailableNotice: subtitlesReady ? '' : unavailableReason,
      canRetranscribe: Boolean(hasAudio && !subtitlesReady),
      options: [
        {
          format: 'md',
          label: 'Markdown',
          extLabel: '.md',
          description: 'Recording details, speaker headings, and formatted transcript.',
          available: true,
          disabledReason: '',
        },
        {
          format: 'txt',
          label: 'Plain Text',
          extLabel: '.txt',
          description: 'Text with timestamps, no formatting.',
          available: true,
          disabledReason: '',
        },
        {
          format: 'json',
          label: 'Structured JSON',
          extLabel: '.json',
          description: 'Recording details, transcript with speaker names, timings, and summary.',
          available: true,
          disabledReason: '',
        },
        {
          format: 'srt',
          label: 'SubRip Subtitles',
          extLabel: '.srt',
          description: subtitlesReady
            ? 'Captions with millisecond timestamps (HH:MM:SS,mmm).'
            : 'Needs subtitle timings from audio transcription.',
          available: subtitlesReady,
          disabledReason: subtitlesReady ? '' : unavailableReason,
        },
        {
          format: 'vtt',
          label: 'WebVTT Subtitles',
          extLabel: '.vtt',
          description: subtitlesReady
            ? 'Captions for web and video players (HH:MM:SS.mmm).'
            : 'Needs subtitle timings from audio transcription.',
          available: subtitlesReady,
          disabledReason: subtitlesReady ? '' : unavailableReason,
        },
      ],
    };
  }

  return {
    CAPTIONS_SCHEMA_VERSION,
    MIN_CUE_DURATION_MS,
    NEW_TIMINGS_COST,
    TRANSCRIPT_EXPORT_JSON_SCHEMA_VERSION,
    VALID_CAPTION_ENGINES: Array.from(VALID_CAPTION_ENGINES),
    VALID_EXPORT_FORMATS,
    VALID_TIMING_PRECISIONS: Array.from(VALID_TIMING_PRECISIONS),
    applySpeakerNamesToMarkdown,
    buildExportFormatOptions,
    convertTranscriptMarkdownToPlainText,
    formatSrtTimestamp,
    formatVttTimestamp,
    normalizeSubtitleCues,
    serializeCuesToSrt,
    serializeCuesToVtt,
    serializeTranscriptToJson,
    stripSpeakerPrefixesFromMarkdown,
    stripTimestampsFromTranscriptMarkdown,
    stripTimestampsFromTranscriptText,
    validateCaptionsSidecar,
  };
}));
