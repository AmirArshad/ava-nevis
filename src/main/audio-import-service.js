'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { normalizeTagStrict } = require('../renderer/tag-helpers');
const { INVALID_AUDIO_TEXT, createAudioConverter } = require('./audio-import/convert');
const { IMPORT_TYPES } = require('./audio-import/formats');

// Import staging is nested so the recording scanner cannot discover unfinished files.
function createAudioImportService({ dialog, getMainWindow, getRecordingsDir, ffmpegPath,
  finalizeRecordingTranscription, validateImportSelection, assertTrustedRendererSender, sendToRenderer, isQuitCommitted, conversion }) {
  const converter = createAudioConverter({ ffmpegPath, ...conversion });
  let selected = null;
  let active = null;
  let picking = false;
  let pickerGeneration = 0;
  const activeStagingDirs = new Set();
  const prefix = '.audio-import-';

  async function cleanupStaging() {
    const root = getRecordingsDir();
    await fs.promises.mkdir(root, { recursive: true });
    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    await Promise.all(
      entries
        .filter((entry) => {
          if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith(prefix)) {
            return false;
          }
          // Never delete a staging directory owned by an active import (M6).
          return !activeStagingDirs.has(path.resolve(root, entry.name));
        })
        .map((entry) => fs.promises.rm(path.join(root, entry.name), { recursive: true, force: true })),
    );
  }

  async function select() {
    if (active || picking || isQuitCommitted()) return { success: false, code: 'IMPORT_BUSY', error: 'An import is already in progress.' };
    selected = null;
    picking = true;
    const generation = ++pickerGeneration;
    let result;
    try {
      result = await dialog.showOpenDialog(getMainWindow(), {
        properties: ['openFile'], filters: [{ name: 'Audio and video', extensions: Object.keys(IMPORT_TYPES).map((ext) => ext.slice(1)) }],
      });
    } finally { picking = false; }
    if (generation !== pickerGeneration || isQuitCommitted()) return { success: false, code: 'IMPORT_CANCELLED', error: 'Import cancelled.' };
    if (result.canceled || !result.filePaths || result.filePaths.length !== 1) return { success: false, canceled: true };
    const source = result.filePaths[0];
    const type = IMPORT_TYPES[path.extname(source).toLowerCase()];
    if (!type) return { success: false, code: 'IMPORT_UNSUPPORTED_TYPE', error: 'Can’t import this type of file. Choose another file.' };
    selected = source;
    return { success: true, name: path.basename(source), kind: type.kind };
  }

  async function start(options = {}) {
    if (active || picking || isQuitCommitted()) return { success: false, code: 'IMPORT_BUSY', error: 'An import is already in progress.' };
    if (!selected) return { success: false, error: 'Choose a file first.' };
    let normalizedTag = null;
    try {
      if (options && Object.hasOwn(options, 'tag') && options.tag !== undefined && options.tag !== null
        && (typeof options.tag !== 'string' || options.tag.trim())) {
        normalizedTag = normalizeTagStrict(options.tag);
      }
    } catch (tagError) {
      return { success: false, code: 'IMPORT_INVALID_TAG', error: tagError.message || 'Unsupported recording tag.' };
    }
    const source = selected;
    const rawSelection = options && options.transcriptionSelection && typeof options.transcriptionSelection === 'object'
      ? { ...options.transcriptionSelection }
      : null;
    const hasTopLevelSelection = Boolean(
      options && (options.engine || options.modelId || options.contextTerms || options.device),
    );
    const effectiveTranscriptionSelection = rawSelection || hasTopLevelSelection
      ? {
        ...(options && options.engine ? { engine: options.engine } : {}),
        ...(options && options.modelId ? { modelId: options.modelId } : {}),
        ...(options && options.device ? { device: options.device } : {}),
        ...(options && options.contextTerms ? { contextTerms: options.contextTerms } : {}),
        ...(rawSelection || {}),
      }
      : options.transcriptionSelection;
    const validationOptions = effectiveTranscriptionSelection !== undefined
      ? { ...options, transcriptionSelection: effectiveTranscriptionSelection }
      : options;
    const operation = { cancelled: false, child: null, phase: 'preparing', promise: null, audioTracks: null };
    active = operation;
    operation.promise = (async () => {
      let staging;
      let reservedStagingKey = null;
      try {
        await validateImportSelection(validationOptions);
        sendToRenderer('import-audio-progress', { phase: 'preparing' });
        const recordingsDir = getRecordingsDir();
        await fs.promises.mkdir(recordingsDir, { recursive: true });
        // Pre-register the unique staging path BEFORE mkdir so a concurrent
        // deferred cleanupStaging() can never observe the directory untracked (L7).
        const candidateStaging = path.join(recordingsDir, `${prefix}${crypto.randomUUID()}`);
        reservedStagingKey = path.resolve(candidateStaging);
        activeStagingDirs.add(reservedStagingKey);
        await fs.promises.mkdir(candidateStaging);
        staging = candidateStaging;
        const output = path.join(staging, 'audio.opus');
        const duration = await converter.convert(source, output, operation,
          (amount) => sendToRenderer('import-audio-progress', { phase: 'preparing', ...amount }));
        if (operation.cancelled || isQuitCommitted()) throw Object.assign(new Error('Import cancelled.'), { code: 'IMPORT_CANCELLED' });
        await validateImportSelection(validationOptions);
        if (operation.cancelled || isQuitCommitted()) throw Object.assign(new Error('Import cancelled.'), { code: 'IMPORT_CANCELLED' });
        operation.phase = 'saving';
        sendToRenderer('import-audio-progress', { phase: 'saving' });
        const result = await finalizeRecordingTranscription({ audioPath: output, duration,
          title: path.basename(source, path.extname(source)), language: options.language,
          modelSize: options.modelSize, transcriptionSelection: effectiveTranscriptionSelection,
          ...(normalizedTag ? { tag: normalizedTag } : {}) });
        if (result && (result.success || result.meeting || result.pendingMeeting)) selected = null;
        if (result && !result.success) {
          return { ...result, error: result.code === 'ENOSPC'
            ? 'Not enough disk space to import audio.'
            : result.meeting || result.pendingMeeting
              ? 'Saved in Library, but transcription could not be queued.'
              : 'Could not save the imported audio.' };
        }
        return result;
      } catch (error) {
        if (operation.cancelled || error.code === 'IMPORT_CANCELLED') {
          selected = null;
          return { success: false, code: 'IMPORT_CANCELLED', error: 'Import cancelled.' };
        }
        if (error.refusal) return { success: false, code: error.code, error: error.message };
        const messages = {
          ENOSPC: 'Not enough disk space to import audio.',
          IMPORT_SETUP_REQUIRED: 'The selected transcription engine or model needs setup in Settings.',
          IMPORT_DECODER_UNAVAILABLE: 'The audio decoder could not start.',
          IMPORT_INVALID_AUDIO: INVALID_AUDIO_TEXT,
        };
        const code = Object.hasOwn(messages, error.code) ? error.code : 'IMPORT_FAILED';
        return { success: false, code, error: messages[code] || 'Couldn’t import this file. Try again.' };
      } finally {
        try {
          if (staging) await fs.promises.rm(staging, { recursive: true, force: true });
        } catch (error) {
          console.warn('Could not remove import staging:', error.message);
        } finally {
          if (reservedStagingKey) activeStagingDirs.delete(reservedStagingKey);
          active = null;
        }
      }
    })().then((reply) => (reply && operation.audioTracks ? { ...reply, audioTracks: operation.audioTracks } : reply));
    return operation.promise;
  }

  async function cancel() {
    if (!active) {
      selected = null;
      pickerGeneration += 1;
      return { success: true };
    }
    if (active.phase === 'saving') return { success: false, code: 'IMPORT_COMMITTING' };
    selected = null;
    active.cancelled = true;
    if (active.child) active.child.kill('SIGKILL');
    await active.promise;
    return { success: true };
  }
  async function drain() {
    if (!active) return;
    if (active.phase !== 'saving') await cancel();
    else await active.promise;
  }
  function registerIpc(ipcMain) {
    ipcMain.handle('select-import-audio', (event) => { assertTrustedRendererSender(event); return select(); });
    ipcMain.handle('start-import-audio', (event, options) => { assertTrustedRendererSender(event); return start(options); });
    ipcMain.handle('cancel-import-audio', (event) => { assertTrustedRendererSender(event); return cancel(); });
  }
  return { registerIpc, cleanupStaging, select, start, cancel, drain,
    hasActive: () => Boolean(active), isSaving: () => active?.phase === 'saving' };
}
module.exports = { createAudioImportService };
