'use strict';

// A Qwen3-ASR job hashes its files once in this process. Every other check stays live, and only the job reuses a hash.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { verifyQwen3AsrModelFiles, verifyQwen3AsrRuntimeFiles } = require('../../src/main/qwen3-asr-runtime');

const JOB = { reuseVerifiedHashes: true };
const EXE = 'bin/crispasr.exe';
const LIBRARY = 'bin/ggml.dll';
const ARCHIVE = 'crispasr.zip';
const OLD = new Date('2026-01-01T00:00:00Z');
const NEW = new Date('2026-01-02T00:00:00Z');
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const flipped = (bytes) => Buffer.from(bytes.map((byte) => byte ^ 1));

function write(filePath, bytes, time = OLD) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, bytes);
  fs.utimesSync(filePath, time, time);
}

// Real files, and a count of every file that is opened to be hashed.
function createInstall(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-reuse-')));
  t.after(() => {
    t.mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const modelDir = path.join(root, 'models', 'small');
  const runtimeDir = path.join(root, 'runtimes', 'cpu');
  const modelBytes = crypto.randomBytes(5 * 1024 * 1024);
  const modelFile = path.join(modelDir, 'model.gguf');
  write(modelFile, modelBytes);
  const program = { [EXE]: Buffer.from('MZ-program'), [LIBRARY]: Buffer.from('MZ-library') };
  for (const [name, bytes] of Object.entries(program)) write(path.join(runtimeDir, 'extract', ...name.split('/')), bytes);
  const archiveBytes = Buffer.from('PK-archive');
  write(path.join(runtimeDir, 'archive', ARCHIVE), archiveBytes);
  const modelSpec = { id: 'small', files: [{ path: 'model.gguf', sizeBytes: modelBytes.length, sha256: sha256(modelBytes) }] };
  const runtimeSpec = {
    id: 'cpu', fileName: ARCHIVE, executableRelativePath: EXE, sizeBytes: archiveBytes.length, sha256: sha256(archiveBytes),
    extractedSha256: sha256(JSON.stringify(Object.entries(program).map(([name, bytes]) => [name, sha256(bytes)]))),
  };
  write(path.join(runtimeDir, 'install.json'), JSON.stringify({
    schemaVersion: 1, runtimeId: 'cpu', archiveSha256: runtimeSpec.sha256,
    extractedFiles: Object.entries(program).map(([name, bytes]) => ({ path: name, sizeBytes: bytes.length, sha256: sha256(bytes) })),
  }));

  const opened = [];
  const realOpen = fs.promises.open;
  t.mock.method(fs.promises, 'open', (filePath, ...args) => {
    opened.push(path.basename(filePath));
    return realOpen.call(fs.promises, filePath, ...args);
  });
  const outcome = async (action) => {
    opened.length = 0;
    const ended = await action().then((value) => ({ value }), (error) => ({ code: error.code, message: error.message }));
    return { ...ended, hashed: [...opened] };
  };
  const model = (options, spec = modelSpec) => outcome(() => verifyQwen3AsrModelFiles(modelDir, spec, { rootDir: root, ...options }));
  const runtime = (options) => outcome(() => verifyQwen3AsrRuntimeFiles(runtimeDir, runtimeSpec, { rootDir: root, ...options }));
  return {
    root, modelDir, runtimeDir, modelSpec, model, runtime,
    // The three kinds of file whose hash a job may reuse.
    files: [
      { name: 'model', filePath: modelFile, bytes: modelBytes, check: model, all: ['model.gguf'] },
      { name: 'program file', filePath: path.join(runtimeDir, 'extract', 'bin', 'ggml.dll'), bytes: program[LIBRARY], check: runtime, all: RUNTIME_FILES },
      { name: 'archive', filePath: path.join(runtimeDir, 'archive', ARCHIVE), bytes: archiveBytes, check: runtime, all: RUNTIME_FILES },
    ],
  };
}
const RUNTIME_FILES = [ARCHIVE, 'crispasr.exe', 'ggml.dll'];

// Changes what the checks see of each file, so a restored file looks exactly like before on every system.
function injectStat(t, change) {
  const realLstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (...args) => {
    const stat = realLstat.apply(fs, args);
    if (stat) change(stat);
    return stat;
  });
}
const sameCtime = (stat) => { stat.ctimeMs = 1000; };

const DAMAGE = {
  'other content': ({ filePath, bytes }) => write(filePath, flipped(bytes), NEW),
  'other size': ({ filePath, bytes }) => write(filePath, Buffer.concat([bytes, bytes])),
  missing: ({ filePath }) => fs.rmSync(filePath),
  link: ({ filePath, bytes }, { root }) => {
    fs.rmSync(filePath);
    if (process.platform === 'win32') {
      fs.symlinkSync(root, filePath, 'junction');
      return;
    }
    const copy = path.join(root, 'copy');
    write(copy, bytes);
    fs.symlinkSync(copy, filePath);
  },
};
function restore({ filePath, bytes }) {
  // unlink also removes a Windows junction.
  if (fs.lstatSync(filePath, { throwIfNoEntry: false })) fs.unlinkSync(filePath);
  write(filePath, bytes);
}

test('a job hashes every file once, and the result is the same as without reuse', async (t) => {
  const install = createInstall(t);
  const before = fs.readdirSync(install.root, { recursive: true }).sort();
  const record = fs.readFileSync(path.join(install.runtimeDir, 'install.json'));
  for (const [check, all] of [[install.model, ['model.gguf']], [install.runtime, RUNTIME_FILES]]) {
    const full = await check();
    assert.equal(full.value.ok, true);
    assert.deepEqual(full.hashed, all);
    assert.deepEqual(await check(JOB), full, 'a check without the option is not remembered');
    assert.deepEqual(await check(JOB), { ...full, hashed: [] });
    assert.deepEqual(await check(JOB), { ...full, hashed: [] });
  }
  assert.deepEqual(fs.readdirSync(install.root, { recursive: true }).sort(), before);
  assert.deepEqual(fs.readFileSync(path.join(install.runtimeDir, 'install.json')), record);
});

test('a file that was written again is hashed again, and only that file', async (t) => {
  const install = createInstall(t);
  for (const file of install.files) {
    await file.check(JOB);
    write(file.filePath, file.bytes, NEW);
    const again = await file.check(JOB);
    assert.equal(again.value.ok, true, file.name);
    assert.deepEqual(again.hashed, [path.basename(file.filePath)], file.name);
    assert.deepEqual((await file.check(JOB)).hashed, [], file.name);
  }
});

test('a changed ctime alone means the file is hashed again', async (t) => {
  const install = createInstall(t);
  let ctimeMs = 1000;
  injectStat(t, (stat) => { stat.ctimeMs = ctimeMs; });
  for (const file of install.files) {
    await file.check(JOB);
    ctimeMs += 1;
    assert.deepEqual((await file.check(JOB)).hashed, file.all, file.name);
  }
});

test('a damaged file fails with the same error as without reuse, and is hashed again once it is back', async (t) => {
  for (const [damage, apply] of Object.entries(DAMAGE)) {
    const install = createInstall(t);
    injectStat(t, sameCtime);
    for (const file of install.files) {
      const name = `${file.name}, ${damage}`;
      const good = await file.check();
      await file.check(JOB);
      assert.deepEqual((await file.check(JOB)).hashed, [], name);
      apply(file, install);
      // The job first: a full check that fails makes the next job hash everything.
      const { hashed, ...job } = await file.check(JOB);
      const { hashed: _all, ...full } = await file.check();
      assert.deepEqual(job, full, name);
      if (file.name === 'archive' && damage === 'missing') {
        // The archive may be deleted: that is no error, today as before.
        assert.equal(full.value.ok, true, name);
        assert.deepEqual(hashed, [], name);
        restore(file);
        continue;
      }
      assert.match(full.code, /^QWEN3_ASR_(ARTIFACT|RUNTIME)_INVALID$/, name);
      assert.deepEqual(hashed, damage === 'other content' ? [path.basename(file.filePath)] : [], name);
      restore(file);
      const back = await file.check(JOB);
      assert.deepEqual(back.value, good.value, name);
      assert.ok(back.hashed.includes(path.basename(file.filePath)), name);
    }
    t.mock.restoreAll();
  }
});

test('the checks of the folder, the record and the pinned inventory stay live', async (t) => {
  const install = createInstall(t);
  const rogue = path.join(install.runtimeDir, 'extract', 'bin', 'extra.dll');
  const recordPath = path.join(install.runtimeDir, 'install.json');
  const record = fs.readFileSync(recordPath, 'utf8');
  const edited = (change) => { const next = JSON.parse(record); change(next); return JSON.stringify(next); };
  for (const [apply, message] of [
    [() => write(rogue, 'MZ-extra'), /unexpected executable or shared library/],
    [() => write(recordPath, '{'), /unreadable/],
    [() => write(recordPath, edited((next) => { next.runtimeId = 'other'; })), /does not match the pinned runtime/],
    [() => write(recordPath, edited((next) => { next.extractedFiles[0].sha256 = 'a'.repeat(64); })), /inventory/],
    [() => fs.rmSync(recordPath), /install record is missing/],
    [() => fs.rmSync(path.join(install.runtimeDir, 'extract'), { recursive: true }), /extract directory is missing/],
  ]) {
    await install.runtime(JOB);
    assert.deepEqual((await install.runtime(JOB)).hashed, []);
    apply();
    const full = await install.runtime();
    assert.match(full.message, message);
    const job = await install.runtime(JOB);
    assert.deepEqual([job.code, job.message], [full.code, full.message]);
    fs.rmSync(rogue, { force: true });
    write(recordPath, record);
  }
});

test('a hash is remembered only when the file stayed the same while it was read', async (t) => {
  const install = createInstall(t);
  injectStat(t, sameCtime);
  const countingOpen = fs.promises.open;
  for (const file of install.files) {
    let touched = 0;
    t.mock.method(fs.promises, 'open', async (filePath, ...args) => {
      const handle = await countingOpen.call(fs.promises, filePath, ...args);
      if (filePath !== file.filePath || touched > 0) return handle;
      touched += 1;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        write(file.filePath, flipped(file.bytes), NEW);
      };
      return handle;
    });
    assert.equal((await file.check(JOB)).value.ok, true, file.name);
    assert.equal(touched, 1, file.name);
    // Even when the swapped file gets the old times back, the first check may not vouch for it.
    fs.utimesSync(file.filePath, OLD, OLD);
    const next = await file.check(JOB);
    assert.match(next.message, /failed SHA-256 verification/, file.name);
    assert.ok(next.hashed.includes(path.basename(file.filePath)), file.name);
    restore(file);
  }
});

