// The speaker panel of the open recording: names, samples and audio seek.

let pendingAudioSeekCleanup = null;

/** Whether the player holds this file and can play it. */
function isAudioLoaded(audioPath) {
  const player = document.getElementById('audio-player');
  return Boolean(audioPath) && !player.error && player.getAttribute('src') === window.electronAPI.buildFileUrl(audioPath);
}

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
  pendingAudioSeekCleanup.seconds = numeric;
  /** Asks for the same place again, without starting anything. */
  pendingAudioSeekCleanup.askAgain = () => seekMeetingAudio(numeric, { player, afterSeek: afterSeek && (() => {}) });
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
  // The recording plays through the same element. It waits here, paused, and is put back when the sample ends.
  // Before the audio has loaded, it is on its way to the place that a citation or a time asked for.
  const waitingSeek = pendingAudioSeekCleanup;
  const recordingSeconds = waitingSeek ? waitingSeek.seconds : player.currentTime;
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
    if (waitingSeek) waitingSeek.askAgain();
    else if (player.currentTime !== recordingSeconds) player.currentTime = recordingSeconds;
    updateButton(false);
  };
  stop.player = player;
  stop.recordingSeconds = recordingSeconds;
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
  if (player?.getAttribute('src') && sample.startSec !== null) {
    const preview = document.createElement('button');
    preview.type = 'button';
    preview.className = 'btn btn-small speaker-preview';
    previewButton = preview;
    const timestamp = formatJumpTimestamp(sample.startSec);
    const update = (playing) => {
      preview.setAttribute('aria-pressed', String(playing));
      if (isHistoryCompact) {
        preview.setAttribute('aria-label', `Play sample for ${sample.speaker} at ${timestamp}`);
        preview.textContent = playing ? '❚❚' : '▶';
      } else {
        preview.setAttribute('aria-label', `Play voice sample for ${sample.speaker} at ${timestamp}`);
        preview.textContent = `${playing ? '❚❚' : '▶'} ${timestamp}`;
      }
    };
    update(false);
    preview.addEventListener('click', () => playSpeakerSample(preview, player, sample, update));
    const showAvailable = () => {
      preview.disabled = Boolean(player.error);
      preview.title = player.error ? 'Recording audio isn’t available' : (isHistoryCompact ? `Play a sample at ${timestamp}` : '');
    };
    showAvailable();
    for (const type of ['error', 'loadedmetadata']) player.addEventListener(type, showAvailable, { signal });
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

let historySpeakerPanel = null;

/** The panel over the text with the names and voice samples, opened by "3 speakers" beside Copy. */
function getHistorySpeakerPanel() {
  const button = document.getElementById('history-speaker-toggle');
  const panel = document.getElementById('history-speaker-bar');
  if (!historySpeakerPanel && button && panel) {
    historySpeakerPanel = createAnchoredPanel({
      button,
      panel,
      endAt: document.getElementById('recording-menu-btn'),
      onOpen: () => historySpeakers?.showSaveState(),
      onClose: () => {
        // Nobody could stop it any more.
        stopSpeakerPreview?.();
        // A field that goes away with the panel does not always tell that it was left.
        historySpeakers?.saveTypedNames();
      },
    });
  }
  return historySpeakerPanel;
}

/** The button says how many speakers there are, on the tab of the transcript, and the panel how many have no name. */
function updateSpeakerButton() {
  const button = document.getElementById('history-speaker-toggle');
  if (!button) return;
  button.hidden = !historySpeakers || activeHistoryDetailTab !== 'transcript';
  if (!historySpeakers) return;
  const { samples, names } = historySpeakers;
  document.getElementById('history-speaker-count').textContent = `${samples.length} ${samples.length === 1 ? 'speaker' : 'speakers'}`;
  const unnamed = samples.filter(({ speaker }) => !normalizeSpeakerName(names[speaker])).length;
  document.getElementById('history-speaker-unnamed').textContent = unnamed ? `${unnamed} without a name` : '';
}

/**
 * Opens the panel. In a narrow window its button is in the menu, so the panel stands at the button of the menu. That one
 * comes after the panel in the page, so `takeFocus` puts the focus inside, where Tab and Escape work.
 */
function openHistorySpeakerPanel({ opener, takeFocus = false } = {}) {
  const button = document.getElementById('history-speaker-toggle');
  const anchor = button.checkVisibility?.() === false ? document.getElementById('recording-menu-btn') : button;
  getHistorySpeakerPanel()?.open({ anchor, opener });
  if (takeFocus) document.getElementById('history-speaker-bar').focus({ preventScroll: true });
}

function focusHistorySpeaker(speaker, opener) {
  if (!historySpeakers) return;
  openHistorySpeakerPanel({ opener });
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
  historySpeakerPanel?.close();
  historySpeakers?.controller.abort();
  historySpeakers = null;
  if (typeof window !== 'undefined') window.__transcriptFollow?.drop();
  updateSpeakerButton();
}

/** Whether both hold the same text, so that a speaker of one is that speaker in the other. */
function isSameTranscript(one, other) {
  const attemptOf = ({ transcriptionResult }) => transcriptionResult?.attemptId || '';
  return meetingIdsEqual(one.id, other.id) && attemptOf(one) === attemptOf(other) && one.transcript === other.transcript;
}

/**
 * The names on their way to the library, one queue for each transcript that has some. A panel that is drawn again goes on
 * with the queue of the one before: `waiting` in the order of the entries, `running` the saves until their end is told.
 */
const speakerSaveQueues = new Set();

function getSpeakerSaveQueue(meeting) {
  return [...speakerSaveQueues].find((queue) => isSameTranscript(queue.meeting, meeting))
    || { meeting, transcriptHash: null, waiting: [], running: new Set() };
}

/** The name that a speaker will have: the newest one on its way, else the stored one. */
function getComingSpeakerName({ saveQueue, names }, speaker) {
  return (saveQueue.waiting.findLast((request) => request.speaker === speaker)?.name ?? names[speaker]) || '';
}

/** What is typed in the open panel, and where the cursor is. */
function readTypedSpeakerNames({ fields, requestedNames }) {
  const [speaker, field] = [...fields].find(([, item]) => item === document.activeElement) || [];
  return {
    names: [...fields].filter(([key, { value }]) => value !== requestedNames.get(key)).map(([key, { value }]) => [key, value]),
    cursor: field && { speaker, at: [field.selectionStart, field.selectionEnd, field.selectionDirection] },
  };
}

function renderHistorySpeakers(meeting, segments) {
  const bar = document.getElementById('history-speaker-bar');
  // The same recording is only drawn again, for example because a transcription ended: whoever types goes on typing.
  // In another transcript the speaker can be somebody else, so nothing that is typed goes there.
  const before = historySpeakerPanel?.isOpen() && meetingIdsEqual(historySpeakers?.meeting.id, meeting.id) ? historySpeakers : null;
  const typed = before && isSameTranscript(before.meeting, meeting) ? readTypedSpeakerNames(before) : { names: [] };
  const hadFocus = Boolean(before && bar.contains(document.activeElement));
  historySpeakers?.reportLostNames();
  clearHistorySpeakers();
  const samples = extractSpeakerSamples(segments);
  if (!bar || !samples.length) return;
  const rows = document.getElementById('history-speaker-rows');
  const status = document.getElementById('history-speaker-status');
  const player = document.getElementById('audio-player');
  const saveQueue = getSpeakerSaveQueue(meeting);
  const pendingSaves = new Set();
  /** What the person was already told outside the panel: speaker -> name. */
  const told = new Map();
  const tones = window.speakerColorHelpers?.assignSpeakerTones(segments);
  const state = {
    meeting,
    samples,
    toneOf: (speaker) => tones?.get(speaker) || '',
    /** The speakers whose typed name was not stored. Only a new save or Escape in their own field takes one out. */
    failedSpeakers: new Set(),
    saveQueue,
    async flushPendingSaves() {
      while (saveQueue.running.size) await Promise.all(saveQueue.running);
    },
    /** For when the panel is closed or goes away: one message with every name that it could not store, once its saves have ended. */
    reportLostNames() {
      if (pendingSaves.size) return;
      const lost = [...state.failedSpeakers]
        .map((speaker) => ({ speaker, name: normalizeSpeakerName(state.fields.get(speaker).value) }))
        .filter(({ speaker, name }) => name !== (state.names[speaker] || '') && told.get(speaker) !== name);
      lost.forEach(({ speaker, name }) => told.set(speaker, name));
      if (lost.length) showRecordingAlert(describeLostSpeakerNames(lost, meeting.title));
    },
    /** The line under the names. A name that is not stored stays on it, whatever happens to the others. */
    showSaveState(text = '') {
      const failed = [...state.failedSpeakers];
      status.classList?.[failed.length ? 'add' : 'remove']('is-error');
      status.textContent = failed.length
        ? `Could not save the name for ${failed.join(', ')}. Press Enter to try again or Escape to restore it.` : text;
    },
    names: meeting.ai?.diarization?.speakerNames || {},
    fields: new Map(),
    requestedNames: new Map(),
    controller: new AbortController(),
  };
  const saves = [];
  state.saveTypedNames = () => saves.forEach((saveOne) => saveOne());
  historySpeakers = state;
  state.showSaveState();
  rows.replaceChildren();
  for (const sample of samples) {
    const { speaker } = sample;
    const { row, field } = buildSpeakerRow('history-speaker', sample, state.names, player, state.controller.signal);
    state.fields.set(speaker, field);
    rows.appendChild(row);
    state.requestedNames.set(speaker, getComingSpeakerName(state, speaker));
    field.value = state.requestedNames.get(speaker);
    const save = async () => {
      const name = normalizeSpeakerName(field.value);
      if (name === state.requestedNames.get(speaker)) return;
      const request = { speaker, name };
      saveQueue.waiting.push(request);
      state.requestedNames.set(speaker, name);
      state.failedSpeakers.delete(speaker);
      told.delete(speaker);
      field.value = name;
      state.showSaveState('Saving speaker name…');
      try {
        const updated = await window.electronAPI.updateMeeting(meeting.id, {
          speakerNames: { [speaker]: name },
          expectedSourceTranscriptHash: await (saveQueue.transcriptHash ||= hashSummaryTranscript(meeting.transcript)),
          expectedTranscriptionAttemptId: meeting.transcriptionResult?.attemptId || '',
        });
        saveQueue.waiting = saveQueue.waiting.filter((other) => other !== request);
        if (typeof clearInFlightQueueHistoryRefresh === 'function') {
          clearInFlightQueueHistoryRefresh();
        }
        syncMeetingInList(updated);
        if (historySpeakers !== state) {
          takeStoredSpeakerName(saveQueue, request, updated);
          return;
        }
        state.names = updated.ai?.diarization?.speakerNames || {};
        if (state.requestedNames.get(speaker) === name) {
          if (field.value === name) field.value = state.names[speaker] || '';
          state.requestedNames.set(speaker, getComingSpeakerName(state, speaker));
          state.showSaveState('Speaker name saved.');
        }
        updateHistorySpeakerLabels(state, updated);
        if (meetingSearchQueryNormalized) void runHistorySearch(meetingSearchQuery);
      } catch (error) {
        const isNewest = saveQueue.waiting.findLast((other) => other.speaker === speaker) === request;
        saveQueue.waiting = saveQueue.waiting.filter((other) => other !== request);
        // A newer name is on its way, so nothing is lost with this one.
        if (!isNewest || state.requestedNames.get(speaker) !== name) return;
        state.requestedNames.set(speaker, getComingSpeakerName(state, speaker));
        const panel = historySpeakers;
        if (panel !== state && panel?.saveQueue === saveQueue && panel.requestedNames.get(speaker) === name) {
          panel.requestedNames.set(speaker, getComingSpeakerName(panel, speaker));
        }
        state.failedSpeakers.add(speaker);
        if (historySpeakers === state) state.showSaveState();
        console.warn('Speaker name update failed:', error.message);
      }
    };
    const trackSave = () => {
      const pending = save().finally(() => {
        pendingSaves.delete(pending);
        saveQueue.running.delete(pending);
        if (!saveQueue.running.size) speakerSaveQueues.delete(saveQueue);
        // The panel is closed or gone, so its line cannot say it.
        if (historySpeakers !== state || !historySpeakerPanel?.isOpen()) state.reportLostNames();
      });
      pendingSaves.add(pending);
      saveQueue.running.add(pending);
      speakerSaveQueues.add(saveQueue);
    };
    saves.push(trackSave);
    field.addEventListener('blur', trackSave);
    field.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        trackSave();
      } else if (event.key === 'Escape') {
        // With nothing to take back, the key closes the panel.
        if (field.value === state.requestedNames.get(speaker) && !state.failedSpeakers.has(speaker)) return;
        event.preventDefault();
        event.stopPropagation();
        // While a save of this name runs, that name is the one that will be stored.
        field.value = state.requestedNames.get(speaker);
        state.failedSpeakers.delete(speaker);
        state.showSaveState(pendingSaves.size ? 'Saving speaker name…' : '');
      }
    });
  }
  getHistorySpeakerPanel();
  updateSpeakerButton();
  for (const [speaker, name] of typed.names) state.fields.get(speaker).value = name;
  if (typed.cursor) {
    focusHistorySpeaker(typed.cursor.speaker);
    state.fields.get(typed.cursor.speaker).setSelectionRange?.(...typed.cursor.at);
  } else if (before) {
    openHistorySpeakerPanel({ takeFocus: hadFocus });
  }
}

