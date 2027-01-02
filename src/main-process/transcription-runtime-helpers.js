'use strict';

const os = require('os');
const path = require('path');
const {
  appendSpawnJsonResultBuffer,
  appendCappedSpawnLogBuffer,
  SPAWN_JSON_RESULT_BUFFER_MAX_CHARS,
} = require('./recorder-output-helpers');

function buildPythonModuleArgs(moduleName, extraArgs = []) {
  return [
    '-m',
    moduleName,
    ...extraArgs,
  ];
}

function buildHuggingFaceOfflineEnv(extra = {}) {
  return {
    ...extra,
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    HF_HUB_VERBOSITY: 'error',
  };
}

/** Every variable that Hugging Face software reads. A child gets none of them from the user's environment. */
const HUGGING_FACE_ENV_KEY_PATTERN = /^(HF_|HUGGINGFACE_|HUGGING_FACE_|TRANSFORMERS_)/i;

/**
 * The user's environment for a child, before the app adds its own values. An address, a cache folder or offline
 * mode of the user would change where a model comes from, or stop its download.
 */
function withoutHuggingFaceEnv(env) {
  return Object.fromEntries(Object.entries(env || {}).filter(([key]) => !HUGGING_FACE_ENV_KEY_PATTERN.test(key)));
}

/**
 * Clear Hugging Face token discovery for spawned Python children.
 *
 * Important: do NOT set HF_TOKEN_PATH to "". huggingface_hub treats that as
 * Path(".") and raises PermissionError while probing auth. Use os.devNull so
 * shell-exported token files and the default ~/.cache/huggingface/token cannot
 * leak; read_text() yields "" -> cleaned to None.
 */
function buildClearedHuggingFaceTokenEnv(extra = {}) {
  return {
    ...extra,
    HF_TOKEN: '',
    HUGGINGFACE_HUB_TOKEN: '',
    HUGGING_FACE_HUB_TOKEN: '',
    HF_TOKEN_PATH: os.devNull,
  };
}

function buildDiarizationOutputPath({ audioPath } = {}) {
  const sourcePath = String(audioPath || '');
  const parsedPath = path.parse(sourcePath);
  return path.join(parsedPath.dir || '.', `${parsedPath.name || 'meeting'}.speakers.json`);
}

/**
 * Run the isolated speaker stage and resolve only after the process has
 * closed. Parakeet's ASR child is spawned only after this promise settles.
 */
function runDiarizationOnlyProcess({
  spawnProcess,
  args,
  cwd,
  env,
  registerProcess,
  summarizeError,
  onProgressLine,
} = {}) {
  if (typeof spawnProcess !== 'function') {
    return Promise.reject(new Error('Guided diarization requires a process spawner.'));
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnProcess(args, { cwd, env });
      if (typeof registerProcess === 'function') registerProcess(child);
    } catch (error) {
      reject(error);
      return;
    }

    let output = '';
    let errorOutput = '';
    let stderrBuffer = '';
    let stdoutOverflowed = false;
    let spawnError = null;
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };

    child.stdout.on('data', (data) => {
      const result = appendSpawnJsonResultBuffer(output, data, SPAWN_JSON_RESULT_BUFFER_MAX_CHARS);
      output = result.buffer;
      stdoutOverflowed = stdoutOverflowed || result.overflowed;
    });
    child.stderr.on('data', (data) => {
      const chunk = data.toString();
      errorOutput = appendCappedSpawnLogBuffer(errorOutput, chunk);
      if (typeof onProgressLine === 'function') {
        stderrBuffer += chunk;
        const lines = stderrBuffer.split(/\r?\n/);
        stderrBuffer = lines.pop() || '';
        for (const line of lines) {
          if (line.trim()) onProgressLine(line);
        }
      }
    });
    child.on('error', (error) => { spawnError = error; });
    child.on('close', (code) => {
      if (typeof onProgressLine === 'function' && stderrBuffer.trim()) {
        const trailing = stderrBuffer;
        stderrBuffer = '';
        onProgressLine(trailing);
      }
      if (spawnError) {
        finish(reject, spawnError);
        return;
      }
      if (stdoutOverflowed) {
        finish(reject, new Error('Speaker-guided diarization output exceeded the maximum allowed size.'));
        return;
      }
      if (code !== 0) {
        const reason = typeof summarizeError === 'function' ? summarizeError(errorOutput) : '';
        finish(reject, new Error(reason || 'Speaker-guided diarization failed.'));
        return;
      }
      try {
        const result = JSON.parse(output);
        if (!result || !Array.isArray(result.speakerSegments)
            || !Number.isFinite(result.duration) || result.duration < 0
            || typeof result.hasUsableWindows !== 'boolean') {
          throw new Error('Speaker-guided diarization returned invalid turns.');
        }
        for (const turn of result.speakerSegments) {
          if (!turn || !Number.isFinite(turn.start) || !Number.isFinite(turn.end)
              || turn.start < 0 || turn.end < turn.start || typeof turn.speaker !== 'string') {
            throw new Error('Speaker-guided diarization returned invalid turns.');
          }
        }
        finish(resolve, result);
      } catch (error) {
        finish(reject, error);
      }
    });
  });
}

module.exports = {
  buildPythonModuleArgs,
  runDiarizationOnlyProcess,
  buildHuggingFaceOfflineEnv,
  HUGGING_FACE_ENV_KEY_PATTERN,
  withoutHuggingFaceEnv,
  buildClearedHuggingFaceTokenEnv,
  buildDiarizationOutputPath,
};
