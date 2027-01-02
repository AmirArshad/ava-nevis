'use strict';

/**
 * A copy of the settings that the page keeps in localStorage, in userData/settings-from-electron.json. Nobody but
 * Chromium can read localStorage, and a later version of AvaNevis is no longer built on it: that one reads this file
 * once. This app never reads it. See docs/development/contracts/ipc.md.
 */

const path = require('path');
const { writeFileAtomicSync } = require('../ai-addon/manifest-store');

const COPY_FILENAME = 'settings-from-electron.json';
const COPY_VERSION = 1;
const MAX_COPY_BYTES = 64 * 1024;

/** Every setting of the page. Anything else in there is left out, so no text of a recording can get into the file. */
const SETTING_NAMES = [
  // Transcription and languages
  'schemaVersion', 'activeEngine', 'transcriptionLanguage', 'engineLanguages', 'whisper', 'parakeet', 'qwen3Asr',
  'recordingLanguages', 'usualLanguage', 'languageModels', 'declinedLanguageModels', 'declinedLanguageCheck', 'keptAuto',
  // Recording, summaries and export
  'defaultCaptureMode', 'micId', 'micDevice', 'desktopId', 'desktopDevice', 'summaryLanguage', 'summaryProfile',
  'defaultExportFormat', 'exportIncludeTimestamps', 'exportIncludeSpeakers', 'workNotices',
  // What was already done or shown
  'onboardingCompleted', 'onboardingVersion', 'onboardingOpenStep', 'onboardingDownloadStarted', 'startedDownloads',
  'lastAppVersion', 'modelUpdateReview', 'modelUpdateRemovals', 'hasRecordedBefore', 'recordingReminderSeen',
  'backgroundTranscriptionTipSeen', 'libraryCopyNoteSeen', 'savedFileGoneTold',
];
const SWITCH_NAMES = ['devConsoleOpen', 'diarizationSetupPromptDismissed', 'summarySetupPromptsDismissed'];

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The text of the file, or a TypeError when the page sent something else. */
function buildCopy(sent) {
  const isComplete = isObject(sent) && isObject(sent.settings)
    && SWITCH_NAMES.every((name) => typeof sent[name] === 'boolean')
    && Object.keys(sent).length === SWITCH_NAMES.length + 1;
  if (!isComplete) throw new TypeError('save-settings-copy takes the settings and the three switches of the page.');
  const { settings, ...switches } = sent;
  const known = Object.fromEntries(SETTING_NAMES.filter((name) => Object.hasOwn(settings, name)).map((name) => [name, settings[name]]));
  const text = `${JSON.stringify({ version: COPY_VERSION, settings: known, ...switches }, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_COPY_BYTES) throw new TypeError('The settings are too large to be copied.');
  return text;
}

function createSettingsCopy({ userDataPath, fs, assertTrustedRendererSender }) {
  const copyPath = path.join(userDataPath, COPY_FILENAME);

  function registerIpc(ipcMain) {
    // Written before the next message is read, so writes never overlap and the last state wins.
    ipcMain.handle('save-settings-copy', (event, sent) => {
      assertTrustedRendererSender(event);
      const text = buildCopy(sent);
      try {
        fs.mkdirSync(userDataPath, { recursive: true });
        writeFileAtomicSync(fs, copyPath, text);
        return { ok: true };
      } catch (error) {
        // The page goes on with its own settings, and its next change tries again.
        console.warn('The copy of the settings was not written:', error.code || error.name);
        return { ok: false };
      }
    });
  }

  return { registerIpc };
}

module.exports = { createSettingsCopy, SETTING_NAMES, MAX_COPY_BYTES };
