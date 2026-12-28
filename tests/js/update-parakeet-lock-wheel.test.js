'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const AdmZip = require('adm-zip');

const catalog = require('../../src/main/transcription-engine-catalog');
const {
  assertDependencyClosure,
  buildWheelEntry,
  environmentForLock,
  licenseFromMetadata,
  parsePinList,
  parseWheelFileName,
  rebuildLockClosure,
  replaceWheel,
  retargetLockPython,
  selectReleaseFile,
  selectTargetReleaseFile,
  updateLockWheel,
} = require('../../scripts/update-parakeet-lock-wheel');

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function wheelBuffer(files) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.from(content));
  }
  return zip.toBuffer();
}

const METADATA = 'Metadata-Version: 2.4\nName: demo\nVersion: 2.0.0\nLicense-Expression: MIT\nLicense: ignored\n\nLicense-Expression: body\n';

test('wheel entries hash real bytes and inventory every member in sorted order', () => {
  const buffer = wheelBuffer({
    'demo/z.py': 'z',
    'demo-2.0.0.dist-info/METADATA': METADATA,
    'demo/__init__.py': '',
  });
  const entry = buildWheelEntry({
    packageName: 'demo',
    version: '2.0.0',
    fileName: 'demo-2.0.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/aa/demo-2.0.0-py3-none-any.whl',
    buffer,
    expectedSha256: sha256(buffer),
    expectedSize: buffer.length,
  });
  assert.equal(entry.sha256, sha256(buffer));
  assert.equal(entry.sizeBytes, buffer.length);
  assert.equal(entry.license, 'MIT');
  assert.deepEqual(entry.extractedFiles.map((file) => file.path), ['demo-2.0.0.dist-info/METADATA', 'demo/__init__.py', 'demo/z.py']);
  assert.equal(entry.extractedFiles[1].sha256, sha256(Buffer.alloc(0)));
});

test('registry digest, size, host and unsafe members fail closed', () => {
  const buffer = wheelBuffer({ 'demo-2.0.0.dist-info/METADATA': METADATA });
  const base = {
    packageName: 'demo',
    version: '2.0.0',
    fileName: 'demo-2.0.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/aa/demo.whl',
    buffer,
  };
  assert.throws(() => buildWheelEntry({ ...base, expectedSha256: 'a'.repeat(64) }), /SHA-256 mismatch/);
  assert.throws(() => buildWheelEntry({ ...base, expectedSize: buffer.length + 1 }), /Size mismatch/);
  assert.throws(() => buildWheelEntry({ ...base, url: 'https://example.com/demo.whl' }), /direct PyPI/);
  const traversal = wheelBuffer({ 'demo-2.0.0.dist-info/METADATA': METADATA });
  const zip = new AdmZip(traversal);
  zip.getEntries()[0].entryName = '../escape.py';
  assert.throws(() => buildWheelEntry({ ...base, buffer: zip.toBuffer() }), /Unsafe wheel member/);
});

test('license metadata keeps folded text and falls back from expression to License', () => {
  assert.equal(licenseFromMetadata('Name: x\nLicense: BSD\n        \n        Text\nSummary: s\n'), 'BSD\n        \n        Text');
  assert.equal(licenseFromMetadata('Name: x\nLicense: UNKNOWN\n'), '');
  assert.equal(licenseFromMetadata('Name: x\nLicense-Expression: Apache-2.0\n'), 'Apache-2.0');
});

