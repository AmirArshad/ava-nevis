// The card for people who still have the retired CUDA 12 runtime.

let cudaMigrationListenersBound = false;
/** Clicks this soon after the preview changed under the pointer do not count as consent. */
const CUDA_MIGRATION_REVIEW_MS = 700;

// ============================================================================
// Settings Tab - Unified CUDA 12 -> CUDA 13 Migration Card (Windows & Linux)
// ============================================================================

async function refreshParakeetCudaMigrationStatus() {
  let platform = homePromptContext && homePromptContext.platform ? homePromptContext.platform : '';
  if (!platform && typeof window.electronAPI?.getPlatform === 'function') {
    try {
      platform = await window.electronAPI.getPlatform();
    } catch (_error) {
      platform = '';
    }
  }
  if (platform !== 'win32' && platform !== 'linux') {
    parakeetCudaMigrationStatus = null;
    return null;
  }
  if (parakeetEngineStatus && parakeetEngineStatus.device === 'cuda') {
    parakeetCudaMigrationStatus = parakeetEngineStatus;
    cudaMigrationUiState.parakeetChecked = true;
    return parakeetCudaMigrationStatus;
  }
  if (typeof window.electronAPI?.getTranscriptionEngineStatus !== 'function') {
    cudaMigrationUiState.parakeetChecked = true;
    return parakeetCudaMigrationStatus;
  }
  try {
    const status = await window.electronAPI.getTranscriptionEngineStatus({
      engine: 'parakeet',
      device: 'cuda',
      includeStorage: false,
    });
    if (status && typeof status === 'object') {
      parakeetCudaMigrationStatus = status;
    }
  } catch (_error) {
    // Passive read-only check; keep existing status on transient error.
  }
  cudaMigrationUiState.parakeetChecked = true;
  return parakeetCudaMigrationStatus;
}

function getCudaMigrationDetectionAndPlan() {
  if (typeof detectCudaMigrationState !== 'function' || typeof buildCudaMigrationPlan !== 'function') {
    return {
      detection: { visible: false, mode: 'none', canRunMigration: false },
      plan: { visible: false, mode: 'none', canRunMigration: false, steps: [], removals: [], downloads: [], blockedItems: [] },
    };
  }
  const platform = (homePromptContext && homePromptContext.platform) || '';
  const systemCuda = lastStoreSystemCudaStatus
    || (lastCudaCheckInfo && lastCudaCheckInfo.systemCuda)
    || (lastGpuCheckInfo && lastGpuCheckInfo.systemCuda)
    || null;
  const detection = detectCudaMigrationState({
    platform,
    distributionMode: cachedDistributionMode,
    cudaInfo: lastCudaCheckInfo,
    gpuInfo: lastGpuCheckInfo,
    systemCuda,
    aiStatus: aiAddonStatusSnapshot,
    parakeetCudaStatus: parakeetCudaMigrationStatus,
    parakeetEngineStatus,
    loadedModelState: typeof chatState !== 'undefined' ? chatState.modelState : null,
    // An unknown distribution mode could be a Store build, so it never offers the upgrade.
    installedStatusReady: Boolean(
      cachedDistributionMode && aiAddonStatusSnapshot && cudaMigrationUiState.parakeetChecked,
    ),
  });
  const plan = buildCudaMigrationPlan(detection, { formatBytes });
  return { detection, plan };
}

function formatCudaMigrationStepStatusLabel(step) {
  switch (step && step.status) {
    case 'running':
      return 'Running…';
    case 'completed':
      return 'Done';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'skipped':
      return 'Skipped';
    default:
      return 'Pending';
  }
}

function getCurrentCudaMigrationActivityBlocker() {
  const isSetupActive = (state) => Boolean(state && state.active && !state.terminal && !state.error);
  return getCudaMigrationActivityBlocker({
    recordingState,
    transcriptionBusy: transcriptionQueueState.busyCount > 0,
    summaryGenerating: Boolean(summaryGenerationMeetingId),
    chatAnswering: Boolean(chatState.sending),
    modelStatus: chatState.modelState?.status || '',
    // Main sets up one speech engine at a time, also one that this window did not start.
    setupActive: Boolean(parakeetEngineSettingsBusy || qwenEngineSettingsBusy)
      || Boolean(!cudaMigrationUiState.busy && getUntrackedParakeetSetup())
      || isSetupActive(aiAddonDownloadState.summary)
      || isSetupActive(aiAddonDownloadState.diarization),
  });
}

