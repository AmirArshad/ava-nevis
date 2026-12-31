'use strict';

// Every stage and exit of a Parakeet set-up, with real folders, on each supported computer.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { getStatus, modelDir, removeParakeet, runtimeDir, setupParakeet, stagingDir, storeDeviceRecordPath } = require('../../src/main/parakeet-setup');
const { downloadKept } = require('../../src/ai-addon/download-parts');
const catalog = require('../../src/main/transcription-engine-catalog');
const { listParts, serveFiles } = require('./fixtures/range-source');
const { BYTES, DIRECT, LINUX, RUNTIME_BYTES, STORE, TARGETS, install, makeLock, placesOf, tempRoot, write } = require('./parakeet-install-fixture');

const KINDS = ['download', 'base', 'store'];
const CANCELLED = 'AI_ADDON_SETUP_CANCELLED';
const QUIT = 'QUIT_IN_PROGRESS';

/** Every file below `dir` with its text; an empty folder is listed as itself. */
function treeOf(dir, base = dir, found = {}) {
  const entries = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [];
  if (!entries.length && dir !== base) found[`${path.relative(base, dir).split(path.sep).join('/')}/`] = '';
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) treeOf(full, base, found);
    else found[path.relative(base, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
  }
  return found;
}

/**
 * A set-up of `kind`: 'base' and 'store' ship their runtime, 'download' gets it from wheels.
 * `log` lists what happened; `at` maps a line of the log to something to do at that moment.
 */
function createSetup(t, target, kind = 'download', { lock: extra, at = {}, probe, ...options } = {}) {
  const paths = tempRoot(t);
  const device = target.baseDevice;
  const lock = makeLock(device, extra);
  const adapterId = target.base;
  const places = placesOf(paths, lock, adapterId);
  if (kind !== 'download') install(places, [kind]);
  const { platform, arch, osRelease } = target;
  const log = [];
  const progress = [];
  const controller = new AbortController();
  const state = { quit: false, checks: 0, quitAtCheck: 0, seenAtCheck: '' };
  const note = (line) => { log.push(line); at[line]?.({ controller, state, places }); };
  const shared = { userDataDir: paths.userDataDir, platform, arch, osRelease, lock, adapterId, resourcesPath: paths.resourcesPath,
    distributionMode: kind === 'store' ? STORE : DIRECT, packaged: kind === 'base' };
  const run = (more = {}) => setupParakeet({
    ...shared, operationId: 'op-1', cancelSignal: controller.signal,
    isQuitCommitted: () => {
      state.checks += 1;
      if (state.checks === state.quitAtCheck) { state.quit = true; state.seenAtCheck = log.at(-1) || 'start'; }
      return state.quit;
    },
    emitProgress: (event) => { progress.push(event); note(`${event.phase} ${event.downloadedBytes}/${event.totalBytes}`); },
    downloader: async ({ destinationPath }) => {
      const name = path.basename(destinationPath, '.partial');
      fs.writeFileSync(destinationPath, BYTES[name]);
      note(`got ${name}`);
      return {};
    },
    materializeRuntime: async ({ stagingRoot, runtimeDir: folder, lock: used, fsModule, cancelSignal }) => {
      assert.equal(folder, path.join(stagingRoot, 'runtime'));
      assert.ok(fs.statSync(folder).isDirectory());
      assert.deepEqual([used === lock, fsModule === (more.fsModule || options.fsModule || fs), cancelSignal === controller.signal], [true, true, true]);
      write(path.join(folder, 'pkg', 'data.bin'), RUNTIME_BYTES);
      note('unpacked');
    },
    runValidationAndPromotion: async ({ cancelSignal, onWaiting, action }) => {
      assert.equal(cancelSignal, controller.signal);
      onWaiting();
      note('turn');
      return action();
    },
    probeDevice: async ({ runtimeDir: folder, expectedDevice, adapterId: adapter }) => {
      assert.deepEqual([expectedDevice, adapter], [device, adapterId]);
      note(`probe ${kind === 'download' ? path.basename(folder) : path.relative(places[kind], folder) || kind}`);
      return probe ? probe() : { deviceAvailable: true, device };
    },
    ...options, ...more,
  });
  return { ...paths, shared, device, lock, adapterId, places, log, progress, controller, state, run,
    status: () => getStatus({ ...shared }),
    tree: () => treeOf(paths.userDataDir),
    /** An older install whose model file is damaged, so that a set-up replaces every part. */
    seedOld() {
      install(places, kind === 'download' ? ['model', 'vad', 'runtime'] : ['model', 'vad'], { device, marker: 'old' });
      write(path.join(places.model, 'config.json'), 'damaged');
      if (kind !== 'download') write(storeDeviceRecordPath(paths.userDataDir, adapterId), 'old record');
    } };
}