test('release selection keeps the pinned interpreter, ABI and platform tags', () => {
  const files = [
    { packagetype: 'bdist_wheel', filename: 'msgpack-1.2.3-cp312-cp312-macosx_11_0_arm64.whl' },
    { packagetype: 'bdist_wheel', filename: 'msgpack-1.2.3-cp311-cp311-macosx_11_0_arm64.whl' },
    { packagetype: 'sdist', filename: 'msgpack-1.2.3.tar.gz' },
  ];
  const selected = selectReleaseFile(files, 'msgpack-1.1.2-cp311-cp311-macosx_11_0_arm64.whl', '1.2.3');
  assert.equal(selected.filename, 'msgpack-1.2.3-cp311-cp311-macosx_11_0_arm64.whl');
  assert.throws(() => selectReleaseFile(files, 'msgpack-1.1.2-cp311-cp311-macosx_12_0_arm64.whl', '1.2.3'), /No wheel matches/);
  assert.equal(parseWheelFileName('scikit_learn-1.7.2-cp311-cp311-macosx_12_0_arm64.whl').distribution, 'scikit_learn');
});

test('replacing a wheel recomputes the lock digest and keeps the integrity contract', () => {
  const lock = JSON.parse(JSON.stringify(catalog.loadLock(catalog.ADAPTERS.MACOS_METAL)));
  const current = lock.wheels.find((wheel) => wheel.packageName === 'msgpack');
  const changed = { ...current, sha256: 'f'.repeat(64), packageName: 'MsgPack' };
  const next = replaceWheel(lock, changed);
  assert.notEqual(next.lockDigest, lock.lockDigest);
  assert.equal(next.lockDigest, catalog.canonicalLockDigest(next));
  assert.equal(next.wheels.find((wheel) => wheel.sha256 === 'f'.repeat(64)).packageName, 'msgpack');
  assert.equal(catalog.assertParakeetLockIntegrity(next), next);
  assert.throws(() => replaceWheel(lock, { ...current, packageName: 'not-in-lock' }), /resolver change/);
  const withRequires = replaceWheel(lock, { ...current, requiresDist: ['llvmlite>=0.50'] });
  assert.equal(Object.hasOwn(withRequires.wheels.find((wheel) => wheel.packageName === 'msgpack'), 'requiresDist'), false);
});

test('explicit file names still have to match the lock interpreter and platform', () => {
  const files = [
    { packagetype: 'bdist_wheel', filename: 'msgpack-1.2.3-cp312-cp312-macosx_11_0_arm64.whl' },
    { packagetype: 'bdist_wheel', filename: 'msgpack-1.2.3-cp311-cp311-macosx_14_0_arm64.whl' },
  ];
  const target = { python: '3.11', platform: 'darwin', arch: 'arm64' };
  const current = 'msgpack-1.1.2-cp311-cp311-macosx_11_0_arm64.whl';
  assert.throws(() => selectReleaseFile(files, current, '1.2.3', files[0].filename, target), /CPython 3\.11/);
  assert.equal(selectReleaseFile(files, current, '1.2.3', files[1].filename, target).filename, files[1].filename);
  assert.throws(() => selectReleaseFile(files, current, '1.2.3', files[1].filename), /lock target/);
});

test('of builds for several macOS versions the one for the oldest is taken', () => {
  const wheels = (...tags) => tags.map((tag) => ({ packagetype: 'bdist_wheel', filename: `mlx-0.33.0-${tag}.whl` }));
  const target = { python: '3.14', platform: 'darwin', arch: 'arm64' };
  const files = wheels('cp314-cp314-macosx_26_0_arm64', 'cp314-cp314-macosx_15_0_arm64', 'cp313-cp313-macosx_14_0_arm64');
  assert.equal(selectTargetReleaseFile(files, '0.33.0', target).filename, files[1].filename);
  const twice = wheels('cp314-cp314-macosx_15_0_arm64', 'py3-none-macosx_15_0_arm64');
  assert.throws(() => selectTargetReleaseFile(twice, '0.33.0', target), /exactly one wheel/);
  assert.throws(() => selectTargetReleaseFile([], '0.33.0', target), /\(none\)/);
});

