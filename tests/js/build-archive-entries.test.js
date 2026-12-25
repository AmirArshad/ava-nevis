'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const AdmZip = require('adm-zip');

const { openSafeZip, readWindowsFfmpegArchive } = require('../../build/archive-entries');
const { stageWindowsFfmpeg } = require('../../build/prepare-resources');
const { finishStagedBinary } = require('../../build/staged-binary');

const ROOT = path.resolve(__dirname, '..', '..');

function tempDir(t, prefix = 'avanevis-archive-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Files are [name, contents, unixMode]. The placeholder keeps adm-zip from cleaning the name. */
function writeZip(file, files) {
  const zip = new AdmZip();
  files.forEach(([, contents], index) => zip.addFile(`${index}`, Buffer.from(contents)));
  const entries = zip.getEntries();
  files.forEach(([name, , mode], index) => {
    entries[index].entryName = name;
    if (mode) entries[index].attr = (mode << 16) >>> 0;
  });
  zip.writeZip(file);
  return file;
}

test('a zip with an entry that could leave its folder is refused as a whole', (t) => {
  const dir = tempDir(t);
  const good = ['tool/file.txt', 'good'];
  for (const [index, name] of [
    '../escape', 'tool/../../escape', '/absolute', 'C:/escape', 'c:escape', '\\\\server\\share', 'tool\\..\\escape', 'tool\\file',
  ].entries()) {
    const file = writeZip(path.join(dir, `bad-${index}.zip`), [good, [name, 'bad']]);
    assert.ok(new AdmZip(file).getEntries().some((entry) => entry.entryName === name), 'the test archive must hold the raw name');
    assert.throws(() => openSafeZip(file), /Refusing unsafe zip archive entry path/, name);
  }
  assert.throws(
    () => openSafeZip(writeZip(path.join(dir, 'link.zip'), [good, ['tool/link', '/etc/hosts', 0o120777]])),
    /Refusing link in zip archive: tool\/link/,
  );
  const plain = openSafeZip(writeZip(path.join(dir, 'good.zip'), [good, ['tool/a..b/c.txt', 'also good']]));
  assert.equal(plain.getEntries().length, 2);
});

test('the Windows FFmpeg comes from the pinned zip only, whatever an earlier run left behind', (t) => {
  const dir = tempDir(t);
  const dirs = { ffmpegDir: path.join(dir, 'ffmpeg'), legalDir: path.join(dir, 'legal') };
  // An older version sorts first, which is how the old extraction folder could supply it.
  fs.mkdirSync(path.join(dir, 'ffmpeg-temp', 'ffmpeg-7.0', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ffmpeg-temp', 'ffmpeg-7.0', 'bin', 'ffmpeg.exe'), 'old');
  fs.mkdirSync(dirs.legalDir);
  fs.writeFileSync(path.join(dirs.legalDir, 'ffmpeg-upstream-COPYING'), 'old');
  fs.writeFileSync(path.join(dirs.legalDir, 'LICENSE.txt'), 'app');

  const archive = path.join(dir, 'ffmpeg.zip');
  const files = [
    ['ffmpeg-8/bin/ffmpeg.exe', 'new'], ['ffmpeg-8/bin/ffprobe.exe', 'not shipped'],
    ['ffmpeg-8/LICENSE', 'license'], ['ffmpeg-8/README.txt', 'readme'],
  ];
  stageWindowsFfmpeg(writeZip(archive, files), dirs);
  assert.deepEqual(fs.readdirSync(dirs.ffmpegDir), ['ffmpeg.exe']);
  assert.equal(fs.readFileSync(path.join(dirs.ffmpegDir, 'ffmpeg.exe'), 'utf8'), 'new');
  assert.deepEqual(fs.readdirSync(dirs.legalDir).sort(), ['LICENSE.txt', 'ffmpeg-upstream-LICENSE']);
  assert.equal(fs.readFileSync(path.join(dirs.legalDir, 'ffmpeg-upstream-LICENSE'), 'utf8'), 'license');

  const refused = path.join(dir, 'refused');
  assert.throws(() => stageWindowsFfmpeg(
    writeZip(archive, [...files, ['../escape', 'bad']]), { ffmpegDir: refused, legalDir: refused },
  ), /Refusing unsafe/);
  assert.equal(fs.existsSync(refused), false);
  assert.throws(() => readWindowsFfmpegArchive(writeZip(archive, files.slice(1))), /bin\/ffmpeg\.exe not found/);
  assert.throws(
    () => readWindowsFfmpegArchive(writeZip(archive, [...files, ['other/bin/ffmpeg.exe', 'second']])),
    /more than one bin\/ffmpeg\.exe/,
  );
});

test('native binaries are finished without a shell, so any path stays one argument', (t) => {
  const dir = tempDir(t, 'avanevis $(touch pwned) `id` & \'b\' ');
  const binary = path.join(dir, 'speakrs-cli');
  for (const [platform, expected] of [['darwin', ['strip', 'codesign']], ['linux', ['strip']], ['win32', []]]) {
    fs.writeFileSync(binary, 'binary');
    const calls = [];
    finishStagedBinary(binary, { platform, run: (command, args, options) => calls.push({ command, args, options }) });
    assert.deepEqual(calls.map(({ command }) => command), expected, platform);
    for (const { args, options } of calls) {
      assert.equal(args.at(-1), binary);
      assert.equal(Boolean(options.shell), false);
    }
    if (platform === 'darwin') {
      assert.deepEqual(calls[1].args.slice(0, -1), [
        '--force', '--options', 'runtime', '--entitlements', path.join(ROOT, 'build', 'entitlements.mac.inherit.plist'), '--sign', '-',
      ]);
    }
  }
});

test('on macOS a real binary in such a folder is stripped and signed, and still starts', {
  // cc and strip come with the same developer tools. A hosted run never skips: without them it fails.
  skip: (process.platform !== 'darwin' && 'only macOS signs')
    || (!process.env.CI && spawnSync('xcode-select', ['-p']).status !== 0 && 'needs the developer tools of Apple'),
}, (t) => {
  const dir = tempDir(t, 'avanevis $(touch pwned) "q" & \'b\' ');
  const binary = path.join(dir, 'tool');
  // Built here and not copied from the system: the programs of Apple are arm64e, and macOS 15 does not
  // run a copy of one that is signed again. Everything the app ships is plain arm64, like this.
  const source = path.join(dir, 'tool.c');
  fs.writeFileSync(source, '#include <stdio.h>\nint main(void) { puts("started"); return 0; }\n');
  execFileSync('cc', ['-arch', 'arm64', '-o', binary, source]);
  assert.equal(execFileSync('lipo', ['-archs', binary], { encoding: 'utf8' }).trim(), 'arm64');
  finishStagedBinary(binary);
  assert.match(execFileSync('codesign', ['-d', '--entitlements', ':-', binary], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }), /com\.apple\.security\.inherit/);
  assert.equal(execFileSync(binary, { encoding: 'utf8' }), 'started\n');
});

test('no build script starts a shell', () => {
  const buildDir = path.join(ROOT, 'build');
  for (const name of fs.readdirSync(buildDir).filter((entry) => entry.endsWith('.js'))) {
    const source = fs.readFileSync(path.join(buildDir, name), 'utf8');
    // execSync and exec always use one; execFile and spawn only when asked to.
    assert.doesNotMatch(source, /\bexecSync\b|\{[^}]*\bexec\b[^}]*\} = require\('(?:node:)?child_process'\)|\bshell:\s*(?!false\b)/, name);
  }
});
