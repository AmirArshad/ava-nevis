'use strict';

// The real service and library with a job of each engine: every step in main and in the library is real, and only the
// programs are not. `ran` lists what ran.

const fs = require('node:fs');

const { createDownloader, createTinyAsrHome } = require('./tinyasr-install-fixture');
const { setupTinyAsr } = require('../../src/main/tinyasr-setup');
const { createTinyAsrApp, spawnFakeTranscriber } = require('./tinyasr-app-harness');

function openThreeEngineApp(t, deps = {}) {
  const home = createTinyAsrHome(t);
  const ran = [];
  const app = createTinyAsrApp(home, {
    spawnTranscriber: (args) => { if (args.includes('transcribe')) ran.push('tinyasr'); return spawnFakeTranscriber(args); },
    setupTinyAsrImplementation: (options) => setupTinyAsr({ ...options, downloader: createDownloader() }),
    languageDetectorDownloader: createDownloader(),
    getParakeetStatusForImport: async () => ({ status: 'ready' }),
    getParakeetStatusForJob: async ({ adapterId }) => {
      const { getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
      const { runtimeLockId, artifactRevision } = getAdapterSpec(adapterId);
      return { status: 'ready', runtimeDir: 'runtime', runtimeLockId, artifactRevision };
    },
    resolveDefaultParakeetAdapterId: () => null,
    probeParakeetRuntime: async (_dir, { expectedDevice }) => ({ deviceAvailable: true, device: expectedDevice }),
    runParakeetProcessForJob: async ({ candidatePath, request }) => {
      ran.push('parakeet');
      fs.writeFileSync(candidatePath, '# Audio Transcript\n\n## Transcript\n\nNew text.\n');
      const { getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
      return { text: 'New text.', segments: [], duration: 1, engine: 'parakeet', language: 'en', device: getAdapterSpec(request.adapterId).device, computeType: 'int8' };
    },
    getQwen3AsrStatusImplementation: async ({ modelId }) => ({ status: 'ready', models: [{ id: modelId, status: 'ready' }] }),
    detectQwen3AsrCuda13: async () => false,
    detectCpuAvx2SupportImplementation: async () => true,
    verifyQwen3AsrModelFilesImplementation: async () => { ran.push('qwen3-asr files'); },
    verifyQwen3AsrRuntimeFilesImplementation: async () => ({ executablePath: 'crispasr' }),
    runQwen3AsrProcessForJob: async ({ candidatePath, device }) => {
      ran.push('qwen3-asr');
      fs.writeFileSync(candidatePath, '# Audio Transcript\n\n## Transcript\n\nNew text.\n');
      return { text: 'New text.', segments: [], duration: 1, engine: 'qwen3-asr', language: 'zh', device };
    },
    ...deps,
  });
  return { ...app, home, ran };
}

module.exports = { openThreeEngineApp };