/**
 * A name was stored after its panel was drawn again, for example because a transcription ended. The new panel of the
 * same transcript gets it. A name that is typed, on its way or not stored there stays.
 */
function takeStoredSpeakerName(saveQueue, { speaker, name }, updated) {
  const panel = historySpeakers;
  if (panel?.saveQueue !== saveQueue || !panel.fields.has(speaker)) return;
  const stored = updated.ai?.diarization?.speakerNames?.[speaker] || '';
  const field = panel.fields.get(speaker);
  panel.names = { ...panel.names, [speaker]: stored };
  if (panel.requestedNames.get(speaker) === name) {
    panel.requestedNames.set(speaker, getComingSpeakerName(panel, speaker));
    if (field.value === name) field.value = stored;
  }
  updateHistorySpeakerLabels(panel, updated);
}

function updateHistorySpeakerLabels(state, meeting) {
  for (const badge of document.querySelectorAll('#meeting-transcript [data-speaker-key]')) {
    setHistorySpeakerLabel(badge, badge.dataset.speakerKey, state.names);
  }
  updateSummaryTagMismatchBanner(meeting);
  updateSpeakerButton();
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
      timestamp.textContent = `${segment.start} – ${segment.end}`;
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
        speaker.addEventListener('click', () => focusHistorySpeaker(segment.speaker, speaker));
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
