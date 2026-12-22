'use strict';

// The Python child of a Chat question: the two-phase session and the single JSON call.

const os = require('os');
const { StringDecoder } = require('node:string_decoder');
const {
  parseAiBackendProgressLine,
  splitBufferedLines,
  summarizeAiBackendError,
} = require('../../main-process-helpers');
const { createQaCancelError } = require('./llama-server-binary');

function createQaSession(context) {
  const {
    qaState, emitQaProgress, confirmSummaryProcessExit, app, pythonConfig, spawnTrackedPython,
    spawnSummaryPython, getBackendModuleArgs, collectPythonProcessOutput, historySearchService,
    terminateProcessBestEffort, answerCloseGraceMs,
  } = context;

  const MAX_TWO_PHASE_STDOUT_BYTES = 16 * 1024 * 1024;
  const MAX_TWO_PHASE_STDERR_CHARS = 65536;

  // Chat shows this text, so keep only the last error line: no progress events or traceback.
  function summarizeQaStderr(stderr) {
    return summarizeAiBackendError({
      errorOutput: String(stderr || '').split(/\r?\n/)
        .filter((line) => !parseAiBackendProgressLine(line, 'history-qa')).join('\n'),
      userDataDir: app.getPath('userData'),
      homeDir: os.homedir(),
    });
  }

  /** The error of a failed runner, with the code and details that it reported. */
  function createRunnerError(stderr, fallbackMessage) {
    const error = new Error(summarizeQaStderr(stderr) || fallbackMessage);
    const coded = String(stderr || '').split(/\r?\n/)
      .map((line) => parseAiBackendProgressLine(line, 'history-qa'))
      .findLast((event) => event?.errorCode);
    if (coded) {
      error.code = coded.errorCode;
      if (coded.errorDetails) error.details = coded.errorDetails;
    }
    return error;
  }

  // An error event is left out: askHistory sends the one event of a failed question.
  function forwardRunnerProgress(line, threadId) {
    const parsed = parseAiBackendProgressLine(line, 'history-qa');
    if (!parsed || parsed.phase === 'error') return;
    emitQaProgress({
      threadId,
      phase: parsed.phase,
      message: parsed.message,
      percent: parsed.percent,
      ...(parsed.draftMarkdown ? { draftMarkdown: parsed.draftMarkdown } : {}),
    });
  }

  function startTwoPhaseQaSession({ env = {}, threadId }) {
    const python = spawnTrackedPython(
      getBackendModuleArgs('history_qa.qa_runner', ['--two-phase']),
      {
        cwd: pythonConfig.backendPath,
        env,
      },
    );

    // Compatibility fallback for minimal test doubles that stub stdin with only end().
    if (!python.stdin || typeof python.stdin.write !== 'function') {
      try {
        python.stdin?.end?.();
      } catch (_err) {
        // Ignore stub close error.
      }
      return null;
    }

    let closed = false;
    let exitCode = null;
    let exitError = null;
    let disposed = false;
    let stdoutOverflowed = false;
    let stdoutBytes = 0;
    let stdoutRemainder = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stdoutLines = [];
    const lineWaiters = [];
    let stderrLog = '';
    let stderrRemainder = '';
    const stderrDecoder = new StringDecoder('utf8');
    let progressEnabled = false;
    let activeRegistrar = null;

    let resolveClose;
    const closePromise = new Promise((resolve) => {
      resolveClose = resolve;
    });

    const rejectAllWaiters = (err) => {
      while (lineWaiters.length > 0) {
        const waiter = lineWaiters.shift();
        waiter.reject(err);
      }
    };

    const makeCloseError = () => {
      if (activeRegistrar && activeRegistrar.isCancelled()) {
        return createQaCancelError();
      }
      if (exitError) {
        return exitError;
      }
      return createRunnerError(stderrLog, `history_qa.qa_runner exited with code ${exitCode}.`);
    };

    const pushStdoutText = (text) => {
      if (!text) return;
      const split = splitBufferedLines(text, stdoutRemainder);
      stdoutRemainder = split.remainder;
      for (const line of split.lines) {
        if (!line.trim()) {
          continue;
        }
        if (lineWaiters.length > 0) {
          const waiter = lineWaiters.shift();
          waiter.resolve(line);
        } else {
          stdoutLines.push(line);
        }
      }
    };

    const pushStderrText = (text) => {
      if (!text) return;
      stderrLog += text;
      if (stderrLog.length > MAX_TWO_PHASE_STDERR_CHARS) {
        stderrLog = stderrLog.slice(-MAX_TWO_PHASE_STDERR_CHARS);
      }
      if (!progressEnabled || (activeRegistrar && activeRegistrar.isCancelled())) {
        return;
      }
      const split = splitBufferedLines(text, stderrRemainder);
      stderrRemainder = split.remainder;
      for (const line of split.lines) {
        if (!progressEnabled || (activeRegistrar && activeRegistrar.isCancelled())) {
          return;
        }
        forwardRunnerProgress(line, threadId);
      }
    };

    if (python.stdout && typeof python.stdout.on === 'function') {
      python.stdout.on('data', (chunk) => {
        const rawBytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), 'utf8');
        stdoutBytes += rawBytes;
        if (stdoutBytes > MAX_TWO_PHASE_STDOUT_BYTES) {
          stdoutOverflowed = true;
          rejectAllWaiters(new Error('history_qa.qa_runner output exceeded the maximum allowed size.'));
          return;
        }
        const text = Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
        pushStdoutText(text);
      });
    }

    if (python.stderr && typeof python.stderr.on === 'function') {
      python.stderr.on('data', (chunk) => {
        const text = Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk);
        pushStderrText(text);
      });
    }

    if (python.stdin && typeof python.stdin.on === 'function') {
      python.stdin.on('error', () => {});
    }

    python.on('error', (err) => {
      closed = true;
      exitError = err;
      if (qaState.activeQaRequest && qaState.activeQaRequest.process === python) {
        qaState.activeQaRequest.process = null;
      }
      rejectAllWaiters(makeCloseError());
      resolveClose();
    });

    python.on('close', (code) => {
      closed = true;
      exitCode = code;
      const stdoutFlush = stdoutDecoder.end();
      if (stdoutFlush) {
        pushStdoutText(stdoutFlush);
      }
      const stderrFlush = stderrDecoder.end();
      if (stderrFlush) {
        pushStderrText(stderrFlush);
      }
      if (stdoutRemainder.trim()) {
        const tail = stdoutRemainder;
        stdoutRemainder = '';
        if (lineWaiters.length > 0) {
          const waiter = lineWaiters.shift();
          waiter.resolve(tail);
        } else {
          stdoutLines.push(tail);
        }
      }
      if (qaState.activeQaRequest && qaState.activeQaRequest.process === python) {
        qaState.activeQaRequest.process = null;
      }
      rejectAllWaiters(makeCloseError());
      resolveClose();
    });

    function readNextLine(timeoutMs, { retainOnTimeout = false } = {}) {
      if (stdoutOverflowed) {
        return Promise.reject(new Error('history_qa.qa_runner output exceeded the maximum allowed size.'));
      }
      if (stdoutLines.length > 0) {
        return Promise.resolve(stdoutLines.shift());
      }
      if (closed) {
        return Promise.reject(makeCloseError());
      }
      return new Promise((resolve, reject) => {
        let settled = false;
        const waiter = {
          resolve: (line) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(line);
          },
          reject: (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
          },
        };
        const timer = setTimeout(() => {
          const idx = lineWaiters.indexOf(waiter);
          if (idx !== -1) lineWaiters.splice(idx, 1);
          void Promise.resolve(terminateProcessBestEffort(python)).catch(() => {});
          if (retainOnTimeout) {
            historySearchService.retainProcessUntilExit(python);
          }
          waiter.reject(new Error(`${retainOnTimeout ? 'history_qa.retrieval' : 'history_qa.qa_runner'} timed out.`));
        }, timeoutMs);
        timer.unref?.();
        lineWaiters.push(waiter);
      });
    }

    function dispose() {
      if (disposed || closed) {
        disposed = true;
        return;
      }
      disposed = true;
      progressEnabled = false;
      try {
        python.stdin?.end?.(`${JSON.stringify({ op: 'abort' })}\n`);
      } catch (_err) {
        // Best-effort abort write.
      }
      void Promise.resolve(terminateProcessBestEffort(python)).catch(() => {});
    }

    return {
      process: python,
      isAlive: () => !closed && !disposed && !stdoutOverflowed,
      async retrieve({ payload, timeoutMs, registrar }) {
        registrar.throwIfCancelled();
        activeRegistrar = registrar;
        registrar.register(python);
        try {
          python.stdin.write(`${JSON.stringify({ op: 'retrieve', ...(payload || {}) })}\n`);
        } catch (_writeErr) {
          // Close/error handler will reject readNextLine.
        }
        const rawLine = await readNextLine(timeoutMs, { retainOnTimeout: true });
        if (registrar.isCancelled()) {
          throw createQaCancelError();
        }
        let parsed;
        try {
          parsed = JSON.parse(rawLine);
        } catch (err) {
          throw new Error(`Failed to parse history_qa.qa_runner output: ${err.message}`);
        }
        if (!Array.isArray(parsed.evidence) || parsed.evidence.length === 0) {
          disposed = true;
        }
        return parsed;
      },
      async answer({ payload, timeoutMs, registrar }) {
        registrar.throwIfCancelled();
        activeRegistrar = registrar;
        registrar.register(python);
        progressEnabled = true;
        try {
          python.stdin.end(`${JSON.stringify({ op: 'answer', ...(payload || {}) })}\n`);
        } catch (_writeErr) {
          // Close/error handler will reject readNextLine.
        }
        const rawLine = await readNextLine(timeoutMs, { retainOnTimeout: false });
        progressEnabled = false;
        let closeTimer = null;
        const closedInTime = await Promise.race([
          closePromise.then(() => true),
          new Promise((resolve) => {
            closeTimer = setTimeout(() => resolve(false), answerCloseGraceMs);
            closeTimer.unref?.();
          }),
        ]);
        if (closeTimer) {
          clearTimeout(closeTimer);
        }
        if (!closedInTime && !closed) {
          disposed = true;
          historySearchService?.retainProcessUntilExit?.(python);
          void Promise.resolve(terminateProcessBestEffort(python)).catch(() => {});
        }
        if (registrar.isCancelled()) {
          throw createQaCancelError();
        }
        if (stdoutOverflowed) {
          throw new Error('history_qa.qa_runner output exceeded the maximum allowed size.');
        }
        if (exitCode !== 0 && exitCode !== null) {
          throw createRunnerError(stderrLog, `history_qa.qa_runner exited with code ${exitCode}.`);
        }
        try {
          return JSON.parse(rawLine);
        } catch (err) {
          throw new Error(`Failed to parse history_qa.qa_runner output: ${err.message}`);
        }
      },
      dispose,
    };
  }

  async function runPythonStdinJson({ moduleName, args = [], payload, env = {}, timeoutMs, registrar, threadId, emitProgressEvents = false, modelBearing = false }) {
    let spawnedModelBearing = false;
    try {
      return await new Promise((resolve, reject) => {
      try {
        registrar.throwIfCancelled();
      } catch (err) {
        reject(err);
        return;
      }

      const python = (modelBearing ? spawnSummaryPython : spawnTrackedPython)(
        getBackendModuleArgs(moduleName, args),
        {
          cwd: pythonConfig.backendPath,
          env,
        },
      );
      if (modelBearing) {
        spawnedModelBearing = true;
      }

      let registered = false;
      try {
        registrar.register(python);
        registered = true;
      } catch (err) {
        reject(err);
        return;
      }

      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });
      let settled = false;
      let timedOut = false;
      let stderrRemainder = '';
      if (emitProgressEvents && python.stderr && typeof python.stderr.on === 'function') {
        python.stderr.on('data', (chunk) => {
          if (settled || timedOut || registrar.isCancelled()) {
            return;
          }
          const split = splitBufferedLines(String(chunk), stderrRemainder);
          stderrRemainder = split.remainder;
          for (const line of split.lines) {
            if (settled || timedOut || registrar.isCancelled()) {
              return;
            }
            forwardRunnerProgress(line, threadId);
          }
        });
      }

      const finish = (cb, val) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeoutHandle);
        if (qaState.activeQaRequest && qaState.activeQaRequest.process === python) {
          qaState.activeQaRequest.process = null;
        }
        cb(val);
      };

      const timeoutHandle = setTimeout(() => {
        void Promise.resolve(terminateProcessBestEffort(python)).catch(() => {});
        timedOut = true;
        if (moduleName === 'history_qa.retrieval') historySearchService.retainProcessUntilExit(python);
        finish(reject, new Error(`${moduleName} timed out.`));
      }, timeoutMs);
      timeoutHandle.unref?.();

      python.on('close', (code) => {
        if (timedOut) { finish(reject, new Error(`${moduleName} timed out.`)); return; }
        if (registrar.isCancelled()) {
          finish(reject, createQaCancelError());
          return;
        }
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (err) {
          finish(reject, err);
          return;
        }
        if (code === 0) {
          try {
            finish(resolve, JSON.parse(processOutput.getStdout()));
          } catch (err) {
            finish(reject, new Error(`Failed to parse ${moduleName} output: ${err.message}`));
          }
          return;
        }
        finish(reject, createRunnerError(processOutput.getStderr(), `${moduleName} exited with code ${code}.`));
      });

      python.on('error', (err) => {
        finish(reject, registrar.isCancelled() ? createQaCancelError() : err);
      });

      if (registered && python.stdin) {
        python.stdin.on?.('error', () => {});
        try {
          python.stdin.end(JSON.stringify(payload || {}));
        } catch (_writeErr) {
          // Child closed before stdin write; close/error handler will settle.
        }
      }
      });
    } finally {
      if (spawnedModelBearing) {
        await confirmSummaryProcessExit().catch(() => {});
      }
    }
  }

  return { startTwoPhaseQaSession, runPythonStdinJson };
}

module.exports = { createQaSession };
