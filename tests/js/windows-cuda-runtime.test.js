'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createWindowsCudaRuntime, mergeCaseInsensitiveEnv } = require('../../src/main-process/windows-cuda-runtime');

function pin(name, bytes) {
  return {
    path: name,
    sizeBytes: Buffer.byteLength(bytes),
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

test('Windows CUDA activates after validation, preserves a prior generation on failure, and removes only managed payloads', async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-windows-cuda-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const external = path.join(userData, 'legacy-python-site-packages');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'cublas.dll'), 'user-owned');
  const bytes = 'pinned native library fixture';
  const runtime = createWindowsCudaRuntime({
    fs,
    getUserData: () => userData,
    runtimeCatalog: {
      id: 'windows-cuda12-cp313-v1',
      wheels: [{
        ...pin('cuda.whl', 'verified wheel contents'),
        fileName: 'cuda.whl',
        dlls: [pin('nvidia/cublas/bin/cublas.dll', bytes)],
      }],
    },
  });
  const operations = {
    download: async (_wheel, destination) => fs.writeFileSync(destination, 'verified wheel contents'),
    extract: async (target) => fs.writeFileSync(path.join(target, 'cublas.dll'), bytes),
    probe: async () => ({ installed: true }),
    checkCancelled: () => {},
  };

  assert.equal(runtime.isPresent(), false);
  await runtime.install(operations);
  const first = runtime.getActive();
  assert.equal(runtime.isPresent(), true);
  await runtime.verify(first);

  await assert.rejects(runtime.install({
    ...operations,
    probe: async () => ({ installed: false, error: 'staged probe failure' }),
  }), /staged probe failure/);
  assert.equal(runtime.getActive(), first);
  await runtime.verify(first);

  fs.writeFileSync(path.join(first, 'old.cp311-win_amd64.pyd'), 'unexpected extension');
  await assert.rejects(runtime.verify(first), /Python 3\.11.*Python 3\.13.*Repair CUDA/);
  assert.equal(runtime.isPresent(), true);

  await runtime.install(operations);
  assert.notEqual(runtime.getActive(), first);
  assert.equal(fs.existsSync(first), false);
  await runtime.verify(runtime.getActive());

  runtime.uninstall();
  assert.equal(runtime.isPresent(), false);
  assert.equal(fs.readFileSync(path.join(external, 'cublas.dll'), 'utf8'), 'user-owned');
});

test('mergeCaseInsensitiveEnv strips mixed-case Windows aliases on override or unset', () => {
  const merged = mergeCaseInsensitiveEnv(
    {
      Path: 'C:\\Ambient\\CUDA;C:\\Windows\\System32',
      PythonHome: 'C:\\OldPython',
      Hip_Path: 'C:\\ROCm',
      KEEP_ME: 'yes',
    },
    {
      PATH: 'C:\\Windows\\System32',
      PYTHONHOME: undefined,
      HIP_PATH: undefined,
      AVANEVIS_WINDOWS_CUDA_REQUIRED: '1',
    },
  );
  assert.equal(Object.keys(merged).some((key) => key === 'Path' || key === 'PythonHome' || key === 'Hip_Path'), false);
  assert.equal(merged.PATH, 'C:\\Windows\\System32');
  assert.equal(merged.AVANEVIS_WINDOWS_CUDA_REQUIRED, '1');
  assert.equal(merged.KEEP_ME, 'yes');
  assert.equal('PYTHONHOME' in merged, false);
  assert.equal('HIP_PATH' in merged, false);
});
