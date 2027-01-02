'use strict';

/**
 * The main window, what closing it does, and the application menu.
 */

const path = require('path');
const { pathToFileURL } = require('url');
const { buildMainWindowWebPreferences } = require('../main-process/network-privacy');
const { buildWindowCloseDialogOptions } = require('./recording-presence-service');

/**
 * Without a rule Electron allows a page everything it asks for. The page needs the microphone, for the
 * level display before a recording (Python records), and to write to the clipboard, for Copy.
 */
function limitPagePermissions(session) {
  const isNeeded = (permission, asksForVideo) => (
    permission === 'clipboard-sanitized-write' || (permission === 'media' && !asksForVideo)
  );
  session.setPermissionRequestHandler((_webContents, permission, answer, details) => {
    answer(isNeeded(permission, Boolean(details?.mediaTypes?.includes('video'))));
  });
  session.setPermissionCheckHandler((_webContents, permission, _origin, details) => (
    isNeeded(permission, details?.mediaType === 'video')
  ));
}

function createAppWindow(context) {
  const {
    app,
    BrowserWindow,
    Menu,
    dialog,
    dirname,
    appState,
    distributionMode,
    showMainWindow,
    getWindowIconPath,
    isDevToolsEnabled,
    openTrustedExternalUrl,
    ensureUpdaterService,
    getWindowGround,
  } = context;

  // Create the main application window
  function createWindow() {
    if (appState.mainWindow && !appState.mainWindow.isDestroyed()) {
      showMainWindow();
      return;
    }

    const windowIcon = getWindowIconPath();
    const rendererEntryPath = path.join(dirname, 'renderer', 'index.html');
    const rendererEntryUrl = pathToFileURL(rendererEntryPath).toString();

    appState.mainWindow = new BrowserWindow({
      width: 1200,
      height: 800,
      // The window's own ground, seen until the page has drawn.
      backgroundColor: getWindowGround(),
      webPreferences: buildMainWindowWebPreferences({
        preloadPath: path.join(dirname, 'preload.js'),
      }),
      titleBarStyle: 'default',
      icon: windowIcon || undefined
    });

    limitPagePermissions(appState.mainWindow.webContents.session);
    appState.mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      void openTrustedExternalUrl(url).catch((error) => {
        console.warn(error.message);
      });

      return { action: 'deny' };
    });

    appState.mainWindow.webContents.on('will-navigate', (event, url) => {
      const currentUrl = appState.mainWindow.webContents.getURL();
      if (url === currentUrl || url === rendererEntryUrl) {
        return;
      }

      event.preventDefault();
      void openTrustedExternalUrl(url).catch((error) => {
        console.warn(error.message);
      });
    });

    // Load the HTML file
    appState.mainWindow.loadFile(rendererEntryPath);

    // Open DevTools in development mode
    if (isDevToolsEnabled() && process.argv.includes('--dev')) {
      appState.mainWindow.webContents.openDevTools();
    }

    // Prevent window from closing; recording-aware minimize/hide vs quit.
    appState.mainWindow.on('close', (event) => {
      if (!appState.isQuitting) {
        event.preventDefault();

        const captureState = appState.recordingPresenceService
          ? appState.recordingPresenceService.getCaptureState()
          : { state: 'idle', sessionId: null, startedAt: null };
        const pendingTranscriptionCount = appState.transcriptionService
          && typeof appState.transcriptionService.getBusyTranscriptionJobCount === 'function'
          ? appState.transcriptionService.getBusyTranscriptionJobCount()
          : 0;
        const dialogOptions = buildWindowCloseDialogOptions(captureState, process.platform, {
          pendingTranscriptionCount,
          trayAvailable: appState.recordingPresenceService ? appState.recordingPresenceService.hasTray() : false,
        });
        const { keepRecordingAction, ...messageBoxOptions } = dialogOptions;

        dialog.showMessageBox(appState.mainWindow, messageBoxOptions).then(result => {
          if (result.response === 0) {
            if (keepRecordingAction === 'minimize') {
              appState.mainWindow.minimize();
            } else {
              appState.mainWindow.hide();
            }
          } else if (result.response === 1) {
            app.quit();
          }
          // Cancel does nothing
        });
      }
    });

    appState.mainWindow.on('closed', () => {
      appState.mainWindow = null;
    });

    const resyncVisibleQueueState = () => {
      if (appState.transcriptionService?.getBusyTranscriptionJobCount?.() > 0) {
        appState.transcriptionService.publishTranscriptionQueueState?.();
      }
    };
    appState.mainWindow.on('show', resyncVisibleQueueState);
    appState.mainWindow.on('restore', resyncVisibleQueueState);

    // Set up application menu once on first window creation
    if (!appState.applicationMenuInitialized) {
      appState.applicationMenuInitialized = true;
      createApplicationMenu();
    }

    // Replacement windows must regain the taskbar overlay / Dock badge for an
    // in-progress capture (presence only reapplies on state transitions otherwise).
    if (appState.recordingPresenceService) {
      appState.recordingPresenceService.refreshPresentation();
    }
  }

  /**
   * Create application menu with Help > Check for Updates
   */
  function createApplicationMenu() {
    const template = [
      {
        label: 'File',
        submenu: [
          { role: 'quit' }
        ]
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' }
        ]
      },
      {
        label: 'View',
        submenu: [
          ...(isDevToolsEnabled() ? [
            { role: 'reload' },
            { role: 'forceReload' },
            { role: 'toggleDevTools' },
            { type: 'separator' },
          ] : []),
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' }
        ]
      },
      {
        label: 'Help',
        submenu: [
          ...(distributionMode.allowsSelfUpdate ? [
            {
              label: 'Check for Updates...',
              click: () => {
                showMainWindow();
                void ensureUpdaterService().then((service) => {
                  if (service && !appState.updaterDisposed) {
                    return service.checkForUpdates({ manual: true });
                  }
                  return null;
                }).catch((error) => {
                  console.warn('Manual update check failed:', error?.message || error);
                });
              }
            },
            { type: 'separator' },
          ] : []),
          {
            label: 'View on GitHub',
            click: () => {
              void openTrustedExternalUrl('https://github.com/AmirArshad/ava-nevis').catch((error) => {
                console.warn(error.message);
              });
            }
          },
          {
            label: 'Report Issue',
            click: () => {
              void openTrustedExternalUrl('https://github.com/AmirArshad/ava-nevis/issues').catch((error) => {
                console.warn(error.message);
              });
            }
          }
        ]
      }
    ];

    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
  }

  return { createWindow };
}

module.exports = { createAppWindow };
