// The speaker panel of the open recording: names, samples and audio seek.

let pendingAudioSeekCleanup = null;

function setMeetingAudioSource(audioPath) {
  stopSpeakerPreview?.();
  if (typeof pendingAudioSeekCleanup === 'function') {
    pendingAudioSeekCleanup();
    pendingAudioSeekCleanup = null;
  }
  const audioPlayer = document.getElementById('audio-player');
  if (audioPath) audioPlayer.src = window.electronAPI.buildFileUrl(audioPath);
  else audioPlayer.removeAttribute('src');
  audioPlayer.load();
  // Reset custom player UI when a new source loads
  if (typeof window.__resetCustomAudioPlayer === 'function') {
    window.__resetCustomAudioPlayer();
  }
}

function seekMeetingAudio(targetSeconds, { player, afterSeek } = {}) {
  const numeric = Number(targetSeconds);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return;
  }
  const audioPlayer = player || document.getElementById('audio-player');
  if (!audioPlayer || !audioPlayer.getAttribute('src')) {
    return;
  }

  if (!afterSeek) stopSpeakerPreview?.();
  if (typeof pendingAudioSeekCleanup === 'function') {
    pendingAudioSeekCleanup();
    pendingAudioSeekCleanup = null;
  }

  const applySeek = () => {
    const duration = Number.isFinite(audioPlayer.duration) && audioPlayer.duration > 0
      ? audioPlayer.duration
      : null;
    const clamped = duration !== null
      ? Math.max(0, Math.min(duration, numeric))
      : Math.max(0, numeric);
    audioPlayer.currentTime = clamped;
    if (!player && typeof window.__syncCustomAudioPlayer === 'function') {
      window.__syncCustomAudioPlayer();
    }
    // Samples and a player that is put back have something to do after the seek. The rest is the person's own.
    if (!afterSeek) window.__transcriptFollow?.moved(clamped);
    afterSeek?.();
  };

  if (audioPlayer.readyState >= 1) {
    applySeek();
    return;
  }

  const onLoadedMetadata = () => {
    pendingAudioSeekCleanup = null;
    applySeek();
  };
  audioPlayer.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
  pendingAudioSeekCleanup = () => {
    audioPlayer.removeEventListener('loadedmetadata', onLoadedMetadata);
  };
}

function playSpeakerSample(button, player, sample, updateButton) {
  if (button.getAttribute('aria-pressed') === 'true') {
    stopSpeakerPreview?.();
    return;
  }
  stopSpeakerPreview?.();
  const MAX_SPEAKER_SAMPLE_PLAYBACK_SEC = 12;
  const rawEndSec = Number.isFinite(sample.endSec) && sample.endSec > sample.startSec
    ? sample.endSec : sample.startSec + 5;
  const endSec = Math.min(rawEndSec, sample.startSec + MAX_SPEAKER_SAMPLE_PLAYBACK_SEC);
  const stop = () => {
    stopSpeakerPreview = null;
    pendingAudioSeekCleanup?.();
    pendingAudioSeekCleanup = null;
    player.removeEventListener('timeupdate', onTime);
    player.removeEventListener('pause', stop);
    player.removeEventListener('ended', stop);
    player.removeEventListener('error', stop);
    player.pause();
    player.playbackRate = player.defaultPlaybackRate; // The speed that was chosen for the recording.
    updateButton(false);
  };
  stop.player = player;
  const onTime = () => {
    if (player.currentTime >= endSec) stop();
  };
  stopSpeakerPreview = stop;
  player.playbackRate = 1;
  updateButton(true);
  player.addEventListener('ended', stop);
  player.addEventListener('error', stop);
  seekMeetingAudio(sample.startSec, {
    player: player.id === 'audio-player' ? undefined : player,
    afterSeek: async () => {
      if (stopSpeakerPreview !== stop) return;
      player.addEventListener('timeupdate', onTime);
      try {
        await player.play();
        if (stopSpeakerPreview === stop) player.addEventListener('pause', stop);
      } catch {
        if (stopSpeakerPreview === stop) stop();
      }
    },
  });
}

