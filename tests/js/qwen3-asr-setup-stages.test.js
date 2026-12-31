'use strict';

// Every stage and exit of a Qwen3-ASR set-up, with small files in real folders, on each supported computer.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const catalog = require('../../src/main/qwen3-asr-catalog');
const runtime = require('../../src/main/qwen3-asr-runtime');
const helpers = require('../../src/ai-addon/download-helpers');
const { downloadKept } = require('../../src/ai-addon/download-parts');
const { listParts, serveFiles } = require('./fixtures/range-source');

const GIB = 1024 ** 3;
const CANCELLED = 'AI_ADDON_SETUP_CANCELLED';
const QUIT = 'QUIT_IN_PROGRESS';
const MODEL = catalog.getQwen3AsrModelSpec('qwen3-asr-0.6b');
const TARGETS = [
  { platform: 'win32', arch: 'x64', device: 'cpu', runtimeId: 'crispasr-win-x64-cpu-avx2-v0.8.61' },
  { platform: 'linux', arch: 'x64', device: 'cpu', runtimeId: 'crispasr-linux-x64-cpu-avx2-v0.8.61' },
  { platform: 'darwin', arch: 'arm64', device: 'metal', runtimeId: 'crispasr-macos-arm64-metal-v0.8.61' },
];
const LINUX = TARGETS[1];

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const WEIGHTS = 'w'.repeat(60);
const TOKENS = 't'.repeat(20);
const ARCHIVE = 'a'.repeat(20);
const EXE = 'program';
const FILES = [['weights.gguf', WEIGHTS], ['extra/tokens.txt', TOKENS]].map(([file, text]) => ({ path: file, sizeBytes: text.length, sha256: sha256(text) }));

/** The set-up module with small files in its catalog. `faked` changes what it sees. */
function loadSetup(faked) {
  const file = require.resolve('../../src/main/qwen3-asr-setup');
  const original = require.cache[file];
  const { getQwen3AsrModelSpec: spec } = catalog;
  const { resolveQwen3AsrDeviceAdmission: admit, detectCpuAvx2SupportAsync: detect } = runtime;
  const { isAllowedDownloadUrl: allowed } = helpers;
  try {
    catalog.getQwen3AsrModelSpec = (id) => (spec(id) ? { ...spec(id), files: FILES } : null);
    runtime.resolveQwen3AsrDeviceAdmission = (options) => {
      faked.admissions.push(options);
      const result = admit(options);
      const relative = result.runtime?.executableRelativePath;
      return result.ok ? { ...result, runtime: { ...result.runtime, sizeBytes: ARCHIVE.length, sha256: sha256(ARCHIVE),
        extractedSha256: sha256(JSON.stringify([[relative, sha256(EXE)]])), ...faked.runtime } } : result;
    };
    runtime.detectCpuAvx2SupportAsync = async (options) => { faked.detected.push(options); return true; };
    helpers.isAllowedDownloadUrl = (url) => allowed(url) && !(faked.refused && url.includes(faked.refused));
    delete require.cache[file];
    return require(file);
  } finally {
    if (original) require.cache[file] = original; else delete require.cache[file];
    catalog.getQwen3AsrModelSpec = spec;
    Object.assign(runtime, { resolveQwen3AsrDeviceAdmission: admit, detectCpuAvx2SupportAsync: detect });
    helpers.isAllowedDownloadUrl = allowed;
  }
}

/** Every file below `dir` with its text; an empty folder is listed as itself. */
function treeOf(dir, base = dir, found = {}) {
  const entries = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [];
  const name = (full) => path.relative(base, full).split(path.sep).join('/');
  if (!entries.length && dir !== base) found[`${name(dir)}/`] = '';
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) treeOf(full, base, found);
    else found[name(full)] = entry.isSymbolicLink() ? 'link' : fs.readFileSync(full, 'utf8');
  }
  return found;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/**
 * A set-up on `target`. `log` lists what happened; `at` maps a line of the log to something to do at that moment.
 * `faked` has: free (bytes on the disk), refused (part of a URL), runtime (fields of the runtime), rename, chmod.
 */