/** The folder with every rename written to `renames`; `fail` may throw instead. */
function renamingFs(root, renames, fail = () => {}) {
  const short = (file) => path.relative(root, file).split(path.sep).join('/');
  return { ...fs, renameSync(from, to) {
    fail(from, to);
    fs.renameSync(from, to);
    if (!from.endsWith('.partial') && !path.basename(from).includes('.tmp-')) renames.push(`${short(from)} > ${short(to)}`);
  } };
}

/** The staging folder itself is removed; the empty folder that held it stays. */
function withStagingParent(setup, before = {}) {
  const parent = path.dirname(stagingDir(setup.userDataDir, 'op-1'));
  return { ...before, [`${path.relative(setup.userDataDir, parent).split(path.sep).join('/')}/`]: '' };
}

/** A yes that covers every model and voice detection file. */
const ACCEPTED = { model: 1000, vad: 1000 };
const ALL_FILES = [['config.json', 11], ['silero_vad.onnx', 9], ['demo.whl', 11]];
/** The log of a set-up that downloads `files`. */
function stepsOf(kind, files = ALL_FILES) {
  const wanted = files.filter(([name]) => kind === 'download' || name !== 'demo.whl');
  const total = wanted.reduce((sum, [, size]) => sum + size, 0);
  let done = 0;
  const downloads = wanted.flatMap(([name, size]) => [`downloading ${done}/${total}`, `got ${name}`, `downloading ${done += size}/${total}`]);
  return [...downloads, `verifying ${total}/${total}`, ...(kind === 'download' ? ['unpacked'] : []), `waiting-for-validation ${total}/${total}`,
    'turn', `validating ${total}/${total}`, `probe ${kind === 'download' ? 'runtime' : kind}`];
}

test('a set-up runs its stages in order and leaves only the new install', async (t) => {
  for (const target of TARGETS) {
    for (const kind of KINDS) {
      for (const old of [false, true]) {
        const label = `${target.platform} ${kind} ${old}`;
        const setup = createSetup(t, target, kind, { operation: old ? 'repair' : 'install', acceptedDownload: old ? ACCEPTED : null });
        if (old) setup.seedOld();
        const result = await setup.run();
        // The older speech detector is intact, so a repair takes it from there.
        assert.deepEqual(setup.log, stepsOf(kind, old ? [ALL_FILES[0], ALL_FILES[2]] : ALL_FILES), label);
        const status = setup.status();
        assert.equal(result.status, 'ready', label);
        assert.deepEqual([status.status, status.device, status.adapterId], ['ready', setup.device, setup.adapterId]);
        assert.equal(result.runtimeDir, kind === 'download' ? undefined : setup.places[kind]);

        const key = (file) => path.relative(setup.userDataDir, file).split(path.sep).join('/');
        const evidence = JSON.stringify({ device: setup.device, deviceAvailable: true });
        const tree = setup.tree();
        const records = Object.fromEntries(Object.entries(tree).filter(([name]) => name.endsWith('/install.json')).map(([name, text]) => [name, JSON.parse(text)]));
        const expected = {
          [key(path.join(setup.places.model, 'config.json'))]: 'model-bytes',
          [key(path.join(setup.places.vad, 'silero_vad.onnx'))]: 'vad-bytes',
          ...(kind === 'download'
            ? { [key(path.join(setup.places.runtime, 'pkg', 'data.bin'))]: 'runtime-bytes', [key(path.join(setup.places.runtime, 'device.json'))]: evidence }
            : { [key(storeDeviceRecordPath(setup.userDataDir, setup.adapterId))]: evidence }),
        };
        const others = Object.fromEntries(Object.entries(tree).filter(([name]) => !name.endsWith('/install.json') && !name.endsWith('/')));
        assert.deepEqual(others, expected, label);
        assert.deepEqual(Object.fromEntries(Object.entries(records).map(([name, value]) => [name, [value.schemaVersion, value.files.map((file) => file.path)]])), {
          [`${key(setup.places.model)}/install.json`]: [1, ['config.json']],
          [`${key(setup.places.vad)}/install.json`]: [1, ['silero_vad.onnx']],
          ...(kind === 'download' ? { [`${key(setup.places.runtime)}/install.json`]: [1, ['pkg/data.bin']] } : {}),
        }, label);
      }
    }
  }
});

