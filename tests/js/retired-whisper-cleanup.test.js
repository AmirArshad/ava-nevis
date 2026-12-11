'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  RETIRED_WHISPER_HUB_REPO_NAMES,
  cleanupRetiredWhisperArtifacts,
  listRetiredWhisperHubCaches,
  removeRetiredWhisperHubCache,
} = require('../../src/main-process/retired-whisper-cleanup');

const GENERATION = `windows-cuda12-cp313-v2-${crypto.randomUUID()}`;
const OLD_GENERATION = `windows-cuda12-cp313-v1-${crypto.randomUUID()}`;
const DOWNLOADS = `downloads-${crypto.randomUUID()}`;

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-h4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(filePath, content = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

// Snapshot every file (path -> sha256) and link target under a root so tests can
// prove trees are byte-identical after cleanup.
function snapshotTree(root) {
  const result = {};
  if (!fs.existsSync(root)) return result;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      const stats = fs.lstatSync(full);
      if (stats.isSymbolicLink()) {
        result[rel] = `link:${fs.readlinkSync(full)}`;
      } else if (stats.isDirectory()) {
        result[rel] = 'dir';
        stack.push(full);
      } else {
        result[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  }
  return result;
}

function buildProfile(root) {
  const userData = path.join(root, 'userData');
  const home = path.join(root, 'home');
  const cudaWindows = path.join(userData, 'ai-addons', 'cuda', 'windows');
  writeFile(path.join(cudaWindows, 'active'), `${GENERATION}\n`);
  writeFile(path.join(cudaWindows, GENERATION, 'cublas64_12.dll'), 'a'.repeat(1000));
  writeFile(path.join(cudaWindows, OLD_GENERATION, 'cudnn_ops64_9.dll'), 'b'.repeat(500));
  writeFile(path.join(cudaWindows, DOWNLOADS, 'nvidia_cublas_cu12.whl.part'), 'c'.repeat(10));
  // Remaining features' trees and user data that must stay byte-identical.
  writeFile(path.join(userData, 'recordings', 'meeting_1.wav'), 'RIFF');
  writeFile(path.join(userData, 'recordings', 'meeting_1.md'), '# transcript');
  writeFile(path.join(userData, 'meetings.json'), '[{"id":"1","transcriptionEngine":"whisper"}]');
  writeFile(path.join(userData, 'search', 'index.sqlite'), 'fts');
  writeFile(path.join(userData, 'chat', 'thread.json'), '{}');
  writeFile(path.join(userData, 'ai-addons', 'cuda', 'python', 'nvidia', 'cublas', 'lib', 'libcublas.so.12'), 'linux');
  writeFile(path.join(userData, 'ai-addons', 'parakeet', 'models', 'v3', 'model.onnx'), 'parakeet');
  writeFile(path.join(userData, 'ai-addons', 'runtimes', 'parakeet', 'win-cuda', 'onnxruntime.dll'), 'ort');
  writeFile(path.join(userData, 'ai-addons', 'diarization', 'speakrs', 'pack.bin'), 'speakrs');
  writeFile(path.join(userData, 'ai-addons', 'summary', 'llama', 'llama-server.exe'), 'llama');
  // Shared Hugging Face hub: AvaNevis-era faster-whisper folders plus another tool's model.
  const hub = path.join(home, '.cache', 'huggingface', 'hub');
  writeFile(path.join(hub, 'models--Systran--faster-whisper-small', 'blobs', 'abc'), 'w'.repeat(2000));
  fs.mkdirSync(path.join(hub, 'models--Systran--faster-whisper-small', 'snapshots', 'rev'), { recursive: true });
  fs.symlinkSync('../../blobs/abc', path.join(hub, 'models--Systran--faster-whisper-small', 'snapshots', 'rev', 'model.bin'));
  writeFile(path.join(hub, 'models--other--tool', 'blobs', 'zzz'), 'other');
  return { userData, home, cudaWindows, hub };
}

const PROTECTED_ROOTS = ['recordings', 'search', 'chat', 'meetings.json', path.join('ai-addons', 'cuda', 'python'), path.join('ai-addons', 'parakeet'), path.join('ai-addons', 'runtimes'), path.join('ai-addons', 'diarization'), path.join('ai-addons', 'summary')];

function snapshotProtected(userData) {
  return Object.fromEntries(PROTECTED_ROOTS.map((rel) => {
    const full = path.join(userData, rel);
    const stats = fs.lstatSync(full);
    return [rel, stats.isDirectory() ? snapshotTree(full) : fs.readFileSync(full, 'utf8')];
  }));
}

test('removes the managed Whisper CUDA 12 runtime and leaves every other tree byte-identical', async (t) => {
  const root = makeTemp(t);
  const { userData, home, cudaWindows, hub } = buildProfile(root);
  const protectedBefore = snapshotProtected(userData);
  const hubBefore = snapshotTree(hub);

  const report = await cleanupRetiredWhisperArtifacts({ userDataDir: userData, homeDir: home, platform: 'linux' });

  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.refused, []);
  assert.equal(report.removed.length, 4);
  assert.equal(report.removed[0], path.join(cudaWindows, 'active'), 'the active marker goes first');
  assert.equal(report.freedBytes, 1000 + 500 + 10 + `${GENERATION}\n`.length);
  assert.equal(fs.existsSync(cudaWindows), false, 'the emptied jail folder is removed');
  assert.equal(fs.existsSync(path.join(userData, 'ai-addons', 'cuda')), true, 'the shared cuda folder stays');
  assert.deepEqual(snapshotProtected(userData), protectedBefore);
  assert.deepEqual(snapshotTree(hub), hubBefore, 'the shared Hugging Face hub is never cleaned automatically');
});

test('is idempotent and safe on a profile with nothing to clean', async (t) => {
  const root = makeTemp(t);
  const { userData, home } = buildProfile(root);
  await cleanupRetiredWhisperArtifacts({ userDataDir: userData, homeDir: home, platform: 'linux' });
  const second = await cleanupRetiredWhisperArtifacts({ userDataDir: userData, homeDir: home, platform: 'linux' });
  assert.deepEqual(second, { removed: [], refused: [], errors: [], kept: [], freedBytes: 0, stopped: false });

  const empty = path.join(root, 'empty-profile');
  fs.mkdirSync(empty);
  const fresh = await cleanupRetiredWhisperArtifacts({ userDataDir: empty, homeDir: empty, platform: 'darwin' });
  assert.deepEqual(fresh, { removed: [], refused: [], errors: [], kept: [], freedBytes: 0, stopped: false });
  assert.deepEqual(fs.readdirSync(empty), []);
});

test('keeps unknown entries and the jail folder that holds them', async (t) => {
  const root = makeTemp(t);
  const { userData, cudaWindows } = buildProfile(root);
  writeFile(path.join(cudaWindows, 'notes.txt'), 'mine');
  writeFile(path.join(cudaWindows, 'windows-cuda12-cp313-v2-not-a-uuid', 'x.dll'), 'x');
  const report = await cleanupRetiredWhisperArtifacts({ userDataDir: userData, platform: 'linux' });
  assert.equal(report.removed.length, 4);
  assert.deepEqual(fs.readdirSync(cudaWindows).sort(), ['notes.txt', 'windows-cuda12-cp313-v2-not-a-uuid']);
  assert.equal(report.kept.length, 2);
});

test('refuses a symlinked generation and never follows it', async (t) => {
  const root = makeTemp(t);
  const { userData, cudaWindows } = buildProfile(root);
  const outside = path.join(root, 'outside');
  writeFile(path.join(outside, 'precious.txt'), 'keep me');
  const linkedName = `windows-cuda12-cp313-v2-${crypto.randomUUID()}`;
  fs.symlinkSync(outside, path.join(cudaWindows, linkedName), 'dir');

  const report = await cleanupRetiredWhisperArtifacts({ userDataDir: userData, platform: 'linux' });

  assert.equal(report.refused.length, 1);
  assert.equal(report.refused[0].path, path.join(cudaWindows, linkedName));
  assert.equal(fs.lstatSync(path.join(cudaWindows, linkedName)).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8'), 'keep me');
});

test('refuses a symlinked active marker', async (t) => {
  const root = makeTemp(t);
  const { userData, cudaWindows } = buildProfile(root);
  const outsideFile = path.join(root, 'outside-file');
  writeFile(outsideFile, 'x');
  fs.rmSync(path.join(cudaWindows, 'active'));
  fs.symlinkSync(outsideFile, path.join(cudaWindows, 'active'));
  const report = await cleanupRetiredWhisperArtifacts({ userDataDir: userData, platform: 'linux' });
  assert.deepEqual(report.refused.map((item) => item.path), [path.join(cudaWindows, 'active')]);
  assert.equal(fs.existsSync(outsideFile), true);
});

test('does not follow links inside a removed generation', async (t) => {
  const root = makeTemp(t);
  const { userData, cudaWindows } = buildProfile(root);
  const outside = path.join(root, 'outside');
  writeFile(path.join(outside, 'precious.txt'), 'keep me');
  fs.symlinkSync(outside, path.join(cudaWindows, GENERATION, 'escape'), 'dir');
  const report = await cleanupRetiredWhisperArtifacts({ userDataDir: userData, platform: 'linux' });
  assert.deepEqual(report.errors, []);
  assert.equal(fs.existsSync(path.join(cudaWindows, GENERATION)), false);
  assert.equal(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8'), 'keep me');
});

for (const linkedSegment of [['ai-addons'], ['ai-addons', 'cuda'], ['ai-addons', 'cuda', 'windows']]) {
  test(`refuses when ${linkedSegment.join('/')} is a symlink (jail root or ancestor)`, async (t) => {
    const root = makeTemp(t);
    const userData = path.join(root, 'userData');
    const realTree = path.join(root, 'elsewhere');
    const generation = `windows-cuda12-cp313-v2-${crypto.randomUUID()}`;
    const remaining = ['ai-addons', 'cuda', 'windows'].slice(linkedSegment.length);
    writeFile(path.join(realTree, ...remaining, generation, 'cublas64_12.dll'), 'z');
    const linkPath = path.join(userData, ...linkedSegment);
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(realTree, linkPath, 'dir');
    const before = snapshotTree(realTree);

    const report = await cleanupRetiredWhisperArtifacts({ userDataDir: userData, platform: 'linux' });

    assert.equal(report.removed.length, 0);
    assert.equal(report.refused.length, 1);
    assert.match(report.refused[0].reason, /symbolic link or junction/);
    assert.deepEqual(snapshotTree(realTree), before);
  });
}

test('a linked userData base is resolved, but nothing below it may be a link', async (t) => {
  const root = makeTemp(t);
  const { userData, cudaWindows } = buildProfile(root);
  const linkedUserData = path.join(root, 'userData-link');
  fs.symlinkSync(userData, linkedUserData, 'dir');
  const report = await cleanupRetiredWhisperArtifacts({ userDataDir: linkedUserData, platform: 'linux' });
  assert.equal(report.removed.length, 4);
  assert.equal(fs.existsSync(cudaWindows), false);
});

test('removes only the exact macOS MLX Whisper folders', async (t) => {
  const root = makeTemp(t);
  const home = path.join(root, 'home');
  const mlx = path.join(home, 'Library', 'Caches', 'avanevis', 'mlx_models');
  writeFile(path.join(mlx, 'whisper-small-mlx', 'weights.npz'), 'w'.repeat(300));
  writeFile(path.join(mlx, 'whisper-large-v3-mlx', 'config.json'), '{}');
  writeFile(path.join(mlx, 'whisper-small-mlx-copy', 'weights.npz'), 'keep');
  writeFile(path.join(home, 'Library', 'Caches', 'avanevis', 'other.txt'), 'keep');

  const linuxReport = await cleanupRetiredWhisperArtifacts({ homeDir: home, platform: 'linux' });
  assert.deepEqual(linuxReport.removed, [], 'MLX folders are only touched on macOS');

  const report = await cleanupRetiredWhisperArtifacts({ homeDir: home, platform: 'darwin' });
  assert.deepEqual(report.removed.sort(), [
    path.join(mlx, 'whisper-large-v3-mlx'),
    path.join(mlx, 'whisper-small-mlx'),
  ]);
  assert.equal(report.freedBytes, 302);
  assert.deepEqual(fs.readdirSync(mlx), ['whisper-small-mlx-copy']);
  assert.equal(fs.existsSync(path.join(home, 'Library', 'Caches', 'avanevis', 'other.txt')), true);
});

test('refuses a symlinked macOS MLX cache root', async (t) => {
  const root = makeTemp(t);
  const home = path.join(root, 'home');
  const realMlx = path.join(root, 'real-mlx');
  writeFile(path.join(realMlx, 'whisper-small-mlx', 'weights.npz'), 'w');
  fs.mkdirSync(path.join(home, 'Library', 'Caches', 'avanevis'), { recursive: true });
  fs.symlinkSync(realMlx, path.join(home, 'Library', 'Caches', 'avanevis', 'mlx_models'), 'dir');
  const report = await cleanupRetiredWhisperArtifacts({ homeDir: home, platform: 'darwin' });
  assert.equal(report.removed.length, 0);
  assert.equal(report.refused.length, 1);
  assert.equal(fs.existsSync(path.join(realMlx, 'whisper-small-mlx', 'weights.npz')), true);
});

test('stops before the next removal when asked to (quit or new work)', async (t) => {
  const root = makeTemp(t);
  const { userData, cudaWindows } = buildProfile(root);
  let calls = 0;
  const report = await cleanupRetiredWhisperArtifacts({
    userDataDir: userData,
    platform: 'linux',
    shouldContinue: () => { calls += 1; return calls <= 1; },
  });
  assert.equal(report.stopped, true);
  assert.deepEqual(report.removed, [path.join(cudaWindows, 'active')]);
  assert.equal(fs.existsSync(path.join(cudaWindows, GENERATION)), true, 'the rest stays for the next start');
});

test('lists retired faster-whisper hub folders with sizes and removes one only on request', async (t) => {
  const root = makeTemp(t);
  const { home, hub } = buildProfile(root);
  const otherBefore = snapshotTree(path.join(hub, 'models--other--tool'));

  const listed = await listRetiredWhisperHubCaches({ homeDir: home, platform: 'linux' });
  assert.equal(listed.refusedReason, null);
  assert.deepEqual(listed.items.map((item) => [item.id, item.bytes]), [['models--Systran--faster-whisper-small', 2000]]);

  const unknown = await removeRetiredWhisperHubCache({ homeDir: home, id: 'models--other--tool', platform: 'linux' });
  assert.equal(unknown.success, false);
  assert.equal(unknown.code, 'RETIRED_WHISPER_CACHE_UNKNOWN');
  const traversal = await removeRetiredWhisperHubCache({ homeDir: home, id: '../hub/models--other--tool', platform: 'linux' });
  assert.equal(traversal.code, 'RETIRED_WHISPER_CACHE_UNKNOWN');

  const removed = await removeRetiredWhisperHubCache({ homeDir: home, id: 'models--Systran--faster-whisper-small', platform: 'linux' });
  assert.equal(removed.success, true);
  assert.equal(removed.freedBytes, 2000);
  assert.equal(fs.existsSync(path.join(hub, 'models--Systran--faster-whisper-small')), false);
  assert.deepEqual(snapshotTree(path.join(hub, 'models--other--tool')), otherBefore);

  const again = await removeRetiredWhisperHubCache({ homeDir: home, id: 'models--Systran--faster-whisper-small', platform: 'linux' });
  assert.deepEqual(again, { success: true, removed: false, freedBytes: 0 });
  assert.deepEqual((await listRetiredWhisperHubCaches({ homeDir: home, platform: 'linux' })).items, []);
});

test('refuses a symlinked hub folder and a symlinked hub root', async (t) => {
  const root = makeTemp(t);
  const home = path.join(root, 'home');
  const hub = path.join(home, '.cache', 'huggingface', 'hub');
  const outside = path.join(root, 'outside-model');
  writeFile(path.join(outside, 'blobs', 'abc'), 'keep');
  fs.mkdirSync(hub, { recursive: true });
  fs.symlinkSync(outside, path.join(hub, 'models--Systran--faster-whisper-base'), 'dir');

  assert.deepEqual((await listRetiredWhisperHubCaches({ homeDir: home, platform: 'linux' })).items, []);
  const refused = await removeRetiredWhisperHubCache({ homeDir: home, id: 'models--Systran--faster-whisper-base', platform: 'linux' });
  assert.equal(refused.code, 'RETIRED_WHISPER_CACHE_REFUSED');
  assert.equal(fs.existsSync(path.join(outside, 'blobs', 'abc')), true);

  const home2 = path.join(root, 'home2');
  const realHub = path.join(root, 'real-hub');
  writeFile(path.join(realHub, 'models--Systran--faster-whisper-base', 'blobs', 'abc'), 'keep');
  fs.mkdirSync(path.join(home2, '.cache', 'huggingface'), { recursive: true });
  fs.symlinkSync(realHub, path.join(home2, '.cache', 'huggingface', 'hub'), 'dir');
  const listed = await listRetiredWhisperHubCaches({ homeDir: home2, platform: 'linux' });
  assert.deepEqual(listed.items, []);
  assert.match(listed.refusedReason, /symbolic link or junction/);
  const refusedRoot = await removeRetiredWhisperHubCache({ homeDir: home2, id: 'models--Systran--faster-whisper-base', platform: 'linux' });
  assert.equal(refusedRoot.code, 'RETIRED_WHISPER_CACHE_REFUSED');
  assert.equal(fs.existsSync(path.join(realHub, 'models--Systran--faster-whisper-base', 'blobs', 'abc')), true);
});

test('the hub allowlist holds only exact faster-whisper repo names', () => {
  assert.equal(RETIRED_WHISPER_HUB_REPO_NAMES.length, 10);
  for (const name of RETIRED_WHISPER_HUB_REPO_NAMES) {
    assert.match(name, /^models--(?:Systran|guillaumekln)--faster-whisper-(?:tiny|base|small|medium|large-v3)$/);
  }
});

test('upgrade from a Whisper-era profile: runtime and app-owned models go, user data and the legacy Linux CUDA 12 tree stay', async (t) => {
  const { managedLinuxCudaRuntimeExists } = require('../../src/main-process/linux-cuda-runtime-helpers');
  const { getDiarizationAvailability, getSummaryAvailability } = require('../../src/ai-addon-state');
  const root = makeTemp(t);
  const { userData, home, cudaWindows, hub } = buildProfile(root);
  // Whisper-era settings and an MLX Whisper download (written on macOS).
  writeFile(path.join(userData, 'settings.json'), JSON.stringify({ transcription: { activeEngine: 'whisper', whisper: { modelSize: 'small' } } }));
  const mlx = path.join(home, 'Library', 'Caches', 'avanevis', 'mlx_models');
  writeFile(path.join(mlx, 'whisper-small-mlx', 'weights.npz'), 'm'.repeat(300));
  writeFile(path.join(mlx, 'parakeet-tdt-0.6b-v3', 'model.safetensors'), 'parakeet-mlx');
  const protectedBefore = snapshotProtected(userData);
  const settingsBefore = fs.readFileSync(path.join(userData, 'settings.json'), 'utf8');
  const hubBefore = snapshotTree(hub);
  const linuxReady = { installed: true, statusCode: 'ready', deviceAvailable: true, runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda12' };
  // Since H-7 the managed CUDA 12 tree gates only legacy (pre-H-6) CUDA 12
  // Summaries & Chat installs; Speaker ID uses the NVIDIA driver directly.
  const linuxGateBefore = [
    getDiarizationAvailability('linux', 'x64', { cudaStatus: linuxReady }),
    getSummaryAvailability('linux', 'x64', { cudaStatus: linuxReady, runtimeCudaMajor: 12 }),
  ];
  assert.equal(linuxGateBefore[0].supported, false);
  assert.equal(linuxGateBefore[1].supported, true);
  assert.equal(managedLinuxCudaRuntimeExists(userData), true);

  // First launch after upgrade on the platform that wrote each artifact.
  const linuxReport = await cleanupRetiredWhisperArtifacts({ userDataDir: userData, homeDir: home, platform: 'linux' });
  const macReport = await cleanupRetiredWhisperArtifacts({ userDataDir: userData, homeDir: home, platform: 'darwin' });

  assert.deepEqual([...linuxReport.errors, ...linuxReport.refused, ...macReport.errors, ...macReport.refused], []);
  assert.equal(fs.existsSync(cudaWindows), false);
  assert.equal(fs.existsSync(path.join(mlx, 'whisper-small-mlx')), false);
  assert.equal(fs.readFileSync(path.join(mlx, 'parakeet-tdt-0.6b-v3', 'model.safetensors'), 'utf8'), 'parakeet-mlx');
  assert.deepEqual(snapshotProtected(userData), protectedBefore);
  assert.equal(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'), settingsBefore);
  assert.deepEqual(snapshotTree(hub), hubBefore);

  // The Whisper cleanup never touches the managed Linux tree; legacy CUDA 12 Summaries & Chat still admit against it.
  assert.equal(managedLinuxCudaRuntimeExists(userData), true);
  assert.deepEqual([
    getDiarizationAvailability('linux', 'x64', { cudaStatus: linuxReady }),
    getSummaryAvailability('linux', 'x64', { cudaStatus: linuxReady, runtimeCudaMajor: 12 }),
  ], linuxGateBefore);

  // The shared hub folders are offered for explicit removal, not deleted.
  const listed = await listRetiredWhisperHubCaches({ homeDir: home, platform: 'linux' });
  assert.deepEqual(listed.items.map((entry) => entry.id), ['models--Systran--faster-whisper-small']);

  // A second launch is a no-op.
  const again = await cleanupRetiredWhisperArtifacts({ userDataDir: userData, homeDir: home, platform: 'darwin' });
  assert.deepEqual(again, { removed: [], refused: [], errors: [], kept: [], freedBytes: 0, stopped: false });
});

test('listRetiredWhisperHubCaches skips an unreadable folder instead of hiding valid siblings', async (t) => {
  const root = makeTemp(t);
  const { home, hub } = buildProfile(root);
  const baseRepo = path.join(hub, 'models--Systran--faster-whisper-base');
  writeFile(path.join(baseRepo, 'blobs', 'b1'), 'b'.repeat(120));
  const realBaseRepo = path.join(await fs.promises.realpath(hub), path.basename(baseRepo));
  const wrappedFs = {
    promises: {
      ...fs.promises,
      async lstat(target) {
        if (path.resolve(target) === path.resolve(realBaseRepo)) {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return fs.promises.lstat(target);
      },
    },
  };
  const listed = await listRetiredWhisperHubCaches({ homeDir: home, platform: 'linux', fsModule: wrappedFs });
  assert.equal(listed.refusedReason, null);
  assert.deepEqual(listed.items.map((item) => item.id), ['models--Systran--faster-whisper-small']);
});

test('removeRetiredWhisperHubCache re-verifies after measureTree and refuses a symlink swap (TOCTOU)', async (t) => {
  const root = makeTemp(t);
  const { home, hub } = buildProfile(root);
  const outside = path.join(root, 'outside-protected');
  writeFile(path.join(outside, 'secret.txt'), 'keep');
  const repoDir = path.join(hub, 'models--Systran--faster-whisper-small');
  const realRepoDir = await fs.promises.realpath(repoDir);
  let swapped = false;
  const wrappedFs = {
    promises: {
      ...fs.promises,
      async readdir(target, options) {
        const result = await fs.promises.readdir(target, options);
        if (!swapped && path.resolve(target) === path.resolve(realRepoDir)) {
          swapped = true;
          fs.rmSync(realRepoDir, { recursive: true, force: true });
          fs.symlinkSync(outside, realRepoDir, process.platform === 'win32' ? 'junction' : 'dir');
        }
        return result;
      },
    },
  };
  const result = await removeRetiredWhisperHubCache({
    homeDir: home,
    id: 'models--Systran--faster-whisper-small',
    platform: 'linux',
    fsModule: wrappedFs,
  });
  assert.equal(swapped, true);
  assert.equal(result.success, false);
  assert.equal(result.code, 'RETIRED_WHISPER_CACHE_REFUSED');
  assert.equal(fs.existsSync(path.join(outside, 'secret.txt')), true, 'outside target must remain untouched');
});