function createSetup(t, target, { at = {}, faked = {}, ...options } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-stages-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const userDataDir = path.join(root, 'user-data');
  fs.mkdirSync(userDataDir);
  Object.assign(faked, { admissions: [], detected: [], renames: [], chmods: [], required: 0 });
  const { setupQwen3Asr } = loadSetup(faked);
  const spec = { ...catalog.loadQwen3AsrLock().runtimes[target.runtimeId], ...faked.runtime };
  const places = {
    model: runtime.getQwen3AsrModelDir(userDataDir, MODEL.id, MODEL.revision),
    runtime: runtime.getQwen3AsrRuntimeDir(userDataDir, target.runtimeId),
    stage: path.join(runtime.getQwen3AsrStagingRoot(userDataDir), 'op-1'),
  };
  const short = (file) => path.relative(userDataDir, file).split(path.sep).join('/');
  const log = [];
  const progress = [];
  const controller = new AbortController();
  const state = { quit: false, checks: 0, stopAtCheck: 0, how: QUIT, seenAtCheck: '' };
  const note = (line) => { log.push(line); at[line]?.({ controller, state, places }); };
  const fsModule = { ...fs,
    statfsSync: () => ({ bsize: 1, bavail: faked.free ?? 1e6 }),
    chmodSync: (file, mode) => { faked.chmods.push([short(file), mode]); if (faked.chmod) faked.chmod(); },
    renameSync(from, to) {
      if (faked.rename) faked.rename(from, to);
      fs.renameSync(from, to);
      if (!from.endsWith('.tmp')) faked.renames.push(`${short(from)} > ${short(to)}`);
    } };
  const run = (more = {}) => setupQwen3Asr({
    userDataDir, modelId: MODEL.id, platform: target.platform, arch: target.arch, cpuSupportsAvx2: true,
    totalRamBytes: 16 * GIB, freeRamBytes: 8 * GIB, operationId: 'op-1', cancelSignal: controller.signal, fsModule,
    isQuitCommitted: () => {
      state.checks += 1;
      if (state.checks === state.stopAtCheck) {
        state.seenAtCheck = log.at(-1) || 'start';
        if (state.how === QUIT) state.quit = true; else controller.abort();
      }
      return state.quit;
    },
    onProgress: (event) => { progress.push(event); note(`${event.phase} ${event.downloadedBytes}/${event.totalBytes} ${event.percent}%`); },
    downloader: async ({ destinationPath }) => {
      const name = path.basename(destinationPath);
      fs.writeFileSync(destinationPath, { 'weights.gguf': WEIGHTS, 'tokens.txt': TOKENS }[name] || ARCHIVE);
      note(`got ${name}`);
      return {};
    },
    extractor: async (archive, folder, type, { cancelSignal }) => {
      assert.deepEqual([fs.readFileSync(archive, 'utf8'), fs.readdirSync(folder), type, cancelSignal === controller.signal], [ARCHIVE, [], spec.archiveType, true]);
      write(path.join(folder, ...spec.executableRelativePath.split('/')), EXE);
      note('unpacked');
    },
    runPromotion: async ({ cancelSignal, onWaiting, action }) => {
      assert.equal(cancelSignal, controller.signal);
      onWaiting();
      note('turn');
      await action();
    },
    runSmokeValidation: async ({ modelDir, executablePath, modelId, device, cancelSignal }) => {
      assert.deepEqual([modelId, device, cancelSignal === controller.signal], [MODEL.id, target.device, true]);
      assert.equal(fs.readFileSync(path.join(modelDir, 'extra', 'tokens.txt'), 'utf8'), TOKENS);
      assert.equal(fs.readFileSync(executablePath, 'utf8'), EXE);
      note(`tried ${[modelDir, executablePath].map((file) => (short(file).includes('staging/') ? 'staged' : 'installed'))}`);
    },
    ...options, ...more,
  });
  /** What a finished install holds, without the staging folder. */
  const installed = (parts = ['model', 'runtime']) => ({
    ...(parts.includes('model') ? {
      [`${short(places.model)}/weights.gguf`]: WEIGHTS, [`${short(places.model)}/extra/tokens.txt`]: TOKENS,
      [`${short(places.model)}/install.json`]: `${JSON.stringify({ schemaVersion: 1, modelId: MODEL.id, revision: MODEL.revision, files: FILES }, null, 2)}\n`,
    } : {}),
    ...(parts.includes('runtime') ? {
      [`${short(places.runtime)}/extract/${spec.executableRelativePath}`]: EXE,
      [`${short(places.runtime)}/install.json`]: `${JSON.stringify({ schemaVersion: 1, runtimeId: target.runtimeId, archiveFileName: spec.fileName,
        archiveSha256: sha256(ARCHIVE), executableRelativePath: spec.executableRelativePath,
        extractedFiles: [{ path: spec.executableRelativePath, sizeBytes: EXE.length, sha256: sha256(EXE) }] }, null, 2)}\n`,
    } : {}),
  });
  return { root, userDataDir, places, spec, faked, log, progress, controller, state, run, short, installed, tree: () => treeOf(userDataDir),
    /** Write parts of a finished install. `damaged` parts keep a marker and lose their check. */
    seed(parts, damaged = []) {
      for (const [file, text] of Object.entries(installed(parts))) write(path.join(userDataDir, ...file.split('/')), text);
      if (damaged.includes('model')) write(path.join(places.model, 'weights.gguf'), 'v'.repeat(60));
      if (damaged.includes('runtime')) write(path.join(places.runtime, 'install.json'), '{}');
      for (const part of damaged) write(path.join(places[part], 'marker.txt'), 'old');
    } };
}

