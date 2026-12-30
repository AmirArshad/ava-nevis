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

test('THIRD_PARTY_NOTICES.md documents key optional models', () => {
  const noticesPath = path.join(repoRoot, 'THIRD_PARTY_NOTICES.md');
  const contents = fs.readFileSync(noticesPath, 'utf8');
  assert.doesNotMatch(contents, /^### Optional speaker diarization — pyannote$/m);
  assert.match(contents, /pyannote\/speaker-diarization-community-1/i);
  assert.match(contents, /CC BY 4\.0/i);
  assert.match(contents, /speakrs-cli/i);
  assert.match(contents, /avencera\/speakrs/i);
  assert.match(contents, /Qwen4/i);
  assert.match(contents, /unsloth\/Qwen4-35B-A3B-GGUF/i);
  assert.match(contents, /Prism ML/i);
  assert.match(contents, /Bonsai 2\.5/i);
  assert.match(contents, /Mistral AI/i);
  assert.match(contents, /Ministral 3/i);
  assert.match(contents, /parakeet-tdt-0\.6b-v2/i);
  assert.match(contents, /ffmpeg/i);
  assert.match(contents, /GPL/i);
});

test('the notices of TinyASR name the source that is built, the models and the licence texts', () => {
  const notices = fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const source = require('../../native/tinyasr-cli/tinyasr-source.json');
  const lock = require('../../build/tinyasr/tinyasr-models.lock.json');
  assert.ok(notices.includes(`https://github.com/${source.repository}`) && notices.includes(`\`${source.revision}\``));
  assert.ok(notices.includes(`https://huggingface.co/${lock.repository}`));
  for (const [name, words] of [
    ['TinyASR-LICENSE.txt', /Apache License\s+Version 2\.0/],
    ['rust-LICENSES.txt', /The Rust Project Developers[\s\S]*UNICODE LICENSE V3/],
    ['silero-vad-LICENSE.txt', /Silero Team/],
    ['whisper-LICENSE.txt', /MIT License\s+Copyright \(c\) 2022 OpenAI/],
  ]) {
    assert.ok(notices.includes(`(legal/tinyasr/${name})`), name);
    assert.match(fs.readFileSync(path.join(repoRoot, 'legal', 'tinyasr', name), 'utf8'), words);
  }
});

test('notices name the official and legacy summary runtime licenses', () => {
  const notices = fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  assert.match(notices, /ggml-org\/llama\.cpp/);
  assert.match(notices, /official [^\n]*`b13368`/i);
  assert.match(notices, /`cudart-llama-b13023-bin-ubuntu-cuda-12\.8-x64\.tar\.gz`/);
  assert.match(notices, /`cudart-llama-b13368-bin-ubuntu-cuda-13\.5-x64\.tar\.gz`/);
  assert.match(notices, /`cudart-llama-b13023-bin-ubuntu-cuda-13\.5-x64\.tar\.gz`/);
  assert.match(notices, /`cudart-llama-bin-win-cuda-12\.4-x64\.zip`/);
  assert.match(notices, /`cudart-llama-bin-win-cuda-13\.5-x64\.zip`/);
  assert.match(notices, /NVIDIA CUDA Toolkit EULA/);
  assert.match(notices, /ai-dock\/llama\.cpp-cuda[^\n]*legacy Linux Qwen3\.5[^\n]*`v0\.3\.0`/);
  assert.match(notices, /NCCL wheel[^\n]*`nvidia\/nccl\/lib\/LICENSE\.txt`[^\n]*only by the legacy Linux Qwen3\.5/);
});

test('the notices name every npm package that ships, with its version and licence', () => {
  const notices = fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const rows = notices.split(/\r?\n/).filter((line) => line.startsWith('|')).map((line) => line.toLowerCase());
  const shipped = Object.entries(require('../../package-lock.json').packages)
    .filter(([place, entry]) => place && !entry.dev && !entry.devOptional);
  assert.ok(shipped.length > 4);
  for (const [place, entry] of shipped) {
    const name = place.replace(/^.*node_modules\//, '');
    const row = rows.find((line) => line.startsWith(`| ${name} \``) || line.startsWith(`| [${name}](`));
    assert.ok(row, `THIRD_PARTY_NOTICES.md does not name ${name}`);
    assert.ok(row.includes(`\`${entry.version}\``), `${name}: the notices need version ${entry.version}`);
    for (const licence of entry.license.match(/[\w.-]+/g).filter((word) => word !== 'OR' && word !== 'AND')) {
      assert.ok(row.includes(licence.toLowerCase()), `${name}: the notices need licence ${entry.license}`);
    }
  }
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
  assert.match(about, /TinyASR \(Apache-2\.0/);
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
  assert.match(aboutHtml, /source offers for ffmpeg, soxr and the LGPL libraries in the macOS version are in the <code>legal<\/code> folder/);
});

const readRepo = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), 'utf8');
const wheelsOf = (name) => JSON.parse(readRepo('build', 'parakeet', `${name}.lock.json`)).wheels;
const noticesPart = (from, to) => {
  const notices = readRepo('THIRD_PARTY_NOTICES.md').replace(/\r\n/g, '\n');
  assert.ok(notices.includes(from) && notices.includes(to));
  return notices.slice(notices.indexOf(from), notices.indexOf(to));
};

test('the notices name every Python package that is bundled or downloaded for the GPU', () => {
  const rows = noticesPart('### Bundled Python packages', 'Full pinned versions:').split('\n').filter((line) => line.startsWith('| '));
  const named = new Set(rows.flatMap((row) => row.split(' | ')[0].toLowerCase().match(/[a-z][\w-]*/g) || []));
  const bundled = [...readRepo('legal', 'PYTHON-BUNDLED-PACKAGES.md').matchAll(/^\| ([a-z][\w.-]*) \|/gm)].map((match) => match[1]);
  assert.ok(bundled.length > 50);
  assert.deepEqual(bundled.filter((name) => !named.has(name.replaceAll('_', '-'))), []);

  const gpu = noticesPart('### Transcription — NVIDIA Parakeet', '### Transcription — Qwen3-ASR');
  for (const wheel of [...wheelsOf('windows-cuda'), ...wheelsOf('linux-cuda')]) {
    assert.ok(gpu.includes(`\`${wheel.packageName}`) && gpu.includes(wheel.version), `${wheel.packageName} ${wheel.version}`);
  }
});

test('the notices link the rules of Inkling 2 Mini beside its licence', () => {
  const row = noticesPart('| Inkling 2 Mini GGUF weights', '| [llama.cpp]');
  assert.match(row, /Apache-2\.0[^|]*\(https:\/\/thinkingmachines\.ai\/model-acceptable-use-policy\/\)/);
});

// Read from the libraries in the pinned wheels. When a pin moves, look them up again and update the offer.
test('the source offer for the LGPL libraries of the macOS version matches the pinned packages', () => {
  const offer = readRepo('legal', 'soundfile-SOURCE-OFFER.txt');
  const versions = Object.fromEntries(wheelsOf('macos-metal').map((wheel) => [wheel.packageName, wheel.version]));
  assert.equal(versions.soundfile, '0.14.0');
  assert.equal(versions.scipy, '1.18.1');
  for (const text of [`soundfile ${versions.soundfile}`, `SciPy ${versions.scipy}`, 'libsndfile-1.2.2.tar.xz', 'lame-3.100.tar.gz', 'mpg123-1.32.3.tar.bz2']) {
    assert.ok(offer.includes(text), text);
  }
  assert.equal(offer.match(/SHA-256: [0-9a-f]{64}$/gm).length, 3);
});

test('every installer carries the source offers, and the licence texts that a package leaves out', () => {
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'legal-bundle-'));
  try {
    stageLegalBundle(staged);
    for (const name of ['ffmpeg-SOURCE-OFFER.txt', 'soxr-SOURCE-OFFER.txt', 'soundfile-SOURCE-OFFER.txt', 'llama.cpp-LICENSE.txt', 'portaudio-LICENSE.txt']) {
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
