const crypto = require('crypto');
const fs = require('fs');

const BUILD_DOWNLOADS = Object.freeze({
  vcRuntimeWin: Object.freeze({
    label: 'Visual Studio 2022 17.14 x64 CRT redistributable',
    url: 'https://download.visualstudio.microsoft.com/download/pr/45d3b8dd-bced-4b37-9974-142f748d710c/4aaf54db0bfc9435f7c3660e1a00237a4b556042bfeea64bde44c2e0194e6ee5/Microsoft.VC.14.44.17.14.CRT.Redist.X64.base.vsix',
    sha256: '4aaf54db0bfc9435f7c3660e1a00237a4b556042bfeea64bde44c2e0194e6ee5',
  }),
  pythonWin: Object.freeze({
    label: 'Windows standalone Python 3.14.11+20261211',
    url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20261211/cpython-3.14.11+20261211-x86_64-pc-windows-msvc-install_only.tar.gz',
    sha256: '521fdd74ef79bf764ac0c58ab1873bfb1953b9605e6c4f6f4253122970876dfa',
  }),
  pythonMac: Object.freeze({
    label: 'macOS standalone Python 3.14.11+20261211',
    url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20261211/cpython-3.14.11+20261211-aarch64-apple-darwin-install_only.tar.gz',
    sha256: 'a1dc7f402ad6c4939b080bf2d63ba9cd2b1a47d33d21402cec1f97c58a5d89f6',
  }),
  pythonLinux: Object.freeze({
    label: 'Linux standalone Python 3.14.11+20261211',
    url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20261211/cpython-3.14.11+20261211-x86_64-unknown-linux-gnu-install_only.tar.gz',
    sha256: 'f6950575f0de7fd0ef59a93842fbaa104d1261b72c5264e03ca36bd5ffb08b09',
  }),
  ffmpegWin: Object.freeze({
    label: 'Windows ffmpeg 8.1.2 essentials build',
    // gyan.dev/ffmpeg/builds/packages/ only hosts the current release zip.
    url: 'https://github.com/GyanD/codexffmpeg/releases/download/8.1.2/ffmpeg-8.1.2-essentials_build.zip',
    sha256: 'db580001caa24ac104c8cb856cd113a87b0a443f7bdf47d8c12b1d740584a2ec',
  }),
  ffmpegMac: Object.freeze({
    label: 'macOS ffmpeg n8.1.2 arm64 static (shaka-project/static-ffmpeg-binaries)',
    url: 'https://github.com/shaka-project/static-ffmpeg-binaries/releases/download/n8.1.2-2/ffmpeg-osx-arm64',
    sha256: 'bae78d9849a6e99eadcc83872f4de68adbd149d0847290bbada612d25c12f15e',
    archiveFileName: 'ffmpeg-osx-arm64',
    requiredArch: 'arm64',
  }),
  ffmpegLinux: Object.freeze({
    label: 'Linux ffmpeg n8.1.2 x64 static (shaka-project/static-ffmpeg-binaries)',
    url: 'https://github.com/shaka-project/static-ffmpeg-binaries/releases/download/n8.1.2-2/ffmpeg-linux-x64',
    sha256: '9eac5b2b5076db5ff853a6fa0dcd6b8de7d0cac8481eadda6c47cd935825f1ee',
    archiveFileName: 'ffmpeg-linux-x64',
    requiredArch: 'x64',
  }),
  ffmpegSource: Object.freeze({
    label: 'FFmpeg 8.1.2 release source',
    url: 'https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz',
    archiveFileName: 'ffmpeg-8.1.2.tar.xz',
    sha256: '464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c',
  }),
  // For the helper of v0.6.0 until all of it is Rust. Only the program and its licence are packed.
  nodeMac: Object.freeze({
    label: 'Node.js 24.24.0 for macOS arm64',
    url: 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-arm64.tar.gz',
    sha256: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
  }),
  nodeWin: Object.freeze({
    label: 'Node.js 24.24.0 for Windows x64',
    url: 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip',
    sha256: '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
  }),
  nodeLinux: Object.freeze({
    label: 'Node.js 24.24.0 for Linux x64',
    url: 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz',
    sha256: 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937',
  }),
  pipWheel: Object.freeze({
    label: 'pip 26.3 wheel',
    url: 'https://files.pythonhosted.org/packages/07/25/ee8c38ae72d66b844ce8eb9711ba905dba21ca1a8a0c960057c41cd23337/pip-26.3-py3-none-any.whl',
    sha256: 'f3b60b20ffaadd4415ed7957212a38ac63fa4c5fa375bd0f4a797777940fad13',
  }),
});

function getBuildDownload(key) {
  const download = BUILD_DOWNLOADS[key];

  if (!download) {
    throw new Error(`Unknown build download: ${key}`);
  }

  return download;
}

function hashString(contents) {
  return crypto.createHash('sha256').update(String(contents)).digest('hex');
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);

    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function verifyFileChecksum(filePath, download) {
  if (Number.isInteger(download.sizeBytes) && download.sizeBytes >= 0) {
    const actualSize = fs.statSync(filePath).size;
    if (actualSize !== download.sizeBytes) {
      throw new Error(
        `Size mismatch for ${download.label}. Expected ${download.sizeBytes} bytes, got ${actualSize}.`
      );
    }
  }
  const actualHash = await hashFile(filePath);
  const expectedHash = String(download.sha256 || '').toLowerCase();

  if (actualHash !== expectedHash) {
    throw new Error(
      `Checksum mismatch for ${download.label}. Expected ${expectedHash}, got ${actualHash}.`
    );
  }

  return actualHash;
}

module.exports = {
  BUILD_DOWNLOADS,
  getBuildDownload,
  hashFile,
  hashString,
  verifyFileChecksum,
};