const STAGING = 'ai-addons/staging/qwen3-asr/';
/** The staging folder of the set-up is removed; the empty folder that held it stays. */
const left = (tree) => ({ ...tree, [STAGING]: '' });

/** The log of a set-up that installs the `missing` parts. */
function stepsOf(setup, missing = ['model', 'runtime']) {
  const model = missing.includes('model');
  const program = missing.includes('runtime');
  const total = (model ? 80 : 0) + (program ? 20 : 0);
  const percent = (done) => `${Math.round((done / total) * 85)}%`;
  return [
    ...(model ? [`downloading-model 0/${total} 0%`, 'got weights.gguf', `downloading-model 60/${total} ${percent(60)}`, 'got tokens.txt'] : []),
    ...(program ? [`downloading-runtime ${total - 20}/${total} ${percent(total - 20)}`, `got ${setup.spec.fileName}`, `extracting-runtime ${total}/${total} 90%`, 'unpacked'] : []),
    `waiting-for-promotion ${total}/${total} 94%`, 'turn', `tried ${model ? 'staged' : 'installed'},${program ? 'staged' : 'installed'}`,
    `finalizing ${total}/${total} 96%`, `ready ${total}/${total} 100%`,
  ];
}
const PARTS = [['model', 'runtime'], ['model'], ['runtime'], []];

test('a set-up installs what is missing or damaged, in order, and leaves only the new install', async (t) => {
  for (const target of TARGETS) {
    for (const missing of PARTS) {
      for (const old of [false, true]) {
        const setup = createSetup(t, target);
        const valid = ['model', 'runtime'].filter((part) => !missing.includes(part));
        setup.seed(old ? ['model', 'runtime'] : valid, old ? missing : []);
        const { places, spec, short } = setup;
        const label = `${target.platform} ${missing} ${old}`;
        assert.deepEqual(await setup.run(), {
          ok: true, engine: 'qwen3-asr', modelId: MODEL.id, revision: MODEL.revision, runtimeId: target.runtimeId, device: target.device,
          modelDir: places.model, runtimeDir: places.runtime, executablePath: path.join(places.runtime, 'extract', ...spec.executableRelativePath.split('/')),
        });
        assert.deepEqual(setup.log, stepsOf(setup, missing), label);
        // With nothing to install, no staging folder is made.
        assert.deepEqual(setup.tree(), missing.length ? left(setup.installed()) : setup.installed(), label);
        assert.deepEqual(setup.faked.renames, missing.flatMap((part) => [
          ...(old ? [`${short(places[part])} > ${short(places[part])}.backup-op-1`] : []), `${short(places.stage)}/${part} > ${short(places[part])}`,
        ]), label);
        assert.deepEqual(setup.faked.chmods, missing.includes('runtime') ? [[`${short(places.stage)}/runtime/extract/${spec.executableRelativePath}`, 0o755]] : []);
      }
    }
  }
});

test('a finished set-up removes the runtimes of other versions and nothing else', async (t) => {
  const others = ['crispasr-linux-x64-cuda13-v0.8.61', 'crispasr-linux-x64-cpu-avx2', 'my-notes-v0.8.60'];
  const older = ['crispasr-linux-x64-cpu-avx2-v0.8.60', 'crispasr-linux-x64-cuda13-v0.8.60'];
  const setup = createSetup(t, LINUX);
  setup.seed(['model']);
  const runtimes = path.dirname(setup.places.runtime);
  for (const name of [...others, ...older]) write(path.join(runtimes, name, 'extract', 'program'), EXE);
  const linked = path.join(setup.root, 'elsewhere');
  write(path.join(linked, 'keep.txt'), 'keep');
  await setup.run();
  assert.deepEqual(fs.readdirSync(runtimes).sort(), [...others, LINUX.runtimeId].sort());

  // A link in the place of an older runtime is left alone, and so is what it points to.
  fs.symlinkSync(linked, path.join(runtimes, older[0]), 'junction');
  assert.equal((await setup.run()).ok, true);
  assert.deepEqual(treeOf(linked), { 'keep.txt': 'keep' });

  // A set-up that fails keeps the older runtime.
  const failed = createSetup(t, LINUX, { runSmokeValidation: async () => { throw new Error('no'); } });
  write(path.join(path.dirname(failed.places.runtime), older[1], 'extract', 'program'), EXE);
  await assert.rejects(() => failed.run());
  assert.deepEqual(fs.readdirSync(path.dirname(failed.places.runtime)), [older[1]]);
});