test('a lock without a speech detector installs only the model and the runtime', async (t) => {
  for (const kind of KINDS) {
    const setup = createSetup(t, LINUX, kind, { lock: { vad: false } });
    assert.equal((await setup.run()).status, 'ready');
    assert.equal(setup.log.some((line) => line.includes('silero')), false);
    assert.equal(fs.existsSync(setup.places.vad), false);
  }
});

test('quitting at any check ends the set-up there and leaves the install as it was', async (t) => {
  // What had happened when each check of a set-up looked for a quit.
  const CHECKS = {
    download: ['start', 'start', 'start', 'start', 'start', 'got config.json', 'downloading 11/31', 'got silero_vad.onnx', 'downloading 20/31',
      'got demo.whl', 'downloading 31/31', 'unpacked', 'unpacked', 'unpacked', 'turn', 'validating 31/31', 'probe runtime', 'probe runtime', 'probe runtime'],
    base: ['start', 'start', 'start', 'start', 'got config.json', 'downloading 11/20', 'got silero_vad.onnx', 'downloading 20/20', 'verifying 20/20',
      'turn', 'validating 20/20', 'probe base', 'probe base', 'probe base'],
  };
  CHECKS.store = CHECKS.base.map((line) => line.replace('base', 'store'));
  for (const target of TARGETS) {
    for (const kind of KINDS) {
      const seen = [];
      for (let check = 1; ; check += 1) {
        const setup = createSetup(t, target, kind);
        setup.state.quitAtCheck = check;
        const before = setup.tree();
        const error = await setup.run().then(() => null, (reason) => reason);
        if (!error) break;
        assert.equal(error.code, QUIT, `${kind} ${check}`);
        assert.equal(setup.state.checks, check);
        assert.equal(setup.log.at(-1) || 'start', setup.state.seenAtCheck, 'nothing happens after the check');
        assert.deepEqual(setup.tree(), check === 1 ? before : withStagingParent(setup), `${kind} ${check}`);
        seen.push(setup.state.seenAtCheck);
      }
      assert.deepEqual(seen, CHECKS[kind], `${target.platform} ${kind}`);
    }
  }
});

test('quitting or cancelling during a repair keeps every part of the older install', async (t) => {
  for (const target of TARGETS) {
    for (const kind of KINDS) {
      const steps = stepsOf(kind, [ALL_FILES[0], ALL_FILES[2]]);
      for (const [index, line] of steps.entries()) {
        if (steps.indexOf(line) !== index) continue;
        for (const code of [CANCELLED, QUIT]) {
          const setup = createSetup(t, target, kind, { operation: 'repair', acceptedDownload: ACCEPTED,
            at: { [line]: ({ controller, state }) => { if (code === QUIT) state.quit = true; else controller.abort(); } } });
          setup.seedOld();
          const before = setup.tree();
          await assert.rejects(setup.run(), { code }, `${kind} ${line}`);
          assert.deepEqual(setup.tree(), withStagingParent(setup, before), `${target.platform} ${kind} ${code} ${line}`);
          // A cancel during a download event stops at the next check, which is after that download at the latest.
          const last = setup.log.length - 1;
          assert.ok(last - index <= 1, `${line} was followed by ${setup.log.slice(index + 1)}`);
        }
      }
    }
  }
});

test('a set-up that may not start changes nothing', async (t) => {
  for (const [options, code, message] of [
    [{ operation: 'remove' }, 'PARAKEET_SELECTION_UNAVAILABLE', 'Parakeet setup operation must be install or repair.'],
    [{ downloader: null }, 'PARAKEET_NOT_INSTALLED', 'Parakeet setup requires an explicit downloader.'],
    [{ platform: 'freebsd', lock: null, adapterId: null }, 'PARAKEET_UNSUPPORTED_TARGET', 'Parakeet is not available on freebsd x64.'],
    [{ device: ' CUDA ' }, 'PARAKEET_SELECTION_UNAVAILABLE', 'Parakeet CUDA setup is not supported on linux x64.'],
  ]) {
    const setup = createSetup(t, LINUX);
    setup.seedOld();
    const before = setup.tree();
    await assert.rejects(setup.run(options), { code, message });
    assert.deepEqual([setup.log, setup.tree()], [[], before]);
  }
});

