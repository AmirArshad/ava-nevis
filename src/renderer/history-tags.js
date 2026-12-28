// Recording tags: the pickers and the History filter.

const meetingTagMutationVersions = new Map();

const TAG_FILE_FAULTS = {
  full: 'The disk is full. Free some space, then change the tag again.',
  denied: 'The tag could not be saved. Close other programs that may use the list of recordings, then try again.',
  missing: 'The tag could not be saved, because a file was not found. Refresh History, then try again.',
};

function applyTagPillView(btn, labelEl, rawTag, { untaggedLabel = 'Add tag' } = {}) {
  if (!btn || !labelEl) return;
  const meta = getTagMeta(rawTag);
  if (meta) {
    btn.classList.remove('is-untagged');
    btn.dataset.tag = meta.slug;
    labelEl.textContent = meta.label;
    btn.title = `Tag: ${meta.label}`;
  } else {
    btn.classList.add('is-untagged');
    delete btn.dataset.tag;
    labelEl.textContent = untaggedLabel;
    btn.title = 'Add a recording tag';
  }
}

function closeActiveTagPopover({ restoreFocus = false } = {}) {
  if (!activeOpenTagPopover) return;
  const { triggerBtn, popoverEl } = activeOpenTagPopover;
  activeOpenTagPopover = null;
  if (popoverEl) popoverEl.hidden = true;
  if (triggerBtn) {
    triggerBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus && triggerBtn.isConnected) {
      triggerBtn.focus({ preventScroll: true });
    }
  }
}

function toggleTagPickerPopover({ triggerBtn, popoverEl, currentTag = null, rightAlign = false, onSelect }) {
  if (!triggerBtn || !popoverEl) return;
  if (activeOpenTagPopover && activeOpenTagPopover.popoverEl === popoverEl && !popoverEl.hidden) {
    closeActiveTagPopover({ restoreFocus: false });
    return;
  }
  closeActiveTagPopover({ restoreFocus: false });

  clearElement(popoverEl);
  popoverEl.classList.toggle('is-right-aligned', Boolean(rightAlign));

  const optionButtons = [];
  for (const tag of RECORDING_TAGS) {
    const opt = document.createElement('button');
    opt.type = 'button';
    opt.className = 'recording-tag-option';
    opt.dataset.tag = tag.slug;
    opt.setAttribute('role', 'option');
    const selected = currentTag === tag.slug;
    opt.classList.toggle('is-selected', selected);
    opt.setAttribute('aria-selected', String(selected));
    const dot = document.createElement('span');
    dot.className = 'recording-tag-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'recording-tag-option-label';
    text.textContent = tag.label;
    opt.append(dot, text);
    opt.addEventListener('click', (event) => {
      event.stopPropagation();
      closeActiveTagPopover({ restoreFocus: true });
      void Promise.resolve(onSelect(tag.slug));
    });
    popoverEl.appendChild(opt);
    optionButtons.push(opt);
  }

  if (currentTag) {
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'recording-tag-clear-btn';
    clearBtn.setAttribute('role', 'option');
    clearBtn.setAttribute('aria-selected', 'false');
    clearBtn.textContent = 'Clear tag';
    clearBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      closeActiveTagPopover({ restoreFocus: true });
      void Promise.resolve(onSelect(null));
    });
    popoverEl.appendChild(clearBtn);
    optionButtons.push(clearBtn);
  }

  popoverEl.onkeydown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeActiveTagPopover({ restoreFocus: true });
      return;
    }
    const idx = optionButtons.indexOf(document.activeElement);
    if (!optionButtons.length) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % optionButtons.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + optionButtons.length) % optionButtons.length;
    else if (event.key === 'ArrowDown') nextIdx = Math.min(optionButtons.length - 1, idx < 0 ? 0 : idx + 2);
    else if (event.key === 'ArrowUp') nextIdx = Math.max(0, idx < 0 ? 0 : idx - 2);
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = optionButtons.length - 1;
    if (nextIdx >= 0) {
      event.preventDefault();
      optionButtons[nextIdx]?.focus({ preventScroll: true });
    }
  };

  popoverEl.hidden = false;
  triggerBtn.setAttribute('aria-expanded', 'true');
  activeOpenTagPopover = { triggerBtn, popoverEl };
  const positionPopover = () => {
    if (activeOpenTagPopover?.popoverEl !== popoverEl) return;
    const trigger = triggerBtn.getBoundingClientRect();
    const popup = popoverEl.getBoundingClientRect();
    const left = rightAlign ? trigger.right - popup.width : trigger.left;
    const below = trigger.bottom + 6;
    const top = below + popup.height <= window.innerHeight - 12 ? below : trigger.top - popup.height - 6;
    popoverEl.style.left = `${Math.max(12, Math.min(left, window.innerWidth - popup.width - 12))}px`;
    popoverEl.style.top = `${Math.max(12, Math.min(top, window.innerHeight - popup.height - 12))}px`;
  };
  positionPopover();
  requestAnimationFrame(positionPopover);
  const initialFocus = optionButtons.find((btn) => btn.classList.contains('is-selected')) || optionButtons[0];
  requestAnimationFrame(() => {
    if (activeOpenTagPopover?.popoverEl === popoverEl && initialFocus?.isConnected) {
      initialFocus.focus({ preventScroll: true });
    }
  });
}

