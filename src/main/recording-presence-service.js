'use strict';

/**
 * Recording presence service — tray, Dock/taskbar, and hourly reminders.
 *
 * Capture truth remains in recorder-service; this service only presents state.
 */

const { spawnSync } = require('child_process');

const RECORDING_REMINDER_INTERVAL_MS = 60 * 60 * 1000;
const TRAY_ELAPSED_REFRESH_MS = 60 * 1000;
/** So many messages in the Windows Action Center still open their own place. An older one only brings the window up. */
const MAX_RETAINED_NOTIFICATIONS = 50;

function getNextReminderAt(startedAt, now, intervalMs = RECORDING_REMINDER_INTERVAL_MS) {
  const completedIntervals = Math.floor(Math.max(0, now - startedAt) / intervalMs);
  return startedAt + ((completedIntervals + 1) * intervalMs);
}

function formatTrayElapsed(elapsedMs) {
  const totalSeconds = Math.max(0, Math.floor(Number(elapsedMs) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function buildReminderCopy(elapsedMs) {
  const hours = Math.max(1, Math.floor(elapsedMs / RECORDING_REMINDER_INTERVAL_MS));
  return {
    title: 'AvaNevis is still recording',
    body: `Recording for ${hours} ${hours === 1 ? 'hour' : 'hours'}. Open AvaNevis to stop when you are done.`,
  };
}

function resolveTrayMuteSummary(captureState) {
  const mutedSources = captureState?.mutedSources;
  if (!mutedSources || typeof mutedSources !== 'object') {
    return null;
  }
  const mode = captureState?.captureMode || 'mic-and-desktop';
  const includeMic = mode !== 'desktop-only';
  const includeDesktop = mode !== 'mic-only' && !captureState?.desktopDegraded;
  const micMuted = includeMic && Boolean(mutedSources.mic);
  const desktopMuted = includeDesktop && Boolean(mutedSources.desktop);

  if (!micMuted && !desktopMuted) {
    return null;
  }
  const allMuted = (!includeMic || micMuted) && (!includeDesktop || desktopMuted);
  if (allMuted) {
    return 'Muted';
  }
  return micMuted ? 'Mic muted' : 'Desktop muted';
}

function buildTrayView(captureState, now = Date.now()) {
  const state = captureState?.state || 'idle';
  const startedAt = Number.isFinite(captureState?.startedAt) ? captureState.startedAt : null;

  if (state === 'starting') {
    return {
      title: 'REC',
      tooltip: 'AvaNevis - Starting recording…',
      statusLabel: 'Starting recording…',
      trayImage: 'recording',
    };
  }

  if (state === 'recording' && startedAt != null) {
    const elapsed = formatTrayElapsed(Math.max(0, now - startedAt));
    const muteSummary = resolveTrayMuteSummary(captureState);
    return {
      title: 'REC',
      tooltip: muteSummary
        ? `AvaNevis - Recording (${muteSummary}, ${elapsed})`
        : `AvaNevis - Recording (${elapsed})`,
      statusLabel: muteSummary
        ? `Recording (${muteSummary}) - ${elapsed}`
        : `Recording - ${elapsed}`,
      trayImage: 'recording',
    };
  }

  if (state === 'stopping') {
    return {
      title: '',
      tooltip: 'AvaNevis - Finishing recording',
      statusLabel: 'Finishing recording…',
      trayImage: 'idle',
    };
  }

  if (state === 'cancelling') {
    return {
      title: '',
      tooltip: 'AvaNevis - Discarding recording',
      statusLabel: 'Discarding recording…',
      trayImage: 'idle',
    };
  }

  return {
    title: '',
    tooltip: 'AvaNevis',
    statusLabel: 'Ready',
    trayImage: 'idle',
  };
}

function isActiveCaptureState(state) {
  return state === 'starting'
    || state === 'recording'
    || state === 'stopping'
    || state === 'cancelling';
}

/** The close question while a recording is saved or discarded: nothing is recorded any more, and a quit waits for the end. */
function buildFinishingCloseDialogOptions(state, platform, trayAvailable) {
  const doing = state === 'cancelling' ? 'AvaNevis is discarding the recording' : 'AvaNevis is still saving the recording';
  const isMinimized = platform === 'win32' || (platform === 'linux' && !trayAvailable);
  let place = { button: 'in Menu Bar', detail: 'Keep AvaNevis open in the menu bar, or quit when it has finished.' };
  if (isMinimized) {
    place = { button: 'Minimized', detail: 'Minimize to keep AvaNevis in the taskbar, or quit when it has finished.' };
  } else if (platform === 'linux') {
    place = {
      button: 'in Tray',
      detail: 'Keep AvaNevis open in the system tray, or quit when it has finished. If no tray icon is visible, AvaNevis is still open in the background.',
    };
  }
  return {
    type: 'question',
    title: doing,
    message: `${doing}.`,
    detail: place.detail,
    buttons: [`Keep Open ${place.button}`, 'Quit When Finished', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    keepRecordingAction: isMinimized ? 'minimize' : 'hide',
  };
}

/**
 * @returns {{
 *   type: string,
 *   title: string,
 *   message: string,
 *   detail: string,
 *   buttons: string[],
 *   defaultId: number,
 *   cancelId: number,
 *   keepRecordingAction: 'minimize'|'hide',
 * }}
 */
function buildWindowCloseDialogOptions(
  captureState,
  platform = process.platform,
  { pendingTranscriptionCount = 0, trayAvailable = true } = {},
) {
  const state = captureState?.state || 'idle';

  if (state === 'stopping' || state === 'cancelling') {
    return buildFinishingCloseDialogOptions(state, platform, trayAvailable);
  }

  if (isActiveCaptureState(state)) {
    if (platform === 'win32') {
      return {
        type: 'question',
        title: 'AvaNevis is still recording',
        message: 'AvaNevis is still recording.',
        detail: 'Minimize to keep the taskbar recording indicator visible, or stop and quit.',
        buttons: ['Keep Recording Minimized', 'Stop and Quit', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
        keepRecordingAction: 'minimize',
      };
    }

    if (platform === 'linux') {
      if (!trayAvailable) {
        return {
          type: 'question',
          title: 'AvaNevis is still recording',
          message: 'AvaNevis is still recording.',
          detail: 'Minimize to keep the taskbar recording indicator visible, or stop and quit.',
          buttons: ['Keep Recording Minimized', 'Stop and Quit', 'Cancel'],
          defaultId: 0,
          cancelId: 2,
          keepRecordingAction: 'minimize',
        };
      }
      return {
        type: 'question',
        title: 'AvaNevis is still recording',
        message: 'AvaNevis is still recording.',
        detail: 'Keep recording in the system tray, or stop and quit. If no tray icon is visible, AvaNevis is still recording in the background.',
        buttons: ['Keep Recording in Tray', 'Stop and Quit', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
        keepRecordingAction: 'hide',
      };
    }

    return {
      type: 'question',
      title: 'AvaNevis is still recording',
      message: 'AvaNevis is still recording.',
      detail: 'Keep recording in the menu bar, or stop and quit.',
      buttons: ['Keep Recording in Menu Bar', 'Stop and Quit', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      keepRecordingAction: 'hide',
    };
  }

  const pendingCount = Math.max(0, Number(pendingTranscriptionCount) || 0);
  if (pendingCount > 0) {
    const noun = pendingCount === 1 ? 'recording' : 'recordings';
    if (platform === 'linux' && !trayAvailable) {
      return {
        type: 'question',
        title: 'Keep AvaNevis Minimized',
        message: 'Close AvaNevis or keep it minimized?',
        detail: `${pendingCount} ${noun} will finish transcribing next time you open AvaNevis.`,
        buttons: ['Keep AvaNevis Minimized', 'Close App', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
        keepRecordingAction: 'minimize',
      };
    }
    return {
      type: 'question',
      title: 'Minimize to Tray',
      message: 'Close AvaNevis or minimize it to the tray?',
      detail: `${pendingCount} ${noun} will finish transcribing next time you open AvaNevis. Minimizing keeps the app running in the background.`,
      buttons: ['Minimize to Tray', 'Close App', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      keepRecordingAction: 'hide',
    };
  }

  if (platform === 'linux' && !trayAvailable) {
    return {
      type: 'question',
      title: 'Keep AvaNevis Minimized',
      message: 'Close AvaNevis or keep it minimized?',
      detail: 'No system tray is available. Minimizing keeps AvaNevis in the taskbar.',
      buttons: ['Keep AvaNevis Minimized', 'Close App', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      keepRecordingAction: 'minimize',
    };
  }

  // Gate A idle close dialog
  return {
    type: 'question',
    title: 'Minimize to Tray',
    message: 'Close AvaNevis or minimize it to the tray?',
    detail: 'Minimizing to tray keeps the app running in the background.',
    buttons: ['Minimize to Tray', 'Close App', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    keepRecordingAction: 'hide',
  };
}

function resolveResourcePath(deps, fileName) {
  if (deps.app?.isPackaged) {
    return deps.path.join(deps.resourcesPath || process.resourcesPath, fileName);
  }
  return deps.path.join(deps.dirname || __dirname, '../../build', fileName);
}

function resolveTrayImageFileName(platform, kind) {
  if (kind === 'recording') {
    // Linux SNI hosts render the item beside every other tray icon, so the
    // recording state keeps the app mark and badges it with the red REC dot.
    // A bare red dot (the Windows/macOS idiom) loses app identity in a panel.
    return platform === 'linux' ? 'iconTrayLinuxRecording.png' : 'iconRecording.png';
  }
  if (platform === 'darwin') {
    return 'iconTemplate.png';
  }
  // nativeImage.createFromPath cannot decode .ico outside Windows — it returns
  // an empty image, and new Tray(empty) succeeds on Linux, which produced a
  // registered-but-invisible SNI item. Linux needs a real PNG.
  return platform === 'linux' ? 'iconTrayLinux.png' : 'icon.ico';
}

function probeLinuxStatusNotifierWatcher({
  spawnSyncFn = spawnSync,
  platform = process.platform,
} = {}) {
  if (platform !== 'linux') {
    return true;
  }
  try {
    const result = spawnSyncFn('busctl', ['--user', 'status', 'org.kde.StatusNotifierWatcher'], {
      encoding: 'utf8',
      timeout: 2000,
    });
    if (!result || result.error) {
      return false;
    }
    return result.status === 0;
  } catch (_error) {
    return false;
  }
}

function createRecordingPresenceService(deps) {
  const {
    app,
    path: pathMod,
    Tray,
    Menu,
    Notification,
    nativeImage,
    getMainWindow,
    showMainWindow,
    toggleMainWindow,
    quitApp,
    now = () => Date.now(),
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    platform = process.platform,
    reminderIntervalMs = RECORDING_REMINDER_INTERVAL_MS,
    logWarn = (...args) => console.warn(...args),
    linuxTrayHostAvailable = () => probeLinuxStatusNotifierWatcher({ platform }),
  } = deps;

  const idleTrayImagePath = deps.idleTrayImagePath
    || resolveResourcePath(deps, resolveTrayImageFileName(platform, 'idle'));
  const recordingTrayImagePath = deps.recordingTrayImagePath
    || resolveResourcePath(deps, resolveTrayImageFileName(platform, 'recording'));
  const recordingOverlayPath = deps.recordingOverlayPath
    || resolveResourcePath(deps, 'recording-overlay.png');

  let tray = null;
  let captureState = {
    state: 'idle',
    sessionId: null,
    startedAt: null,
    captureMode: 'mic-and-desktop',
    mutedSources: { mic: false, desktop: false },
    desktopDegraded: false,
  };
  let reminderTimer = null;
  let elapsedRefreshTimer = null;
  const retainedNotifications = new Set();
  let isDestroyed = false;

  function getCaptureState() {
    return {
      state: captureState.state,
      sessionId: captureState.sessionId,
      startedAt: captureState.startedAt,
    };
  }

  function clearReminderTimer() {
    if (reminderTimer) {
      clearTimeoutFn(reminderTimer);
      reminderTimer = null;
    }
  }

  function clearElapsedRefreshTimer() {
    if (elapsedRefreshTimer) {
      clearIntervalFn(elapsedRefreshTimer);
      elapsedRefreshTimer = null;
    }
  }

  function retainNotification(notification, { logLabel, onClick }) {
    retainedNotifications.add(notification);
    if (retainedNotifications.size > MAX_RETAINED_NOTIFICATIONS) {
      retainedNotifications.delete(retainedNotifications.values().next().value);
    }
    const release = () => {
      retainedNotifications.delete(notification);
    };
    notification.once('click', () => {
      if (isDestroyed) return;
      try {
        showMainWindow();
        onClick?.();
      } catch (error) {
        logWarn(`Click on ${logLabel} failed to show window:`, error?.message || error);
      }
      release();
    });
    // Windows closes a message when its pop-up goes, and at once with Do Not Disturb, but it stays in the Action Center.
    // A click there reaches the object only as long as we keep it.
    if (platform !== 'win32') notification.once('close', release);
    notification.once('failed', (error) => {
      logWarn(`Could not show ${logLabel}:`, error?.message || error || 'unknown');
      release();
    });
  }

  /**
   * A message in the Action Center whose object is gone, such as one of an earlier run, still brings the window up.
   * Windows says nothing about which message it was. For a kept object this comes beside its own `click`.
   */
  function handleWindowsActivations() {
    if (platform !== 'win32' || typeof Notification?.handleActivation !== 'function') return;
    Notification.handleActivation(() => {
      if (!isDestroyed) showMainWindow();
    });
  }

  function showNativeNotification(copy, { logLabel = 'notification', silent = false, onClick = null } = {}) {
    if (!copy?.title || !copy?.body) {
      return false;
    }

    if (typeof Notification?.isSupported === 'function' && !Notification.isSupported()) {
      logWarn(`Native notifications are not supported; skipping ${logLabel}.`);
      return false;
    }

    try {
      const notification = new Notification({
        title: copy.title,
        body: copy.body,
        silent,
      });

      retainNotification(notification, { logLabel, onClick });
      notification.show();
      return true;
    } catch (error) {
      logWarn(`Failed to show ${logLabel}:`, error?.message || error);
      return false;
    }
  }

  function showRecordingReminder() {
    const current = getCaptureState();
    if (current.state !== 'recording' || !Number.isInteger(current.sessionId) || !Number.isFinite(current.startedAt)) {
      return;
    }

    const currentNow = now();
    const elapsedMs = Math.max(0, currentNow - current.startedAt);
    if (elapsedMs < reminderIntervalMs) {
      scheduleReminder();
      return;
    }

    showNativeNotification(buildReminderCopy(elapsedMs), { logLabel: 'recording reminder' });
    scheduleReminder();
  }

  /**
   * Best-effort safety toast (disk space, etc.) while the window may be
   * minimized/hidden. Never auto-stops capture.
   */
  function showSafetyNotification(copy) {
    return showNativeNotification(copy, { logLabel: 'recording safety notification' });
  }

  /** Work is done. Its sound would stand in the recording that runs, so then there is none. */
  function showWorkNotice(copy, onClick) {
    return showNativeNotification(copy, { logLabel: 'work notice', silent: captureState.state !== 'idle', onClick });
  }

  function scheduleReminder() {
    clearReminderTimer();
    const current = getCaptureState();
    if (current.state !== 'recording' || !Number.isFinite(current.startedAt)) {
      return;
    }

    const currentNow = now();
    const nextAt = getNextReminderAt(current.startedAt, currentNow, reminderIntervalMs);
    const delay = Math.max(0, nextAt - currentNow);
    const expectedSessionId = current.sessionId;
    const expectedStartedAt = current.startedAt;

    reminderTimer = setTimeoutFn(() => {
      const latest = getCaptureState();
      if (
        latest.state !== 'recording'
        || latest.sessionId !== expectedSessionId
        || latest.startedAt !== expectedStartedAt
      ) {
        return;
      }
      showRecordingReminder();
    }, delay);
  }

  function loadTrayNativeImage(kind) {
    const filePath = kind === 'recording' ? recordingTrayImagePath : idleTrayImagePath;
    const image = nativeImage.createFromPath(filePath);
    // An empty image still constructs a Tray on Linux, which is how a blank
    // SNI item shipped unnoticed. Surface it instead of registering nothing.
    if (typeof image.isEmpty === 'function' && image.isEmpty()) {
      logWarn(`Tray image could not be decoded (${kind}):`, filePath);
    }
    if (platform === 'darwin' && typeof image.setTemplateImage === 'function') {
      // Non-template for saturated red recording status; template for idle monochrome.
      image.setTemplateImage(kind !== 'recording');
    }
    return image;
  }

  function applyOverlay(active) {
    if (platform !== 'win32') {
      return;
    }
    const mainWindow = typeof getMainWindow === 'function' ? getMainWindow() : null;
    if (!mainWindow || mainWindow.isDestroyed?.()) {
      return;
    }
    try {
      if (active) {
        const overlay = nativeImage.createFromPath(recordingOverlayPath);
        mainWindow.setOverlayIcon(overlay, 'AvaNevis is recording');
      } else {
        mainWindow.setOverlayIcon(null, '');
      }
    } catch (error) {
      logWarn('Failed to update taskbar overlay:', error?.message || error);
    }
  }

  function applyDockBadge(badge) {
    if (platform !== 'darwin' || !app?.dock || typeof app.dock.setBadge !== 'function') {
      return;
    }
    try {
      app.dock.setBadge(badge || '');
    } catch (error) {
      logWarn('Failed to update Dock badge:', error?.message || error);
    }
  }

  function rebuildTrayMenu(view) {
    if (!tray) {
      return;
    }

    const template = [
      {
        label: view.statusLabel,
        enabled: false,
      },
      {
        label: 'Show AvaNevis',
        click: () => {
          try {
            showMainWindow();
          } catch (error) {
            logWarn('Show AvaNevis failed:', error?.message || error);
          }
        },
      },
      { type: 'separator' },
      {
        label: 'Quit AvaNevis',
        click: () => {
          try {
            quitApp();
          } catch (error) {
            logWarn('Quit AvaNevis failed:', error?.message || error);
          }
        },
      },
    ];

    try {
      tray.setContextMenu(Menu.buildFromTemplate(template));
    } catch (error) {
      logWarn('Failed to update tray menu:', error?.message || error);
    }
  }

  function applyTrayPresentation() {
    if (!tray) {
      return;
    }

    try {
      const view = buildTrayView(captureState, now());
      const image = loadTrayNativeImage(view.trayImage);
      // macOS: setTemplateImage(false) already applied for recording images before setImage.
      tray.setImage(image);

      if (platform === 'darwin' && typeof tray.setTitle === 'function') {
        try {
          tray.setTitle(view.title, { fontType: 'monospacedDigit' });
        } catch (_) {
          tray.setTitle(view.title);
        }
      }

      tray.setToolTip(view.tooltip);
      rebuildTrayMenu(view);
    } catch (error) {
      logWarn('Failed to update tray presentation:', error?.message || error);
    }
  }

  function syncPlatformPresence() {
    const state = captureState.state;
    const showRecordingMarkers = state === 'starting' || state === 'recording';
    const keepWindowsOverlay = showRecordingMarkers
      || state === 'stopping'
      || state === 'cancelling';

    applyTrayPresentation();

    if (platform === 'darwin') {
      applyDockBadge(showRecordingMarkers ? 'REC' : '');
    }

    if (platform === 'win32') {
      applyOverlay(keepWindowsOverlay);
    }
  }

  function startElapsedRefresh() {
    clearElapsedRefreshTimer();
    if (captureState.state !== 'recording' || !Number.isFinite(captureState.startedAt)) {
      return;
    }
    elapsedRefreshTimer = setIntervalFn(() => {
      if (captureState.state !== 'recording') {
        clearElapsedRefreshTimer();
        return;
      }
      applyTrayPresentation();
    }, TRAY_ELAPSED_REFRESH_MS);
  }

  function updateCaptureState(nextState) {
    const previous = captureState;
    const nextMuted = nextState?.mutedSources && typeof nextState.mutedSources === 'object'
      ? {
        mic: Boolean(nextState.mutedSources.mic),
        desktop: Boolean(nextState.mutedSources.desktop),
      }
      : { mic: false, desktop: false };
    captureState = {
      state: nextState?.state || 'idle',
      sessionId: Number.isInteger(nextState?.sessionId) ? nextState.sessionId : null,
      startedAt: Number.isFinite(nextState?.startedAt) ? nextState.startedAt : null,
      captureMode: typeof nextState?.captureMode === 'string'
        ? nextState.captureMode
        : 'mic-and-desktop',
      mutedSources: nextMuted,
      desktopDegraded: Boolean(nextState?.desktopDegraded),
    };

    const sameActiveSession = previous.state === 'recording'
      && captureState.state === 'recording'
      && previous.sessionId === captureState.sessionId
      && previous.startedAt === captureState.startedAt;

    if (captureState.state === 'recording') {
      if (!sameActiveSession) {
        scheduleReminder();
        startElapsedRefresh();
      }
    } else {
      clearReminderTimer();
      clearElapsedRefreshTimer();
    }

    syncPlatformPresence();
  }

  /** Re-apply tray/Dock/overlay for the current capture state (e.g. after window recreate). */
  function refreshPresentation() {
    syncPlatformPresence();
  }

  function createTray() {
    if (tray) {
      return tray;
    }
    handleWindowsActivations();

    if (platform === 'linux' && !linuxTrayHostAvailable()) {
      logWarn('Failed to create system tray: StatusNotifierWatcher is not available');
      tray = null;
      return null;
    }

    try {
      // loadTrayNativeImage already applies setTemplateImage for darwin idle/recording.
      tray = new Tray(loadTrayNativeImage('idle'));
    } catch (error) {
      logWarn('Failed to create system tray:', error?.message || error);
      tray = null;
      return null;
    }

    // Linux SNI activation is host-dependent; drive interaction through setContextMenu only.
    if (platform !== 'linux') {
      tray.on('click', () => {
        try {
          toggleMainWindow();
        } catch (error) {
          logWarn('Tray click failed:', error?.message || error);
        }
      });
    }

    applyTrayPresentation();
    return tray;
  }

  function destroy() {
    clearReminderTimer();
    clearElapsedRefreshTimer();
    applyOverlay(false);
    applyDockBadge('');
    captureState = {
      state: 'idle',
      sessionId: null,
      startedAt: null,
      captureMode: 'mic-and-desktop',
      mutedSources: { mic: false, desktop: false },
      desktopDegraded: false,
    };
    retainedNotifications.clear();
    isDestroyed = true;
    if (tray) {
      try {
        tray.destroy();
      } catch (_) {
        // already destroyed
      }
      tray = null;
    }
  }

  return {
    createTray,
    hasTray: () => Boolean(tray),
    updateCaptureState,
    getCaptureState,
    refreshPresentation,
    showSafetyNotification,
    showWorkNotice,
    destroy,
    // Test seams
    _applyTrayPresentation: applyTrayPresentation,
    _retainedNotificationCount: () => retainedNotifications.size,
  };
}

module.exports = {
  RECORDING_REMINDER_INTERVAL_MS,
  TRAY_ELAPSED_REFRESH_MS,
  createRecordingPresenceService,
  getNextReminderAt,
  buildReminderCopy,
  buildTrayView,
  buildWindowCloseDialogOptions,
  formatTrayElapsed,
  isActiveCaptureState,
  resolveTrayImageFileName,
  probeLinuxStatusNotifierWatcher,
};
