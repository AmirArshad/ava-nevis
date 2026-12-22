const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../../package.json');
const { stageLegalBundle } = require('../../build/prepare-resources');
const { buildMsixElectronBuilderConfig, MSIX_TEST_IDENTITY } = require('../../scripts/build-msix');
const { getLegalNoticesPath } = require('../../src/main-process-helpers');

const repoRoot = path.join(__dirname, '..', '..');

test('THIRD_PARTY_NOTICES.md exists and documents key optional models', () => {
  const noticesPath = path.join(repoRoot, 'THIRD_PARTY_NOTICES.md');
  assert.equal(fs.existsSync(noticesPath), true);

  const contents = fs.readFileSync(noticesPath, 'utf8');
  assert.doesNotMatch(contents, /^### Optional speaker diarization — pyannote$/m);
  assert.match(contents, /pyannote\/speaker-diarization-community-1/i);
  assert.match(contents, /CC BY 4\.0/i);
  assert.match(contents, /Speakrs/i);
  assert.match(contents, /speakrs-cli/i);
  assert.match(contents, /avencera\/speakrs/i);
  assert.match(contents, /Qwen/i);
  assert.match(contents, /Qwen4/i);
  assert.match(contents, /unsloth\/Qwen4-35B-A3B-GGUF/i);
  assert.match(contents, /Prism ML/i);
  assert.match(contents, /Bonsai 2/i);
  assert.match(contents, /Bonsai 2\.5/i);
  assert.match(contents, /Mistral AI/i);
  assert.match(contents, /Ministral 3/i);
  assert.match(contents, /parakeet-tdt-0\.6b-v2/i);
  assert.match(contents, /marked/i);
  assert.match(contents, /dompurify/i);
  assert.match(contents, /ffmpeg/i);
  assert.match(contents, /GPL/i);
});

test('notices and model catalog agree on official and legacy summary runtime licenses', () => {
  const notices = fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const catalog = fs.readFileSync(path.join(repoRoot, 'docs', 'development', 'LOCAL_AI_MODEL_CATALOG.md'), 'utf8');
  for (const document of [notices, catalog]) {
    assert.match(document, /ggml-org\/llama\.cpp/);
    assert.match(document, /official [^\n]*`b13171`/i);
    assert.match(document, /`cudart-llama-b13023-bin-ubuntu-cuda-12\.8-x64\.tar\.gz`/);
    assert.match(document, /`cudart-llama-b13171-bin-ubuntu-cuda-13\.5-x64\.tar\.gz`/);
    assert.match(document, /`cudart-llama-b13023-bin-ubuntu-cuda-13\.5-x64\.tar\.gz`/);
    assert.match(document, /`cudart-llama-bin-win-cuda-12\.4-x64\.zip`/);
    assert.match(document, /`cudart-llama-bin-win-cuda-13\.5-x64\.zip`/);
    assert.match(document, /NVIDIA CUDA Toolkit EULA/);
  }
  assert.match(notices, /ai-dock\/llama\.cpp-cuda[^\n]*legacy Linux Qwen3\.5[^\n]*`v0\.3\.0`/);
  assert.match(notices, /NCCL wheel[^\n]*`nvidia\/nccl\/lib\/LICENSE\.txt`[^\n]*only by the legacy Linux Qwen3\.5/);
  assert.match(catalog, /Linux Qwen3\.5 summary lane uses[^\n]*\n`llama-cpp-v0\.3\.0-linux-x64-cuda-12\.8`: ai-dock/);
  assert.match(catalog.replace(/\s+/g, ' '), /NCCL wheel is used only by the legacy Linux Qwen3\.5 summary runtime and carries the NVIDIA Software License Agreement at `nvidia\/nccl\/lib\/LICENSE\.txt`/);
  assert.match(catalog, /no NCCL dependency/);
});

test('notices, SBOM, lock and Settings agree that bundled soxr is LGPL-2.1-or-later', () => {
  const notices = fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const sbom = fs.readFileSync(path.join(repoRoot, 'legal', 'PYTHON-BUNDLED-PACKAGES.md'), 'utf8');
  const macLock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'build', 'parakeet', 'macos-metal.lock.json'), 'utf8'));
  const aboutHtml = fs.readFileSync(path.join(repoRoot, 'src', 'renderer', 'index.html'), 'utf8');
  const about = aboutHtml.match(/<p class="about-credits">([\s\S]*?)<\/p>/g).join(' ').replace(/\s+/g, ' ');

  const sbomVersion = sbom.match(/^\| soxr \| ([^ |]+) \|/m)[1];
  const lockWheel = macLock.wheels.find((wheel) => wheel.packageName === 'soxr');
  assert.equal(lockWheel.version, sbomVersion);
  assert.equal(lockWheel.license, 'LGPL-2.1-or-later');
  assert.match(notices, new RegExp(`^\\| \\[soxr\\][^\\n]*\`${sbomVersion.replace(/\./g, '\\.')}\`[^\\n]*\\| \\*\\*LGPL-2\\.1-or-later\\*\\*`, 'm'));
  assert.doesNotMatch(notices, /^\|[^\n]*\bsoxr\b[^\n]*\| BSD \|$/m);
  assert.match(about, /soxr \(LGPL-2\.1-or-later\)/);
  // ai-dock and NCCL are legacy Linux Qwen3.5 runtimes only; new installs use official llama.cpp.
  assert.doesNotMatch(about, /Linux CUDA also uses/);
  assert.match(about, /Linux Qwen3\.5 installs from older versions also use the <a[^>]*>ai-dock Linux build<\/a ?> \(MIT build scripts\) and NVIDIA NCCL[^.]*until Repair\./);
});