test('a shipped runtime is checked against the Python version of the app, then of the lock', async (t) => {
  for (const [library, options, lock, message] of [
    ['cp314', {}, {}, null],
    ['cp313', {}, {}, /cp313/],
    ['cp313', {}, { python: '3.13.1' }, null],
    ['cp314', {}, { python: '3.13.1' }, /cp314/],
    ['cp314', { expectedPythonVersion: '3.14.2' }, { python: '3.13.1' }, null],
  ]) {
    const setup = createSetup(t, LINUX, 'base', { lock, ...options });
    write(path.join(setup.places.base, 'pkg', `fast.${library.replace('cp', 'cpython-')}-x86_64-linux-gnu.so`), 'native');
    if (message) {
      await assert.rejects(setup.run(), message);
      assert.deepEqual([setup.log, setup.tree()], [[], {}]);
    } else {
      assert.equal((await setup.run()).installed, true);
      assert.equal(setup.log.at(-1), 'probe base');
    }
  }
});

test('only a runtime that is unpacked here can have paths that are too long for Windows', async (t) => {
  const windows = TARGETS[0];
  for (const kind of KINDS) {
    const setup = createSetup(t, windows, kind);
    setup.lock.wheels[0].extractedFiles[0].path = `pkg/${'long-name/'.repeat(25)}cudnn64_9.dll`;
    if (kind === 'download') {
      await assert.rejects(setup.run(), (error) => error.code === 'PARAKEET_PATH_TOO_LONG'
        && /Use a shorter user-data directory\.$/.test(error.message));
      assert.deepEqual([setup.log, setup.tree()], [[], {}]);
    } else {
      assert.equal((await setup.run()).status, 'ready');
    }
  }
});

test('a stage that fails keeps the older install and removes the staging folder', async (t) => {
  const boom = new Error('boom');
  const thrown = (error) => async () => { throw error; };
  const cases = [
    ['download', { downloader: thrown(boom) }, boom, 'downloading 0/22'],
    ['download', { downloader: async ({ destinationPath }) => fs.writeFileSync(destinationPath, 'other-bytes') }, 'PARAKEET_ARTIFACT_INVALID', 'downloading 0/22'],
    ['download', { materializeRuntime: thrown(boom) }, boom, 'verifying 22/22'],
    ['download', { materializeRuntime: null }, 'PARAKEET_RUNTIME_INVALID', 'verifying 22/22'],
    ['download', { materializeRuntime: async ({ runtimeDir: dir }) => write(path.join(dir, 'pkg', 'data.bin'), 'runtime-bytez') }, 'PARAKEET_RUNTIME_INVALID', 'verifying 22/22'],
    ...KINDS.flatMap((kind) => {
      const total = kind === 'download' ? '22/22' : '11/11';
      return [
        [kind, { runValidationAndPromotion: thrown(boom) }, boom, kind === 'download' ? 'unpacked' : `verifying ${total}`],
        [kind, { probeDevice: null }, null, 'turn'],
        [kind, { probeDevice: thrown(boom) }, null, `validating ${total}`],
        [kind, { probeDevice: async () => ({ deviceAvailable: false }) }, null, `validating ${total}`],
        [kind, { probeDevice: async ({ expectedDevice }) => ({ deviceAvailable: 'yes', device: expectedDevice }) }, null, `validating ${total}`],
      ];
    }),
  ];
  for (const target of TARGETS) {
    for (const [kind, options, expected, last] of cases) {
      const setup = createSetup(t, target, kind, { operation: 'repair', acceptedDownload: ACCEPTED, ...options });
      setup.seedOld();
      const before = setup.tree();
      const code = expected || (setup.device === 'cpu' ? 'PARAKEET_RUNTIME_INVALID' : 'PARAKEET_GPU_UNAVAILABLE');
      await assert.rejects(setup.run(), (error) => error === expected || (error.code === code && (expected !== null || error.reason === 'device')));
      assert.equal(setup.log.at(-1), last, `${target.platform} ${kind}`);
      assert.deepEqual(setup.tree(), withStagingParent(setup, before));
    }
  }
});

