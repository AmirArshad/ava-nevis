// The History list: loading and caching recordings, search, refresh and the list rows.

let meetingHistoryRequestEpoch = 0;
/** Counts the changes this window made to `meetings`, so an older list is not taken for the newest state. */
let meetingListChanges = 0;
let inFlightQueueHistoryRefreshPromise = null;
const inFlightMeetingDetailRequests = new Map();
const prefetchedMeetingDetails = new Map();
const meetingDetailGenerationById = new Map();
let globalMeetingDetailGeneration = 0;
let prefetchExpiryTimer = null;
const PREFETCHED_MEETING_TTL_MS = 3000;
const PREFETCHED_MEETING_MAX_ENTRIES = 12;
const checkedMeetingIds = new Set();

function getMeetingDetailGeneration(meetingId) {
  const key = String(meetingId || '');
  if (!key) return globalMeetingDetailGeneration;
  return meetingDetailGenerationById.get(key) || globalMeetingDetailGeneration;
}

function bumpMeetingDetailGeneration(meetingId) {
  if (meetingId == null) {
    globalMeetingDetailGeneration += 1;
    meetingDetailGenerationById.clear();
    return globalMeetingDetailGeneration;
  }
  const key = String(meetingId);
  const next = getMeetingDetailGeneration(key) + 1;
  meetingDetailGenerationById.set(key, next);
  return next;
}

function clearPrefetchExpiryTimer() {
  if (prefetchExpiryTimer !== null) {
    clearTimeout(prefetchExpiryTimer);
    prefetchExpiryTimer = null;
  }
}

function prunePrefetchedMeetingDetails(now = Date.now()) {
  for (const [id, entry] of prefetchedMeetingDetails.entries()) {
    if (!entry || (now - entry.fetchedAt) > PREFETCHED_MEETING_TTL_MS) {
      prefetchedMeetingDetails.delete(id);
    }
  }
  while (prefetchedMeetingDetails.size > PREFETCHED_MEETING_MAX_ENTRIES) {
    const oldestKey = prefetchedMeetingDetails.keys().next().value;
    if (oldestKey === undefined) break;
    prefetchedMeetingDetails.delete(oldestKey);
  }
  if (prefetchedMeetingDetails.size === 0) {
    clearPrefetchExpiryTimer();
  }
}

function schedulePrefetchExpirySweep() {
  if (prefetchExpiryTimer !== null || prefetchedMeetingDetails.size === 0) {
    return;
  }
  prefetchExpiryTimer = setTimeout(() => {
    prefetchExpiryTimer = null;
    prunePrefetchedMeetingDetails();
    if (prefetchedMeetingDetails.size > 0) {
      schedulePrefetchExpirySweep();
    }
  }, PREFETCHED_MEETING_TTL_MS);
  if (typeof prefetchExpiryTimer?.unref === 'function') {
    prefetchExpiryTimer.unref();
  }
}

function storePrefetchedMeeting(key, meeting, requestGen) {
  if (!key || !meeting) return;
  if (getMeetingDetailGeneration(key) !== requestGen) return;
  const now = Date.now();
  prunePrefetchedMeetingDetails(now);
  if (prefetchedMeetingDetails.has(key)) {
    prefetchedMeetingDetails.delete(key);
  }
  while (prefetchedMeetingDetails.size >= PREFETCHED_MEETING_MAX_ENTRIES) {
    const oldestKey = prefetchedMeetingDetails.keys().next().value;
    if (oldestKey === undefined) break;
    prefetchedMeetingDetails.delete(oldestKey);
  }
  prefetchedMeetingDetails.set(key, { meeting, fetchedAt: now, gen: requestGen });
  schedulePrefetchExpirySweep();
}

/** Call this with every change of a recording: a list that was asked for before is older than the change. */
function clearInFlightQueueHistoryRefresh() {
  meetingListChanges += 1;
  inFlightQueueHistoryRefreshPromise = null;
}

function invalidateMeetingDetailCache(meetingId) {
  bumpMeetingDetailGeneration(meetingId);
  if (meetingId == null) {
    inFlightMeetingDetailRequests.clear();
    prefetchedMeetingDetails.clear();
    clearPrefetchExpiryTimer();
    return;
  }
  const key = String(meetingId);
  inFlightMeetingDetailRequests.delete(key);
  prefetchedMeetingDetails.delete(key);
  if (prefetchedMeetingDetails.size === 0) {
    clearPrefetchExpiryTimer();
  }
}