/** The upgrade drives Parakeet setup itself, so other Parakeet actions wait until it has settled. */
function isParakeetActionBlocked() {
  return Boolean(parakeetEngineSettingsBusy || cudaMigrationUiState.busy || getUntrackedParakeetSetup());
}

/** Parakeet controls elsewhere follow the upgrade starting and ending. */
function syncParakeetControlsWithCudaMigration() {
  if (typeof renderTranscriptionEngineSettings === 'function') {
    renderTranscriptionEngineSettings();
  }
}

function getCudaMigrationActivityKey(blocker) {
  return `${blocker ? blocker.code : ''}|${chatState.modelState?.status || ''}`;
}

/** Re-render only when work elsewhere in the app starts or stops blocking the upgrade. */
function syncCudaMigrationActivity() {
  if (!cudaMigrationUiState.cardVisible || cudaMigrationUiState.busy) return;
  if (getCudaMigrationActivityKey(getCurrentCudaMigrationActivityBlocker()) !== cudaMigrationUiState.activityKey) {
    renderCudaMigrationCard();
  }
}

// Writing unchanged text would make live regions and screen readers repeat it.
function setCudaMigrationText(element, text) {
  if (element && element.textContent !== text) element.textContent = text;
}

function renderCudaMigrationList(listEl, items) {
  if (!listEl) return;
  const signature = JSON.stringify(items.map((item) => [item.label, item.sizeLabel || '', item.facts || null]));
  if (listEl.dataset.signature === signature) return;
  listEl.dataset.signature = signature;
  listEl.replaceChildren();
  for (const item of items) {
    const li = document.createElement('li');
    const labelSpan = document.createElement('span');
    labelSpan.textContent = item.label;
    li.appendChild(labelSpan);
    // The block of a download states its size itself.
    if (item.facts) {
      syncDownloadFacts(li, { key: `cuda-${item.id}`, name: item.label, facts: item.facts });
    } else if (item.sizeLabel) {
      const sizeSpan = document.createElement('span');
      sizeSpan.className = 'cuda-migration-list-size';
      sizeSpan.textContent = item.sizeLabel;
      li.appendChild(sizeSpan);
    }
    listEl.appendChild(li);
  }
}

function renderCudaMigrationStepsList(listEl, steps) {
  if (!listEl) return;
  const signature = JSON.stringify(steps.map((step) => [step.id, step.label]));
  if (listEl.dataset.signature !== signature) {
    listEl.dataset.signature = signature;
    listEl.replaceChildren();
    for (const step of steps) {
      const li = document.createElement('li');
      const labelSpan = document.createElement('span');
      labelSpan.className = 'cuda-migration-step-label';
      labelSpan.textContent = step.label;
      const statusSpan = document.createElement('span');
      statusSpan.className = 'cuda-migration-step-status';
      li.appendChild(labelSpan);
      li.appendChild(statusSpan);
      listEl.appendChild(li);
    }
  }
  steps.forEach((step, index) => {
    const li = listEl.children[index];
    const className = `cuda-migration-step is-${step.status || 'pending'}`;
    if (li.className !== className) li.className = className;
    setCudaMigrationText(li.children[1], formatCudaMigrationStepStatusLabel(step));
  });
}