test('a wheel that needs a newer macOS than the app promises is refused in every mode', async () => {
  const target = { python: '3.14', platform: 'darwin', arch: 'arm64' };
  const newest = 'numpy-9.0.0-cp314-cp314-macosx_26_0_arm64.whl';
  const files = [{ packagetype: 'bdist_wheel', filename: newest }];
  assert.throws(() => selectTargetReleaseFile(files, '9.0.0', target), /exactly one wheel/);
  assert.throws(() => selectReleaseFile(files, newest, '9.0.0', newest, target), /needs macOS 26/);
  await assert.rejects(retargetLockPython(smallLock(), { python: '3.14', ...pypiStub({
    native: { version: '1.0.0', files: ['native-1.0.0-cp314-cp314-macosx_26_0_arm64.whl'] },
    pure: { version: '1.0.0', files: ['pure-1.0.0-py3-none-any.whl'] },
  }) }), /exactly one cp314 wheel/);
  // A wheel that also names an older macOS runs there.
  const both = 'numpy-9.0.0-cp314-cp314-macosx_14_0_arm64.macosx_26_0_arm64.whl';
  assert.equal(selectReleaseFile([{ packagetype: 'bdist_wheel', filename: both }], both, '9.0.0', both, target).filename, both);
  // The older macOS must be named for this processor, not for another one.
  const wheel = (tags) => `demo-1.0-cp314-cp314-${tags}.whl`;
  const pick = (name) => selectTargetReleaseFile([{ packagetype: 'bdist_wheel', filename: name }], '1.0', target).filename;
  assert.throws(() => pick(wheel('macosx_11_0_x86_64.macosx_26_0_arm64')), /exactly one wheel/);
  for (const name of [wheel('macosx_26_0_x86_64.macosx_11_0_arm64'), wheel('macosx_10_15_universal2'), 'demo-1.0-py3-none-any.whl']) {
    assert.equal(pick(name), name);
  }
});

test('a CPU lock is updated against the numpy and ONNX Runtime of the app, which it leaves out', async () => {
  for (const platform of ['win32', 'linux']) {
    const wheels = smallLock().wheels.filter((wheel) => wheel.packageName === 'pure');
    const target = { platform, arch: 'x64', python: '3.14', wheels };
    const lock = smallLock({ ...target, usesBundledOnnxRuntime: true });
    const stub = (version, requires) => pypiStub({ pure: { version, requires, files: [`pure-${version}-py3-none-any.whl`] } });
    const update = (requires, of = lock) => updateLockWheel(of, { packageName: 'pure', version: '1.1.0', ...stub('1.1.0', requires) });
    const rebuild = (requires, of = lock) => rebuildLockClosure(of, {
      set: [{ packageName: 'pure', version: '1.1.0', extras: [] }], ...stub('1.1.0', requires),
    });
    const retarget = (requires, of = lock) => retargetLockPython(of, { python: '3.14', ...stub('1.0.0', requires) });
    const app = ['numpy>=1.22', 'onnxruntime>=1.18'];
    for (const run of [update, rebuild, retarget]) {
      const { lock: next } = await run(app);
      assert.deepEqual(next.wheels.map((wheel) => wheel.packageName), ['pure']);
      await assert.rejects(run(['numpy>=99', 'onnxruntime>=1.18']), /requires numpy>=99, but would run with numpy \d/);
      await assert.rejects(run(['numpy>=1.22', 'onnxruntime<1']), /requires onnxruntime<1, but would run with onnxruntime \d/);
      await assert.rejects(run([...app, 'absent>=1']), /absent, which is not in the lock/);
      await assert.rejects(run(app, smallLock(target)), /numpy, which is not in the lock/);
    }
  }
});