function getFreshPrefetchedMeeting(meetingId, { consume = false } = {}) {
  const key = String(meetingId || '');
  if (!key) return null;
  const entry = prefetchedMeetingDetails.get(key);
  if (!entry) return null;
  if (
    (Date.now() - entry.fetchedAt) > PREFETCHED_MEETING_TTL_MS
    || entry.gen !== getMeetingDetailGeneration(key)
  ) {
    prefetchedMeetingDetails.delete(key);
    if (prefetchedMeetingDetails.size === 0) {
      clearPrefetchExpiryTimer();
    }
    return null;
  }
  if (consume) {
    prefetchedMeetingDetails.delete(key);
    if (prefetchedMeetingDetails.size === 0) {
      clearPrefetchExpiryTimer();
    }
  }
  return entry.meeting;
}

function fetchMeetingDetailsCoalesced(meetingId, { consumePrefetch = false, storePrefetch = false } = {}) {
  const key = String(meetingId || '');
  if (!key) return Promise.resolve(null);
  if (consumePrefetch) {
    const cached = getFreshPrefetchedMeeting(key, { consume: true });
    if (cached) {
      return Promise.resolve(cached);
    }
  }
  const requestGen = getMeetingDetailGeneration(key);
  const existing = inFlightMeetingDetailRequests.get(key);
  if (existing && existing.gen === requestGen) {
    return consumePrefetch
      ? existing.promise.then((meeting) => {
        prefetchedMeetingDetails.delete(key);
        return meeting;
      })
      : existing.promise;
  }
  const entry = { gen: requestGen, promise: null };
  const request = Promise.resolve(window.electronAPI.getMeeting(key)).then((meeting) => {
    if (
      storePrefetch
      && meeting
      && inFlightMeetingDetailRequests.get(key) === entry
      && getMeetingDetailGeneration(key) === requestGen
    ) {
      storePrefetchedMeeting(key, meeting, requestGen);
    }
    return meeting;
  });
  entry.promise = request;
  inFlightMeetingDetailRequests.set(key, entry);
  const cleanup = () => {
    if (inFlightMeetingDetailRequests.get(key) === entry) {
      inFlightMeetingDetailRequests.delete(key);
    }
  };
  // Use .then(cleanup, cleanup) instead of .finally(cleanup) to avoid spawning
  // an unhandled rejected derived promise on IPC failure (L1).
  request.then(cleanup, cleanup);
  return request;
}

function prefetchReadyMeetingDetails(meetingId) {
  const key = String(meetingId || '');
  if (!key || !window.electronAPI || typeof window.electronAPI.getMeeting !== 'function') {
    return;
  }
  invalidateMeetingDetailCache(key);
  // Keep prefetched details strictly separate from the authoritative `meetings`
  // list so a stale prefetch continuation can never resurrect a deleted
  // recording or overwrite a newer rename/tag/speaker edit (M4).
  void fetchMeetingDetailsCoalesced(key, { storePrefetch: true }).catch((error) => {
    console.warn(`Prefetch for completed recording ${key} failed:`, error);
  });
}

function createDeleteIcon() {
  const svg = createSvgElement('svg', {
    width: '14',
    height: '14',
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });

  svg.appendChild(createSvgElement('polyline', { points: '3 6 5 6 21 6' }));
  svg.appendChild(createSvgElement('path', {
    d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
  }));

  return svg;
}

function createDeleteButton() {
  const button = document.createElement('button');
  button.className = 'delete-btn-list';
  button.title = 'Delete';
  button.setAttribute('aria-label', 'Delete recording');

  button.appendChild(createDeleteIcon());

  return button;
}