test('one set-up asks our copy once when it cannot be reached, and the next set-up asks it again', async (t) => {
  const { SOURCE_UNREACHABLE } = require('../../src/ai-addon/download-request-failure');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const asked = [];
    const setup = createSetup(t, LINUX);
    await setup.run({ downloader: async ({ url, destinationPath }) => {
      const name = path.basename(destinationPath);
      const isOurs = url.startsWith('https://huggingface.co/avanevis/');
      asked.push(`${isOurs ? 'ours' : 'other'} ${name}`);
      if (isOurs) throw Object.assign(new Error('could not connect'), { failureCode: SOURCE_UNREACHABLE });
      fs.writeFileSync(destinationPath, { 'weights.gguf': WEIGHTS, 'tokens.txt': TOKENS }[name] || ARCHIVE);
      return {};
    } });
    assert.deepEqual(asked, ['ours weights.gguf', 'other weights.gguf', 'other tokens.txt', `other ${setup.spec.fileName}`]);
    assert.deepEqual(setup.tree(), left(setup.installed()));
  }
});

test('progress carries the names, the bytes over all files and the speed that a download reports', async (t) => {
  const setup = createSetup(t, LINUX);
  const reports = [
    { downloadedBytes: 10, downloaded: 99, speedBytesPerSec: 5, etaSeconds: 4 }, { downloaded: 15, speedBytesPerSec: 0 }, { downloaded: 9999, etaSeconds: 0 },
    undefined, { downloaded: -3, speedBytesPerSec: NaN, etaSeconds: Infinity }, { downloaded: 'x' },
  ];
  await setup.run({ downloader: async ({ onProgress, destinationPath, ...rest }) => {
    for (const report of reports) onProgress(report);
    const name = path.basename(destinationPath);
    const text = { 'weights.gguf': WEIGHTS, 'tokens.txt': TOKENS }[name] || ARCHIVE;
    assert.deepEqual([rest.expectedSizeBytes, rest.expectedSha256, rest.cancelSignal === setup.controller.signal, typeof rest.fsModule.renameSync], [text.length, sha256(text), true, 'function']);
    fs.writeFileSync(destinationPath, text);
  } });
  const model = { feature: 'transcription', engine: 'qwen3-asr', phase: 'downloading-model', modelId: MODEL.id, message: `Downloading ${MODEL.displayName}…`, totalBytes: 100 };
  const program = { ...model, runtimeId: LINUX.runtimeId };
  const download = (names, start) => [[start], [start + 10, { speedBytesPerSec: 5, etaSeconds: 4 }], [start + 15, { speedBytesPerSec: 0 }],
    [100, { etaSeconds: 0 }], [start], [start], [start]].map(([bytes, more]) => ({ ...names, downloadedBytes: bytes, percent: Math.round((bytes / 100) * 85), ...more }));
  const last = (phase, percent, message) => ({ ...program, phase, percent, message, downloadedBytes: 100 });
  assert.deepEqual(setup.progress, [
    ...download(model, 0), ...download(model, 60),
    ...download({ ...program, phase: 'downloading-runtime', message: 'Downloading Qwen3-ASR runtime…' }, 80),
    last('extracting-runtime', 90, 'Extracting Qwen3-ASR runtime…'),
    last('waiting-for-promotion', 94, 'Waiting for active AI work to finish before finalizing Qwen3-ASR…'),
    last('finalizing', 96, 'Finalizing Qwen3-ASR installation…'),
    last('ready', 100, `${MODEL.displayName} is ready.`),
  ]);
});

test('a set-up without a queue, an operation id, a quit check or a progress listener still installs', async (t) => {
  const setup = createSetup(t, LINUX);
  let stage;
  await setup.run({ runPromotion: null, operationId: null, isQuitCommitted: null, onProgress: null,
    runSmokeValidation: async ({ modelDir }) => { stage = path.basename(path.dirname(modelDir)); } });
  assert.match(stage, /^[0-9a-f]{8}-[0-9a-f-]{27}$/);
  assert.deepEqual(setup.tree(), left(setup.installed()));
  assert.deepEqual(setup.log, ['got weights.gguf', 'got tokens.txt', `got ${setup.spec.fileName}`, 'unpacked']);

  const noisy = createSetup(t, LINUX, { runPromotion: null, onProgress: () => { throw new Error('listener'); } });
  await noisy.run();
  assert.deepEqual(noisy.tree(), left(noisy.installed()));
});