// Facts of the bundled soxr release, read from its source archive. When the pin moves, look all of
// them up again (libsoxr/src/soxr.h, the libsoxr submodule revision, PyPI) and update the offer.
const SOXR_SOURCE = Object.freeze({
  version: '1.2.0',
  archive: 'https://files.pythonhosted.org/packages/e4/a7/cd99c520343c2e080704912d1cf3c94afcbc4ff1e7c6f3360b9a0d272641/soxr-1.2.0.tar.gz',
  sha256: 'e48aa895fe907029c83b0c3b3e711514d99fc70caf5cb30e85f932b797fefeef',
  libsoxrVersion: '0.1.3',
  libsoxrRevision: '88eeb1a20a1854b47af268e972b2a8122110a924',
});

test('the soxr source offer matches the version every platform pins', () => {
  const pins = {};
  for (const platform of ['windows', 'macos', 'linux']) {
    const requirements = fs.readFileSync(path.join(repoRoot, `requirements-${platform}-build.txt`), 'utf8');
    pins[platform] = requirements.match(/^soxr==([^\s;#]+)/m)?.[1];
  }
  for (const name of fs.readdirSync(path.join(repoRoot, 'build', 'parakeet')).filter((file) => file.endsWith('.lock.json'))) {
    const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'build', 'parakeet', name), 'utf8'));
    for (const wheel of (lock.wheels || []).filter((entry) => entry.packageName === 'soxr')) pins[name] = wheel.version;
  }
  assert.ok(pins['macos-metal.lock.json']);
  for (const [source, version] of Object.entries(pins)) {
    assert.equal(version, SOXR_SOURCE.version, `${source}: refresh SOXR_SOURCE and legal/soxr-SOURCE-OFFER.txt`);
  }

  const offer = fs.readFileSync(path.join(repoRoot, 'legal', 'soxr-SOURCE-OFFER.txt'), 'utf8');
  assert.match(offer, /LGPL-2\.1-or-later/);
  assert.deepEqual([...new Set(offer.match(/(?<=\bsoxr[ -]|python-soxr\/tree\/v)\d+\.\d+\.\d+/g))], [SOXR_SOURCE.version]);
  assert.deepEqual([...new Set(offer.match(/(?<=libsoxr )\d+\.\d+\.\d+/g))], [SOXR_SOURCE.libsoxrVersion]);
  assert.deepEqual(offer.match(/https:\/\/\S+/g), [
    SOXR_SOURCE.archive,
    `https://github.com/dofuuz/python-soxr/tree/v${SOXR_SOURCE.version}`,
    `https://github.com/dofuuz/soxr/tree/${SOXR_SOURCE.libsoxrRevision}`,
  ]);
  assert.ok(offer.includes(`SHA-256: ${SOXR_SOURCE.sha256}`));

  const notices = fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  assert.match(notices, new RegExp(`libsoxr \`${SOXR_SOURCE.libsoxrVersion.replace(/\./g, '\\.')}\``));
  assert.match(notices, /^\| \[soxr\][^\n]*\(legal\/soxr-SOURCE-OFFER\.txt\)/m);
  const aboutHtml = fs.readFileSync(path.join(repoRoot, 'src', 'renderer', 'index.html'), 'utf8').replace(/\s+/g, ' ');
  assert.match(aboutHtml, /source offers for ffmpeg and soxr are in the <code>legal<\/code> folder/);
});