test('dependency closure rejects unsatisfied and reverse requirements', () => {
  const environment = environmentForLock({ python: '3.11', platform: 'darwin', arch: 'arm64' });
  const broken = [
    { name: 'numba', version: '0.68.0', requiresDist: ['llvmlite (>=0.50.0dev0,<0.51)'] },
    { name: 'llvmlite', version: '0.49.0', requiresDist: [] },
  ];
  assert.throws(() => assertDependencyClosure({ packages: broken, environment, focusName: 'numba' }), /llvmlite 0\.49\.0/);
  const satisfied = [
    { name: 'numba', version: '0.68.0', requiresDist: [
      'llvmlite (>=0.50.0dev0,<0.51)',
      'missing ; extra == "dev"',
      'missing ; python_version < "3.11"',
      'missing ; sys_platform == "win32"',
      'llvmlite >=0.50 ; python_version >= "3.11"',
    ] },
    { name: 'llvmlite', version: '0.50.0', requiresDist: [] },
  ];
  assert.doesNotThrow(() => assertDependencyClosure({ packages: satisfied, environment, focusName: 'numba' }));
  assert.throws(() => assertDependencyClosure({
    packages: [
      { name: 'numba', version: '0.68.0', requiresDist: ['llvmlite (>=0.50.0dev0,<0.51)'] },
      { name: 'llvmlite', version: '0.49.0', requiresDist: [] },
    ],
    environment,
    focusName: 'llvmlite',
  }), /llvmlite 0\.49\.0/);
  assert.throws(() => assertDependencyClosure({
    packages: [{ name: 'demo', version: '2.0.0', requiresDist: [] }, { name: 'other', version: '1.0.0', requiresDist: ['demo ~=1.0'] }],
    environment,
    focusName: 'demo',
  }), /demo ~=1\.0/);
});

test('wheel update rejects a broken closure and a foreign ABI before writing', async () => {
  const lock = {
    python: '3.11',
    platform: 'darwin',
    arch: 'arm64',
    adapterId: 'parakeet-mlx-metal-v1',
    model: { revision: 'rev' },
    vad: null,
    wheels: [
      {
        packageName: 'numba',
        version: '0.67.0',
        fileName: 'numba-0.67.0-cp311-cp311-macosx_12_0_arm64.whl',
        sha256: 'a'.repeat(64),
        sizeBytes: 1,
        url: 'https://files.pythonhosted.org/packages/aa/old.whl',
        license: 'BSD',
        extractedFiles: [{ path: 'x', sizeBytes: 1, sha256: 'b'.repeat(64) }],
      },
      {
        packageName: 'llvmlite',
        version: '0.49.0',
        fileName: 'llvmlite-0.49.0-cp311-cp311-macosx_12_0_arm64.whl',
        sha256: 'c'.repeat(64),
        sizeBytes: 1,
        url: 'https://files.pythonhosted.org/packages/aa/ll.whl',
        license: 'BSD',
        extractedFiles: [{ path: 'y', sizeBytes: 1, sha256: 'd'.repeat(64) }],
      },
    ],
  };
  const buffer = wheelBuffer({
    'numba-0.68.0.dist-info/METADATA': 'Metadata-Version: 2.1\nName: numba\nVersion: 0.68.0\nLicense: BSD\nRequires-Dist: llvmlite (>=0.50.0dev0,<0.51)\n\n',
  });
  await assert.rejects(
    () => updateLockWheel(lock, {
      packageName: 'numba',
      version: '0.68.0',
      fetchJson: async (url) => {
        if (url.includes('/numba/0.68.0/')) {
          return {
            vulnerabilities: [],
            urls: [{
              packagetype: 'bdist_wheel',
              filename: 'numba-0.68.0-cp311-cp311-macosx_12_0_arm64.whl',
              url: 'https://files.pythonhosted.org/packages/aa/numba.whl',
              digests: { sha256: sha256(buffer) },
              size: buffer.length,
            }],
          };
        }
        if (url.includes('/llvmlite/0.49.0/')) return { info: { requires_dist: [] } };
        throw new Error(`unexpected ${url}`);
      },
      fetchBuffer: async () => buffer,
    }),
    /llvmlite 0\.49\.0/,
  );
  await assert.rejects(
    () => updateLockWheel(lock, {
      packageName: 'numba',
      version: '0.68.0',
      fileName: 'numba-0.68.0-cp312-cp312-macosx_12_0_arm64.whl',
      fetchJson: async () => ({
        vulnerabilities: [],
        urls: [{
          packagetype: 'bdist_wheel',
          filename: 'numba-0.68.0-cp312-cp312-macosx_12_0_arm64.whl',
          url: 'https://files.pythonhosted.org/packages/aa/numba.whl',
          digests: { sha256: 'aa' },
          size: 1,
        }],
      }),
      fetchBuffer: async () => {
        throw new Error('should not download');
      },
    }),
    /CPython 3\.11/,
  );
});