function renderCudaMigrationCard() {
  const card = document.getElementById('cuda-migration-card');
  if (!card) return;
  const el = (name) => document.getElementById(`cuda-migration-${name}`);

  const { detection, plan } = getCudaMigrationDetectionAndPlan();
  const activityBlocker = getCurrentCudaMigrationActivityBlocker();
  const runner = cudaMigrationUiState.runnerState;
  const view = buildCudaMigrationCardView({
    detection,
    plan,
    busy: cudaMigrationUiState.busy,
    running: runner.running,
    cancelRequested: runner.cancelRequested,
    progress: cudaMigrationUiState.lastProgress,
    pendingSteps: cudaMigrationUiState.activePlan ? cudaMigrationUiState.activePlan.steps : [],
    outcome: cudaMigrationUiState.lastOutcome,
    activityBlocker,
    notice: cudaMigrationUiState.notice,
  });

  const shownSignature = view.preview ? view.preview.signature : '';
  const previousSignature = cudaMigrationUiState.shownPlanSignature;
  if (previousSignature && shownSignature && previousSignature !== shownSignature) {
    cudaMigrationUiState.shownPlanChangedAt = Date.now();
  }
  cudaMigrationUiState.shownPlanSignature = shownSignature;
  cudaMigrationUiState.activityKey = getCudaMigrationActivityKey(activityBlocker);
  cudaMigrationUiState.cardVisible = view.visible;

  const focused = document.activeElement;
  const focusWasInCard = Boolean(focused && card.contains(focused));

  card.hidden = !view.visible;
  card.className = `ai-addon-card cuda-migration-card${view.tone ? ` ${view.tone}` : ''}`;

  const badgeEl = el('badge');
  setCudaMigrationText(badgeEl, view.badgeText);
  badgeEl.className = view.badgeClass;
  setCudaMigrationText(el('summary'), view.summary);

  // Hidden text is emptied too: the start button's aria-describedby reads these even while hidden.
  const blockersEl = el('blockers');
  blockersEl.hidden = view.blockers.length === 0;
  blockersEl.className = `cuda-migration-blockers${view.blockersTone ? ` ${view.blockersTone}` : ''}`;
  renderCudaMigrationList(el('blockers-list'), view.blockers.map((item) => ({ label: `${item.label}: ${item.reason}` })));
  setCudaMigrationText(el('blockers-title'), view.blockersTitle);
  const blockersNoteEl = el('blockers-note');
  blockersNoteEl.hidden = !view.blockerNote;
  setCudaMigrationText(blockersNoteEl, view.blockerNote);

  const preview = view.preview;
  el('preview').hidden = !preview;
  if (preview) {
    const introEl = el('preview-intro');
    introEl.hidden = !preview.intro;
    setCudaMigrationText(introEl, preview.intro);
    el('remove-section').hidden = preview.removals.length === 0;
    renderCudaMigrationList(el('remove-list'), preview.removals);
    setCudaMigrationText(el('remove-total'), preview.removalTotal);
    el('download-section').hidden = preview.downloads.length === 0;
    renderCudaMigrationList(el('download-list'), preview.downloads);
    setCudaMigrationText(el('download-total'), preview.downloadTotal);
    renderCudaMigrationList(el('notes'), preview.notes.map((label) => ({ label })));
  }

  el('progress').hidden = !view.progress;
  if (view.progress) {
    el('progress-track').setAttribute('aria-valuenow', String(view.progress.percent));
    el('progress-bar').style.width = `${view.progress.percent}%`;
    setCudaMigrationText(el('progress-text'), view.progress.text);
    renderCudaMigrationStepsList(el('steps'), view.progress.steps);
  }

  const feedbackEl = el('feedback');
  feedbackEl.hidden = !view.feedback;
  feedbackEl.className = `cuda-migration-feedback${view.feedback && view.feedback.tone ? ` ${view.feedback.tone}` : ''}`;
  setCudaMigrationText(feedbackEl, view.feedback ? view.feedback.text : '');
  setErrorDetailsAfter(feedbackEl, view.feedback?.details);

  const waitEl = el('wait');
  waitEl.hidden = !view.waitMessage;
  setCudaMigrationText(waitEl, view.waitMessage);

  const startBtn = el('start-btn');
  startBtn.hidden = !view.start;
  startBtn.disabled = Boolean(view.start && view.start.disabled);
  if (view.start) setCudaMigrationText(startBtn, view.start.label);
  const cancelBtn = el('cancel-btn');
  cancelBtn.hidden = !view.cancel;
  if (view.cancel) {
    // aria-disabled keeps keyboard focus on the button while the current step finishes.
    cancelBtn.setAttribute('aria-disabled', String(view.cancel.requested));
    setCudaMigrationText(cancelBtn, view.cancel.label);
  }
  const gpuLinkBtn = el('gpu-link-btn');
  gpuLinkBtn.hidden = !view.showGpuLink;
  const dismissBtn = el('dismiss-btn');
  dismissBtn.hidden = !view.showDismiss;
  el('actions').hidden = [startBtn, cancelBtn, gpuLinkBtn, dismissBtn].every((button) => button.hidden);

  setCudaMigrationText(el('live'), view.announcement);

  // The title is the fallback rather than the next button, so a held Enter key cannot press it.
  if (focusWasInCard && (card.hidden || focused.hidden || focused.disabled)) {
    const target = card.hidden ? document.getElementById('diarization-addon-card') : el('title');
    if (target) target.focus({ preventScroll: true });
  }
}