function renderRecordingTagControl() {
  const btn = document.getElementById('recording-tag-btn');
  const label = document.getElementById('recording-tag-btn-label');
  applyTagPillView(btn, label, selectedRecordingTag, { untaggedLabel: 'Add tag' });
}

function renderHistoryTagFilterBar(focusedTag) {
  const bar = document.getElementById('history-tag-filter-bar');
  if (!bar) return;

  const used = getUsedRecordingTags(meetings);
  if (activeHistoryTagFilter && !used.some((entry) => entry.slug === activeHistoryTagFilter)) {
    activeHistoryTagFilter = null;
  }

  if (used.length === 0) {
    bar.hidden = true;
    clearElement(bar);
    return;
  }

  if (focusedTag === undefined && bar.contains(document.activeElement)) {
    focusedTag = document.activeElement.dataset.tag;
  }
  bar.hidden = false;
  clearElement(bar);

  const applyFilter = (tag, triggerTag) => {
    activeHistoryTagFilter = tag;
    renderHistoryTagFilterBar(triggerTag);
    if (normalizeHistorySearchQuery(meetingSearchQuery)) {
      clearTimeout(meetingSearchDebounceTimer);
      meetingSearchDebounceTimer = null;
      void runHistorySearch(meetingSearchQuery);
    } else {
      renderMeetingList();
    }
  };

  const allChip = document.createElement('button');
  allChip.type = 'button';
  allChip.className = 'history-tag-filter-chip';
  allChip.dataset.tag = '';
  allChip.classList.toggle('is-active', !activeHistoryTagFilter);
  allChip.setAttribute('aria-pressed', String(!activeHistoryTagFilter));
  allChip.textContent = 'All';
  allChip.dataset.label = 'All';
  allChip.addEventListener('click', () => applyFilter(null, ''));
  bar.appendChild(allChip);

  let focusTarget = allChip;
  for (const tag of used) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'history-tag-filter-chip';
    chip.dataset.tag = tag.slug;
    const isActive = activeHistoryTagFilter === tag.slug;
    chip.classList.toggle('is-active', isActive);
    chip.setAttribute('aria-pressed', String(isActive));
    const dot = document.createElement('span');
    dot.className = 'recording-tag-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.textContent = tag.shortLabel;
    text.dataset.label = tag.shortLabel;
    chip.append(dot, text);
    chip.addEventListener('click', () => applyFilter(isActive ? null : tag.slug, tag.slug));
    bar.appendChild(chip);
    if (focusedTag === tag.slug) focusTarget = chip;
  }
  if (focusedTag !== undefined) focusTarget.focus();
}

function updateSummaryTagMismatchBanner(meeting) {
  const banner = document.getElementById('summary-tag-mismatch-banner');
  const textEl = document.getElementById('summary-tag-mismatch-text');
  const regenBtn = document.getElementById('summary-tag-mismatch-regenerate');
  if (!banner || !textEl || !regenBtn) return;

  const displayedSummary = document.getElementById('meeting-summary')?.dataset.markdown || '';
  const mismatch = getSummaryTagMismatch(
    meeting && typeof meeting.summary !== 'string'
      ? { ...meeting, summary: displayedSummary }
      : meeting,
  );
  const namesChanged = Boolean((meeting?.summary || displayedSummary)
    && haveSummarySpeakerNamesChanged(meeting, meeting?.speakerNamesHash));
  if (!mismatch && !namesChanged) {
    banner.hidden = true;
    return;
  }

  textEl.textContent = [
    mismatch && `Tag changed to ${mismatch.currentLabel}.`,
    namesChanged && 'Speaker names changed after this summary was made.',
  ].filter(Boolean).join(' ');
  regenBtn.textContent = 'Regenerate summary';
  banner.hidden = false;
}