function buildSpeakerRow(prefix, sample, names, player, signal) {
  const isHistoryCompact = prefix === 'history-speaker';
  const row = document.createElement('div');
  row.className = 'speaker-row';
  const label = document.createElement('label');
  label.htmlFor = `${prefix}-name-${sample.speaker.replace(' ', '-')}`;
  label.textContent = sample.speaker;
  if (isHistoryCompact) label.className = historySpeakers?.toneOf(sample.speaker) || '';
  const field = document.createElement('input');
  field.type = 'text';
  field.id = label.htmlFor;
  field.className = 'speaker-name-input';
  field.maxLength = 64;
  field.autocomplete = 'off';
  field.placeholder = 'Add a name';
  field.value = names[sample.speaker] || '';
  row.append(label, field);
  let previewButton = null;
  if (player?.getAttribute('src') && !player.error && sample.startSec !== null) {
    const preview = document.createElement('button');
    preview.type = 'button';
    preview.className = 'btn btn-small speaker-preview';
    previewButton = preview;
    const timestamp = formatJumpTimestamp(sample.startSec);
    const update = (playing) => {
      preview.setAttribute('aria-pressed', String(playing));
      if (isHistoryCompact) {
        preview.setAttribute('aria-label', `Play sample for ${sample.speaker} at ${timestamp}`);
        preview.textContent = `${playing ? '❚❚' : '▷'} ${timestamp}`;
      } else {
        preview.setAttribute('aria-label', `Play voice sample for ${sample.speaker} at ${timestamp}`);
        preview.textContent = `${playing ? '❚❚' : '▶'} ${timestamp}`;
      }
    };
    update(false);
    preview.addEventListener('click', () => playSpeakerSample(preview, player, sample, update));
    player.addEventListener('error', () => {
      preview.disabled = true;
      preview.title = 'Recording audio isn’t available';
    }, { once: true, signal });
    if (isHistoryCompact) {
      row.appendChild(preview);
    } else {
      const control = document.createElement('div');
      control.className = 'speaker-preview-control';
      const previewLabel = document.createElement('span');
      previewLabel.className = 'speaker-preview-label';
      previewLabel.setAttribute('aria-hidden', 'true');
      previewLabel.textContent = 'Sample';
      control.append(preview, previewLabel);
      row.appendChild(control);
    }
  }
  if (sample.excerpt) {
    const excerpt = document.createElement('p');
    excerpt.className = 'speaker-excerpt';
    excerpt.id = `${field.id}-excerpt`;
    excerpt.setAttribute('dir', 'auto');
    excerpt.textContent = sample.excerpt;
    excerpt.title = sample.excerpt;
    field.setAttribute('aria-describedby', excerpt.id);
    if (previewButton && isHistoryCompact) {
      previewButton.setAttribute('aria-describedby', excerpt.id);
    }
    row.appendChild(excerpt);
  }
  return { row, field };
}

function setHistorySpeakerLabel(button, speaker, names) {
  const name = names[speaker] || speaker;
  const bdi = typeof button.querySelector === 'function' ? button.querySelector('bdi') : null;
  if (bdi) {
    bdi.textContent = name;
  } else {
    button.textContent = name;
  }
  button.setAttribute('aria-label', `Edit name for ${name}`);
}