function requestCudaMigrationCancel() {
  if (!cudaMigrationUiState.runnerState.running || cudaMigrationUiState.runnerState.cancelRequested) {
    return;
  }
  cudaMigrationUiState.runnerState.cancelRequested = true;
  if (window.avanevisDownloadsIndicator && typeof buildCudaMigrationDownloadsEntry === 'function') {
    window.avanevisDownloadsIndicator.upsertEntry(
      buildCudaMigrationDownloadsEntry({
        ...(cudaMigrationUiState.lastProgress || {}),
        status: 'running',
        cancelRequested: true,
      }),
    );
  }
  renderCudaMigrationCard();
}

async function startCudaMigration() {
  if (cudaMigrationUiState.busy || cudaMigrationUiState.runnerState.running) {
    return;
  }

  // Read everything again at click time and run only the plan that is on screen.
  const shownSignature = cudaMigrationUiState.shownPlanSignature;
  const { detection, plan } = getCudaMigrationDetectionAndPlan();
  if (detection.mode !== 'direct' || !plan.canRunMigration || getCurrentCudaMigrationActivityBlocker()) {
    renderCudaMigrationCard();
    return;
  }
  const planChanged = shownSignature !== getCudaMigrationPlanSignature(plan);
  const justChanged = Date.now() - cudaMigrationUiState.shownPlanChangedAt < CUDA_MIGRATION_REVIEW_MS;
  if (planChanged || justChanged) {
    cudaMigrationUiState.notice = 'The list changed, so nothing was started. Review it, then select Upgrade again.';
    renderCudaMigrationCard();
    return;
  }

  cudaMigrationUiState.busy = true;
  cudaMigrationUiState.notice = '';
  cudaMigrationUiState.lastOutcome = null;
  cudaMigrationUiState.activePlan = plan;
  cudaMigrationUiState.lastProgress = null;
  cudaMigrationUiState.ranParakeetStep = false;
  cudaMigrationUiState.ranSummaryStep = false;
  syncParakeetControlsWithCudaMigration();

  const syncDownloadsIndicator = (snapshot) => {
    if (!window.avanevisDownloadsIndicator || typeof buildCudaMigrationDownloadsEntry !== 'function') {
      return;
    }
    if (snapshot.status === 'completed' || snapshot.status === 'cancelled') {
      window.avanevisDownloadsIndicator.removeEntry(CUDA_MIGRATION_DOWNLOAD_ID);
      return;
    }
    window.avanevisDownloadsIndicator.upsertEntry(
      buildCudaMigrationDownloadsEntry(snapshot),
      snapshot.status === 'failed' ? {} : { onCancel: requestCudaMigrationCancel },
    );
  };

  let result = null;
  try {
    result = await runCudaMigrationPlan(
      plan,
      {
        unloadModel: async () => {
          if (typeof window.electronAPI?.unloadHistoryQaModel !== 'function') {
            return { ok: true };
          }
          const unloadResult = await window.electronAPI.unloadHistoryQaModel();
          if (unloadResult && unloadResult.busy && unloadResult.unloaded === false) {
            return { ok: false, code: 'AI_MODEL_BUSY', message: 'A local model is still in use. Wait for it to finish, then retry.' };
          }
          if (!unloadResult || unloadResult.unloaded !== true) {
            return { ok: false, message: 'The local model could not be unloaded.' };
          }
          return { ok: true };
        },
        removeLegacyCudaRuntime: async () => {
          const uninstallResult = await window.electronAPI.uninstallGPU();
          if (!uninstallResult || uninstallResult.success !== true) {
            return { ok: false, message: (uninstallResult && uninstallResult.message) || 'The shared CUDA 12 runtime could not be removed.' };
          }
          return { ok: true };
        },
        repairParakeetCuda: async (step) => {
          cudaMigrationUiState.ranParakeetStep = true;
          const repairResult = await requestParakeetSetup({
            engine: 'parakeet',
            adapterId: step.adapterId,
            device: 'cuda',
            operation: 'repair',
          }, {
            shownFacts: plan.downloads.find((item) => item.id === 'parakeet-cuda-runtime')?.facts,
            isCancelled: () => cudaMigrationUiState.runnerState.cancelRequested,
          });
          if (repairResult && repairResult.ok === false) {
            return repairResult;
          }
          if (!repairResult || repairResult.status !== 'ready' || repairResult.runtimeOutdated === true) {
            return { ok: false, message: (repairResult && repairResult.message) || 'Parakeet v3 did not finish setting up.' };
          }
          return { ok: true };
        },
        repairSummaryModel: async (step) => {
          cudaMigrationUiState.ranSummaryStep = true;
          if (typeof beginDownloadsIndicatorAttempt === 'function') {
            beginDownloadsIndicatorAttempt('summary', step.modelId);
          }
          const repairResult = await window.electronAPI.setupSummaryModel({
            modelId: step.modelId,
            runtimeOnlyRepair: true,
            unloadLoadedModel: true,
          });
          return resolveAiAddonSetupOutcome(repairResult, { feature: 'summary', modelId: step.modelId });
        },
      },
      {
        state: cudaMigrationUiState.runnerState,
        onProgress: (snapshot) => {
          cudaMigrationUiState.lastProgress = snapshot;
          syncDownloadsIndicator(snapshot);
          renderCudaMigrationCard();
        },
      },
    );
    cudaMigrationUiState.lastOutcome = result;
  } finally {
    // A failed upgrade stays pinned as one entry until dismissed, retried or resolved. Its message names
    // the failed step, so the sub-step entries this run started are always removed.
    if (window.avanevisDownloadsIndicator && result?.status !== 'failed') {
      window.avanevisDownloadsIndicator.removeEntry(CUDA_MIGRATION_DOWNLOAD_ID);
    }
    if (typeof clearDownloadsIndicatorEntry === 'function') {
      if (cudaMigrationUiState.ranParakeetStep) {
        clearDownloadsIndicatorEntry('parakeet');
      }
      if (cudaMigrationUiState.ranSummaryStep) {
        clearDownloadsIndicatorEntry('summary');
      }
    }
    cudaMigrationUiState.activePlan = null;
    cudaMigrationUiState.ranParakeetStep = false;
    cudaMigrationUiState.ranSummaryStep = false;

    // Refresh all Settings surfaces so standalone Repair/Uninstall stay accurate and usable.
    if (typeof checkGPUStatus === 'function') {
      await checkGPUStatus().catch(() => {});
    }
    if (typeof refreshTranscriptionEngineStatus === 'function') {
      await refreshTranscriptionEngineStatus().catch(() => {});
    }
    await refreshParakeetCudaMigrationStatus().catch(() => {});
    if (typeof refreshAiAddonSettings === 'function') {
      await refreshAiAddonSettings().catch(() => {});
    }
    if (typeof refreshChatEligibility === 'function') {
      await refreshChatEligibility().catch(() => {});
    }
    cudaMigrationUiState.busy = false;
    syncParakeetControlsWithCudaMigration();
    renderCudaMigrationCard();
  }
}

function setupCudaMigrationListeners() {
  if (cudaMigrationListenersBound) return;
  cudaMigrationListenersBound = true;

  const startBtn = document.getElementById('cuda-migration-start-btn');
  const cancelBtn = document.getElementById('cuda-migration-cancel-btn');
  const gpuLinkBtn = document.getElementById('cuda-migration-gpu-link-btn');
  const dismissBtn = document.getElementById('cuda-migration-dismiss-btn');

  if (startBtn) {
    startBtn.addEventListener('click', () => {
      void startCudaMigration();
    });
  }

  if (cancelBtn) {
    cancelBtn.addEventListener('click', (event) => {
      // The second click of a double-click on Start can land here once the layout changes.
      if (event.detail > 1) return;
      requestCudaMigrationCancel();
    });
  }

  if (gpuLinkBtn) {
    gpuLinkBtn.addEventListener('click', () => {
      const gpuSection = document.getElementById('gpu-settings');
      if (gpuSection && typeof gpuSection.scrollIntoView === 'function') {
        gpuSection.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
      }
    });
  }

  if (dismissBtn) {
    dismissBtn.addEventListener('click', () => {
      cudaMigrationUiState.lastOutcome = null;
      renderCudaMigrationCard();
    });
  }
}
