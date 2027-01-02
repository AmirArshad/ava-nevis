'use strict';

/**
 * The made-up library of ./library as the answers of main, on top of those of the renderer smoke test. `options` say
 * what differs for one screen; `options.answers` replaces single channels.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createAnswers } = require('../fixtures/electron/renderer-smoke-ipc');
const { listTinyAsrModelSpecs } = require('../../src/main/tinyasr-catalog');

const LIBRARY = path.join(__dirname, 'library');
/** The clock of every picture: 2026-03-18 09:30 UTC. */
const NOW = Date.UTC(2026, 2, 18, 9, 30);
/** An answer that never comes, for screens that show that something runs. */
const NEVER = Symbol('never');

const readJson = (name) => JSON.parse(fs.readFileSync(path.join(LIBRARY, name), 'utf8'));
const readText = (folder, id) => {
  try {
    return fs.readFileSync(path.join(LIBRARY, folder, `${id}.md`), 'utf8');
  } catch {
    return '';
  }
};

const MEETINGS = readJson('meetings.json').map((meeting) => ({
  ...meeting,
  audioPath: `/userData/${meeting.audioPath}`,
  transcriptPath: `/userData/${meeting.transcriptPath}`,
}));

/** A silent WAV of the stated length for every recording, sparse, so that the player has something to open. */
function writeSilence(dir) {
  const rate = 8000;
  fs.mkdirSync(path.join(dir, 'recordings'), { recursive: true });
  for (const meeting of MEETINGS) {
    const size = rate * meeting.durationSeconds;
    const header = Buffer.alloc(44);
    header.write('RIFF');
    header.writeUInt32LE(36 + size, 4);
    header.write('WAVEfmt ', 8);
    // 16 bytes of format: PCM, one channel, 8 bits.
    [[16, 16], [20, 0x10001], [24, rate], [28, rate], [32, 0x80001]].forEach(([at, value]) => header.writeUInt32LE(value, at));
    header.write('data', 36);
    header.writeUInt32LE(size, 40);
    const file = path.join(dir, 'recordings', path.basename(meeting.audioPath));
    fs.writeFileSync(file, header);
    fs.truncateSync(file, 44 + size);
    meeting.audioPath = file;
  }
}

/** The add-ons of a computer that runs them, with nothing of them downloaded when `installed` is false. */
function addonStatus(installed = true) {
  const status = createAnswers('used')['get-ai-addon-status']();
  const { diarization, summary } = status.features;
  // The fixtures were read on a computer without the helper program, which every installed app has.
  Object.assign(diarization, { setupComplete: installed, cliPresent: true, cliMissingMessage: null });
  if (installed) return status;
  for (const feature of [diarization, summary]) Object.assign(feature, { status: 'notConfigured', setupComplete: false });
  for (const cache of [diarization.packCache, diarization.runtimeCache, summary.cache, summary.runtimeCache]) {
    Object.assign(cache, { installed: false, valid: false, validationStatus: 'missing', reason: null });
  }
  status.summaryLibrary.defaultModelId = null;
  for (const model of status.summaryLibrary.models) {
    Object.assign(model, { installed: false, setupComplete: false, status: 'notConfigured', modelWeightsValid: false, installedBytes: 0, reclaimableBytes: 0 });
  }
  return status;
}

/** TinyASR with none of its models downloaded, which the fixtures do not answer. */
const TINYASR = {
  ok: true, engine: 'tinyasr', status: 'notInstalled', installed: false,
  models: listTinyAsrModelSpecs().map(({ id, displayName }) => ({ id, displayName, status: 'notInstalled', installed: false, ready: false, modelBytes: 180_000_000 })),
};
const engineStatus = (base) => (options) => (options?.engine === 'tinyasr' ? TINYASR : base['get-transcription-engine-status'](options));
const THREADS = readJson('chats.json');
const DELETED = readJson('recently-deleted.json');