function createMeetingCheckbox(meetingId) {
  const box = document.createElement('div');
  box.className = 'meeting-checkbox';
  box.setAttribute('role', 'checkbox');
  box.setAttribute('aria-checked', 'false');
  box.setAttribute('tabindex', '0');
  box.title = 'Select recording';
  box.dataset.id = meetingId;

  const svg = createSvgElement('svg', {
    width: '11',
    height: '11',
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '3.2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });
  svg.appendChild(createSvgElement('polyline', { points: '5 12 10 17 19 7' }));
  box.appendChild(svg);

  return box;
}

function createMeetingListItem(meeting) {
  const item = document.createElement('div');
  item.className = 'meeting-item';
  item.dataset.id = meeting.id;

  const checkbox = createMeetingCheckbox(meeting.id);
  checkbox.setAttribute('aria-label', `Select ${meeting.title}`);

  const body = document.createElement('div');
  body.className = 'meeting-item-body';

  const info = document.createElement('button');
  info.type = 'button';
  info.className = 'meeting-info';
  info.setAttribute('aria-label', meeting.title);
  info.addEventListener('click', () => selectMeeting(meeting.id, { reveal: true }));

  const title = document.createElement('div');
  title.className = 'meeting-item-title';
  title.textContent = meeting.title;

  const metaRow = document.createElement('div');
  metaRow.className = 'meeting-meta-row';

  const date = document.createElement('span');
  date.className = 'meeting-item-date';
  date.textContent = formatRelativeDate(meeting.date);
  date.title = formatDate(meeting.date);

  const duration = document.createElement('span');
  duration.className = 'meeting-item-duration';
  duration.textContent = meeting.duration;

  const tagMeta = getTagMeta(meeting && meeting.tag);
  const tagPill = tagMeta ? document.createElement('span') : null;
  if (tagPill) {
    tagPill.className = 'meeting-item-tag-pill';
    tagPill.dataset.tag = tagMeta.slug;
    const dot = document.createElement('span');
    dot.className = 'recording-tag-dot';
    dot.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.textContent = tagMeta.shortLabel;
    tagPill.append(dot, label);
  }

  if (meeting && meeting.transcriptionStatus && meeting.transcriptionStatus !== 'completed') {
    const statusTag = document.createElement('span');
    const audioOnly = typeof isAudioOnlyMeeting === 'function' && isAudioOnlyMeeting(meeting);
    statusTag.className = audioOnly
      ? 'meeting-item-duration meeting-item-audio-only-badge'
      : 'meeting-item-duration';
    const languageUnavailable = (meeting.transcriptionStatus === 'failed' || meeting.transcriptionStatus === 'pending')
      && !resolveTranscriptionRetryAvailability(meeting).available;
    statusTag.textContent = audioOnly
      ? 'Audio only'
      : (languageUnavailable
        ? 'Language not supported'
        : (meeting.transcriptionStatus === 'failed' ? 'Transcription failed' : 'Awaiting transcription'));
    metaRow.append(date, duration, statusTag);
    if (tagPill) metaRow.appendChild(tagPill);
  } else {
    metaRow.append(date, duration);
    if (tagPill) metaRow.appendChild(tagPill);
  }
  info.append(title, metaRow);
  body.appendChild(info);

  const bestPassage = meeting && meeting.searchMeta && meeting.searchMeta.bestPassage;
  if (bestPassage) {
    const snippetRow = document.createElement('div');
    snippetRow.className = 'meeting-item-snippet-row';

    const snippetEl = document.createElement('div');
    snippetEl.className = 'meeting-item-snippet';
    const parts = buildHighlightSegmentsFromParts(bestPassage.snippetParts);
    if (parts.length > 0) {
      for (const part of parts) {
        if (part.match) {
          const mark = document.createElement('mark');
          mark.textContent = part.text;
          snippetEl.appendChild(mark);
        } else {
          snippetEl.appendChild(document.createTextNode(part.text));
        }
      }
    } else if (bestPassage.excerpt || bestPassage.text) {
      snippetEl.textContent = bestPassage.excerpt || bestPassage.text;
    }

    if (snippetEl.childNodes.length > 0) {
      snippetRow.appendChild(snippetEl);
    }

    const jumpTimeLabel = formatJumpTimestamp(bestPassage.startSec);
    if (jumpTimeLabel) {
      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'meeting-item-jump-pill';
      jumpBtn.textContent = jumpTimeLabel;
      jumpBtn.title = `Jump to ${jumpTimeLabel} in transcript`;
      jumpBtn.setAttribute('aria-label', `Jump to ${jumpTimeLabel} in ${meeting.title}`);
      jumpBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void openMeetingAtTimestamp(meeting.id, bestPassage.startSec);
      });
      snippetRow.appendChild(jumpBtn);
    }

    if (snippetRow.childNodes.length > 0) {
      body.appendChild(snippetRow);
    }
  }

  const deleteBtn = createDeleteButton();

  item.append(checkbox, body, deleteBtn);

  checkbox.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleMeetingChecked(meeting.id);
  });

  checkbox.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      toggleMeetingChecked(meeting.id);
    }
  });

  deleteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    deleteMeetingHandler(meeting.id);
  });

  return item;
}

