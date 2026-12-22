'use strict';

// The Parakeet meeting job with fake Speaker Identification, admission and transcription children.

const fs = require('node:fs');
const path = require('node:path');

const { createParakeetJob } = require('../../src/main/transcription/parakeet-job');
const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
const { TRANSCRIPT, createJobHarness } = require('./transcription-job-harness');

const LINUX = { platform: 'linux', arch: 'x64', osRelease: '6.8.0' };
const MAC = { platform: 'darwin', arch: 'arm64', osRelease: '24.0.0' };
const SPEAKER_STATUS = { modelRef: 'speaker-model', requiredDevice: 'cpu', engine: 'speakrs' };
const TURNS = { speakerSegments: [{ start: 0, end: 1, speaker: 'S1' }], duration: 1, hasUsableWindows: true };

function parakeetRequest(target = LINUX, language = 'en') {
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language, parakeetDevice: target === LINUX ? 'cpu' : undefined }, target);
  if (!resolved.ok) throw new Error(resolved.message);
  return { ...resolved.request, attemptId: 'attempt-1' };
}

/**
 * `speakers` is the Speaker Identification status, null for a plain run. `turns` is what that pass
 * returns. `child` is the transcription result, or a function of the attempt ('guided' or 'plain').
 */
function createParakeetHarness(t, {
  target = LINUX, request = parakeetRequest(target), points = {}, speakers = null, turns = TURNS, child = {},
  commit, overrides = {},
} = {}) {
  const harness = createJobHarness(t, { request, points, commit });
  const { context, step, fakeChild } = harness;
  const device = target === MAC ? 'metal' : 'cpu';
  Object.assign(context, {
    transcriptionTargetOptions: () => target,
    distributionMode: 'direct',
    resourcesPath: harness.root,
    summarizeDiarizationError: (message) => (message ? `speakers(${message})` : ''),
    getParakeetSystemCudaDirs: async () => [],
    requiresStoreParakeetCuda: () => false,
    invalidateParakeetProbeCache: () => {},
    buildDiarizationChildEnv: (options) => options,
    buildManagedDiarizationGuidedTranscriptionArgs: (options) => options,
    getGuidedDiarizationStatusForJob: async () => {
      const found = await step('speaker status');
      return found === undefined ? speakers : found;
    },
    getParakeetStatusForJob: async (options) => {
      const found = await step('engine status', options);
      return found || { status: 'ready', runtimeDir: 'runtime', artifactRevision: request.artifactRevision, runtimeLockId: request.runtimeLockId };
    },
    probeParakeetRuntime: async () => (await step('probe')) || { deviceAvailable: true, device },
    spawnTrackedPython: (args) => {
      harness.log.push('speaker pass');
      (harness.calls['speaker pass'] ||= []).push(args);
      if (args.preparedAudioDir) fs.writeFileSync(path.join(args.preparedAudioDir, 'prepared.wav'), 'pcm');
      const hooked = points['speaker pass'] ? points['speaker pass'](harness.control, args) : undefined;
      const output = { ...turns, ...(args.preparedAudioDir ? { preparedAudioPath: path.join(args.preparedAudioDir, 'prepared.wav') } : {}) };
      return fakeChild(hooked || { stdout: JSON.stringify(output) });
    },
    runParakeetProcessForJob: async (options) => {
      const attempt = options.speakerTurnsPath ? 'guided' : 'plain';
      fs.writeFileSync(options.candidatePath, TRANSCRIPT);
      await step(`${attempt} child`, options);
      return {
        text: 'Hello.', segments: [], duration: 1, engine: 'parakeet', device, computeType: 'int8', language: 'en',
        ...(attempt === 'guided' ? { diarization: { speakers: 2 } } : {}),
        ...(typeof child === 'function' ? child(attempt) : child),
      };
    },
    persistGuidedDiarizationArtifacts: async (...args) => {
      const saved = await step('save speakers', args);
      return saved === undefined ? { meeting: { id: 'saved', ai: { diarization: { speakerCount: 2 } } } } : saved;
    },
    persistDiarizationFailureArtifacts: async (...args) => {
      const saved = await step('save speaker failure', args);
      return saved === undefined ? { id: 'without speakers' } : saved;
    },
    ...overrides,
  });
  const job = createParakeetJob(context);
  return { ...harness, request, runJob: (options) => harness.run(job.runParakeetMeetingJob, options) };
}

module.exports = { LINUX, MAC, SPEAKER_STATUS, TURNS, parakeetRequest, createParakeetHarness };