async function commitMeetingTagChange(meetingId, nextTag) {
  const targetId = String(meetingId || '');
  if (!targetId) return;
  const version = (meetingTagMutationVersions.get(targetId) || 0) + 1;
  meetingTagMutationVersions.set(targetId, version);
  try {
    const updated = await window.electronAPI.updateMeeting(targetId, { tag: nextTag });
    if (meetingTagMutationVersions.get(targetId) !== version) return;
    if (typeof invalidateMeetingDetailCache === 'function') {
      invalidateMeetingDetailCache(targetId);
    }
    if (typeof clearInFlightQueueHistoryRefresh === 'function') {
      clearInFlightQueueHistoryRefresh();
    }
    const resolvedTag = updated ? normalizeTag(updated.tag) : normalizeTag(nextTag);
    const idx = findMeetingIndexById(targetId);
    const merged = { ...(idx !== -1 ? meetings[idx] : {}), ...updated, tag: resolvedTag };
    if (idx !== -1) meetings[idx] = merged;
    if (currentRecordingMeeting && meetingIdsEqual(currentRecordingMeeting.id, targetId)) {
      currentRecordingMeeting = { ...currentRecordingMeeting, ...updated, tag: resolvedTag };
    }
    if (meetingIdsEqual(currentMeetingId, targetId)) {
      applyTagPillView(document.getElementById('meeting-tag-btn'), document.getElementById('meeting-tag-btn-label'), resolvedTag);
      updateSummaryTagMismatchBanner(merged);
    }
    renderHistoryTagFilterBar();
    renderMeetingList();
    renderActivityList();
    if (meetingSearchQueryNormalized || meetingSearchDebounceTimer) {
      clearTimeout(meetingSearchDebounceTimer);
      meetingSearchDebounceTimer = null;
      void runHistorySearch(meetingSearchQuery);
    }
    if (chatState.popoverOpen) renderScopePopover();
  } catch (error) {
    if (meetingTagMutationVersions.get(targetId) !== version) return;
    console.error('Failed to update recording tag:', error);
    const { message, details } = window.errorMessageHelpers.describeError(error, {
      texts: window.errorMessageHelpers.fileFaultTexts(TAG_FILE_FAULTS), fallback: 'The tag could not be changed. Try again.',
    });
    addLog(joinErrorDetails(message, details), 'error');
    showAppToast(message, 'error', undefined, { details });
    // An older change can have been stored meanwhile, and its answer was dropped for this one.
    if (typeof invalidateMeetingDetailCache === 'function') invalidateMeetingDetailCache(targetId);
    await reloadHistoryAfterFailure();
    const stored = findMeetingById(targetId);
    if (!stored || meetingTagMutationVersions.get(targetId) !== version || !meetingIdsEqual(currentMeetingId, targetId)) return;
    applyTagPillView(document.getElementById('meeting-tag-btn'), document.getElementById('meeting-tag-btn-label'), normalizeTag(stored.tag));
    updateSummaryTagMismatchBanner(stored);
  }
}

/** The tag buttons of the open meeting and of the next recording, and what closes an open picker. */
function setupMeetingTagListeners() {
  const meetingTagBtn = document.getElementById('meeting-tag-btn');
  const meetingTagPopover = document.getElementById('meeting-tag-popover');
  if (meetingTagBtn && meetingTagPopover) {
    meetingTagBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const active = findMeetingById(currentMeetingId);
      toggleTagPickerPopover({
        triggerBtn: meetingTagBtn,
        popoverEl: meetingTagPopover,
        currentTag: normalizeTag(active && active.tag),
        onSelect: async (nextTag) => {
          if (currentMeetingId) {
            await commitMeetingTagChange(currentMeetingId, nextTag);
          }
        },
      });
    });
  }

  const recordingTagBtn = document.getElementById('recording-tag-btn');
  const recordingTagPopover = document.getElementById('recording-tag-popover');
  if (recordingTagBtn && recordingTagPopover) {
    renderRecordingTagControl();
    recordingTagBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleTagPickerPopover({
        triggerBtn: recordingTagBtn,
        popoverEl: recordingTagPopover,
        currentTag: selectedRecordingTag,
        rightAlign: true,
        onSelect: (nextTag) => {
          selectedRecordingTag = nextTag;
          if (recordingState !== 'idle') {
            activeRecordingTag = nextTag;
            tellMainRecordingTag();
          }
          renderRecordingTagControl();
        },
      });
    });
  }

  const summaryMismatchRegenBtn = document.getElementById('summary-tag-mismatch-regenerate');
  if (summaryMismatchRegenBtn) {
    summaryMismatchRegenBtn.addEventListener('click', () => {
      if (summaryGenerationMeetingId || summaryMismatchRegenBtn.disabled) return;
      const targetBtn = document.getElementById('regenerate-summary-btn') || summaryMismatchRegenBtn;
      void handleSummaryGenerationButtonClick(currentMeetingId, targetBtn);
    });
  }

  document.addEventListener('pointerdown', (event) => {
    if (!activeOpenTagPopover) return;
    const { triggerBtn, popoverEl } = activeOpenTagPopover;
    if (popoverEl?.contains(event.target) || triggerBtn?.contains(event.target)) {
      return;
    }
    closeActiveTagPopover({ restoreFocus: false });
  });

  window.addEventListener('resize', () => closeActiveTagPopover());
  window.addEventListener('scroll', (event) => {
    if (activeOpenTagPopover && !activeOpenTagPopover.popoverEl.contains(event.target)) closeActiveTagPopover();
  }, true);
  document.addEventListener('focusout', (event) => {
    if (!activeOpenTagPopover || !event.relatedTarget) return;
    const { triggerBtn, popoverEl } = activeOpenTagPopover;
    if (!triggerBtn.contains(event.relatedTarget) && !popoverEl.contains(event.relatedTarget)) closeActiveTagPopover();
  });
}