test('pin lists keep extras and reject malformed pins', () => {
  assert.deepEqual(parsePinList('onnxruntime-gpu[cuda,cudnn]==1.32.0, nvidia-cublas==13.10.0.20'), [
    { packageName: 'onnxruntime-gpu', extras: ['cuda', 'cudnn'], version: '1.32.0' },
    { packageName: 'nvidia-cublas', extras: [], version: '13.10.0.20' },
  ]);
  assert.throws(() => parsePinList('nvidia-cublas>=13'));
});

test('closure honours the requested extras of a pinned package', () => {
  const environment = environmentForLock({ python: '3.14', platform: 'linux', arch: 'x64' });
  const ort = { name: 'onnxruntime-gpu', version: '1.32.0', requiresDist: ['nvidia-cuda-runtime~=13.0; extra == "cuda"'] };
  assert.doesNotThrow(() => assertDependencyClosure({ packages: [ort], environment }));
  assert.throws(() => assertDependencyClosure({ packages: [{ ...ort, extras: ['cuda'] }], environment }), /nvidia-cuda-runtime/);
  assert.doesNotThrow(() => assertDependencyClosure({
    packages: [{ ...ort, extras: ['cuda'] }, { name: 'nvidia-cuda-runtime', version: '13.5.37', requiresDist: [] }],
    environment,
  }));
});