test('the processor is looked at only when the caller does not say what it supports', async (t) => {
  for (const [cpuSupportsAvx2, detected, used] of [[undefined, 1, true], [true, 0, true], [false, 0, false]]) {
    const setup = createSetup(t, LINUX);
    const more = { cpuSupportsAvx2, device: 'cpu', runSmokeValidation: async () => {}, downloader: async () => { throw new Error('far enough'); } };
    await assert.rejects(setup.run(more), /far enough/);
    assert.deepEqual(setup.faked.detected, detected ? [{ platform: 'linux', arch: 'x64' }] : []);
    assert.deepEqual(setup.faked.admissions, [{ requestedDevice: 'cpu', platform: 'linux', arch: 'x64', hasCuda13: false, cpuSupportsAvx2: used }]);
  }
});

test('a set-up that may not start downloads and changes nothing', async (t) => {
  const link = (setup, folder) => {
    const outside = path.join(setup.root, 'outside');
    write(path.join(outside, 'mine.txt'), 'mine');
    fs.mkdirSync(path.dirname(folder), { recursive: true });
    fs.symlinkSync(outside, folder, 'junction');
  };
  for (const [name, options, expected, prepare] of [
    ['store', { distributionMode: 'store' }, { code: 'STORE_RUNTIME_DOWNLOAD_DISABLED' }],
    ['no folder', { userDataDir: '' }, { code: 'QWEN3_ASR_SETUP_INVALID', message: 'userDataDir is required for Qwen3-ASR setup.' }],
    ['model', { modelId: 'other' }, { code: 'QWEN3_ASR_SELECTION_UNAVAILABLE', message: 'Unknown Qwen3-ASR model "other".' }],
    ['device', { device: 'cuda' }, { message: /CUDA/ }],
    ['memory', { modelId: 'qwen3-asr-1.7b', totalRamBytes: 8 * GIB }, { code: 'QWEN3_ASR_INSUFFICIENT_MEMORY', message: 'Qwen3-ASR 1.7B needs more than 8 GB of RAM on CPU (or an NVIDIA CUDA 13 GPU). Use Qwen3-ASR 0.6B instead.' }],
    ['linked model', {}, { code: 'QWEN3_ASR_SETUP_INVALID' }, (setup) => link(setup, setup.places.model)],
    ['linked runtime', {}, { code: 'QWEN3_ASR_SETUP_INVALID' }, (setup) => link(setup, setup.places.runtime)],
    ['linked staging', {}, { code: 'QWEN3_ASR_SETUP_INVALID' }, (setup) => link(setup, path.dirname(setup.places.stage))],
  ]) {
    const setup = createSetup(t, LINUX);
    prepare?.(setup);
    const before = setup.tree();
    await assert.rejects(setup.run(options), expected, name);
    assert.deepEqual([setup.log, setup.tree()], [[], before], name);
    if (prepare) assert.deepEqual(treeOf(path.join(setup.root, 'outside')), { 'mine.txt': 'mine' });
  }
});

test('the free space that a set-up asks for counts only the parts it downloads', async (t) => {
  for (const [missing, required] of [[PARTS[0], 150], [PARTS[1], 92], [PARTS[2], 58], [PARTS[3], 0]]) {
    for (const free of required ? [required - 1, required] : [0]) {
      const setup = createSetup(t, LINUX, { faked: { free } });
      setup.seed(PARTS[0].filter((part) => !missing.includes(part)));
      const before = setup.tree();
      if (free < required) {
        await assert.rejects(setup.run(), { code: 'INSUFFICIENT_DISK_SPACE', requiredBytes: required, message: new RegExp(`${MODEL.displayName.replace(/[()]/g, '\\$&')} setup`) });
        assert.deepEqual([setup.log, setup.tree()], [[], before]);
      } else {
        await setup.run();
        assert.equal(setup.log.at(-1).startsWith('ready'), true);
      }
    }
  }
});

test('a cancel while an installed model is checked is a cancel, not low disk space', async (t) => {
  const setup = createSetup(t, LINUX);
  setup.seed(['model', 'runtime']);
  const fsModule = { ...fs, statfsSync: () => ({ bsize: 1, bavail: 1 }),
    createReadStream: (...args) => { setup.controller.abort(); return fs.createReadStream(...args); } };
  await assert.rejects(setup.run({ fsModule }), { code: CANCELLED });
  assert.equal(setup.controller.signal.aborted, true);
  assert.deepEqual(setup.tree(), setup.installed());
});

test('quitting or cancelling at any check ends the set-up there and keeps the older install', async (t) => {
  for (const target of TARGETS) {
    for (const how of [QUIT, CANCELLED]) {
      const seen = [];
      for (let check = 1; ; check += 1) {
        const setup = createSetup(t, target);
        setup.seed(['model', 'runtime'], ['model', 'runtime']);
        Object.assign(setup.state, { stopAtCheck: check, how });
        const before = setup.tree();
        const error = await setup.run().then(() => null, (reason) => reason);
        if (!error) break;
        assert.equal(error.code, how, `${check}`);
        assert.equal(setup.state.checks, check);
        assert.equal(setup.log.at(-1) || 'start', setup.state.seenAtCheck, 'nothing happens after the check');
        assert.deepEqual(setup.tree(), check === 1 ? before : left(before));
        seen.push(setup.state.seenAtCheck);
      }
      assert.deepEqual(seen, ['start', 'start', 'got weights.gguf', 'got tokens.txt', 'unpacked', 'turn', 'tried staged,staged'], `${target.platform} ${how}`);
    }
  }
});