test('a staging folder that cannot be removed changes nothing about the result of a set-up', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const boom = new Error('boom');
  for (const kind of KINDS) {
    for (const fails of [false, true]) {
      const setup = createSetup(t, LINUX, kind);
      const stage = stagingDir(setup.userDataDir, 'op-1');
      const held = { ...fs, rmSync(target, options) {
        if (target === stage && setup.log.includes('turn')) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
        fs.rmSync(target, options);
      } };
      const run = setup.run({ fsModule: held, ...(fails ? { probeDevice: async () => { throw boom; } } : {}) });
      if (fails) {
        await assert.rejects(run, (error) => error.code !== 'EBUSY');
      } else {
        assert.equal((await run).status, 'ready');
        assert.equal(setup.status().status, 'ready');
      }
      assert.equal(fs.existsSync(stage), true, 'the folder really was held');
    }
  }
});

test('the model, the speech detector and the runtime move into place in that order, or not at all', async (t) => {
  for (const target of TARGETS) {
    for (const kind of KINDS) {
      const parts = kind === 'download' ? ['model', 'vad', 'runtime'] : ['model', 'vad'];
      for (const broken of [null, ...parts]) {
        for (const old of [false, true]) {
          const setup = createSetup(t, target, kind);
          if (old) setup.seedOld();
          const before = setup.tree();
          const renames = [];
          const stage = stagingDir(setup.userDataDir, 'op-1');
          const fsModule = renamingFs(setup.userDataDir, renames, (from) => {
            if (broken && from === path.join(stage, broken)) throw new Error('the folder is held');
          });
          const label = `${target.platform} ${kind} ${broken} ${old}`;
          const short = (file) => path.relative(setup.userDataDir, file).split(path.sep).join('/');
          const place = (part) => short(setup.places[part]);
          const aside = (part) => (old ? [`${place(part)} > ${place(part)}.previous`] : []);
          const restore = (part) => (old ? [`${place(part)}.previous > ${place(part)}`] : []);
          const move = (part) => [...aside(part), `${short(stage)}/${part} > ${place(part)}`];
          if (!broken) {
            assert.equal((await setup.run({ fsModule })).status, 'ready');
            assert.deepEqual(renames, parts.flatMap(move), label);
            assert.equal(Object.keys(setup.tree()).some((name) => /\.previous|marker/.test(name)), false);
            continue;
          }
          await assert.rejects(setup.run({ fsModule }), /the folder is held/);
          const done = parts.slice(0, parts.indexOf(broken));
          assert.deepEqual(renames, [...done.flatMap(move), ...aside(broken), ...restore(broken), ...[...done].reverse().flatMap(restore)], label);
          const files = (tree) => Object.fromEntries(Object.entries(tree).filter(([name]) => !name.endsWith('/')));
          assert.deepEqual(files(setup.tree()), files(before), label);
        }
      }
    }
  }
});

test('a finished set-up removes what older versions left, and nothing else', async (t) => {
  for (const target of TARGETS) {
    for (const kind of KINDS) {
      const setup = createSetup(t, target, kind);
      const { userDataDir, places, lock, adapterId } = setup;
      const generation = (digest) => runtimeDir(userDataDir, adapterId, digest);
      const kept = [path.join(generation('cd'.repeat(32)), '..', 'notes'), path.join(userDataDir, 'recordings')];
      const legacy = modelDir(userDataDir, catalog.LEGACY_PARAKEET_MODEL_REVISIONS[0], 'float32');
      const superseded = modelDir(userDataDir, catalog.PREVIOUS_ONNX_MODEL_REVISION, lock.executionPrecision);
      const older = generation('cd'.repeat(32));
      const stale = path.join(stagingDir(userDataDir, 'op-1'), 'model', 'stale.txt');
      const leftover = `${places.model}.previous`;
      for (const dir of [...kept, legacy, superseded, older, leftover]) write(path.join(dir, 'file.txt'), 'x');
      write(stale, 'x');
      setup.seedOld();
      if (kind !== 'download') install(places, ['runtime']);
      assert.equal((await setup.run()).status, 'ready');
      const left = (dir) => fs.existsSync(dir);
      assert.deepEqual([left(kept[0]), left(kept[1]), left(legacy), left(leftover), left(path.join(places.model, 'stale.txt')), left(places.model)],
        [true, true, false, false, false, true], `${target.platform} ${kind}`);
      assert.equal(left(superseded), false);
      // The Store runtime does not replace a downloaded one, so those folders stay.
      assert.deepEqual([left(older), left(places.runtime)], kind === 'store' ? [true, true] : [false, kind === 'download']);
    }
  }
});

