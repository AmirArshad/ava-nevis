'use strict';

// Was the recording perhaps spoken in another language than the one that was chosen? Asked once, right after a
// transcript was saved and before the job ends, so that no other model runs beside it. What was heard is never kept or
// shown: the only outcome is a doubt, and everything that goes wrong here means that there is none.

const TABLE = require('../../../build/tinyasr/tinyasr-language-check.json');
const { isTranscriptionJobDeleted, resolveMeetingDurationSeconds } = require('../../main-process-helpers');
const { resolveTranscriptionTimeoutMs } = require('../../main-process/compute-timeout-helpers');
const { ENGINE_TINYASR } = require('../tinyasr-catalog');
const { createAttemptSteps } = require('./attempt-steps');

const SHORTEST_LIMIT_MS = 5 * 60 * 1000;

/** Languages that the table does not have never get a warning. `chosen` is a code of the app. */
const canBeDoubted = (chosen) => typeof chosen === 'string' && Object.hasOwn(TABLE.languages, chosen);

/**
 * Whether the page may say "This may not be <chosen>". `language` has the code of the detector, which is not always that
 * of the app, so it is compared with nothing but the lists of the table. `sha256` is that of the detector that answered.
 */
function isLanguageInDoubt(chosen, { language, certainty, speechSeconds, sha256 }) {
  return canBeDoubted(chosen) && sha256 === TABLE.detector
    && certainty >= TABLE.rule.minCertainty && speechSeconds >= TABLE.rule.minSpeechSeconds
    && TABLE.languages[chosen].includes(language);
}

function createLanguageCheck(context) {
  const {
    pythonConfig, spawnTrackedPython, getBackendModuleArgs, collectPythonProcessOutput, terminateProcessBestEffort,
    runWallClockComputeAction, runMeetingManagerAction, saveLanguageDoubt, languageDetector, activeEngineTempDirs,
    transcriptionQueueState, throwIfJobBlocked, isQuitCommitted, sanitizeTranscriptionError,
  } = context;
  const { withJobTempDir } = createAttemptSteps(context, { engine: ENGINE_TINYASR, label: 'The language check', codePrefix: 'TINYASR' });

  function listen({ audioFile, files, jobTempDir, registerProcess }) {
    return new Promise((resolve, reject) => {
      const child = spawnTrackedPython(getBackendModuleArgs('transcription.language_check', [
        '--audio-path', audioFile, '--ffmpeg-path', pythonConfig.ffmpegPath, '--program', files.programPath,
        '--language-path', files.languagePath, '--speech-path', files.speechPath, '--temp-root', jobTempDir,
      ]), { cwd: pythonConfig.backendPath, modelJob: true });
      registerProcess(child);
      const output = collectPythonProcessOutput(child, { jsonResult: true });
      child.on('error', reject);
      child.on('close', (code) => {
        try {
          output.assertStdoutWithinLimit();
          if (code !== 0) throw new Error(output.getStderr().trim() || `It ended with ${code}.`);
          resolve(JSON.parse(output.getStdout()));
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  async function findDoubt({ meetingId, epoch, jobRequest, meeting, audioFile, committed }) {
    // Only for a language that somebody chose. Parakeet hears the language itself, so what counts then is the language
    // of the saved transcript: that is the one the page names.
    const language = jobRequest.language === 'auto' ? '' : committed?.transcriptionResult?.language;
    // Many people have no files for it until their next set-up, so that is nothing to report.
    if (!canBeDoubted(language) || !languageDetector.isInstalled()) return null;
    const heard = await runWallClockComputeAction({
      timeoutMs: resolveTranscriptionTimeoutMs(SHORTEST_LIMIT_MS, resolveMeetingDurationSeconds(meeting)),
      // A cancel, a deletion and Quit find the jobs that they end by the first word.
      label: 'Transcription language check',
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action: async (registerProcess, { signal } = {}) => {
        const files = await languageDetector.verify({ cancelSignal: signal });
        return withJobTempDir({ attemptId: `${jobRequest.attemptId}-language`, activeTempDirs: activeEngineTempDirs }, async (jobTempDir) => {
          throwIfJobBlocked(meetingId, epoch);
          signal?.throwIfAborted?.();
          return { ...await listen({ audioFile, files, jobTempDir, registerProcess }), sha256: files.sha256 };
        });
      },
    });
    if (!isLanguageInDoubt(language, heard)) return null;
    throwIfJobBlocked(meetingId, epoch);
    return runMeetingManagerAction({
      label: 'Meeting status update',
      meetingId,
      action: (registerProcess) => saveLanguageDoubt(meetingId, jobRequest.attemptId, registerProcess),
    });
  }

  /**
   * Resolves with the recording that has the doubt now, or null. The transcript is saved already, so nothing here fails
   * the job: a cancel only ends the check. Only a deletion and Quit still end the job, as they do everywhere else.
   */
  async function checkLanguage(job) {
    let doubted = null;
    try {
      doubted = await findDoubt(job);
    } catch (error) {
      console.warn('The spoken language was not checked:', sanitizeTranscriptionError(String(error?.message || error).split(/\r?\n/)[0]));
    }
    if (isQuitCommitted() || isTranscriptionJobDeleted(transcriptionQueueState, job.meetingId)) throwIfJobBlocked(job.meetingId, job.epoch);
    return doubted;
  }

  return { checkLanguage };
}

module.exports = { createLanguageCheck, isLanguageInDoubt };