function setHistorySpeakersExpanded(expanded, options = {}) {
  const toggle = document.getElementById('history-speaker-toggle');
  const chips = document.getElementById('history-speaker-chips');
  const unnamedEl = document.getElementById('history-speaker-unnamed');
  if (!historySpeakers || !toggle || !chips) return;
  const nextExpanded = Boolean(expanded);
  historySpeakers.expanded = nextExpanded;
  if (options.userInitiated && historySpeakers.meeting?.id != null) {
    renderHistorySpeakers._lastChoice = {
      meetingId: String(historySpeakers.meeting.id),
      attemptId: String(historySpeakers.meeting.transcriptionResult?.attemptId || ''),
      sampleCount: Array.isArray(historySpeakers.samples) ? historySpeakers.samples.length : 0,
      expanded: nextExpanded,
    };
  }
  const rowsEl = document.getElementById('history-speaker-rows');
  if (rowsEl) rowsEl.hidden = !nextExpanded;
  toggle.setAttribute('aria-expanded', String(nextExpanded));
  const toggleLabel = typeof toggle.querySelector === 'function'
    ? toggle.querySelector('.history-speaker-toggle-label')
    : null;
  if (toggleLabel) {
    toggleLabel.textContent = nextExpanded ? 'Hide names' : 'Edit names';
  } else {
    toggle.textContent = nextExpanded ? 'Hide names' : 'Edit names';
  }

  const isNarrow = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(max-width: 900px)').matches;
  const maxVisibleNamed = isNarrow ? 2 : 3;
  const summarize = typeof summarizeSpeakerChips === 'function'
    ? summarizeSpeakerChips
    : (samples, names, opts) => {
      const limit = opts?.maxVisibleNamed ?? 3;
      const named = [];
      let unnamedCount = 0;
      for (const s of samples || []) {
        const clean = normalizeSpeakerName(names?.[s.speaker]);
        if (clean) named.push({ speaker: s.speaker, name: clean });
        else unnamedCount += 1;
      }
      return {
        visibleNamed: named.slice(0, limit),
        overflowNamedCount: Math.max(0, named.length - limit),
        unnamedCount,
      };
    };
  const summary = summarize(historySpeakers.samples, historySpeakers.names, { maxVisibleNamed });

  if (unnamedEl) {
    if (summary.unnamedCount > 0) {
      unnamedEl.textContent = `${summary.unnamedCount} unnamed`;
      unnamedEl.hidden = false;
    } else {
      unnamedEl.textContent = '';
      unnamedEl.hidden = true;
    }
  }

  chips.hidden = nextExpanded;
  chips.replaceChildren();
  if (nextExpanded) return;

  for (const { speaker } of summary.visibleNamed) {
    const chip = document.createElement('button');
    chip.className = `history-transcript-speaker history-speaker-chip ${historySpeakers.toneOf(speaker)}`;
    chip.type = 'button';
    setHistorySpeakerLabel(chip, speaker, historySpeakers.names);
    chip.title = historySpeakers.names[speaker] || speaker;
    chip.addEventListener('click', () => focusHistorySpeaker(speaker));
    chips.appendChild(chip);
  }
  if (summary.overflowNamedCount > 0) {
    const more = document.createElement('span');
    more.className = 'history-speaker-overflow';
    more.textContent = `+${summary.overflowNamedCount}`;
    chips.appendChild(more);
  }
}

function focusHistorySpeaker(speaker) {
  if (!historySpeakers) return;
  setHistorySpeakersExpanded(true, { userInitiated: true });
  const field = historySpeakers.fields.get(speaker);
  if (!field) return;
  const rows = document.getElementById('history-speaker-rows');
  const row = typeof field.closest === 'function' ? field.closest('.speaker-row') : null;
  if (rows && row && typeof rows.scrollTop === 'number' && typeof row.offsetTop === 'number') {
    const rowTop = row.offsetTop - rows.offsetTop;
    const rowBottom = rowTop + (row.offsetHeight || 0);
    if (rowTop < rows.scrollTop) {
      rows.scrollTop = rowTop;
    } else if (rowBottom > rows.scrollTop + rows.clientHeight) {
      rows.scrollTop = Math.max(0, rowBottom - rows.clientHeight);
    }
  }
  try {
    field.focus({ preventScroll: true });
  } catch (_err) {
    field.focus();
  }
  if (typeof field.select === 'function' && field.value) {
    field.select();
  }
}

function clearHistorySpeakers() {
  stopSpeakerPreview?.();
  historySpeakers?.controller.abort();
  historySpeakers = null;
  if (typeof window !== 'undefined') window.__transcriptFollow?.drop();
  const bar = document.getElementById('history-speaker-bar');
  if (bar) bar.hidden = true;
}