test('a passive status that is kept in memory is dropped by a set-up that works and one that fails', async (t) => {
  for (const fails of [false, true]) {
    const setup = createSetup(t, LINUX);
    const passive = () => getStatus({ userDataDir: setup.userDataDir, platform: 'linux', arch: 'x64', osRelease: LINUX.osRelease, lock: setup.lock,
      adapterId: setup.adapterId, resourcesPath: setup.resourcesPath, distributionMode: DIRECT, useCache: true }).status;
    assert.equal(passive(), 'not-installed');
    if (fails) {
      const failing = setup.run({ probeDevice: async () => {
        setup.seedOld();
        assert.equal(passive(), 'not-installed', 'still the kept answer');
        return null;
      } });
      await assert.rejects(failing, { code: 'PARAKEET_RUNTIME_INVALID' });
      assert.equal(passive(), 'repair-required');
    } else {
      await setup.run();
      assert.equal(passive(), 'ready');
    }
  }
});

test('download progress shows bytes, speed and time left over all files, and never goes back', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const setup = createSetup(t, LINUX);
  const events = [
    // The file, what its download reports, and the time since the last report.
    ['config.json', { downloaded: 2 }, 0], ['config.json', { downloaded: 6 }, 1000], ['config.json', { downloaded: 4 }, 1000],
    ['config.json', { downloaded: 7.9, speedBytesPerSec: 12.6 }, 1000], ['config.json', { downloaded: 99, etaSeconds: 5 }, 10],
    ['silero_vad.onnx', undefined, 0], ['silero_vad.onnx', { downloaded: 'x' }, 0], ['silero_vad.onnx', { downloaded: 1, speedBytesPerSec: -1 }, 0],
    ['demo.whl', { downloaded: 11 }, 2000],
  ];
  const downloader = async ({ destinationPath, onProgress }) => {
    const name = path.basename(destinationPath, '.partial');
    for (const [file, progress, wait] of events) {
      if (file !== name) continue;
      t.mock.timers.tick(wait);
      onProgress(progress);
    }
    fs.writeFileSync(destinationPath, BYTES[name]);
  };
  await setup.run({ downloader });
  const shown = ({ progress }) => progress.map(({ operationId, phase, downloadedBytes, totalBytes, speedBytesPerSec, etaSeconds, ...rest }) => {
    assert.deepEqual([operationId, totalBytes, rest], ['op-1', 31, {}]);
    return [phase, downloadedBytes, speedBytesPerSec, etaSeconds];
  });
  const none = undefined;
  const END = [['verifying', 31, none, none], ['waiting-for-validation', 31, none, none], ['validating', 31, none, none]];
  assert.deepEqual(shown(setup), [
    ['downloading', 0, none, none], ['downloading', 2, none, none], ['downloading', 6, 4, 7], ['downloading', 7, 13, 2], ['downloading', 11, 3, 7],
    ['downloading', 11, none, none], ['downloading', 12, 3, 7], ['downloading', 20, 3, 4],
    ['downloading', 20, none, none], ['downloading', 31, 5, 0], ...END,
  ]);

  const early = createSetup(t, LINUX);
  await early.run({ downloader: async ({ destinationPath, onProgress }) => {
    onProgress({ downloaded: 1, etaSeconds: 7.4 });
    onProgress({ downloaded: 2, etaSeconds: -1 });
    onProgress({ downloaded: 3, etaSeconds: 'soon', speedBytesPerSec: Infinity });
    fs.writeFileSync(destinationPath, BYTES[path.basename(destinationPath, '.partial')]);
  } });
  assert.deepEqual(shown(early), [0, 11, 20].flatMap((done, index) => [
    ['downloading', done, none, none], ['downloading', done + 1, none, 7], ['downloading', done + 2, none, none], ['downloading', done + 3, none, none],
    ['downloading', [11, 20, 31][index], none, none],
  ]).concat(END));
});

