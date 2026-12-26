'use strict';

// List, get, delete, scan and update handlers of the recording library.

const { normalizeTagStrict } = require('../../renderer/tag-helpers');
const { isCanonicalSpeakerKey, normalizeSpeakerName } = require('../../renderer/speaker-label-helpers');

/**
 * What the delete says about the files. The recording is gone when Python ends well, so an answer that
 * cannot be read is no failure: then the counts are null, for "not known".
 */
function readDeleteOutcome(processOutput) {
  let answer = null;
  try {
    processOutput.assertStdoutWithinLimit();
    answer = JSON.parse(processOutput.getStdout());
  } catch (error) {
    console.warn('Could not read what a delete left:', error.message);
  }
  const count = (key) => (Number.isInteger(answer?.[key]) ? answer[key] : null);
  return { success: true, filesLeft: count('filesLeft'), filesKept: count('filesKept'), filesShared: count('filesShared') };
}

function registerMeetingIpc(ipcMain, context) {
  const {
    app, path, pythonConfig, spawnTrackedPython, getBackendModuleArgs, collectPythonProcessOutput,
    assertTrustedRendererSender, beforeDeleteMeeting, afterDeleteMeeting,
    afterUpdateMeeting, trackMutation, notifyMeetingsMutated, enqueueMeetingUpdate,
    scanRecordings, listMeetings, getMeeting, getLibraryAttention,
  } = context;

  ipcMain.handle('list-meetings', async () => listMeetings());

  /**
   * Get a single meeting
   */
  ipcMain.handle('get-meeting', async (event, meetingId, options) => getMeeting(meetingId, { textLanguage: options?.textLanguage === true }));

  /**
   * Delete a meeting. The reply counts the files that a later scan removes, that stay, and that another
   * recording uses.
   */
  ipcMain.handle('delete-meeting', async (event, meetingId) => {
    assertTrustedRendererSender(event);

    const id = String(meetingId || '').trim();
    if (!id) {
      throw new Error('delete-meeting requires a meetingId');
    }

    // Terminate+cancel any in-memory transcription job first so the compute
    // queue cannot write artifacts after the tombstone (PR2 delete-while-queued).
    // Failures must surface — swallowing would let delete proceed while a job
    // can still recreate transcript/sidecar files.
    // Tombstone stays until afterDeleteMeeting in finally (generation-owned;
    // may defer clear until in-flight settlement so delete IPC does not hang).
    const deletePrep = await beforeDeleteMeeting(id);

    const recordingsDir = path.join(app.getPath('userData'), 'recordings');

    try {
      return await trackMutation(() => new Promise((resolve, reject) => {
        const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
          '--recordings-dir', recordingsDir,
          'delete',
          id
        ]), { cwd: pythonConfig.backendPath });

        const processOutput = collectPythonProcessOutput(python, { jsonResult: true });

        python.on('close', (code) => {
          if (code === 0) {
            notifyMeetingsMutated({ action: 'delete', meetingId: id });
            resolve(readDeleteOutcome(processOutput));
          } else {
            const errorMsg = processOutput.getStderr().trim() || 'Unknown error';
            reject(new Error(`Failed to delete meeting: ${errorMsg}`));
          }
        });

        python.on('error', (err) => {
          reject(err);
        });
      }));
    } finally {
      try {
        await afterDeleteMeeting(id, deletePrep);
      } catch (clearError) {
        console.warn(
          'Could not clear transcription delete guard:',
          clearError && clearError.message,
        );
      }
    }
  });

  /**
   * Scan recordings directory and sync with database
   */
  ipcMain.handle('scan-recordings', async () => scanRecordings());

  /** What in the recordings folder needs the user's attention. Changes nothing. */
  ipcMain.handle('get-library-attention', async (event) => {
    assertTrustedRendererSender(event);
    return getLibraryAttention();
  });

  ipcMain.handle('update-meeting', async (event, payload) => {
    assertTrustedRendererSender(event);

    const meetingId = payload && payload.meetingId;
    const updates = (payload && payload.updates) || {};
    if (!meetingId) {
      throw new Error('update-meeting requires a meetingId');
    }

    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    const args = [
      '--recordings-dir', recordingsDir,
      'update',
      String(meetingId),
    ];
    if (typeof updates.title === 'string') {
      args.push(`--title=${updates.title}`);
    }
    if (Object.hasOwn(updates, 'tag') && updates.tag !== undefined) {
      const normalizedTag = normalizeTagStrict(updates.tag);
      if (normalizedTag === null) {
        args.push('--clear-tag');
      } else {
        args.push('--tag', normalizedTag);
      }
    }
    if (Object.hasOwn(updates, 'speakerNames')) {
      const names = updates.speakerNames;
      const expectedHash = updates.expectedSourceTranscriptHash;
      const expectedAttempt = updates.expectedTranscriptionAttemptId;
      if (!names || typeof names !== 'object' || Array.isArray(names)
          || Object.keys(names).length > 199 || Object.entries(names).some(([speaker, name]) => (
            !isCanonicalSpeakerKey(speaker) || typeof name !== 'string' || name.length > 1024
          ))) {
        throw new Error('Invalid speaker names.');
      }
      if (typeof expectedHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(expectedHash)) {
        throw new Error('Speaker names require the current transcript.');
      }
      const patch = Object.fromEntries(Object.entries(names)
        .map(([speaker, name]) => [speaker, normalizeSpeakerName(name)]));
      args.push('--speaker-names-json', JSON.stringify(patch), '--expected-source-transcript-hash', expectedHash);
      if (expectedAttempt !== undefined) {
        if (typeof expectedAttempt !== 'string' || expectedAttempt.length > 128 || expectedAttempt.includes('\0')) {
          throw new Error('Invalid transcription attempt.');
        }
        args.push(`--expected-transcription-attempt-id=${expectedAttempt}`);
      }
    }

    return enqueueMeetingUpdate(meetingId, () => trackMutation(() => new Promise((resolve, reject) => {
      const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', args), {
        cwd: pythonConfig.backendPath,
      });

      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });

      python.on('close', async (code) => {
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          reject(error);
          return;
        }

        if (code === 0) {
          try {
            const updatedMeeting = JSON.parse(processOutput.getStdout());
            if (!updatedMeeting) {
              reject(new Error('Meeting was not found.'));
              return;
            }
            try {
              await afterUpdateMeeting(updatedMeeting);
            } catch (syncError) {
              console.warn('afterUpdateMeeting failed:', syncError && syncError.message);
            }
            notifyMeetingsMutated({ action: 'update', meeting: updatedMeeting });
            resolve(updatedMeeting);
          } catch (e) {
            reject(new Error(`Failed to parse updated meeting: ${e.message}`));
          }
        } else {
          reject(new Error(processOutput.getStderr().trim() || 'Failed to update meeting'));
        }
      });

      python.on('error', (err) => reject(err));
    })));
  });
}

module.exports = { registerMeetingIpc };
