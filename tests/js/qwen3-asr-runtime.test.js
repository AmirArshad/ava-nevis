'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const runtime = require('../../src/main/qwen3-asr-runtime');

const GIB = 1024 * 1024 * 1024;

test('Qwen model lock pins 0.6B Q8_0 and 1.7B Q4_K artifacts', () => {
  const { getQwen3AsrModelSpec } = require('../../src/main/qwen3-asr-catalog');
  const small = getQwen3AsrModelSpec('qwen3-asr-0.6b');
  assert.equal(small.revision, '9583ae4cc0f74c1d1fa0e82f85657dbf876deb30');
  assert.equal(small.precision, 'Q8_0');
  assert.deepEqual(small.files, [{
    path: 'qwen3-asr-0.6b-q8_0.gguf',
    sizeBytes: 1006809760,
    sha256: 'f547589d5ca582e093b2d3312ad9ff13b609b43d413f972c0e92b823dde70a00',
  }]);
  assert.equal(getQwen3AsrModelSpec('qwen3-asr-1.7b').precision, 'Q4_K');
});

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('detectCpuAvx2SupportAsync handles injectable probe, Linux cpuinfo, Windows probe, and defaults conservatively to false', async () => {
  assert.equal(await runtime.detectCpuAvx2SupportAsync({ probe: () => true }), true);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({ probe: () => false }), false);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({ probe: () => { throw new Error('boom'); } }), false);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({ probe: () => 'yes' }), false);

  // Non-x64 returns false without probing.
  assert.equal(await runtime.detectCpuAvx2SupportAsync({ platform: 'darwin', arch: 'arm64' }), false);

  // Linux /proc/cpuinfo with and without avx2 (e.g., Ivy Bridge i5-3470 has avx, no avx2).
  assert.equal(await runtime.detectCpuAvx2SupportAsync({
    platform: 'linux',
    arch: 'x64',
    fsModule: { readFileSync: () => 'model name\t: Intel(R) Core(TM) i5-3470\nflags\t\t: fpu vme sse4_2 avx f16c\n' },
  }), false);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({
    platform: 'linux',
    arch: 'x64',
    fsModule: { readFileSync: () => 'model name\t: AMD Ryzen\nflags\t\t: fpu vme avx avx2 fma\n' },
  }), true);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({
    platform: 'linux',
    arch: 'x64',
    fsModule: { readFileSync: () => { throw new Error('ENOENT'); } },
  }), false);

  // Windows PowerShell returning 1, 0, or throwing.
  assert.equal(await runtime.detectCpuAvx2SupportAsync({
    platform: 'win32',
    arch: 'x64',
    execFile: (_file, _args, _options, done) => done(null, '1\r\n'),
  }), true);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({
    platform: 'win32',
    arch: 'x64',
    execFile: (_file, _args, _options, done) => done(null, '0\r\n'),
  }), false);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({
    platform: 'win32',
    arch: 'x64',
    execFile: () => { throw new Error('timeout'); },
  }), false);
});