test('a cancel during a download or while unpacking wins over what it left behind', async (t) => {
  const lastLine = (setup) => ({
    'weights.gguf': 'downloading-model 0/100 0%', 'tokens.txt': 'downloading-model 60/100 51%', [setup.spec.fileName]: 'downloading-runtime 80/100 68%',
  });
  for (const target of TARGETS) {
    for (const stopped of ['weights.gguf', 'tokens.txt', 'archive', 'unpack']) {
      const setup = createSetup(t, target);
      setup.seed(['model', 'runtime'], ['model', 'runtime']);
      const before = setup.tree();
      const name = stopped === 'archive' ? setup.spec.fileName : stopped;
      const options = stopped === 'unpack' ? { extractor: async () => { setup.controller.abort(); } } : {
        downloader: async ({ destinationPath }) => {
          const file = path.basename(destinationPath);
          if (file === name) setup.controller.abort();
          fs.writeFileSync(destinationPath, file === name ? 'part' : { 'weights.gguf': WEIGHTS, 'tokens.txt': TOKENS }[file]);
        },
      };
      await assert.rejects(setup.run(options), { code: CANCELLED });
      assert.equal(setup.log.at(-1), stopped === 'unpack' ? 'extracting-runtime 100/100 90%' : lastLine(setup)[name]);
      assert.deepEqual(setup.tree(), left(before));
    }
  }
});

test('a stage that fails keeps the older install and removes the staging folder', async (t) => {
  const boom = new Error('boom');
  const gives = (name, text, result) => async ({ destinationPath }) => {
    const file = path.basename(destinationPath);
    const bytes = { 'weights.gguf': WEIGHTS, 'tokens.txt': TOKENS }[file] || ARCHIVE;
    fs.writeFileSync(destinationPath, name === file || (name === 'archive' && bytes === ARCHIVE) ? text : bytes);
    return result;
  };
  const unpacks = (files, after = () => {}) => async (_archive, folder) => {
    for (const [file, text] of Object.entries(files)) write(path.join(folder, ...file.split('/')), text);
    after(folder);
  };
  const exe = catalog.loadQwen3AsrLock().runtimes[LINUX.runtimeId].executableRelativePath;
  const MODEL_BAD = 'QWEN3_ASR_ARTIFACT_INVALID';
  const BAD = 'QWEN3_ASR_RUNTIME_INVALID';
  const [FIRST, SECOND, PROGRAM, UNPACK] = ['downloading-model 0/100 0%', 'downloading-model 60/100 51%', 'downloading-runtime 80/100 68%', 'extracting-runtime 100/100 90%'];
  for (const [name, options, expected, last, faked] of [
    ['model URL', {}, { code: 'QWEN3_ASR_URL_DISALLOWED', message: /^Download URL is not on the allowlist: .*tokens\.txt$/ }, 'got weights.gguf', { refused: 'tokens.txt' }],
    ['runtime URL', {}, { code: 'QWEN3_ASR_URL_DISALLOWED', message: /^Runtime download URL/ }, 'got tokens.txt', { refused: 'github.com' }],
    ['download', { downloader: async () => { throw boom; } }, boom, FIRST],
    ['model size', { downloader: gives('tokens.txt', 'short') }, { code: MODEL_BAD, message: /extra\/tokens\.txt size mismatch \(5 vs 20\)/ }, SECOND],
    ['model hash', { downloader: gives('tokens.txt', 'x'.repeat(20)) }, { code: MODEL_BAD, message: /extra\/tokens\.txt failed SHA-256/ }, SECOND],
    ['model hash claim', { downloader: gives('weights.gguf', 'x'.repeat(60), { verifiedSha256: sha256('x'.repeat(60)) }) }, { code: MODEL_BAD, message: /weights\.gguf failed SHA-256/ }, FIRST],
    ['archive size', { downloader: gives('archive', 'short') }, { code: BAD, message: /archive size mismatch \(5 vs 20\)/ }, PROGRAM],
    ['archive hash', { downloader: gives('archive', 'x'.repeat(20)) }, { code: BAD, message: /archive failed SHA-256/ }, PROGRAM],
    ['unpack', { extractor: async () => { throw boom; } }, boom, UNPACK],
    ['no program', { extractor: unpacks({ 'readme.txt': 'x' }) }, { code: BAD, message: `Extracted Qwen3-ASR runtime archive is missing ${exe}.` }, UNPACK],
    ['program outside', { extractor: unpacks({ '../../elsewhere': EXE }) }, { code: BAD, message: 'Extracted Qwen3-ASR runtime archive is missing ../../elsewhere.' }, UNPACK, { runtime: { executableRelativePath: '../../elsewhere' } }],
    ['other files', { extractor: unpacks({ [exe]: EXE, 'more.txt': 'x' }) }, { code: BAD, message: /inventory does not match/ }, UNPACK],
    ['no smoke test', { runSmokeValidation: null }, { code: 'QWEN3_ASR_SETUP_INVALID', message: 'Qwen3-ASR setup requires smoke validation.' }, 'turn'],
    ['smoke test', { runSmokeValidation: async () => { throw boom; } }, boom, 'turn'],
    ['queue', { runPromotion: async () => { throw boom; } }, boom, 'unpacked'],
  ]) {
    const setup = createSetup(t, LINUX, { faked });
    setup.seed(['model', 'runtime'], ['model', 'runtime']);
    const before = setup.tree();
    await assert.rejects(setup.run(options), expected, name);
    assert.equal(setup.log.at(-1), last, name);
    assert.deepEqual(setup.tree(), left(before), name);
  }
});