test('every installer carries the ffmpeg and soxr source offers', () => {
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'legal-bundle-'));
  try {
    stageLegalBundle(staged);
    for (const name of ['ffmpeg-SOURCE-OFFER.txt', 'soxr-SOURCE-OFFER.txt']) {
      assert.deepEqual(
        fs.readFileSync(path.join(staged, name)),
        fs.readFileSync(path.join(repoRoot, 'legal', name)),
      );
    }
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }

  const legalResource = { from: 'build/resources/legal', to: 'legal', filter: ['**/*'] };
  const inResources = (entries) => (entries || []).filter((entry) => entry.to === 'legal');
  // The common list goes into every target; a platform list only adds to it.
  assert.deepEqual(inResources(pkg.build.extraResources), [legalResource]);
  for (const platform of ['win', 'mac', 'linux']) {
    assert.deepEqual(inResources(pkg.build[platform].extraResources), []);
  }
  const store = buildMsixElectronBuilderConfig({ identity: MSIX_TEST_IDENTITY, packageJson: pkg, stagingRoot: 'staging', baseConfigPath: 'empty.json' });
  assert.deepEqual(inResources(store.builderConfig.extraResources), [legalResource]);
});

test('getLegalNoticesPath prefers packaged resources/legal when present', () => {
  const tempResources = path.join(repoRoot, 'tests', 'fixtures', 'legal-notices-packaged');
  const packagedNotices = path.join(tempResources, 'legal', 'THIRD_PARTY_NOTICES.md');
  fs.mkdirSync(path.dirname(packagedNotices), { recursive: true });
  fs.writeFileSync(packagedNotices, '# Packaged notices\n', 'utf8');

  try {
    const resolved = getLegalNoticesPath({
      resourcesPath: tempResources,
      devRoot: repoRoot,
    });
    assert.equal(resolved, packagedNotices);
  } finally {
    fs.rmSync(tempResources, { recursive: true, force: true });
  }
});

test('getLegalNoticesPath falls back to repository root in development', () => {
  const resolved = getLegalNoticesPath({
    resourcesPath: path.join(repoRoot, 'missing-resources'),
    devRoot: repoRoot,
  });
  assert.equal(resolved, path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'));
});

test('Settings About credits identify speaker engines and optional model sources', () => {
  const aboutHtml = fs.readFileSync(path.join(repoRoot, 'src', 'renderer', 'index.html'), 'utf8');
  assert.match(aboutHtml, /class="about-credits"/);
  assert.match(aboutHtml, /NVIDIA Parakeet/);
  assert.match(aboutHtml, /parakeet-tdt-0\.6b-v3/);
  assert.match(aboutHtml, /https:\/\/github\.com\/avencera\/speakrs/);
  assert.match(aboutHtml, />Speakrs</);
  assert.match(aboutHtml, /Apache-2\.0/);
  assert.doesNotMatch(aboutHtml, /pyannote Speaker Diarization Community-1/);
  assert.match(aboutHtml, /Prism ML Bonsai 2 9B/);
  assert.match(aboutHtml, /href="https:\/\/huggingface\.co\/prism-ml\/Ternary-Bonsai-2\.5-27B-GGUF"[^>]*>Bonsai 2\.5 27B</);
  assert.match(aboutHtml, /Mistral AI Ministral 3/);
  assert.match(aboutHtml, /href="https:\/\/huggingface\.co\/unsloth\/Qwen3\.8-27B-GGUF"/);
  assert.match(aboutHtml, /href="https:\/\/huggingface\.co\/unsloth\/Qwen4-35B-A3B-GGUF"/);
  assert.match(aboutHtml, /href="https:\/\/huggingface\.co\/ggml-org\/gemma-4-26B-A4B-it-GGUF"/);
  assert.match(aboutHtml, /Speakrs CLI/);
});