/** Run as if on Windows x64, where the check starts PowerShell. `answers` are what it says, one for each start. */
async function onWindows(t, answers, run) {
  const real = { platform: Object.getOwnPropertyDescriptor(process, 'platform'), arch: Object.getOwnPropertyDescriptor(process, 'arch') };
  Object.defineProperty(process, 'platform', { ...real.platform, value: 'win32' });
  Object.defineProperty(process, 'arch', { ...real.arch, value: 'x64' });
  const next = () => {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  t.mock.method(childProcess, 'execFile', (_file, _args, _options, done) => {
    try { done(null, next()); } catch (error) { done(error); }
  });
  runtime.resetCpuAvx2Cache();
  try {
    return await run();
  } finally {
    runtime.resetCpuAvx2Cache();
    Object.defineProperty(process, 'platform', real.platform);
    Object.defineProperty(process, 'arch', real.arch);
  }
}

test('a check of the processor that gave no answer is asked again, and an answer is kept', async (t) => {
  const check = runtime.detectCpuAvx2SupportAsync;
  for (const none of [new Error('timeout'), '']) {
    const answers = [none, '1\r\n', '0\r\n'];
    const seen = await onWindows(t, answers, async () => [await check(), await check(), await check()]);
    assert.deepEqual([seen, answers.length], [[false, true, true], 1], `after ${none}`);
  }
  const answers = ['0\r\n', '1\r\n'];
  const seen = await onWindows(t, answers, async () => [await check(), await check()]);
  assert.deepEqual([seen, answers.length], [[false, false], 1]);
});

test('runtime and model path resolution stays under userData/ai-addons', () => {
  const userData = path.join(os.tmpdir(), 'avanevis-qwen3-paths');
  const modelDir = runtime.getQwen3AsrModelDir(userData, 'qwen3-asr-0.6b', 'abc123');
  const runtimeDir = runtime.getQwen3AsrRuntimeDir(userData, 'crispasr-win-x64-cpu-legacy-v0.8.61');
  const exePath = runtime.getQwen3AsrRuntimeExecutablePath(userData, {
    id: 'crispasr-win-x64-cpu-legacy-v0.8.61',
    executableRelativePath: 'crispasr-windows-x86_64-cpu-legacy/crispasr.exe',
  });

  assert.equal(
    modelDir,
    path.join(userData, 'ai-addons', 'models', 'transcription', 'qwen3-asr', 'qwen3-asr-0.6b', 'abc123'),
  );
  assert.equal(
    runtimeDir,
    path.join(userData, 'ai-addons', 'runtimes', 'qwen3-asr', 'crispasr-win-x64-cpu-legacy-v0.8.61'),
  );
  assert.equal(
    exePath,
    path.join(runtimeDir, 'extract', 'crispasr-windows-x86_64-cpu-legacy', 'crispasr.exe'),
  );
});

test('evaluateQwen3AsrDeviceFit hard-blocks 1.7B on <=8.5 GB RAM without CUDA 13 and recommends 0.6B', () => {
  // Ivy Bridge i5-3470 + 8 GB RAM + no CUDA 13
  const fit06 = runtime.evaluateQwen3AsrDeviceFit({
    modelId: 'qwen3-asr-0.6b',
    totalRamBytes: 8 * GIB,
    freeRamBytes: 4 * GIB,
    cpuSupportsAvx2: false,
    hasCuda13: false,
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(fit06.status, 'fits');
  assert.equal(fit06.hardBlocked, false);
  assert.equal(fit06.recommendedModelId, 'qwen3-asr-0.6b');
  const lowFreeMemory = runtime.evaluateQwen3AsrDeviceFit({
    modelId: 'qwen3-asr-0.6b', totalRamBytes: 8 * GIB, freeRamBytes: 1.75 * GIB,
    cpuSupportsAvx2: false, platform: 'win32', arch: 'x64',
  });
  assert.equal(lowFreeMemory.status, 'tight');
  assert.equal(lowFreeMemory.hardBlocked, false);

  const fit17Blocked = runtime.evaluateQwen3AsrDeviceFit({
    modelId: 'qwen3-asr-1.7b',
    totalRamBytes: 8 * GIB,
    freeRamBytes: 4 * GIB,
    cpuSupportsAvx2: false,
    hasCuda13: false,
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(fit17Blocked.status, 'needs_more_memory');
  assert.equal(fit17Blocked.hardBlocked, true);
  assert.equal(fit17Blocked.recommendedModelId, 'qwen3-asr-0.6b');
  assert.ok(fit17Blocked.reason);

  // 16 GB RAM but non-AVX2 CPU -> tight warning, recommend 0.6B
  const fit17NonAvx2 = runtime.evaluateQwen3AsrDeviceFit({
    modelId: 'qwen3-asr-1.7b',
    totalRamBytes: 16 * GIB,
    freeRamBytes: 10 * GIB,
    cpuSupportsAvx2: false,
    hasCuda13: false,
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(fit17NonAvx2.status, 'tight');
  assert.equal(fit17NonAvx2.hardBlocked, false);
  assert.equal(fit17NonAvx2.recommendedModelId, 'qwen3-asr-0.6b');

  // 16 GB RAM + AVX2 CPU -> fits
  const fit17Avx2 = runtime.evaluateQwen3AsrDeviceFit({
    modelId: 'qwen3-asr-1.7b',
    totalRamBytes: 16 * GIB,
    freeRamBytes: 10 * GIB,
    cpuSupportsAvx2: true,
    hasCuda13: false,
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(fit17Avx2.status, 'fits');
  assert.equal(fit17Avx2.hardBlocked, false);
  assert.equal(fit17Avx2.recommendedModelId, 'qwen3-asr-1.7b');

  // 8 GB RAM + CUDA 13 -> fits on GPU
  const fit17Cuda = runtime.evaluateQwen3AsrDeviceFit({
    modelId: 'qwen3-asr-1.7b',
    totalRamBytes: 8 * GIB,
    freeRamBytes: 4 * GIB,
    cpuSupportsAvx2: false,
    hasCuda13: true,
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(fit17Cuda.status, 'fits');
  assert.equal(fit17Cuda.hardBlocked, false);
  assert.equal(fit17Cuda.recommendedModelId, 'qwen3-asr-1.7b');
});

test('resolveQwen3AsrDeviceAdmission never falls back to CPU for an explicit CUDA request', () => {
  const denied = runtime.resolveQwen3AsrDeviceAdmission({
    requestedDevice: 'cuda',
    platform: 'win32',
    arch: 'x64',
    hasCuda13: false,
    cpuSupportsAvx2: true,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'QWEN3_ASR_GPU_UNAVAILABLE');

  const allowedCuda = runtime.resolveQwen3AsrDeviceAdmission({
    requestedDevice: 'cuda',
    platform: 'win32',
    arch: 'x64',
    hasCuda13: true,
    cpuSupportsAvx2: false,
  });
  assert.equal(allowedCuda.ok, true);
  assert.equal(allowedCuda.device, 'cuda');
  assert.equal(allowedCuda.runtime.id, 'crispasr-win-x64-cuda13-v0.8.61');

  // Auto on Ivy Bridge (non-AVX2, no CUDA 13) picks legacy AVX1-safe binary.
  const autoLegacy = runtime.resolveQwen3AsrDeviceAdmission({
    platform: 'win32',
    arch: 'x64',
    hasCuda13: false,
    cpuSupportsAvx2: false,
  });
  assert.equal(autoLegacy.ok, true);
  assert.equal(autoLegacy.device, 'cpu');
  assert.equal(autoLegacy.runtime.id, 'crispasr-win-x64-cpu-legacy-v0.8.61');

  // Auto on modern AVX2 CPU without CUDA picks AVX2 binary.
  const autoAvx2 = runtime.resolveQwen3AsrDeviceAdmission({
    platform: 'linux',
    arch: 'x64',
    hasCuda13: false,
    cpuSupportsAvx2: true,
  });
  assert.equal(autoAvx2.ok, true);
  assert.equal(autoAvx2.device, 'cpu');
  assert.equal(autoAvx2.runtime.id, 'crispasr-linux-x64-cpu-avx2-v0.8.61');
});

test('verifyQwen3AsrModelFiles and verifyQwen3AsrRuntimeFiles enforce full SHA-256 checks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-verify-'));
  try {
    const modelBytes = Buffer.from('gguf-fake-model-payload');
    const modelDir = path.join(tmpDir, 'model');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'qwen3-asr-0.6b-q4_k.gguf'), modelBytes);

    const modelSpec = {
      id: 'qwen3-asr-0.6b',
      files: [{
        path: 'qwen3-asr-0.6b-q4_k.gguf',
        sizeBytes: modelBytes.length,
        sha256: sha256(modelBytes),
      }],
    };
    const modelOk = await runtime.verifyQwen3AsrModelFiles(modelDir, modelSpec);
    assert.equal(modelOk.ok, true);

    // Tamper with model bytes (same length) -> must fail SHA-256 verification.
    const tamperedBytes = Buffer.from('gguf-FAKE-model-payload');
    fs.writeFileSync(path.join(modelDir, 'qwen3-asr-0.6b-q4_k.gguf'), tamperedBytes);
    await assert.rejects(
      () => runtime.verifyQwen3AsrModelFiles(modelDir, modelSpec),
      (err) => err && err.code === 'QWEN3_ASR_ARTIFACT_INVALID',
    );

    // Runtime verification
    const runtimeDir = path.join(tmpDir, 'runtime');
    const exeRel = 'crispasr-windows-x86_64-cpu-legacy/crispasr.exe';
    const exeBytes = Buffer.from('MZ-fake-crispasr-binary');
    const exeFull = path.join(runtimeDir, 'extract', ...exeRel.split('/'));
    fs.mkdirSync(path.dirname(exeFull), { recursive: true });
    fs.writeFileSync(exeFull, exeBytes);

    const archiveHash = 'a'.repeat(64);
    const runtimeSpec = {
      id: 'crispasr-win-x64-cpu-legacy-v0.8.61',
      fileName: 'crispasr-windows-x86_64-cpu-legacy.zip',
      executableRelativePath: exeRel,
      sizeBytes: 100,
      sha256: archiveHash,
      extractedSha256: sha256(JSON.stringify([[exeRel, sha256(exeBytes)]])),
    };
    fs.writeFileSync(path.join(runtimeDir, 'install.json'), JSON.stringify({
      schemaVersion: 1,
      runtimeId: runtimeSpec.id,
      archiveSha256: archiveHash,
      extractedFiles: [{
        path: exeRel,
        sizeBytes: exeBytes.length,
        sha256: sha256(exeBytes),
      }],
    }));

    const rtOk = await runtime.verifyQwen3AsrRuntimeFiles(runtimeDir, runtimeSpec);
    assert.equal(rtOk.ok, true);
    assert.equal(rtOk.executablePath, exeFull);

    // Tamper with executable -> must fail SHA-256 verification.
    fs.writeFileSync(exeFull, Buffer.from('MZ-TAMPERED-crispasr-bi'));
    await assert.rejects(
      () => runtime.verifyQwen3AsrRuntimeFiles(runtimeDir, runtimeSpec),
      (err) => err && err.code === 'QWEN3_ASR_RUNTIME_INVALID',
    );

    const tamperedExe = fs.readFileSync(exeFull);
    const recordPath = path.join(runtimeDir, 'install.json');
    const rewrittenRecord = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    rewrittenRecord.extractedFiles[0].sha256 = sha256(tamperedExe);
    rewrittenRecord.extractedFiles[0].sizeBytes = tamperedExe.length;
    fs.writeFileSync(recordPath, JSON.stringify(rewrittenRecord));
    await assert.rejects(
      () => runtime.verifyQwen3AsrRuntimeFiles(runtimeDir, runtimeSpec),
      (err) => err && err.code === 'QWEN3_ASR_RUNTIME_INVALID' && /inventory/.test(err.message),
    );
    await assert.rejects(
      () => runtime.verifyQwen3AsrRuntimeFiles(runtimeDir, { ...runtimeSpec, extractedSha256: undefined }),
      (err) => err && err.code === 'QWEN3_ASR_RUNTIME_INVALID',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildQwen3AsrChildEnv clears Hugging Face token environment variables', () => {
  const env = runtime.buildQwen3AsrChildEnv({
    HF_TOKEN: 'secret-token',
    HUGGINGFACE_HUB_TOKEN: 'secret-token-2',
    HUGGING_FACE_HUB_TOKEN: 'secret-token-3',
    CUSTOM_VAR: 'keep-me',
  });
  assert.equal(env.HF_TOKEN, '');
  assert.equal(env.HUGGINGFACE_HUB_TOKEN, '');
  assert.equal(env.HUGGING_FACE_HUB_TOKEN, '');
  assert.equal(env.HF_TOKEN_PATH, os.devNull);
  assert.equal(env.CUSTOM_VAR, 'keep-me');
});

test('H2/M1: detectCpuAvx2SupportAsync runs non-blockingly and executes cleanly on Windows without PowerShell parse errors', async () => {
  assert.equal(await runtime.detectCpuAvx2SupportAsync({ probe: async () => true }), true);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({ probe: async () => false }), false);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({ platform: 'darwin', arch: 'arm64' }), false);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({
    platform: 'linux',
    arch: 'x64',
    fsModule: { promises: { readFile: async () => 'flags : avx avx2\n' } },
  }), true);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({
    platform: 'win32',
    arch: 'x64',
    execFile: (_cmd, _args, _opts, cb) => cb(null, '1\r\n', ''),
  }), true);
  assert.equal(await runtime.detectCpuAvx2SupportAsync({
    platform: 'win32',
    arch: 'x64',
    execFile: (_cmd, _args, _opts, cb) => cb(new Error('timeout')),
  }), false);

  if (process.platform === 'win32' && process.arch === 'x64') {
    const cp = require('child_process');
    const raw = await new Promise((resolve, reject) => {
      cp.execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', runtime.WINDOWS_AVX2_CHECK_SCRIPT],
        { encoding: 'utf8', timeout: 10000, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            reject(err);
            return;
          }
          resolve({ stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
        },
      );
    });
    assert.equal(raw.stderr, '', 'PowerShell AVX2 probe must emit no syntax/runtime errors');
    assert.ok(raw.stdout === '1' || raw.stdout === '0');

    runtime.resetCpuAvx2Cache();
    const detected = await runtime.detectCpuAvx2SupportAsync();
    assert.equal(typeof detected, 'boolean');
    assert.equal(detected, raw.stdout === '1');
    assert.equal(runtime.getCachedCpuAvx2Support(), detected);
  }
});

test('H3/H4: verifyQwen3AsrRuntimeFiles rejects unexpected binaries, symlinked extract root, and ancestor junctions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-h3h4-'));
  try {
    const runtimeDir = path.join(tmpDir, 'ai-addons', 'runtimes', 'qwen3-asr', 'crispasr-win-x64-cpu-legacy-v0.8.61');
    const exeRel = 'crispasr-windows-x86_64-cpu-legacy/crispasr.exe';
    const exeBytes = Buffer.from('MZ-fake-crispasr-binary');
    const exeFull = path.join(runtimeDir, 'extract', ...exeRel.split('/'));
    fs.mkdirSync(path.dirname(exeFull), { recursive: true });
    fs.writeFileSync(exeFull, exeBytes);

    const archiveHash = 'b'.repeat(64);
    const runtimeSpec = {
      id: 'crispasr-win-x64-cpu-legacy-v0.8.61',
      fileName: 'crispasr-windows-x86_64-cpu-legacy.zip',
      executableRelativePath: exeRel,
      sizeBytes: 100,
      sha256: archiveHash,
      extractedSha256: sha256(JSON.stringify([[exeRel, sha256(exeBytes)]])),
    };
    fs.writeFileSync(path.join(runtimeDir, 'install.json'), JSON.stringify({
      schemaVersion: 1,
      runtimeId: runtimeSpec.id,
      archiveSha256: archiveHash,
      extractedFiles: [{
        path: exeRel,
        sizeBytes: exeBytes.length,
        sha256: sha256(exeBytes),
      }],
    }));

    // Passes initially with rootDir ancestor jail check.
    const ok = await runtime.verifyQwen3AsrRuntimeFiles(runtimeDir, runtimeSpec, { rootDir: tmpDir });
    assert.equal(ok.ok, true);

    // Drop an unexpected DLL next to the executable -> must be rejected!
    const rogueDll = path.join(path.dirname(exeFull), 'evil.dll');
    fs.writeFileSync(rogueDll, Buffer.from('MZ-rogue-dll'));
    await assert.rejects(
      () => runtime.verifyQwen3AsrRuntimeFiles(runtimeDir, runtimeSpec, { rootDir: tmpDir }),
      (err) => err && err.code === 'QWEN3_ASR_RUNTIME_INVALID' && /unexpected executable or shared library/i.test(err.message),
    );
    fs.unlinkSync(rogueDll);

    // Reject symlinked extract root directory (using junction on Windows or symlink on POSIX).
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-outside-'));
    try {
      const symlinkRuntimeDir = path.join(tmpDir, 'symlink-runtime');
      fs.mkdirSync(symlinkRuntimeDir, { recursive: true });
      fs.writeFileSync(path.join(symlinkRuntimeDir, 'install.json'), fs.readFileSync(path.join(runtimeDir, 'install.json')));
      fs.symlinkSync(outsideDir, path.join(symlinkRuntimeDir, 'extract'), process.platform === 'win32' ? 'junction' : 'dir');
      await assert.rejects(
        () => runtime.verifyQwen3AsrRuntimeFiles(symlinkRuntimeDir, runtimeSpec, { rootDir: tmpDir }),
        (err) => err && err.code === 'QWEN3_ASR_RUNTIME_INVALID',
      );

      // Ancestor symlink/junction inside rootDir -> assertSafePathInsideRoot must reject!
      const linkParent = path.join(tmpDir, 'linked-ancestor');
      fs.symlinkSync(outsideDir, linkParent, process.platform === 'win32' ? 'junction' : 'dir');
      assert.throws(
        () => runtime.assertSafePathInsideRoot(tmpDir, path.join(linkParent, 'nested', 'file.gguf')),
        (err) => err && err.code === 'QWEN3_ASR_PATH_UNSAFE',
      );
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