test('closure rebuild swaps a CUDA generation, recomputes the digest and fails on a missing requirement', async () => {
  const target = { python: '3.14', platform: 'linux', arch: 'x64' };
  const keep = {
    packageName: 'numpy', version: '2.0.0', fileName: 'numpy-2.0.0-cp314-cp314-manylinux_2_28_x86_64.whl',
    sha256: 'a'.repeat(64), sizeBytes: 1, url: 'https://files.pythonhosted.org/packages/aa/numpy.whl', license: 'BSD',
    extractedFiles: [{ path: 'numpy/x', sizeBytes: 1, sha256: 'b'.repeat(64) }],
  };
  const old = { ...keep, packageName: 'nvidia-cuda-runtime-cu12', version: '12.9.79',
    fileName: 'nvidia_cuda_runtime_cu12-12.9.79-py3-none-manylinux_2_28_x86_64.whl', sha256: 'c'.repeat(64) };
  const lock = { ...target, adapterId: 'parakeet-onnx-linux-cuda-v1', cudaMajor: 12, model: { revision: 'r' }, vad: null,
    wheels: [keep, old] };
  lock.lockDigest = catalog.canonicalLockDigest(lock);
  const runtime = wheelBuffer({
    'nvidia_cuda_runtime-13.5.37.dist-info/METADATA': 'Metadata-Version: 2.1\nName: nvidia-cuda-runtime\nVersion: 13.5.37\nLicense: NVIDIA Proprietary Software\n\n',
    'nvidia/cu13/lib/libcudart.so.13': 'elf',
  });
  const fileName = 'nvidia_cuda_runtime-13.5.37-py3-none-manylinux_2_28_x86_64.whl';
  const fetchJson = async (url) => {
    if (url.includes('/nvidia-cuda-runtime/13.5.37/')) {
      return { vulnerabilities: [], urls: [
        { packagetype: 'bdist_wheel', filename: fileName, url: `https://files.pythonhosted.org/packages/aa/${fileName}`,
          digests: { sha256: sha256(runtime) }, size: runtime.length },
        { packagetype: 'bdist_wheel', filename: 'nvidia_cuda_runtime-13.5.37-py3-none-win_amd64.whl',
          url: 'https://files.pythonhosted.org/packages/aa/win.whl', digests: { sha256: 'e'.repeat(64) }, size: 1 },
      ] };
    }
    return { info: { requires_dist: [] } };
  };
  const rebuilt = await rebuildLockClosure(lock, {
    set: parsePinList('nvidia-cuda-runtime==13.5.37'),
    remove: ['nvidia-cuda-runtime-cu12'],
    cudaMajor: 13,
    fetchJson,
    fetchBuffer: async () => runtime,
  });
  assert.equal(rebuilt.lock.cudaMajor, 13);
  assert.deepEqual(rebuilt.lock.wheels.map((wheel) => wheel.packageName), ['numpy', 'nvidia-cuda-runtime']);
  assert.equal(rebuilt.lock.lockDigest, catalog.canonicalLockDigest(rebuilt.lock));
  assert.notEqual(rebuilt.lock.lockDigest, lock.lockDigest);
  assert.deepEqual(rebuilt.summary.removed, ['nvidia-cuda-runtime-cu12']);
  assert.equal(rebuilt.lock.wheels[1].sha256, sha256(runtime));
  assert.equal(selectTargetReleaseFile([{ packagetype: 'bdist_wheel', filename: fileName }], '13.5.37', target).filename, fileName);

  await assert.rejects(() => rebuildLockClosure(lock, {
    set: parsePinList('nvidia-cuda-runtime==13.5.37'), remove: ['nvidia-cuda-runtime'], fetchJson, fetchBuffer: async () => runtime,
  }), /both set and removed|no wheel/);
  await assert.rejects(() => rebuildLockClosure(lock, {
    set: parsePinList('nvidia-cuda-runtime==13.5.37'),
    remove: ['nvidia-cuda-runtime-cu12'],
    fetchJson: async (url) => (url.includes('/numpy/') ? { info: { requires_dist: ['nvidia-curand~=10.0'] } } : fetchJson(url)),
    fetchBuffer: async () => runtime,
  }), /nvidia-curand/);

  // Non-PyPI file host must be rejected before fetchBuffer is ever invoked.
  let fetchedUntrusted = false;
  await assert.rejects(() => rebuildLockClosure(lock, {
    set: parsePinList('nvidia-cuda-runtime==13.5.37'),
    remove: ['nvidia-cuda-runtime-cu12'],
    fetchJson: async (url) => (url.includes('/nvidia-cuda-runtime/')
      ? {
        vulnerabilities: [],
        urls: [{
          packagetype: 'bdist_wheel',
          filename: fileName,
          url: `https://evil.example.com/packages/${fileName}`,
          digests: { sha256: sha256(runtime) },
          size: runtime.length,
        }],
      }
      : { info: { requires_dist: [] } }),
    fetchBuffer: async () => { fetchedUntrusted = true; return runtime; },
  }), /Unexpected wheel URL host/);
  assert.equal(fetchedUntrusted, false);
});

function pypiStub(releases) {
  const buffers = new Map();
  return {
    fetchJson: async (url) => {
      const [, name, version] = /pypi\/([^/]+)\/([^/]+)\/json$/.exec(url);
      const release = releases[name];
      assert.equal(release.version, version);
      return {
        info: { requires_dist: release.requires || [] },
        vulnerabilities: release.vulnerabilities || [],
        urls: release.files.map((filename) => {
          const buffer = wheelBuffer({
            [`${name}-${version}.dist-info/METADATA`]: [
              'Metadata-Version: 2.4', `Name: ${name}`, `Version: ${version}`, 'License-Expression: MIT',
              ...(release.requires || []).map((item) => `Requires-Dist: ${item}`), '', '',
            ].join('\n'),
            [`${name}/${filename}.txt`]: filename,
          });
          const fileUrl = `https://files.pythonhosted.org/packages/${filename}`;
          buffers.set(fileUrl, buffer);
          return { packagetype: 'bdist_wheel', filename, url: fileUrl, size: buffer.length, digests: { sha256: sha256(buffer) } };
        }),
      };
    },
    fetchBuffer: async (url) => buffers.get(url),
  };
}