test('an unpacked folder that was swapped for a link is refused before anything in it is read', async (t) => {
  const setup = createSetup(t, LINUX);
  const outside = path.join(setup.root, 'outside');
  write(path.join(outside, ...setup.spec.executableRelativePath.split('/')), EXE);
  const before = treeOf(outside);
  await assert.rejects(setup.run({ extractor: async (archive, folder) => {
    fs.rmdirSync(folder);
    fs.symlinkSync(outside, folder, 'junction');
  } }), { code: 'QWEN3_ASR_RUNTIME_INVALID', message: 'Refusing to traverse a symbolic link or junction.' });
  assert.deepEqual([setup.faked.chmods, treeOf(outside), setup.tree()], [[], before, left({})]);
});

test('a file check that the downloader already did is not repeated, and a program that cannot be marked still installs', async (t) => {
  const setup = createSetup(t, LINUX, { faked: { chmod: () => { throw new Error('not here'); } } });
  // The downloader vouches for the pinned hash, so other bytes of the right size pass.
  await setup.run({ downloader: async ({ destinationPath, expectedSizeBytes, expectedSha256 }) => {
    const name = path.basename(destinationPath);
    fs.writeFileSync(destinationPath, { 'tokens.txt': TOKENS }[name] || 'y'.repeat(expectedSizeBytes));
    return { verifiedSha256: expectedSha256 };
  }, extractor: async (_archive, folder) => write(path.join(folder, ...setup.spec.executableRelativePath.split('/')), EXE) });
  assert.equal(fs.readFileSync(path.join(setup.places.model, 'weights.gguf'), 'utf8'), 'y'.repeat(60));
  assert.equal(setup.faked.chmods.length, 1);
});

test('the size of a download is read without following links, where the file system can', async (t) => {
  const setup = createSetup(t, LINUX);
  const only = (name) => ({ ...fs, [name]: (file, ...rest) => {
    if (/weights\.gguf$|crispasr-.*\.gz$/.test(file) && fs.existsSync(file)) throw new Error(`${name} was used`);
    return fs[name](file, ...rest);
  } });
  await setup.run({ fsModule: only('statSync') });
  assert.deepEqual(setup.tree(), left(setup.installed()));

  const without = createSetup(t, LINUX);
  await assert.rejects(without.run({ fsModule: { ...only('statSync'), lstatSync: undefined } }), /statSync was used/);
  assert.equal(without.log.at(-1), 'got weights.gguf');
});

test('a queue that fails after the install is finished leaves the new install in place', async (t) => {
  const setup = createSetup(t, LINUX);
  setup.seed(['model', 'runtime'], ['model', 'runtime']);
  await assert.rejects(setup.run({ runPromotion: async ({ action }) => { await action(); throw new Error('late'); } }), /late/);
  assert.deepEqual(setup.tree(), left(setup.installed()));
});