const held = () => Object.assign(new Error('the folder is held'), { code: 'EPERM' });

test('a download that Windows holds for a moment is kept, and a cancel ends the wait', async (t) => {
  for (const cancelled of [false, true]) {
    const setup = createSetup(t, TARGETS[0]);
    const seen = new Set();
    const fsModule = renamingFs(setup.userDataDir, [], (from) => {
      if (!from.endsWith('.partial') || (seen.has(from) && !cancelled)) return;
      seen.add(from);
      if (cancelled) setImmediate(() => setup.controller.abort());
      throw held();
    });
    if (cancelled) await assert.rejects(setup.run({ fsModule }), { code: CANCELLED });
    else assert.equal((await setup.run({ fsModule })).status, 'ready');
    assert.equal(seen.size, cancelled ? 1 : 3);
  }
});

test('an older copy that a finished set-up cannot delete does not make it fail', async (t) => {
  const setup = createSetup(t, TARGETS[0]);
  setup.seedOld();
  const fsModule = { ...fs, rmSync(target, options) { if (String(target).endsWith('.previous')) throw held(); fs.rmSync(target, options); } };
  assert.equal((await setup.run({ fsModule })).status, 'ready');
});

test('a set-up that fails keeps the only copy that an interrupted one left under its backup name', async (t) => {
  const setup = createSetup(t, TARGETS[0]);
  install(setup.places, ['model', 'vad', 'runtime'], { marker: 'old' });
  const before = setup.tree();
  fs.renameSync(setup.places.model, `${setup.places.model}.previous`);
  const stage = stagingDir(setup.userDataDir, 'op-1');
  const fsModule = renamingFs(setup.userDataDir, [], (from) => { if (from === path.join(stage, 'model')) throw new Error('disk error'); });
  await assert.rejects(setup.run({ fsModule }), /disk error/);
  assert.deepEqual(setup.tree(), withStagingParent(setup, before));
});

test('Remove also removes a backup, so that the next start cannot bring the engine back', async (t) => {
  const setup = createSetup(t, TARGETS[0]);
  const { places, userDataDir, lock, adapterId } = setup;
  install(places, ['model', 'vad', 'runtime']);
  for (const part of ['model', 'vad', 'runtime']) write(path.join(`${places[part]}.previous`, 'old.txt'), 'old');
  const { platform, arch, osRelease } = TARGETS[0];
  await removeParakeet({ userDataDir, platform, arch, osRelease, lock, adapterId, distributionMode: DIRECT });
  assert.deepEqual(Object.keys(setup.tree()).filter((name) => !name.endsWith('/')), []);
});

test('a paused set-up goes on where it stopped, also in its runtime package', async (t) => {
  const f = createSetup(t, LINUX);
  const server = await serveFiles(t, BYTES);
  const { status } = f;
  const before = status();
  await assert.rejects(f.run({ downloader: downloadKept, cancelSignal: server.pauseAt('demo.whl', 4) }), { code: CANCELLED });
  assert.deepEqual(server.ask(), ['config.json', 'silero_vad.onnx', 'demo.whl']);
  const savedBytes = BYTES['config.json'].length + BYTES['silero_vad.onnx'].length + 4;
  assert.equal(status().downloadFacts.savedBytes, savedBytes);
  assert.equal(before.requiredFreeBytes - status().requiredFreeBytes, savedBytes);

  f.progress.length = 0;
  assert.equal((await f.run({ downloader: downloadKept })).status, 'ready');
  assert.deepEqual(server.ask(), ['demo.whl from 4']);
  const downloading = f.progress.filter(({ phase }) => phase === 'downloading');
  assert.ok(downloading.every((event) => event.continuedFromBytes === savedBytes && event.downloadedBytes >= savedBytes));
  assert.deepEqual(listParts(f.shared.userDataDir), []);

  await assert.rejects(f.run({ downloader: downloadKept, operation: 'repair', cancelSignal: server.pauseAt('demo.whl', 5) }), { code: CANCELLED });
  assert.equal(status().repairFacts.savedBytes, 5, 'a repair goes on too');
  await removeParakeet({ ...f.shared, reserveMutation: () => () => {} });
  assert.deepEqual(listParts(f.shared.userDataDir), []);
});
