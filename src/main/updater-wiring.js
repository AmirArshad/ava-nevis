'use strict';

/**
 * Creates the updater service on first use, after an asynchronous check of the macOS
 * signature. main.js registers the channels.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { getQuitInterceptState } = require('../main-process-helpers');

function createUpdaterWiring(context) {
  const {
    app,
    appState,
    distributionMode,
    sendToRenderer,
    assertTrustedRendererSender,
    audioImportService,
    hasInFlightAiWork,
    drainAiWorkBeforeQuit,
    markQuitCommitted,
    clearQuitCommitted,
  } = context;

  function resolveMacAppBundlePathForSigning() {
    if (typeof process.resourcesPath === 'string' && process.resourcesPath.trim()) {
      const candidate = path.posix.resolve(process.resourcesPath.trim(), '..', '..');
      if (candidate.endsWith('.app')) {
        return candidate;
      }
    }
    if (typeof process.execPath === 'string' && process.execPath.trim()) {
      const candidate = path.posix.resolve(process.execPath.trim(), '..', '..', '..');
      if (candidate.endsWith('.app')) {
        return candidate;
      }
    }
    return null;
  }

  function probeMacAppDeveloperIdSignedAsync() {
    if (process.platform !== 'darwin' || !app.isPackaged || distributionMode.isStoreBuild) {
      return Promise.resolve(undefined);
    }
    const appBundlePath = resolveMacAppBundlePathForSigning();
    if (!appBundlePath) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      execFile('/usr/bin/codesign', ['-dv', '--verbose=4', appBundlePath], {
        encoding: 'utf8',
        timeout: 2000,
      }, (error, stdout, stderr) => {
        if (error) {
          resolve(false);
          return;
        }
        const output = `${stdout || ''}\n${stderr || ''}`;
        resolve(/Authority=Developer ID Application:/.test(output) && !/Signature=adhoc/.test(output));
      });
    });
  }

  function ensureUpdaterService() {
    if (appState.updaterService) {
      return Promise.resolve(appState.updaterService);
    }
    if (!appState.updaterServicePromise) {
      appState.updaterServicePromise = (async () => {
        const macAppDeveloperIdSigned = await probeMacAppDeveloperIdSignedAsync();
        const { createUpdaterService } = require('./updater-service');
        const service = createUpdaterService({
          app,
          platform: process.platform,
          env: process.env,
          distributionMode,
          macAppDeveloperIdSigned,
          userDataPath: app.getPath('userData'),
          fs,
          sendToRenderer,
          getQuitInterceptState,
          getRecorderQuitInputs: () => (
            appState.recorderService
              ? appState.recorderService.getQuitInterceptInputs()
              : { hasRecordingProcess: false, recordingStartTime: null, stopInProgress: false }
          ),
          hasActiveAudioImport: () => Boolean(audioImportService && audioImportService.hasActive()),
          hasProtectedSummaryWrite: () => Boolean(appState.summaryService && appState.summaryService.getActiveSummaryPhase() === 'metadata'),
          hasInFlightAiWork,
          drainAiWorkBeforeQuit,
          armUpdateQuit: () => {
            appState.pendingUpdateInstall = true;
            appState.allowImmediateQuit = true;
            appState.isQuitting = true;
            markQuitCommitted();
          },
          disarmUpdateQuit: () => {
            appState.pendingUpdateInstall = false;
            appState.allowImmediateQuit = false;
            appState.isQuitting = false;
            clearQuitCommitted();
            sendToRenderer('app-quit-progress', { code: 'QUIT_CANCELLED' });
          },
        });
        const captured = new Map();
        service.registerIpcHandlers({
          handle(channel, handler) {
            captured.set(channel, handler);
          },
        }, assertTrustedRendererSender);
        appState.updaterIpcHandlers = captured;
        appState.updaterService = service;
        if (appState.updaterDisposed) {
          service.dispose();
        }
        return service;
      })().catch((error) => {
        appState.updaterServicePromise = null;
        throw error;
      });
    }
    return appState.updaterServicePromise;
  }

  return { ensureUpdaterService };
}

module.exports = { createUpdaterWiring };