test('when a folder cannot move into place, both older parts return', async (t) => {
  for (const target of TARGETS) {
    for (const missing of PARTS.slice(0, 3)) {
      for (const broken of missing) {
        for (const old of [false, true]) {
          const faked = {};
          const setup = createSetup(t, target, { faked });
          setup.seed(old ? PARTS[0] : PARTS[0].filter((part) => !missing.includes(part)), old ? missing : []);
          const before = setup.tree();
          const { places, short } = setup;
          faked.rename = (from) => { if (from === path.join(places.stage, broken)) throw new Error('the folder is held'); };
          await assert.rejects(setup.run(), /the folder is held/);
          const aside = (part) => (old ? [`${short(places[part])} > ${short(places[part])}.backup-op-1`] : []);
          const restore = (part) => (old ? [`${short(places[part])}.backup-op-1 > ${short(places[part])}`] : []);
          const takeBack = (part) => [`${short(places[part])} > ${short(places.stage)}/${part}`, ...restore(part)];
          const done = missing.slice(0, missing.indexOf(broken));
          const label = `${target.platform} ${missing} ${broken} ${old}`;
          assert.deepEqual(faked.renames, [
            ...done.flatMap((part) => [...aside(part), `${short(places.stage)}/${part} > ${short(places[part])}`]), ...aside(broken), ...restore(broken), ...done.flatMap(takeBack),
          ], label);
          const files = (tree) => Object.fromEntries(Object.entries(tree).filter(([name]) => !name.endsWith('/')));
          assert.deepEqual(files(setup.tree()), files(before), label);
        }
      }
    }
  }
});

const held = (code) => Object.assign(new Error('the folder is held'), { code });

test('a file or folder that Windows holds for a moment does not throw the download away', async (t) => {
  await Promise.all(['EPERM', 'EBUSY', 'EACCES'].map(async (code) => {
    const faked = {};
    const setup = createSetup(t, TARGETS[0], { faked });
    setup.seed(['model', 'runtime'], ['model', 'runtime']);
    const seen = new Set();
    faked.rename = (from, to) => { if (!seen.has(to)) { seen.add(to); throw held(code); } };
    assert.equal((await setup.run()).ok, true);
    assert.equal(seen.size, 6, 'two records, two older folders and two new ones');
    assert.deepEqual(setup.tree(), left(setup.installed()));
  }));
});

test('a folder that stays held ends the set-up, a cancel ends the wait, and both keep the older install', async (t) => {
  for (const cancelled of [false, true]) {
    const faked = {};
    const setup = createSetup(t, TARGETS[0], { faked });
    setup.seed(['model', 'runtime'], ['model', 'runtime']);
    const before = setup.tree();
    let tries = 0;
    faked.rename = (from) => {
      if (from !== path.join(setup.places.stage, 'runtime')) return;
      tries += 1;
      if (cancelled) setImmediate(() => setup.controller.abort());
      throw held('EPERM');
    };
    await assert.rejects(setup.run(), { code: cancelled ? CANCELLED : 'EPERM' });
    assert.equal(tries, cancelled ? 1 : 10);
    assert.deepEqual(setup.tree(), left(before));
  }
});

test('a paused set-up goes on where it stopped, in the model and in the runtime', async (t) => {
  const f = createSetup(t, LINUX);
  const server = await serveFiles(t, { 'weights.gguf': WEIGHTS, 'extra/tokens.txt': TOKENS, [f.spec.fileName]: ARCHIVE });
  const run = (more) => f.run({ downloader: downloadKept, ...more });
  await assert.rejects(run({ cancelSignal: server.pauseAt('extra/tokens.txt', 8) }), { code: CANCELLED });
  assert.deepEqual(server.ask(), ['weights.gguf', 'extra/tokens.txt']);
  await assert.rejects(run({ cancelSignal: server.pauseAt(f.spec.fileName, 9) }), { code: CANCELLED });
  assert.deepEqual(server.ask(), ['extra/tokens.txt from 8', f.spec.fileName]);
  f.progress.length = 0;
  await run();
  assert.deepEqual(server.ask(), [`${f.spec.fileName} from 9`]);
  const downloading = f.progress.filter(({ phase }) => phase.startsWith('downloading'));
  assert.ok(downloading.every(({ continuedFromBytes, downloadedBytes }) => continuedFromBytes === 89 && downloadedBytes >= 89));
  assert.deepEqual(listParts(f.userDataDir), []);
});

test('the space that a set-up asks for leaves out what is saved', async (t) => {
  const f = createSetup(t, LINUX);
  const server = await serveFiles(t, { 'weights.gguf': WEIGHTS, 'extra/tokens.txt': TOKENS, [f.spec.fileName]: ARCHIVE });
  await assert.rejects(f.run({ downloader: downloadKept, cancelSignal: server.pauseAt('weights.gguf', 40) }), { code: CANCELLED });
  const needed = Math.ceil((80 + 50) * 1.15);
  f.faked.free = needed - 41;
  await assert.rejects(f.run(), { code: 'INSUFFICIENT_DISK_SPACE', requiredBytes: needed - 40, availableBytes: needed - 41 });
  f.faked.free = needed - 40;
  server.ask();
  await f.run({ downloader: downloadKept });
  assert.equal(server.ask()[0], 'weights.gguf from 40');
});
