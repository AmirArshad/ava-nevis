'use strict';

// The llama-server binary: spawn, loopback port and health probe, and the abortable waits.

const http = require('http');
const net = require('net');
const childProcess = require('child_process');
const { PINNED_LINUX_LLAMA_SERVER, resolveLlamaServerBinary } = require('../../../build/shared/llama-server-lookup');

const HISTORY_QA_CANCEL_CODE = 'HISTORY_QA_CANCELLED';

function createQaCancelError(message = 'Response generation was stopped.') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = HISTORY_QA_CANCEL_CODE;
  return err;
}

function defaultAllocateLoopbackPort(netModule = net) {
  return new Promise((resolve, reject) => {
    const server = netModule.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
          return;
        }
        if (!port || port < 1 || port > 65535) {
          reject(new Error('Failed to allocate loopback port for local Q&A server.'));
          return;
        }
        resolve(port);
      });
    });
  });
}

function defaultSpawnServerProcess(executablePath, args, options = {}) {
  const usePosixGroup = process.platform !== 'win32' && options.detached !== false;
  const proc = childProcess.spawn(executablePath, args, {
    ...options,
    detached: usePosixGroup,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.setEncoding?.('utf8');
  proc.stderr?.setEncoding?.('utf8');
  proc.avanevisProcessGroup = usePosixGroup;
  return proc;
}

function defaultHttpHealthProbe({ port, token, httpModule = http, timeoutMs = 1500 }) {
  return new Promise((resolve) => {
    const req = httpModule.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/health',
        method: 'GET',
        agent: false,
        timeout: timeoutMs,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

function waitAbortableMs(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : createQaCancelError());
      return;
    }
    const timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : createQaCancelError());
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function awaitAbortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    // The caller stops waiting, so a failure of the work itself has no other listener.
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(signal.reason || createQaCancelError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason || createQaCancelError());
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

module.exports = {
  HISTORY_QA_CANCEL_CODE,
  PINNED_LINUX_LLAMA_SERVER,
  createQaCancelError,
  defaultAllocateLoopbackPort,
  defaultSpawnServerProcess,
  resolveLlamaServerBinary,
  defaultHttpHealthProbe,
  waitAbortableMs,
  awaitAbortable,
};