/** Loads the list. Returns what failed, for a caller that has to say so. */
async function loadMeetingHistory({ scan = false, fromQueueEvent = false } = {}) {
  const canTrackQueueRefresh = typeof inFlightQueueHistoryRefreshPromise !== 'undefined';
  if (!scan && !fromQueueEvent && canTrackQueueRefresh && inFlightQueueHistoryRefreshPromise) {
    return inFlightQueueHistoryRefreshPromise;
  }
  if (canTrackQueueRefresh && (scan || fromQueueEvent)) {
    inFlightQueueHistoryRefreshPromise = null;
  }

  const run = (async () => {
    const outcome = { scanFailed: false, listFailed: false };
    if (scan) {
      try {
        const scanResult = await window.electronAPI.scanRecordings();
        if (scanResult.added > 0) {
          addLog(`Found ${scanResult.added} recording(s) not in database`);
        }
      } catch (scanError) {
        console.warn('Scan failed:', scanError);
        outcome.scanFailed = true;
      }
    }

    const requestEpoch = ++meetingHistoryRequestEpoch;
    try {
      let loadedMeetings;
      let next;
      do {
        const changesAtRequest = meetingListChanges;
        loadedMeetings = await window.electronAPI.listMeetings();
        next = resolveLoadedList({
          request: requestEpoch, newestRequest: meetingHistoryRequestEpoch, changesAtRequest, changes: meetingListChanges,
        });
      } while (next === 'ask-again');
      if (next === 'drop') return outcome;
      meetings = loadedMeetings;
      if (meetingSearchQueryNormalized) {
        void runHistorySearch(meetingSearchQuery);
      } else {
        renderMeetingList();
      }
      renderActivityList();
      const emptyDetail = document.getElementById('meeting-details-empty');
      if (!currentMeetingId && emptyDetail) emptyDetail.style.display = meetings.length ? 'flex' : 'none';
    } catch (error) {
      if (requestEpoch !== meetingHistoryRequestEpoch) return outcome;
      outcome.listFailed = true;
      console.error('Failed to load meeting history:', error);
      setPlaceholder(meetingList, 'Could not load recordings. Refresh to try again.');
      renderActivityList();
    }
    return outcome;
  })();

  if (fromQueueEvent && canTrackQueueRefresh) {
    inFlightQueueHistoryRefreshPromise = run;
    run.finally(() => {
      if (inFlightQueueHistoryRefreshPromise === run) {
        inFlightQueueHistoryRefreshPromise = null;
      }
    });
  }

  return run;
}

async function runHistorySearch(rawQuery) {
  const normalized = normalizeHistorySearchQuery(rawQuery);
  meetingSearchQuery = rawQuery || '';
  meetingSearchQueryNormalized = normalized.toLowerCase();
  const epoch = ++meetingSearchEpoch;

  if (!normalized) {
    meetingSearchResults = null;
    renderMeetingList();
    return;
  }

  try {
    if (window.electronAPI && typeof window.electronAPI.searchHistory === 'function') {
      const response = await window.electronAPI.searchHistory({
        query: normalized,
        limit: 50,
        maxMatches: 3,
        ...(activeHistoryTagFilter ? { tags: [activeHistoryTagFilter] } : {}),
      });
      if (epoch !== meetingSearchEpoch) {
        return;
      }
      meetingSearchResults = Array.isArray(response && response.meetings)
        ? response.meetings
        : [];
      renderMeetingList();
      return;
    }
  } catch (error) {
    console.warn('History search failed, falling back to title filter:', error);
  }

  if (epoch !== meetingSearchEpoch) {
    return;
  }
  meetingSearchResults = null;
  renderMeetingList();
}