function renderHistorySpeakers(meeting, segments) {
  clearHistorySpeakers();
  const bar = document.getElementById('history-speaker-bar');
  const samples = extractSpeakerSamples(segments);
  if (!bar || !samples.length) return;
  const rows = document.getElementById('history-speaker-rows');
  const status = document.getElementById('history-speaker-status');
  const player = document.getElementById('audio-player');
  const pendingSaves = new Set();
  const tones = window.speakerColorHelpers?.assignSpeakerTones(segments);
  const state = {
    meeting,
    samples,
    toneOf: (speaker) => tones?.get(speaker) || '',
    hasSaveError: false,
    async flushPendingSaves() {
      while (pendingSaves.size) await Promise.all(pendingSaves);
    },
    names: meeting.ai?.diarization?.speakerNames || {},
    fields: new Map(),
    requestedNames: new Map(),
    controller: new AbortController(),
    transcriptHash: null,
  };
  historySpeakers = state;
  status.textContent = '';
  status.classList?.remove('is-error');
  rows.replaceChildren();
  document.getElementById('history-speaker-heading').textContent = `Speakers (${samples.length})`;
  document.getElementById('history-speaker-toggle').onclick = () => (
    setHistorySpeakersExpanded(!state.expanded, { userInitiated: true })
  );
  const collapseIfNamed = (nextFocus, activePending = null) => {
    const remainingPending = activePending && pendingSaves.has(activePending)
      ? pendingSaves.size - 1
      : pendingSaves.size;
    if (historySpeakers === state && state.expanded && remainingPending === 0 && !state.hasSaveError
        && !(typeof stopSpeakerPreview === 'function') && !rows.contains(nextFocus)
        && !hasUnnamedSpeakers({ ai: { diarization: { speakerNames: state.names } } }, samples)) {
      setHistorySpeakersExpanded(false);
    }
  };
  rows.addEventListener('focusout', (event) => collapseIfNamed(event.relatedTarget), { signal: state.controller.signal });
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(max-width: 900px)');
    const onBreakpoint = () => {
      if (historySpeakers === state && !state.expanded) {
        setHistorySpeakersExpanded(false);
      }
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onBreakpoint, { signal: state.controller.signal });
    }
  }
  for (const sample of samples) {
    const { speaker } = sample;
    const { row, field } = buildSpeakerRow('history-speaker', sample, state.names, player, state.controller.signal);
    state.fields.set(speaker, field);
    rows.appendChild(row);
    state.requestedNames.set(speaker, state.names[speaker] || '');
    const save = async (nextFocus = document.activeElement, selfPromiseRef = null) => {
      const name = normalizeSpeakerName(field.value);
      if (name === state.requestedNames.get(speaker)) {
        collapseIfNamed(nextFocus, selfPromiseRef?.current || null);
        return;
      }
      state.requestedNames.set(speaker, name);
      state.hasSaveError = false;
      field.value = name;
      status.classList?.remove('is-error');
      status.textContent = 'Saving speaker name…';
      try {
        const updated = await window.electronAPI.updateMeeting(meeting.id, {
          speakerNames: { [speaker]: name },
          expectedSourceTranscriptHash: await (state.transcriptHash ||= hashSummaryTranscript(meeting.transcript)),
          expectedTranscriptionAttemptId: meeting.transcriptionResult?.attemptId || '',
        });
        if (typeof clearInFlightQueueHistoryRefresh === 'function') {
          clearInFlightQueueHistoryRefresh();
        }
        syncMeetingInList(updated);
        if (historySpeakers !== state) return;
        state.names = updated.ai?.diarization?.speakerNames || {};
        if (state.requestedNames.get(speaker) === name) {
          if (field.value === name) field.value = state.names[speaker] || '';
          state.requestedNames.set(speaker, state.names[speaker] || '');
          status.classList?.remove('is-error');
          status.textContent = 'Speaker name saved.';
        }
        updateHistorySpeakerLabels(state, updated);
        collapseIfNamed(document.activeElement, selfPromiseRef?.current || null);
        if (meetingSearchQueryNormalized) void runHistorySearch(meetingSearchQuery);
      } catch (error) {
        if (state.requestedNames.get(speaker) !== name) return;
        if (historySpeakers !== state) {
          showRecordingAlert(describeLostSpeakerName({ speaker, name, recordingTitle: meeting.title }));
          console.warn('Speaker name update failed:', error.message);
          return;
        }
        state.requestedNames.set(speaker, state.names[speaker] || '');
        state.hasSaveError = true;
        status.classList?.add('is-error');
        status.textContent = 'Could not save the name. Press Enter to try again or Escape to restore it.';
        console.warn('Speaker name update failed:', error.message);
      }
    };
    const trackSave = (nextFocus) => {
      const ref = { current: null };
      const pending = save(nextFocus, ref).finally(() => {
        pendingSaves.delete(pending);
      });
      ref.current = pending;
      pendingSaves.add(pending);
    };
    field.addEventListener('blur', (event) => trackSave(event.relatedTarget));
    field.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        trackSave();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        field.value = state.names[speaker] || '';
        state.requestedNames.set(speaker, field.value);
        state.hasSaveError = false;
        status.classList?.remove('is-error');
        status.textContent = '';
      }
    });
  }
  bar.hidden = false;
  const savedChoice = renderHistorySpeakers._lastChoice;
  const meetingKey = meeting?.id != null ? String(meeting.id) : null;
  const attemptKey = String(meeting?.transcriptionResult?.attemptId || '');
  let initialExpanded;
  if (
    savedChoice
    && meetingKey
    && savedChoice.meetingId === meetingKey
    && savedChoice.attemptId === attemptKey
    && savedChoice.sampleCount === samples.length
  ) {
    initialExpanded = savedChoice.expanded;
  } else {
    renderHistorySpeakers._lastChoice = null;
    initialExpanded = typeof getDefaultHistorySpeakersExpanded === 'function'
      ? getDefaultHistorySpeakersExpanded(meeting, samples)
      : (samples.length <= 2 && hasUnnamedSpeakers(meeting, samples));
  }
  setHistorySpeakersExpanded(initialExpanded);
}

