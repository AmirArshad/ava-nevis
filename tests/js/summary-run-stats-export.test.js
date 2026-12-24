'use strict';

/** The summary JSON sidecar may carry a `runStats` block. Neither a missing nor a damaged one may cost an export its summary. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createFileExportIpc } = require('../../src/main/file-export-ipc');
const { createStorageExportService } = require('../../src/main/storage-export-service');
const { isSafeRecordingsJsonPath, isSafeRecordingsMarkdownPath } = require('../../src/main-process/path-safety-helpers');

const BLOCK = {
  version: 1,
  runtimeBuild: 13171,
  contextTokens: 32768,
  durationMs: 101400,
  chunks: 1,
  merges: 0,
  splits: 0,
  retries: 0,
  promptCount: 2,
  prompts: [{ kind: 'chunk', tokens: 24593 }, { kind: 'summary-check' }],
};
const CASES = [undefined, BLOCK, null, 'text', 7, [], { prompts: [null, { kind: 3, tokens: 'many' }] }];

function library(t, runStats) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-run-stats-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const userData = path.join(root, 'userData');
  const recordings = path.join(userData, 'recordings');
  fs.mkdirSync(recordings, { recursive: true });
  const sidecar = { summary: { summary: 'Overview' }, metadata: { language: 'en' }, runStats };
  const jsonPath = path.join(recordings, 'a.summary.json');
  const transcriptPath = path.join(recordings, 'a.md');
  fs.writeFileSync(jsonPath, `${JSON.stringify(sidecar, null, 2)}\n`);
  fs.writeFileSync(transcriptPath, '# Transcript\n\nHello.\n');
  const meeting = { id: 'a', title: 'A', transcriptPath, ai: { summary: { status: 'completed', jsonPath } } };
  fs.writeFileSync(path.join(recordings, 'meetings.json'), JSON.stringify([meeting]));
  return { root, userData, recordings, sidecar, jsonPath, meeting };
}

for (const runStats of CASES) {
  test(`transcript JSON export shows the summary and leaves the run numbers out: ${JSON.stringify(runStats)?.slice(0, 40)}`, async (t) => {
    const lib = library(t, runStats);
    const target = path.join(lib.root, 'out.json');
    const handlers = {};
    createFileExportIpc({
      app: { getPath: () => lib.userData, isPackaged: false },
      path,
      fs,
      dialog: { showSaveDialog: async () => ({ canceled: false, filePath: target }) },
      BrowserWindow: { fromWebContents: () => null },
      shell: { openPath: async () => '' },
      isSafeRecordingsMarkdownPath,
      isSafeRecordingsJsonPath,
      getLegalNoticesPath: () => null,
      getMeeting: async () => lib.meeting,
      assertTrustedRendererSender: () => {},
      dirname: path.join(__dirname, '../../src'),
    }).registerIpc({ handle: (channel, handler) => { handlers[channel] = handler; } });

    const result = await handlers['save-transcript-as']({ sender: {} }, {
      suggestedName: 'A', content: '# Transcript\n\nHello.\n', format: 'json', meetingId: 'a',
    });
    assert.equal(result.ok, true);
    const text = fs.readFileSync(target, 'utf8');
    assert.deepEqual(JSON.parse(text).summary.structured, { summary: 'Overview' });
    assert.doesNotMatch(text, /runStats|13171/);
  });

  test(`ZIP export keeps the summary file as it is: ${JSON.stringify(runStats)?.slice(0, 40)}`, async (t) => {
    const lib = library(t, runStats);
    const target = path.join(lib.root, 'export.zip');
    const result = await createStorageExportService({
      app: { getPath: () => lib.userData, getVersion: () => '0.5.4' },
      dialog: { showSaveDialog: async () => ({ canceled: false, filePath: target }) },
      shell: { openPath: async () => '' },
    }).exportUserDataZip({}, {});
    assert.equal(result.success, true);
    assert.deepEqual(result.warnings, []);
    const entry = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c',
      'import sys, zipfile\nsys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read("recordings/a.summary.json"))', target]);
    assert.deepEqual(JSON.parse(entry), JSON.parse(fs.readFileSync(lib.jsonPath)));
  });
}
