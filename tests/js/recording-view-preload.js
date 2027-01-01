'use strict';

/** A library in memory behind the page. Every call is written down, so a test can say which ones change something. */

const { ipcRenderer } = require('electron');

const SEGMENTS = 60;

function clock(seconds) {
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

const TRANSCRIPT = [
  '# Audio Transcript\n', '**File:** garden.wav  ', '**Date:** 2026-12-20 10:15:00  ', '**Duration:** 01:00  ', '**Language:** English\n',
  '---\n', '## Transcript\n',
  ...Array.from({ length: SEGMENTS }, (_, index) => (
    `[${clock(index)} - ${clock(index + 1)}] **Speaker ${(index % 2) + 1}:** Line ${index + 1} about the garden and what it needs before spring.\n`
  )),
].join('\n');

function createMeeting(number, extra = {}) {
  return {
    id: `r${number}`, title: `Recording ${number}`, date: `2026-12-${String(26 - number).padStart(2, '0')}T10:15:00`, duration: '1:00',
    language: 'en', tag: null, transcriptionStatus: 'completed', transcript: TRANSCRIPT, audioPath: `r${number}.wav`,
    transcriptionResult: { attemptId: `attempt-${number}`, engine: 'parakeet', device: 'cpu' },
    ai: { diarization: { status: 'completed', speakerCount: 2, speakerNames: {} } },
    ...extra,
  };
}

const MODEL = {
  modelId: 'small', modelName: 'Small', installed: true, setupComplete: true, status: 'ready',
  languagePolicy: { languages: ['en'], names: { en: 'English' } },
};

const library = new Map([
  createMeeting(1, {
    summary: '## Decisions\n\nPlant the hedge in March.',
    ai: { diarization: { status: 'completed', speakerCount: 2, speakerNames: {} }, summary: { markdownPath: 'r1.md', language: 'en' } },
  }),
  createMeeting(2),
  createMeeting(3, { transcriptionStatus: 'failed', transcript: '', transcriptionError: 'boom', ai: undefined }),
  ...Array.from({ length: 22 }, (_, index) => createMeeting(index + 4)),
].map((meeting) => [meeting.id, meeting]));

const testPage = { calls: [], library, listeners: {}, summary: null, input: (...command) => ipcRenderer.invoke('test-input', ...command) };
window.__recordingView = testPage;

const copy = (value) => structuredClone(value);
const answers = {
  getPlatform: async () => 'win32',
  warmUpAudioSystem: async () => ({}),
  checkGPU: async () => ({ hasGPU: false }),
  checkCUDA: async () => ({ installed: false }),
  getAudioDevices: async () => ({ inputs: [{ id: '1', name: 'Test microphone' }], outputs: [], loopbacks: [{ id: '2', name: 'Test speakers' }], defaults: {} }),
  getSystemInfo: async () => ({}),
  getRecordingState: async () => ({ state: 'idle' }),
  scanRecordings: async () => ({ added: 0 }),
  listMeetings: async () => [...library.values()].map(({ transcript, summary, ...meeting }) => copy({ ...meeting, hasSummary: Boolean(summary) })),
  getMeeting: async (id) => copy(library.get(String(id)) || null),
  updateMeeting: async (id, { speakerNames, title, tag, languageDoubt }) => {
    const meeting = library.get(String(id));
    if (title !== undefined) meeting.title = title;
    if (tag !== undefined) meeting.tag = tag;
    if (languageDoubt === false) delete meeting.transcriptionResult.languageDoubt;
    if (speakerNames) meeting.ai.diarization.speakerNames = { ...meeting.ai.diarization.speakerNames, ...speakerNames };
    return copy(meeting);
  },
  // Never ends, so that what the page shows while it runs can be looked at.
  retryTranscription: () => new Promise(() => {}),
  cancelPendingTranscription: async ({ meetingId }) => {
    Object.assign(library.get(meetingId), { transcriptionStatus: 'failed', transcriptionError: 'Transcription was cancelled.' });
    return { success: true };
  },
  cancelSummaryGeneration: async () => ({ canceled: true }),
  getTranscriptionEngineStatus: async () => ({ status: 'ready', adapterId: 'parakeet-onnx-windows-cpu-v1', device: 'cpu' }),
  deleteMeeting: async (id) => { library.delete(String(id)); return { success: true }; },
  getAiAddonStatus: async () => ({ features: { summary: MODEL }, summaryLibrary: { defaultModelId: MODEL.modelId, models: [MODEL] } }),
  generateSummary: (options) => new Promise((resolve) => {
    testPage.summary = (text) => {
      const meeting = library.get(options.meetingId);
      meeting.summary = text;
      resolve({ meeting: copy(meeting) });
    };
  }),
};

window.electronAPI = new Proxy({}, {
  get(_target, key) {
    if (key === 'buildFileUrl') return () => process.env.AVANEVIS_TEST_RECORDING_URL;
    if (typeof key !== 'string') return undefined;
    if (key.startsWith('on')) return (callback) => { testPage.listeners[key] = callback; return () => {}; };
    if (!answers[key]) return undefined;
    return (...args) => { testPage.calls.push([key, ...copy(args)]); return answers[key](...args); };
  },
});
