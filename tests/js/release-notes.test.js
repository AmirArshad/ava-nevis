'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('js-yaml');
const { findReleaseNotesProblems, readReleaseNotes, readUpdateNotes } = require('../../src/main/updater/release-notes');
const { beforePack, checkUpdateFiles, readUpdateFileInfos } = require('../../scripts/update-notes');
const { setUpdateEntry } = require('../../scripts/lib/update-metadata');

const ROOT = path.join(__dirname, '../..');
const SYSTEMS = ['win32', 'darwin', 'linux'];

const NOTES = `# AvaNevis v0.5.6

An introduction.

## In short

- Choose languages and AvaNevis picks the models.
- **Windows:** One for Windows,
  on two lines.
- **macOS:** One for the Mac.
- **Linux:** One for Linux.

## Repair

| Part | System | Download |
|---|---|---|
| Parakeet v3 | Linux | 669 MB |
| Summaries & Chat | Linux | 18 MB |
| Summaries & Chat | windows | 20 MB |

## All changes

### Recording

- Test the microphone.
- **Windows:** Something else.
  - Under it.

  More under it.
- After it.

### Mac

- **macOS:** Only there.

### Nested

#### Inside

- Read longer lines.

## Installation

- Download an installer.
`;

function withTempDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-release-notes-'));
  return Promise.resolve(run(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('each system gets its points, its Repairs and its changes, and nothing else of the file', () => {
  assert.deepEqual(findReleaseNotesProblems(NOTES), []);
  const linux = readReleaseNotes(NOTES, 'linux');
  assert.equal(linux.summary, [
    '**In short**', '',
    '- Choose languages and AvaNevis picks the models.', '- **Linux:** One for Linux.', '',
    '**Repair needed after updating (Linux)**', '',
    '- Parakeet v3 · 669 MB', '- Summaries & Chat · 18 MB',
  ].join('\n'));
  assert.equal(linux.changes, '### Recording\n\n- Test the microphone.\n- After it.\n\n### Nested\n\n#### Inside\n\n- Read longer lines.');
  const windows = readReleaseNotes(NOTES.replaceAll('\n', '\r\n'), 'win32');
  assert.match(windows.summary, /- \*\*Windows:\*\* One for Windows, on two lines\.\n\n\*\*Repair needed after updating \(Windows\)\*\*\n\n- Summaries & Chat · 20 MB$/);
  assert.match(windows.changes, /Something else\.\n {2}- Under it\.\n\n {2}More under it\.\n- After it\./);
  const mac = readReleaseNotes(NOTES, 'darwin');
  assert.doesNotMatch(mac.summary, /Repair/);
  assert.match(mac.changes, /### Mac\n\n- \*\*macOS:\*\* Only there\./);
  for (const platform of SYSTEMS) {
    const { summary, changes } = readReleaseNotes(NOTES, platform);
    assert.doesNotMatch(summary, /^#|\|/m, 'the update window up to v0.5.5 shows it as it is');
    assert.doesNotMatch(summary + changes, /introduction|installer/);
  }
});

test('the real notes of v0.5.5 show the beginning of What\'s New, cut after a whole point', () => {
  const file = fs.readFileSync(path.join(ROOT, 'docs/releases/v0.5.5.md'), 'utf8');
  for (const platform of SYSTEMS) {
    const { summary, changes } = readReleaseNotes(`## AvaNevis v0.5.5\n\n### Downloads\n\n- Windows installer\n${file}`, platform);
    assert.ok(summary.startsWith('### Deleting and recovering\n- **Recently Deleted,**'), summary.slice(0, 80));
    assert.ok(summary.length < 4100);
    const lines = summary.split('\n');
    assert.deepEqual(lines.slice(-2), ['', 'The rest is on GitHub.']);
    assert.ok(file.split(/\r?\n/).includes(lines.at(-3)), 'the last point is whole');
    assert.equal(changes, null);
  }
});

test('the feed of GitHub gives HTML, and a text without any layout is shown from its beginning', () => {
  const html = '<h2>AvaNevis v1</h2>\n<h3>Downloads</h3>\n<ul><li>Installer</li></ul>\n<h2 dir="auto">What&#39;s <b>New</b></h2>\n<ul>\n<li>A fix</li>\n</ul>\n<h2>Installation</h2>\n<p>x</p>';
  assert.equal(readReleaseNotes(html, 'linux').summary, '<ul>\n<li>A fix</li>\n</ul>');
  assert.deepEqual(readReleaseNotes('  ## Highlights\n- Faster  ', 'linux'), { summary: '## Highlights\n- Faster', changes: null });
  assert.equal(readReleaseNotes('   ', 'linux'), null);
  const endless = readReleaseNotes('x'.repeat(5_000_000), 'linux').summary;
  assert.ok(endless.length < 4100);
});

test('a release stops without 1 to 8 points for every system, or with a Repair for no system', () => {
  const inShort = (...points) => `## In short\n\n${points.map((point) => `- ${point}`).join('\n')}\n\n## All changes\n\n- x\n`;
  const eight = Array.from({ length: 8 }, (_, index) => `Point ${index}`);
  assert.deepEqual(findReleaseNotesProblems(inShort(...eight)), []);
  assert.deepEqual(findReleaseNotesProblems(inShort(...eight, 'One more')), ['"In short" has 9 points. 8 are allowed.']);
  assert.deepEqual(findReleaseNotesProblems('## All changes\n\n- x\n'), ['There is no "## In short".']);
  assert.equal(findReleaseNotesProblems('## In short\n\n## All changes\n\n- x\n').length, 3);
  assert.deepEqual(findReleaseNotesProblems(inShort('**Windows:** a', '**macOS:** b')), ['"In short" has no point for Linux.']);
  assert.match(findReleaseNotesProblems(NOTES.replace('| windows |', '| Windows, Linux |')).join(), /"Summaries & Chat" names no single system/);
  // Without its ruler line GitHub shows no table there, but plain text.
  const noRuler = NOTES.replace('|---|---|---|\n', '');
  assert.deepEqual(findReleaseNotesProblems(noRuler), ['The table under "## Repair" has no line |---|---|---| below its header.']);
  assert.deepEqual(findReleaseNotesProblems(NOTES), []);
  for (const system of SYSTEMS) {
    assert.deepEqual(readReleaseNotes(noRuler, system), readReleaseNotes(NOTES, system), 'the app still names each Repair');
  }
});

test('several versions show the newest one, with the older ones behind Show all changes', () => {
  const older = NOTES.replace('Choose languages', 'Older');
  const notes = readUpdateNotes({ releaseNotes: [{ version: '0.5.7', note: NOTES }, { version: 'v0.5.6', note: older }, { version: '0.5.5', note: null }] }, 'linux');
  assert.equal(notes.summary, readReleaseNotes(NOTES, 'linux').summary);
  assert.ok(notes.changes.startsWith('### Recording'));
  assert.ok(notes.changes.endsWith(`### 0.5.6\n\n${readReleaseNotes(older, 'linux').summary}`));
  const nothing = { summary: null, changes: null };
  for (const releaseNotes of [null, undefined, '  ', [], [null, { version: '1.0.0', note: '' }], 5]) {
    assert.deepEqual(readUpdateNotes({ releaseNotes }, 'linux'), nothing);
  }
  assert.deepEqual(readUpdateNotes({ releaseNotes: 'x', vendor: { allChanges: { a: 1 } } }, 'linux'), { summary: 'x', changes: null });
});

/** Writes an update file with the functions electron-builder itself uses for it. */
async function buildUpdateFile(dir, platformName, { notesDir, version = '0.5.6' }) {
  const { Platform } = require('app-builder-lib');
  const { createUpdateInfoTasks, writeUpdateInfoFiles } = require('app-builder-lib/out/publish/updateInfoBuilder');
  const [platform, extension] = { win32: [Platform.WINDOWS, 'exe'], darwin: [Platform.MAC, 'zip'], linux: [Platform.LINUX, 'AppImage'] }[platformName];
  const file = path.join(dir, `AvaNevis-Setup-${version}.${extension}`);
  fs.writeFileSync(file, 'installer');
  const publish = { provider: 'github', owner: 'o', repo: 'r' };
  const packager = {
    platform, config: { publish }, platformSpecificBuildOptions: {}, appInfo: { version }, metadata: {},
    info: { metadata: { dependencies: { 'electron-updater': '6.8.12' } } },
    getResource: async () => null, emitArtifactCreated: async () => {},
  };
  await beforePack({ electronPlatformName: platformName, packager }, notesDir);
  const event = { file, arch: 1, packager, target: { outDir: dir }, updateInfo: { sha512: 'abc', size: 9 }, safeArtifactName: path.basename(file) };
  await writeUpdateInfoFiles(await createUpdateInfoTasks(event, [publish]), packager);
}

test('electron-builder writes the notes into all three update files, and electron-updater prefers them to those of GitHub', () => withTempDir(async (dir) => {
  const { GitHubProvider } = require('electron-updater/out/providers/GitHubProvider');
  fs.writeFileSync(path.join(dir, 'v0.5.6.md'), NOTES);
  const infos = readUpdateFileInfos('0.5.6', dir);
  for (const [platform, name] of [['win32', 'latest.yml'], ['darwin', 'latest-mac.yml'], ['linux', 'latest-linux.yml']]) {
    await buildUpdateFile(dir, platform, { notesDir: dir });
    const file = path.join(dir, name);
    // As the notarized ZIP does it on macOS.
    assert.equal(setUpdateEntry(file, path.basename(yaml.load(fs.readFileSync(file, 'utf8')).files[0].url), { sha512: 'def', size: 10 }), true);
    const page = 'https://github.com/o/r/releases/tag/v0.5.6';
    const executor = {
      request: async ({ path: address }) => {
        if (address.endsWith('.atom')) return `<feed><entry><title>t</title><link href="${page}"/><content>The text of GitHub</content></entry></feed>`;
        return address.endsWith('.yml') ? fs.readFileSync(file, 'utf8') : JSON.stringify({ tag_name: 'v0.5.6' });
      },
    };
    const provider = new GitHubProvider({ provider: 'github', owner: 'o', repo: 'r' }, { allowPrerelease: false, fullChangelog: false, currentVersion: { raw: '0.5.4' } }, { executor, platform });
    const info = await provider.getLatestVersion();
    assert.equal(info.version, '0.5.6');
    assert.equal(info.releaseNotes, infos[platform].releaseNotes, name);
    assert.deepEqual(readUpdateNotes(info, platform), readReleaseNotes(NOTES, platform), `${name} and the text of GitHub give the same notes`);
  }
  assert.doesNotThrow(() => checkUpdateFiles(dir, infos));
  assert.throws(() => checkUpdateFiles(dir, readUpdateFileInfos('0.5.6', dir) && { ...infos, linux: infos.win32 }), /latest-linux\.yml does not carry/);
}));

test('a version without notes is built, and only its release stops', () => withTempDir(async (dir) => {
  await buildUpdateFile(dir, 'linux', { notesDir: dir });
  const info = yaml.load(fs.readFileSync(path.join(dir, 'latest-linux.yml'), 'utf8'));
  assert.deepEqual([info.version, 'releaseNotes' in info, 'vendor' in info], ['0.5.6', false, false]);
  assert.throws(() => readUpdateFileInfos('0.5.6', dir), /There are no release notes/);
  fs.writeFileSync(path.join(dir, 'v0.5.6.md'), '## What\'s New\n\n- x\n');
  assert.throws(() => readUpdateFileInfos('0.5.6', dir), /There is no "## In short"/);

  const { jobs } = yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/build-release.yml'), 'utf8'));
  const onlyTags = "startsWith(github.ref, 'refs/tags/')";
  for (const id of ['verify-speakrs-release-artifacts', 'build-installer']) {
    const { steps } = jobs[id];
    const checks = steps.filter(({ run }) => run?.includes('scripts/update-notes.js'));
    assert.deepEqual(checks.map(({ run }) => run), ['node scripts/update-notes.js', ...(id === 'build-installer' ? ['node scripts/update-notes.js --built dist'] : [])]);
    for (const step of checks) assert.equal(step.if, onlyTags);
    assert.ok(steps.indexOf(checks[0]) < steps.findIndex(({ run }) => run === 'npm ci'), 'a release stops before anything is built');
  }
  const names = jobs['build-installer'].steps.map(({ name }) => name);
  const built = names.indexOf('Check that the update file carries the notes');
  for (const name of ['Notarize and staple macOS DMG', 'Build installers (Linux)', 'Build installer (Windows)']) assert.ok(names.indexOf(name) < built, name);
  assert.ok(built < names.indexOf('Upload installer artifacts'));
}));

test('the text that the workflow publishes on GitHub gives the app only its own parts', { skip: process.platform === 'win32' && 'a bash script of a Linux job' }, () => withTempDir((dir) => {
  const { jobs } = yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/build-release.yml'), 'utf8'));
  const { run } = jobs['publish-release'].steps.find(({ name }) => name === 'Build release notes');
  fs.mkdirSync(path.join(dir, 'docs/releases'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs/development'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'docs/development/RELEASE_FFMPEG_NOTICE.md'), path.join(dir, 'docs/development/RELEASE_FFMPEG_NOTICE.md'));
  // "All changes" is the last part of this file.
  const notes = NOTES.slice(0, NOTES.indexOf('## Installation'));
  fs.writeFileSync(path.join(dir, 'docs/releases/v0.5.6.md'), notes);
  const result = spawnSync('bash', ['--norc', '-ec', run.replace(/\$\{\{.*?\.version \}\}/g, '0.5.6').replace(/\$\{\{.*?\}\}/g, 'x')], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const published = fs.readFileSync(path.join(dir, 'release-notes.md'), 'utf8');
  assert.match(published, /### Downloads[\s\S]*## In short[\s\S]*\n## Third-party software\n\n### FFmpeg/);
  for (const platform of SYSTEMS) assert.deepEqual(readReleaseNotes(published, platform), readReleaseNotes(notes, platform));
}));