/** The running and the waiting recording of the library. */
const QUEUE = {
  jobs: [
    { meetingId: 'meeting-05', status: 'active', phase: 'transcribing', title: 'Lecture on soil and compost', durationSeconds: 5308, percent: 46 },
    { meetingId: 'meeting-04', status: 'queued', phase: 'queued', title: 'Interview about the old orchard', durationSeconds: 3141 },
  ],
  activeMeetingId: 'meeting-05',
  pendingCount: 1,
  busyCount: 2,
  seq: 2,
  resumePending: { count: 0, meetingIds: [] },
};
const NO_QUEUE = { jobs: [], activeMeetingId: null, pendingCount: 0, busyCount: 0, seq: 2, resumePending: { count: 0, meetingIds: [] } };

const getMeeting = (meetings) => (id) => {
  const meeting = meetings.find((item) => item.id === id);
  if (!meeting) return null;
  const done = meeting.transcriptionStatus === 'completed';
  const summary = meeting.ai?.summary ? readText('summaries', id) : '';
  return { ...meeting, transcript: done ? readText('transcripts', id) : '', summary, summaryStale: false };
};

const search = (query) => {
  const words = String(query?.query ?? query ?? '').toLowerCase();
  const found = MEETINGS.map((meeting) => ({ meeting, lines: readText('transcripts', meeting.id).split('\n') }))
    .map(({ meeting, lines }) => ({ meeting, line: lines.find((line) => line.toLowerCase().includes(words) && !line.startsWith('#')) }))
    .filter(({ line }) => words && line)
    .slice(0, 12);
  return {
    meetings: found.map(({ meeting, line }) => {
      const at = line.toLowerCase().indexOf(words);
      const parts = [{ text: line.slice(0, at), match: false }, { text: line.slice(at, at + words.length), match: true }, { text: line.slice(at + words.length), match: false }];
      return { meetingId: meeting.id, score: 1, matches: [], bestPassage: { startSec: 31, snippetParts: parts } };
    }),
  };
};

const threadList = (threads) => ({ threads: threads.map(({ messages, ...thread }) => ({ ...thread, messageCount: messages.length })) });

const recentlyDeleted = (entries) => ({
  success: true, retentionDays: 30, totalBytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0), entries, unreadable: [],
});

const IDLE = { state: 'idle', sessionId: null, startedAt: null, captureMode: 'mic-and-desktop', mutedSources: { mic: false, desktop: false }, desktopDegraded: false };

/**
 * @param {object} [options]
 * @param {boolean} [options.fresh] Nothing is set up: no models, no recordings.
 * @param {object} [options.recording] What main says of a running recording, over an idle one.
 */
function createWorld({ fresh = false, empty = false, queue, recording, deleted = DELETED, threads = THREADS, answers = {} } = {}) {
  const base = createAnswers(fresh ? 'fresh' : 'used');
  const meetings = fresh || empty ? [] : MEETINGS;
  return {
    ...base,
    'get-transcription-engine-status': engineStatus(base),
    ...(fresh ? {} : { 'get-ai-addon-status': () => addonStatus() }),
    'get-update-state': () => ({ ...base['get-update-state'](), currentVersion: '0.5.7' }),
    'get-system-info': () => ({ ...base['get-system-info'](), app: '0.5.7', electron: '43.0.0' }),
    'check-gpu': () => ({ ...base['check-gpu'](), driverVersion: '580.95.05' }),
    'get-recording-state': () => (recording ? { ...IDLE, state: 'recording', sessionId: 1, startedAt: NOW - 754000, ...recording } : IDLE),
    'get-transcription-queue-state': () => queue || (meetings.length ? QUEUE : NO_QUEUE),
    'list-meetings': () => meetings,
    'scan-recordings': () => ({ added: 0, scanned: meetings.length, skipped: meetings.length }),
    'get-meeting': getMeeting(meetings),
    'search-history': search,
    'list-recently-deleted': () => recentlyDeleted(fresh || empty ? [] : deleted),
    'list-chat-threads': () => threadList(fresh || empty ? [] : threads),
    'get-chat-thread': (request) => ({ thread: threads.find((thread) => thread.id === request?.threadId) || threads[0] }),
    'run-recording-preflight': () => ({ canRecord: true, success: true, errors: [], warnings: [] }),
    'set-appearance': (choice) => choice,
    ...answers,
  };
}

module.exports = { MEETINGS, NEVER, NOW, NO_QUEUE, addonStatus, createWorld, writeSilence };