function updateHistorySpeakerLabels(state, meeting) {
  for (const badge of document.querySelectorAll('#meeting-transcript [data-speaker-key]')) {
    setHistorySpeakerLabel(badge, badge.dataset.speakerKey, state.names);
  }
  updateSummaryTagMismatchBanner(meeting);
  setHistorySpeakersExpanded(state.expanded);
}

/** Draws what was said. The header the app writes above it is left out here only: its facts are under the title. */
function renderHistoryTranscriptMarkdown(
  transcriptEl, markdown, segments = parseTranscriptMarkdownSegments(markdown, {}, { withoutHeader: true }),
) {
  transcriptEl.classList.remove('markdown-body');
  clearElement(transcriptEl);

  if (!segments.length) {
    const { body } = window.transcriptHeaderHelpers.splitTranscriptHeader(markdown);
    if (!body.trim()) {
      const empty = document.createElement('p');
      empty.className = 'placeholder';
      empty.textContent = 'No speech transcribed.';
      transcriptEl.appendChild(empty);
      return;
    }
    transcriptEl.classList.add('markdown-body');
    renderMarkdownInto(transcriptEl, body);
    return;
  }

  const fragment = document.createDocumentFragment();
  const drawn = [];
  segments.forEach((segment) => {
    const segmentDiv = document.createElement('div');
    segmentDiv.className = 'history-transcript-segment';
    const startSec = parseTimestampStringToSeconds(segment.start);
    const endSec = parseTimestampStringToSeconds(segment.end);
    if (startSec !== null) {
      segmentDiv.dataset.startSec = String(startSec);
    }
    if (endSec !== null) {
      segmentDiv.dataset.endSec = String(endSec);
    }

    const meta = document.createElement('div');
    meta.className = 'history-transcript-meta';
    meta.setAttribute('dir', 'ltr');

    if (startSec !== null) {
      const timestamp = document.createElement('button');
      timestamp.type = 'button';
      timestamp.title = `Jump audio to ${segment.start}`;
      timestamp.setAttribute('aria-label', `Jump audio to ${segment.start}`);
      timestamp.setAttribute('dir', 'ltr');
      timestamp.addEventListener('click', () => seekMeetingAudio(startSec));
      timestamp.className = 'history-transcript-timestamp';
      timestamp.textContent = `[${segment.start} - ${segment.end}]`;
      meta.appendChild(timestamp);
    }

    if (segment.speaker) {
      const editable = historySpeakers && isCanonicalSpeakerKey(segment.speaker);
      const speaker = document.createElement(editable ? 'button' : 'span');
      speaker.className = 'history-transcript-speaker';
      speaker.setAttribute('dir', 'ltr');
      const speakerBdi = document.createElement('bdi');
      speakerBdi.setAttribute('dir', 'auto');
      speaker.appendChild(speakerBdi);
      if (editable) {
        speaker.type = 'button';
        speaker.className += ` ${historySpeakers.toneOf(segment.speaker)}`;
        speaker.dataset.speakerKey = segment.speaker;
        setHistorySpeakerLabel(speaker, segment.speaker, historySpeakers.names);
        speaker.addEventListener('click', () => focusHistorySpeaker(segment.speaker));
      } else {
        speakerBdi.textContent = segment.speaker;
      }
      meta.appendChild(speaker);
    }

    const text = document.createElement('div');
    text.className = 'history-transcript-text';
    text.setAttribute('dir', 'auto');
    text.textContent = segment.text || '';

    segmentDiv.append(meta, text);
    fragment.appendChild(segmentDiv);
    drawn.push({ startSec, node: segmentDiv });
  });
  transcriptEl.appendChild(fragment);
  window.__transcriptFollow?.draw(drawn);
}

function setupDiarizationEvents() {
  if (window.electronAPI.onDiarizationProgress) {
    registerCleanup(window.electronAPI.onDiarizationProgress((progress) => {
      if (progress && progress.message) {
        addLog(progress.message);
      }
    }));
  }
}
