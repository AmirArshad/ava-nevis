'use strict';

// "Report" under a summary or an answer opens a draft in the person's own mail program. Main writes the whole draft
// from what it knows. The page names a model of the catalogue and nothing else, so no text of a recording can get into
// the address, and `isTrustedExternalUrl` goes on refusing every mail address with a text from the page.

const { getKnownSummaryModelById } = require('../ai-addon-state');
const { TRUSTED_SUPPORT_EMAIL_URL } = require('../main-process/url-and-legal-helpers');

const SYSTEM_NAMES = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };

function describeModel(modelId) {
  const model = typeof modelId === 'string' ? getKnownSummaryModelById(modelId) : null;
  return model && model.id === modelId ? `${model.label} (${model.id})` : 'Not recorded';
}

/** `systemVersion` ends at its numbers: behind them a Linux kernel can carry a name that a person gave. */
function buildReportUrl({ appVersion, platform, arch, systemVersion, modelId }) {
  const version = /^\d+(?:\.\d+)*/.exec(String(systemVersion || ''))?.[0];
  const body = [
    'What went wrong?', '', '', '',
    `AvaNevis: ${appVersion}`,
    `Operating system: ${[SYSTEM_NAMES[platform] || platform, version].filter(Boolean).join(' ')} (${arch})`,
    `Model: ${describeModel(modelId)}`,
  ].join('\r\n');
  return `${TRUSTED_SUPPORT_EMAIL_URL}?subject=${encodeURIComponent('AvaNevis problem report')}&body=${encodeURIComponent(body)}`;
}

function registerProblemReportIpc(ipcMain, {
  app, shell, assertTrustedRendererSender,
  platform = process.platform, arch = process.arch, getSystemVersion = () => process.getSystemVersion(),
}) {
  /**
   * `{ opened: false }` when the system has no program for a mail address. macOS and Windows refuse the address then.
   * On Linux Electron only starts `xdg-email` and never hears how that ended, so the system is asked before.
   * Nobody can tell whether the program has an account, or whether a browser that takes such an address shows a draft.
   */
  ipcMain.handle('open-problem-report', async (event, request) => {
    assertTrustedRendererSender(event);
    if (platform === 'linux' && !app.getApplicationNameForProtocol(TRUSTED_SUPPORT_EMAIL_URL)) return { opened: false };
    try {
      await shell.openExternal(buildReportUrl({
        appVersion: app.getVersion(), platform, arch, systemVersion: getSystemVersion(), modelId: request?.modelId,
      }));
      return { opened: true };
    } catch (error) {
      console.warn('No program opened the draft of a problem report:', error?.message || error);
      return { opened: false };
    }
  });
}

module.exports = { registerProblemReportIpc };
