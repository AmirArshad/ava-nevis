(function initSpeakerLabelHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.speakerLabelHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSpeakerLabelHelpers() {
  const SPEAKER_KEY = /^(?:Speaker (?:[1-9]|[1-9]\d)|SPEAKER_\d{2})$/;

  function isCanonicalSpeakerKey(value) {
    return typeof value === 'string' && SPEAKER_KEY.test(value);
  }

  /**
   * A speaker name as it is stored, shown and exported, the same as in backend/meetings/speaker_names.py.
   * Of the invisible characters only U+200C and U+200D stay, and only inside: Persian and joined emoji need them.
   */
  function normalizeSpeakerName(value) {
    let clean = String(value == null ? '' : value).replace(/[^\P{C}\u200c\u200d]|[\p{Zl}\p{Zp}*]/gu, '');
    while (clean.includes('-->')) clean = clean.replace(/-->/g, '');
    return Array.from(clean.replace(/^[\s\u200c\u200d]+/, '')).slice(0, 64).join('').replace(/[\s\u200c\u200d]+$/, '');
  }

  function seconds(segment, key) {
    const ms = segment[`${key}Ms`];
    if (ms != null && Number.isFinite(Number(ms)) && Number(ms) >= 0) return Number(ms) / 1000;
    const value = segment[`${key}Sec`] != null ? segment[`${key}Sec`] : segment[key];
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
    if (typeof value !== 'string') return null;
    const parts = value.trim().split(':');
    if (parts.length < 2 || parts.length > 3 || parts.some((part) => !/^\d+(?:\.\d+)?$/.test(part))) return null;
    return parts.reduce((total, part) => total * 60 + Number(part), 0);
  }

  const MIN_SPEAKER_SAMPLE_SEC = 5;

  function extractSpeakerSamples(segments) {
    const candidates = new Map();
    for (const segment of Array.isArray(segments) ? segments : []) {
      if (!segment || !SPEAKER_KEY.test(segment.speaker || '')) continue;
      const speaker = segment.speaker;
      if (!candidates.has(speaker)) {
        candidates.set(speaker, {
          preferred: null,
          longestTimed: null,
          longestDuration: -1,
          startOnly: null,
          untimed: null,
        });
      }
      const excerpt = String(segment.text || '').replace(/\s+/g, ' ').trim();
      if (!excerpt) continue;
      const entry = candidates.get(speaker);
      if (entry.preferred) continue;
      const startSec = seconds(segment, 'start');
      const endSec = seconds(segment, 'end');
      const sample = { speaker, excerpt, startSec, endSec };
      if (startSec !== null && endSec !== null && endSec > startSec) {
        const duration = endSec - startSec;
        if (duration >= MIN_SPEAKER_SAMPLE_SEC) {
          entry.preferred = sample;
        } else if (duration > entry.longestDuration) {
          entry.longestTimed = sample;
          entry.longestDuration = duration;
        }
      } else if (startSec !== null) {
        if (!entry.startOnly) entry.startOnly = sample;
      } else if (!entry.untimed) {
        entry.untimed = { speaker, excerpt, startSec: null, endSec: null };
      }
    }
    const samples = [];
    for (const [speaker, entry] of candidates.entries()) {
      samples.push(
        entry.preferred
        || entry.longestTimed
        || entry.startOnly
        || entry.untimed
        || { speaker, excerpt: '', startSec: null, endSec: null }
      );
    }
    return samples;
  }

  function applySpeakerNameMapToSegments(segments, names) {
    return (Array.isArray(segments) ? segments : []).map((segment) => {
      if (!segment || typeof segment !== 'object') return segment;
      const name = SPEAKER_KEY.test(segment.speaker || '') && normalizeSpeakerName(names && names[segment.speaker]);
      return name ? { ...segment, speaker: name } : { ...segment };
    });
  }

  function hasUnnamedSpeakers(meeting, samples) {
    const names = meeting && meeting.ai && meeting.ai.diarization && meeting.ai.diarization.speakerNames;
    return (Array.isArray(samples) ? samples : []).some((sample) => sample && SPEAKER_KEY.test(sample.speaker || '') && !normalizeSpeakerName(names && names[sample.speaker]));
  }

  function diffSpeakerNames(previous, edited) {
    const patch = {};
    const before = previous && typeof previous === 'object' ? previous : {};
    const after = edited && typeof edited === 'object' ? edited : {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (!SPEAKER_KEY.test(key)) continue;
      const next = normalizeSpeakerName(after[key]);
      if (normalizeSpeakerName(before[key]) !== next) patch[key] = next;
    }
    return patch;
  }

  /** Says which names were not saved, for a panel that is no longer there to show it. */
  function describeLostSpeakerNames(lost, recordingTitle) {
    const where = recordingTitle ? ` in “${recordingTitle}”` : '';
    if (lost.length > 1) {
      const list = lost.map(({ speaker, name }) => `${speaker} ${name ? `“${name}”` : '(no name)'}`).join(', ');
      return `Could not save these speaker names${where}: ${list}. Open the recording and enter them again.`;
    }
    const [{ speaker, name }] = lost;
    return name
      ? `Could not save the name “${name}” for ${speaker}${where}. Open the recording and enter it again.`
      : `Could not remove the name of ${speaker}${where}. Open the recording and try again.`;
  }

  return {
    describeLostSpeakerNames,
    isCanonicalSpeakerKey,
    extractSpeakerSamples,
    applySpeakerNameMapToSegments,
    hasUnnamedSpeakers,
    normalizeSpeakerName,
    diffSpeakerNames,
  };
}));