test('another pinned hash for the same path never reuses a result', async (t) => {
  const install = createInstall(t);
  await install.model(JOB);
  const other = { ...install.modelSpec, files: [{ ...install.modelSpec.files[0], sha256: 'b'.repeat(64) }] };
  const { code, message, hashed } = await install.model(JOB, other);
  assert.deepEqual([code, message, hashed],
    ['QWEN3_ASR_ARTIFACT_INVALID', 'Qwen3-ASR model file model.gguf failed SHA-256 verification.', ['model.gguf']]);
});

test('a file without usable times is hashed every time', async (t) => {
  for (const [field, value] of [['mtimeMs', undefined], ['ctimeMs', undefined], ['mtimeMs', NaN], ['ctimeMs', Infinity]]) {
    const install = createInstall(t);
    injectStat(t, (stat) => { stat[field] = value; });
    for (const { check, all } of install.files) {
      await check(JOB);
      const again = await check(JOB);
      assert.equal(again.value.ok, true);
      assert.deepEqual(again.hashed, all, `${field} ${value}`);
    }
    t.mock.restoreAll();
  }
});

test('a cancel ends the check also when nothing needs hashing, and keeps the results', async (t) => {
  const install = createInstall(t);
  const cancelSignal = AbortSignal.abort();
  for (const { check, all } of [install.files[0], install.files[1]]) {
    const cancelled = { code: 'AI_ADDON_SETUP_CANCELLED', message: 'Qwen3-ASR verification was cancelled.', hashed: [] };
    assert.deepEqual(await check({ ...JOB, cancelSignal }), cancelled);
    assert.deepEqual((await check(JOB)).hashed, all);
    assert.deepEqual(await check({ ...JOB, cancelSignal }), cancelled);
    assert.deepEqual((await check(JOB)).hashed, []);
  }
});

test('a check without the option hashes everything, and a job does not trust its results once such a check failed', async (t) => {
  const install = createInstall(t);
  injectStat(t, sameCtime);
  for (const file of install.files) {
    await file.check(JOB);
    assert.deepEqual((await file.check()).hashed, file.all, file.name);
    assert.deepEqual((await file.check({ reuseVerifiedHashes: false })).hashed, file.all, file.name);
    assert.deepEqual((await file.check(JOB)).hashed, [], file.name);
    // Changed bytes behind the same size and times: only a full check sees them, and then the next job must too.
    write(file.filePath, flipped(file.bytes));
    assert.match((await file.check()).message, /failed SHA-256 verification/, file.name);
    assert.match((await file.check(JOB)).message, /failed SHA-256 verification/, file.name);
    restore(file);
    assert.deepEqual((await file.check(JOB)).hashed, file.all, file.name);
    assert.deepEqual((await file.check(JOB)).hashed, [], file.name);
  }
});
