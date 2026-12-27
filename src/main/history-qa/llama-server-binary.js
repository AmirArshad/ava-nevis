'use strict';

// The llama-server binary: lookup, checksum, spawn, loopback port and health probe, and the abortable waits.

const crypto = require('crypto');
const http = require('http');
const net = require('net');
const childProcess = require('child_process');

const HISTORY_QA_CANCEL_CODE = 'HISTORY_QA_CANCELLED';

const PINNED_LINUX_LLAMA_SERVER = Object.freeze({
  runtimeId: 'llama-cpp-v0.3.0-linux-x64-cuda-12.8',
  relativePath: 'cuda-12.8/llama-server',
  sha256: 'e24d8686017f6dc7be39c7563a24cf9383e54aca6627af53a3898f1e4b736d19',
  sizeBytes: 14592,
});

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

function sha256File(fsModule, filePath) {
  const hash = crypto.createHash('sha256');
  const data = fsModule.readFileSync(filePath);
  hash.update(data);
  return hash.digest('hex');
}

function findRegularExecutableInExtractRoot({ fsModule, pathModule, realExtractRoot, executableName }) {
  const stack = [realExtractRoot];
  while (stack.length > 0) {
    const dir = stack.shift();
    let entries;
    try {
      entries = fsModule.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (_error) {
      continue;
    }
    for (const entry of entries) {
      const candidate = pathModule.join(dir, entry.name);
      let lstat;
      try {
        lstat = fsModule.lstatSync(candidate);
      } catch (_error) {
        continue;
      }
      if (lstat.isSymbolicLink()) {
        continue;
      }
      if (lstat.isDirectory()) {
        stack.push(candidate);
        continue;
      }
      if (lstat.isFile() && entry.name === executableName) {
        try {
          const realCandidate = pathModule.resolve(fsModule.realpathSync(candidate));
          const rel = pathModule.relative(realExtractRoot, realCandidate);
          if (rel && !rel.startsWith('..') && !pathModule.isAbsolute(rel)) {
            return realCandidate;
          }
        } catch (_error) {
          continue;
        }
      }
    }
  }
  return null;
}

function resolveLlamaServerBinary({
  runtimeDir,
  runtimeArtifact = null,
  platform = process.platform,
  fsModule,
  pathModule,
  pinnedLinuxServer = PINNED_LINUX_LLAMA_SERVER,
  bundledRuntime = false,
} = {}) {
  if (!runtimeDir || !fsModule.existsSync(runtimeDir)) {
    return { mode: 'none', executablePath: null, workingDir: null, reason: 'Runtime directory missing.' };
  }
  let realRuntimeDir;
  try {
    const runtimeStat = fsModule.lstatSync(runtimeDir);
    if (!runtimeStat || runtimeStat.isSymbolicLink() || !runtimeStat.isDirectory()) {
      return { mode: 'none', executablePath: null, workingDir: null, reason: 'Runtime directory is invalid.' };
    }
    realRuntimeDir = pathModule.resolve(fsModule.realpathSync(runtimeDir));
  } catch (_error) {
    return { mode: 'none', executablePath: null, workingDir: null, reason: 'Cannot resolve runtime directory.' };
  }

  const cliName = platform === 'win32' ? 'llama-cli.exe' : 'llama-cli';
  const serverName = platform === 'win32' ? 'llama-server.exe' : 'llama-server';

  let realExtractRoot = null;
  let cliPath = null;
  const extractCandidate = pathModule.join(runtimeDir, 'extract');
  if (fsModule.existsSync(extractCandidate)) {
    try {
      const extractStat = fsModule.lstatSync(extractCandidate);
      if (!extractStat || extractStat.isSymbolicLink() || !extractStat.isDirectory()) {
        return { mode: 'none', executablePath: null, workingDir: null, reason: 'Runtime extract directory is invalid.' };
      }
      const resolvedExtract = pathModule.resolve(fsModule.realpathSync(extractCandidate));
      const extractRel = pathModule.relative(realRuntimeDir, resolvedExtract);
      if (!extractRel || extractRel.startsWith('..') || pathModule.isAbsolute(extractRel)) {
        return { mode: 'none', executablePath: null, workingDir: null, reason: 'Runtime extract directory escaped runtime root.' };
      }
      realExtractRoot = resolvedExtract;
      cliPath = findRegularExecutableInExtractRoot({
        fsModule,
        pathModule,
        realExtractRoot,
        executableName: cliName,
      });
    } catch (_error) {
      return { mode: 'none', executablePath: null, workingDir: null, reason: 'Cannot resolve extract directory.' };
    }
  } else if (!bundledRuntime) {
    return { mode: 'none', executablePath: null, workingDir: null, reason: 'Runtime extract directory missing.' };
  }

  if (!cliPath && bundledRuntime) {
    realExtractRoot = realRuntimeDir;
    cliPath = findRegularExecutableInExtractRoot({
      fsModule,
      pathModule,
      realExtractRoot,
      executableName: cliName,
    });
  }

  if (!cliPath) {
    return { mode: 'none', executablePath: null, workingDir: null, reason: 'llama-cli executable missing.' };
  }

  const executableDir = pathModule.dirname(cliPath);
  const candidateServer = pathModule.join(executableDir, serverName);
  try {
    const stat = fsModule.lstatSync(candidateServer);
    if (!stat.isSymbolicLink() && stat.isFile()) {
      const realServer = pathModule.resolve(fsModule.realpathSync(candidateServer));
      const rel = pathModule.relative(realExtractRoot, realServer);
      if (rel && !rel.startsWith('..') && !pathModule.isAbsolute(rel)) {
        if (platform === 'linux' && !bundledRuntime) {
          const requiredFiles = [
            ...(runtimeArtifact?.requiredFiles || []),
            ...(runtimeArtifact?.artifacts || []).flatMap((archive) => archive.requiredFiles || []),
          ];
          const catalogPin = requiredFiles.find((entry) =>
            typeof entry === 'object' && pathModule.basename(entry.path || entry.relativePath || '') === serverName);
          const pin = catalogPin || (runtimeArtifact?.id === pinnedLinuxServer.runtimeId ? pinnedLinuxServer : null);
          const actualDigest = pin?.sha256 ? sha256File(fsModule, realServer) : null;
          if (!pin?.sha256 || stat.size !== pin.sizeBytes || actualDigest !== pin.sha256) {
            return {
              mode: 'cli',
              executablePath: cliPath,
              workingDir: executableDir,
              reason: 'Linux llama-server checksum mismatch; falling back to single-turn llama-cli.',
            };
          }
        }
        return {
          mode: 'server',
          executablePath: realServer,
          workingDir: executableDir,
          reason: null,
        };
      }
    }
  } catch (_error) {
    // Fall back gracefully to llama-cli below.
  }

  return {
    mode: 'cli',
    executablePath: cliPath,
    workingDir: executableDir,
    reason: 'llama-server sibling not found; using single-turn llama-cli.',
  };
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