// Render meeting list
function renderMeetingList() {
  renderHistoryTagFilterBar();
  const query = meetingSearchQueryNormalized;
  const filtered = !query
    ? filterMeetingsByTag(meetings, activeHistoryTagFilter)
    : (Array.isArray(meetingSearchResults)
      ? mergeSearchResultsWithMeetings(meetings, { meetings: meetingSearchResults }, { tag: activeHistoryTagFilter })
      : fallbackFilterMeetingsByTitle(meetings, query, { tag: activeHistoryTagFilter }));

  if (filtered.length === 0) {
    if (meetings.length === 0) {
      clearElement(meetingList);
      const wrap = document.createElement('div');
      wrap.className = 'history-empty-state';
      const msg = document.createElement('p');
      msg.className = 'placeholder';
      msg.textContent = 'No recordings yet. Record audio or import a file.';
      const importBtn = document.createElement('button');
      importBtn.type = 'button';
      importBtn.className = 'btn btn-small btn-secondary';
      importBtn.textContent = 'Import audio';
      importBtn.title = 'Import audio… (MP3, WAV, Opus)';
      importBtn.addEventListener('click', () => {
        if (typeof triggerAudioImportFromUi === 'function') {
          triggerAudioImportFromUi(importBtn);
        } else {
          document.getElementById('import-audio-button')?.click();
        }
      });
      const hint = document.createElement('p');
      hint.className = 'history-empty-formats';
      hint.textContent = 'MP3, WAV, Opus';
      wrap.append(msg, importBtn, hint);
      meetingList.appendChild(wrap);
    } else {
      setPlaceholder(meetingList, 'No matching recordings');
    }
    updateSelectionToolbar();
    restoreInlineTitleEditorFocus();
    return;
  }

  clearElement(meetingList);

  // Defense-in-depth: Track rendered IDs to skip duplicates from backend
  const renderedIds = new Set();
  const fragment = document.createDocumentFragment();

  filtered.forEach((meeting) => {
    if (renderedIds.has(meeting.id)) {
      console.warn(`Skipping duplicate meeting ID in render: ${meeting.id}`);
      return;
    }
    renderedIds.add(meeting.id);

    const item = createMeetingListItem(meeting);
    if (checkedMeetingIds.has(String(meeting.id))) {
      item.classList.add('checked');
      const cb = item.querySelector('.meeting-checkbox');
      if (cb) {
        cb.classList.add('checked');
        cb.setAttribute('aria-checked', 'true');
      }
    }
    if (currentMeetingId !== null && String(currentMeetingId) === String(meeting.id)) {
      item.classList.add('selected');
    }
    fragment.appendChild(item);
  });

  meetingList.appendChild(fragment);

  updateSelectionToolbar();
  restoreInlineTitleEditorFocus();
}

// ---- Multi-select state for meetings ----
function toggleMeetingChecked(meetingId) {
  const id = String(meetingId);
  if (checkedMeetingIds.has(id)) {
    checkedMeetingIds.delete(id);
  } else {
    checkedMeetingIds.add(id);
  }

  const item = meetingList.querySelector(`.meeting-item[data-id="${CSS.escape(id)}"]`);
  if (item) {
    const isChecked = checkedMeetingIds.has(id);
    item.classList.toggle('checked', isChecked);
    const cb = item.querySelector('.meeting-checkbox');
    if (cb) {
      cb.classList.toggle('checked', isChecked);
      cb.setAttribute('aria-checked', String(isChecked));
    }
  }

  updateSelectionToolbar();
}

function clearMeetingSelection() {
  checkedMeetingIds.clear();
  meetingList.querySelectorAll('.meeting-item.checked').forEach((el) => {
    el.classList.remove('checked');
    const cb = el.querySelector('.meeting-checkbox');
    if (cb) {
      cb.classList.remove('checked');
      cb.setAttribute('aria-checked', 'false');
    }
  });
  updateSelectionToolbar();
}

function updateSelectionToolbar() {
  const toolbar = document.getElementById('selection-toolbar');
  const countEl = document.getElementById('selection-count-text');
  if (!toolbar || !countEl) return;

  const count = checkedMeetingIds.size;
  toolbar.classList.toggle('visible', count > 0);
  meetingList.classList.toggle('selection-mode', count > 0);
  countEl.textContent = `${count} selected`;
}

