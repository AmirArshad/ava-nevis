const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BUILD_DOWNLOADS,
  getBuildDownload,
  hashFile,
  verifyFileChecksum,
} = require('../../build/download-manifest');


test('BUILD_DOWNLOADS uses pinned direct download URLs', () => {
  assert.equal(
    BUILD_DOWNLOADS.pythonWin.url,
    'https://github.com/astral-sh/python-build-standalone/releases/download/20261201/cpython-3.13.18+20261201-x86_64-pc-windows-msvc-install_only.tar.gz',
  );
  assert.equal(BUILD_DOWNLOADS.pythonWin.sha256, 'f8d22ea1ca7274e0f48910911c0082b5b0562b1dd254d1aafa56887a2b4eee10');
  assert.equal(
    BUILD_DOWNLOADS.pythonMac.url,
    'https://github.com/astral-sh/python-build-standalone/releases/download/20261201/cpython-3.13.18+20261201-aarch64-apple-darwin-install_only.tar.gz',
  );
  assert.equal(BUILD_DOWNLOADS.pythonMac.sha256, '2b0c3a141c5af9ea19383ecfc42fd52158e9ef74cfdaf5a18050534436bf27b1');
  assert.equal(BUILD_DOWNLOADS.ffmpegWin.url, 'https://github.com/GyanD/codexffmpeg/releases/download/8.1.2/ffmpeg-8.1.2-essentials_build.zip');
  assert.equal(BUILD_DOWNLOADS.ffmpegWin.sha256, 'db580001caa24ac104c8cb856cd113a87b0a443f7bdf47d8c12b1d740584a2ec');
  assert.equal(
    BUILD_DOWNLOADS.ffmpegMac.url,
    'https://github.com/shaka-project/static-ffmpeg-binaries/releases/download/n8.1.2-2/ffmpeg-osx-arm64',
  );
  assert.equal(BUILD_DOWNLOADS.ffmpegMac.requiredArch, 'arm64');
  assert.equal(BUILD_DOWNLOADS.ffmpegMac.sha256, 'bae78d9849a6e99eadcc83872f4de68adbd149d0847290bbada612d25c12f15e');
  assert.equal(
    BUILD_DOWNLOADS.pythonLinux.url,
    'https://github.com/astral-sh/python-build-standalone/releases/download/20261201/cpython-3.13.18+20261201-x86_64-unknown-linux-gnu-install_only.tar.gz',
  );
  assert.equal(BUILD_DOWNLOADS.pythonLinux.sha256, '74476ed07c13f985dec8d55715c71154c1b2e88c9bcd0ef3c3ed39e8e14fef0c');
  assert.equal(
    BUILD_DOWNLOADS.ffmpegLinux.url,
    'https://github.com/shaka-project/static-ffmpeg-binaries/releases/download/n8.1.2-2/ffmpeg-linux-x64',
  );
  assert.equal(BUILD_DOWNLOADS.ffmpegLinux.requiredArch, 'x64');
  assert.equal(BUILD_DOWNLOADS.ffmpegLinux.sha256, '9eac5b2b5076db5ff853a6fa0dcd6b8de7d0cac8481eadda6c47cd935825f1ee');
  assert.equal(BUILD_DOWNLOADS.ffmpegSource.url, 'https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz');
  assert.equal(BUILD_DOWNLOADS.ffmpegSource.archiveFileName, 'ffmpeg-8.1.2.tar.xz');
  assert.equal(BUILD_DOWNLOADS.ffmpegSource.sha256, '464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c');
  assert.equal(BUILD_DOWNLOADS.pipWheel.url, 'https://files.pythonhosted.org/packages/07/25/ee8c38ae72d66b844ce8eb9711ba905dba21ca1a8a0c960057c41cd23337/pip-26.3-py3-none-any.whl');
  assert.equal(BUILD_DOWNLOADS.pipWheel.sha256, 'f3b60b20ffaadd4415ed7957212a38ac63fa4c5fa375bd0f4a797777940fad13');
});


test('BUILD_DOWNLOADS does not pin speakrs or ort compile-time downloads', () => {
  const keys = Object.keys(BUILD_DOWNLOADS);
  assert.equal(keys.some((key) => /speakrs|ort|onnx/i.test(key)), false);
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'build', 'download-manifest.js'), 'utf8');
  assert.equal(/speakrs/i.test(source), false);
  assert.equal(/onnxruntime/i.test(source), false);
  assert.equal(/cdn\.pyke\.io/i.test(source), false);
});


test('getBuildDownload returns manifest entries and rejects unknown keys', () => {
  assert.equal(getBuildDownload('pythonWin').label, 'Windows standalone Python 3.13.18+20261201');
  assert.equal(getBuildDownload('pythonMac').label, 'macOS standalone Python 3.13.18+20261201');
  assert.equal(getBuildDownload('pythonLinux').label, 'Linux standalone Python 3.13.18+20261201');
  assert.throws(() => getBuildDownload('missing'), /Unknown build download/);
});


test('hashFile returns the expected SHA-256', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-download-manifest-'));
  const tempFile = path.join(tempDir, 'demo.txt');
  fs.writeFileSync(tempFile, 'meeting-transcriber\n', 'utf8');

  await assert.doesNotReject(async () => {
    const hash = await hashFile(tempFile);
    assert.equal(hash, 'de70587023e997d0c23d41800a65867bd246f7a79c6c21748a9d031dd0111f74');
  });

  fs.rmSync(tempDir, { recursive: true, force: true });
});


test('verifyFileChecksum accepts matching files and rejects mismatches', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-download-verify-'));
  const tempFile = path.join(tempDir, 'payload.txt');
  fs.writeFileSync(tempFile, 'checksum target\n', 'utf8');

  const matching = {
    label: 'payload',
    sha256: 'a0700a1b17cb3f2328437cbc70a3ac543fab2c1e7d1d8014862d801e1eb11162',
  };

  await assert.doesNotReject(async () => {
    const result = await verifyFileChecksum(tempFile, matching);
    assert.equal(result, matching.sha256);
  });

  await assert.rejects(
    verifyFileChecksum(tempFile, { label: 'payload', sha256: 'deadbeef' }),
    /Checksum mismatch for payload/
  );

  fs.rmSync(tempDir, { recursive: true, force: true });
});