function smallLock(overrides = {}) {
  const wheel = (packageName, version, fileName) => ({
    packageName, version, fileName, url: `https://files.pythonhosted.org/packages/${fileName}`, sha256: 'a'.repeat(64), sizeBytes: 1, license: 'MIT', extractedFiles: [],
  });
  return {
    adapterId: 'test', platform: 'darwin', arch: 'arm64', python: '3.13', executionPrecision: 'fp32', lockDigest: '0'.repeat(64),
    model: { revision: 'r' },
    wheels: [
      wheel('native', '1.0.0', 'native-1.0.0-cp313-cp313-macosx_10_13_universal2.whl'),
      wheel('pure', '1.0.0', 'pure-1.0.0-py3-none-any.whl'),
    ],
    ...overrides,
  };
}

test('interpreter mode moves only version-specific wheels and proves the closure', async () => {
  const stub = pypiStub({
    native: { version: '1.0.0', requires: ['pure>=1'], files: [
      'native-1.0.0-cp313-cp313-macosx_10_13_universal2.whl',
      'native-1.0.0-cp314-cp314-macosx_10_15_universal2.whl',
      'native-1.0.0-cp314-cp314t-macosx_10_15_universal2.whl',
      'native-1.0.0-cp314-cp314-win_amd64.whl',
    ] },
    pure: { version: '1.0.0', files: ['pure-1.0.0-py3-none-any.whl'] },
  });
  const lock = smallLock();
  const { lock: next, summary } = await retargetLockPython(lock, { python: '3.14', ...stub });
  assert.equal(next.python, '3.14');
  assert.deepEqual(next.wheels.map((item) => item.fileName), [
    'native-1.0.0-cp314-cp314-macosx_10_15_universal2.whl', 'pure-1.0.0-py3-none-any.whl',
  ]);
  assert.deepEqual(next.wheels[1], lock.wheels[1]);
  assert.equal(Object.hasOwn(next.wheels[0], 'requiresDist'), false);
  assert.equal(next.lockDigest, catalog.canonicalLockDigest(next));
  assert.deepEqual(summary.changes.map((item) => item.packageName), ['native']);
});

test('interpreter mode refuses a missing wheel, an open requirement, an advisory and a bad version', async () => {
  const pure = { version: '1.0.0', files: ['pure-1.0.0-py3-none-any.whl'] };
  const cp314 = ['native-1.0.0-cp314-cp314-macosx_10_13_universal2.whl'];
  await assert.rejects(retargetLockPython(smallLock(), { python: '3.14', ...pypiStub({
    native: { version: '1.0.0', files: ['native-1.0.0-cp313-cp313-macosx_10_13_universal2.whl'] }, pure,
  }) }), /exactly one cp314 wheel/);
  await assert.rejects(retargetLockPython(smallLock(), { python: '3.14', ...pypiStub({
    native: { version: '1.0.0', requires: ['absent>=1'], files: cp314 }, pure,
  }) }), /absent/);
  await assert.rejects(retargetLockPython(smallLock(), { python: '3.14', ...pypiStub({
    native: { version: '1.0.0', files: cp314, vulnerabilities: [{ id: 'PYSEC-1' }] }, pure,
  }) }), /PYSEC-1/);
  await assert.rejects(retargetLockPython(smallLock(), { python: '3' }), /major\.minor/);
});