async function deleteCheckedMeetings() {
  if (checkedMeetingIds.size === 0) return;

  const ids = [...checkedMeetingIds];
  const confirmMsg = ids.length === 1
    ? 'Delete the selected recording? This cannot be undone.'
    : `Delete ${ids.length} selected recordings? This cannot be undone.`;
  if (!confirm(confirmMsg)) return;

  // Release audio player file lock if a checked meeting is currently playing
  const audioPlayer = document.getElementById('audio-player');
  if (audioPlayer && audioPlayer.src) {
    audioPlayer.pause();
    audioPlayer.removeAttribute('src');
    audioPlayer.load();
    if (typeof window.__resetCustomAudioPlayer === 'function') {
      window.__resetCustomAudioPlayer();
    }
  }

  await new Promise((resolve) => setTimeout(resolve, 300));

  const failures = [];
  for (const id of ids) {
    try {
      await window.electronAPI.deleteMeeting(id);
    } catch (error) {
      console.error(`Failed to delete meeting ${id}:`, error);
      failures.push({ id, message: error.message });
    }
  }

  if (currentMeetingId && ids.includes(String(currentMeetingId))) {
    meetingDetails.style.display = 'none';
    document.getElementById('meeting-details-empty').style.display = 'flex';
    currentMeetingId = null;
    clearHistorySpeakers();
  }

  meetings = meetings.filter((m) => !ids.includes(String(m.id)));
  if (typeof invalidateMeetingDetailCache === 'function') {
    ids.forEach((id) => invalidateMeetingDetailCache(id));
  }
  if (typeof clearInFlightQueueHistoryRefresh === 'function') {
    clearInFlightQueueHistoryRefresh();
  }
  checkedMeetingIds.clear();
  renderMeetingList();

  await loadMeetingHistory();

  if (failures.length === 0) {
    addLog(`Deleted ${ids.length} recording${ids.length === 1 ? '' : 's'}.`);
  } else {
    addLog(
      `Deleted ${ids.length - failures.length} of ${ids.length} recordings (${failures.length} failed).`,
      'error',
    );
    alert(`Some recordings could not be deleted:\n\n${failures.map((f) => `- ${f.id}: ${f.message}`).join('\n')}`);
  }
}

async function refreshHistoryFromButton() {
  if (refreshHistory.classList.contains('spinning')) return;
  refreshHistory.classList.add('spinning');
  try {
    const [outcome] = await Promise.all([
      loadMeetingHistory({ scan: true }),
      new Promise((resolve) => { setTimeout(resolve, 600); }),
    ]);
    if (outcome.listFailed) {
      showAppToast('Could not load recordings. Refresh to try again.', 'error');
    } else if (outcome.scanFailed) {
      showAppToast('Could not look for new recordings. The list may be incomplete.', 'warning');
    }
  } finally {
    refreshHistory.classList.remove('spinning');
  }
}

function setupHistoryRefreshButton() {
  refreshHistory.addEventListener('click', () => {
    void refreshHistoryFromButton();
  });
}

function setupHistoryListControls() {
  // Meeting search filter
  const searchInput = document.getElementById('meeting-search');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      const rawValue = searchInput.value || '';
      const normalized = normalizeHistorySearchQuery(rawValue);
      meetingSearchQuery = rawValue;
      if (meetingSearchDebounceTimer) {
        clearTimeout(meetingSearchDebounceTimer);
        meetingSearchDebounceTimer = null;
      }
      if (!normalized) {
        meetingSearchEpoch += 1;
        meetingSearchQueryNormalized = '';
        meetingSearchResults = null;
        renderMeetingList();
        return;
      }
      meetingSearchDebounceTimer = setTimeout(() => {
        meetingSearchDebounceTimer = null;
        void runHistorySearch(rawValue);
      }, MEETING_SEARCH_DEBOUNCE_MS);
    });
  }

  // Selection toolbar
  const selClear = document.getElementById('selection-clear');
  if (selClear) selClear.addEventListener('click', clearMeetingSelection);
  const selDelete = document.getElementById('selection-delete');
  if (selDelete) selDelete.addEventListener('click', deleteCheckedMeetings);
}
