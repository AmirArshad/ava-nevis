'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatBytes } = require('../../src/renderer/formatters');
const { buildAttentionView, describeRecoveryFailure, listShownCaptures, describeSavedFileGone } = require('../../src/renderer/attention-helpers');

const EMPTY = { folderUnreadable: false, captures: [], damagedList: null, missingAudio: [], keptInDoubt: null, leftOut: [], scanFailure: null };
const START = new Date(2026, 11, 14, 9, 30).toISOString();
const capture = (kind, name = kind, fields = {}) => ({
  kind, folderName: `${name}.capture`, startedAtIso: START, approxDurationSeconds: null, approxBytes: 648e6, ...fields,
});
const copy = (name, fields = {}) => ({
  name: `meetings.corrupt.${name}.json`, sizeBytes: 2048, modifiedIso: START, recent: true, recordingsKept: 41, ...fields,
});
const missing = (id, hasTranscript = true, title = `Title ${id}`) => ({ id, title, hasTranscript });
const build = (reply, more = {}) => buildAttentionView({ reply: { ...EMPTY, ...reply }, formatBytes, ...more });
const one = (reply, more) => { const { rows } = build(reply, more); assert.equal(rows.length, 1); return rows[0]; };
const said = ({ title, text }) => [title, text];

test('nothing to say gives no row', () => {
  assert.deepEqual(build({}), { count: 0, rows: [] });
  assert.deepEqual(buildAttentionView({ reply: null, formatBytes }), { count: 0, rows: [] });
});

test('a recording that was cut off has its facts and its own Recover', () => {
  const row = one({ captures: [capture('recoverable', 'a', { approxDurationSeconds: 42 * 60 })] });
  assert.deepEqual(said(row), ['A recording was cut off before it was saved', 'It may not be in History yet. Recover saves its audio to History.']);
  assert.equal(row.facts.length, 3);
  assert.match(row.facts[0], /^Started .*2026/);
  assert.deepEqual(row.facts.slice(1), ['about 42 min', '648 MB']);
  assert.deepEqual([row.recover.captureName, row.recover.label, row.recover.busy, row.recover.disabled], ['a.capture', 'Recover', false, false]);
  assert.match(row.recover.name, /^Recover recording started (14 December|December 14) at .*30/);
});

test('facts that are not known are left out', () => {
  const row = one({ captures: [capture('recoverable', 'a', { startedAtIso: null, approxBytes: null })] });
  assert.deepEqual([row.facts, row.recover.name], [[], 'Recover recording']);
});

test('while one recording is recovered only its row is busy and every other Recover is disabled', () => {
  const captures = [capture('recoverable', 'a'), capture('recoverable', 'b')];
  const { rows } = build({ captures }, { recoveringName: 'a.capture', recoveryBlocked: true });
  assert.deepEqual(rows.map((row) => [row.recover.label, row.recover.busy, row.recover.disabled]), [['Recovering…', true, false], ['Recover', false, true]]);
  assert.match(rows[0].recover.name, /^Recovering recording started/);
});

test('a failed recovery is told at its row in plain words, with the raw text apart', () => {
  const failure = { code: 'RECOVERY_FAILED', message: 'ffmpeg exited with 1' };
  const row = one({ captures: [capture('recoverable', 'a', { failure })] });
  assert.deepEqual([row.failure.message, row.failure.details, row.recover.label],
    ['The audio could not be recovered. Its files are kept. Try again.', 'ffmpeg exited with 1', 'Retry']);
  assert.match(row.recover.name, /^Retry recovering recording started/);
  // What the page just heard counts more, and a running attempt has no failure yet.
  const heard = one({ captures: [capture('recoverable', 'a', { failure })] }, { failures: new Map([['a.capture', { code: 'RECORDING_IN_PROGRESS', message: 'x' }]]) });
  assert.equal(heard.failure.message, 'It can be recovered when the current recording has ended. Its files are kept.');
  assert.equal(one({ captures: [capture('recoverable', 'a', { failure })] }, { recoveringName: 'a.capture', recoveryBlocked: true }).failure, null);
});

test('each failure code of main has a sentence of its own that says where the audio is', () => {
  const codes = ['RECOVERY_TIMEOUT', 'SESSION_LOCKED', 'INVALID_CAPTURE', 'CAPTURE_NOT_FOUND', 'RECORDING_IN_PROGRESS',
    'RECORDINGS_MAINTENANCE_IN_PROGRESS', 'RECOVERY_IN_PROGRESS', 'RECOVERY_UNAVAILABLE', 'QUIT_IN_PROGRESS', 'DISCOVERY_FAILED', 'SCAN_IMPORT_FAILED'];
  for (const code of codes) {
    const { known, message } = describeRecoveryFailure({ code, message: 'raw text' });
    assert.ok(known, code);
    assert.doesNotMatch(message, /raw|capture/i);
  }
  assert.equal(describeRecoveryFailure({ code: 'RECOVERY_FAILED', message: '[Errno 28] No space left on device' }).message,
    'The disk is full. Free some space, then try again. The audio is kept.');
  assert.equal(describeRecoveryFailure(new Error('')).message, 'The audio could not be recovered. Its files are kept. Try again.');
});

test('a recording that cannot be read says why where a person can do something about it', () => {
  const text = (reason) => one({ captures: [capture('unreadable', 'a', { reason })] });
  for (const reason of ['damaged', 'invalid', 'something new']) {
    assert.deepEqual(said(text(reason)), ['A recording cannot be read right now', 'AvaNevis cannot tell whether its audio can be recovered. Its files are kept.']);
  }
  assert.equal(text('newer-version').text, 'It was made with a newer version of AvaNevis. Update AvaNevis to recover it. Its files are kept.');
  assert.equal(text('no-access').text, 'AvaNevis may lack permission to open its files, or another program may be using them. Its files are kept. Refresh History to check again.');
  assert.equal(text('damaged').recover, null);
});

test('audio without its index and audio kept beside a saved recording have no Recover', () => {
  const lost = one({ captures: [capture('no-manifest')] });
  assert.deepEqual([...said(lost), lost.recover], ['A folder contains audio without a recording index',
    'It may be part of a discarded recording. AvaNevis keeps the audio and does not recover it automatically.', null]);
  const kept = one({ captures: [capture('desktop-kept', 'a', { meetingId: '1', title: 'Budget review' })] });
  assert.deepEqual([...said(kept), kept.recover], ['"Budget review" was saved without its desktop audio',
    'The desktop audio could not be mixed into the recording. The separate audio file was kept.', null]);
  assert.equal(one({ captures: [capture('desktop-kept', 'a', { title: null })] }).title, 'A recording was saved without its desktop audio');
  assert.equal(one({ captures: [capture('desktop-kept', 'a', { meetingId: '1', title: 'Old' })] }, { titles: new Map([['1', 'New']]) }).title,
    '"New" was saved without its desktop audio');
});

test('a damaged list names its copy and what was kept', () => {
  const row = (fields) => one({ damagedList: { current: null, copies: [copy('20261214_093000', fields)] } });
  assert.deepEqual(said(row()), ['The list of recordings was damaged',
    '41 recordings were kept. An exact copy of the damaged file was saved as meetings.corrupt.20261214_093000.json.']);
  assert.match(row({ recordingsKept: 1 }).text, /^1 recording was kept\. An exact/);
  assert.match(row({ recordingsKept: 0 }).text, /^No recording could be read from it\. An exact/);
  assert.match(row({ recordingsKept: null }).text, /^An exact copy/);
});

test('a damaged list without a copy says so', () => {
  const now = (copied) => build({ damagedList: { current: { copied, recordingsKept: 2 }, copies: [] } });
  assert.deepEqual(said(now(false).rows[0]), ['The list of recordings is damaged',
    '2 recordings can be read. AvaNevis could not save a copy of the damaged file yet, so it leaves that file unchanged and tries again at the next check.']);
  assert.deepEqual(now(true).rows, []);
});

test('earlier copies are one quiet line, and never the reason to show the block', () => {
  const copies = [copy('b', { recent: false }), copy('a', { recent: false })];
  assert.deepEqual(build({ damagedList: { current: null, copies } }), { count: 0, rows: [] });
  const { rows, count } = build({ damagedList: { current: null, copies }, missingAudio: [missing('1')] });
  assert.deepEqual([count, rows[0].kind, rows[0].quiet, rows[0].text], [1, 'earlier-copies', true, '2 earlier copies of a damaged list are kept, 4 KB.']);
  assert.equal(build({ damagedList: { current: null, copies: copies.slice(1) }, missingAudio: [missing('1')] }).rows[0].text,
    '1 earlier copy of a damaged list is kept, 2 KB.');
});

test('missing audio says whether the transcript is still there', () => {
  assert.deepEqual(said(one({ missingAudio: [missing('1', true, 'Budget review')] })),
    ['"Budget review" has no audio file', 'Its transcript is still in History.']);
  assert.deepEqual(said(one({ missingAudio: [missing('1', false, null)] })),
    ['"Recording without a title" has no audio file', 'It is in History with no transcript.']);
});

test('a recording that History no longer has is not named, and a new title is used', () => {
  const titles = new Map([['2', 'Renamed']]);
  assert.deepEqual(build({ missingAudio: [missing('1'), missing('2')] }, { titles }).rows.map((row) => row.title), ['"Renamed" has no audio file']);
});

test('files are counted with their size', () => {
  const doubt = (count) => one({ keptInDoubt: { count, totalBytes: 1.4e9 } });
  assert.deepEqual([...said(doubt(3)), doubt(3).facts], ['Files that match no recording',
    'AvaNevis could not tell whether they belong to a recording, so it keeps them.', ['3 files, 1.4 GB']]);
  assert.deepEqual([...said(doubt(1)), doubt(1).facts], ['A file that matches no recording',
    'AvaNevis could not tell whether it belongs to a recording, so it keeps it.', ['1 file, 1.4 GB']]);
  const [empty, same] = build({ leftOut: [{ reason: 'empty', count: 2, totalBytes: 0 }, { reason: 'same-name', count: 1, totalBytes: 2048 }] }).rows;
  assert.deepEqual([...said(empty), empty.facts], ['Empty audio files are not in History', 'They hold no audio. The files are kept.', ['2 files']]);
  assert.deepEqual([...said(same), same.facts], ['An audio file has the name of another recording',
    'This computer does not tell upper and lower case apart, so the file is not in History. It is kept. Give it another name, then refresh History.', ['1 file, 2 KB']]);
  const texts = (reason) => [1, 2].map((count) => said(one({ leftOut: [{ reason, count, totalBytes: 1 }] })));
  assert.deepEqual(texts('unreadable-name'), [
    ['An audio file is not in History', 'The name of this file has letters AvaNevis cannot read. Rename it to use it.'],
    ['Audio files are not in History', 'The names of these files have letters AvaNevis cannot read. Rename them to use them.'],
  ]);
  assert.deepEqual(texts('long-name'), [
    ['An audio file is not in History', 'The name of this file is too long. Rename it to use it.'],
    ['Audio files are not in History', 'The names of these files are too long. Rename them to use them.'],
  ]);
});

test('a folder that could not be checked is told once, whatever failed', () => {
  const words = ['The recordings folder could not be checked', 'New recordings may not be listed until the next check.'];
  assert.deepEqual(said(one({ folderUnreadable: true })), words);
  const row = one({ folderUnreadable: true, scanFailure: { message: 'boom' } });
  assert.deepEqual([...said(row), row.details], [...words, 'boom']);
});

test('the kinds come in the order of what a person can do about them', () => {
  const { rows } = build({
    folderUnreadable: true, missingAudio: [missing('1')], keptInDoubt: { count: 1, totalBytes: 1 }, leftOut: [{ reason: 'empty', count: 1, totalBytes: 0 }],
    captures: [capture('desktop-kept'), capture('no-manifest'), capture('unreadable'), capture('recoverable')],
    damagedList: { current: { copied: false, recordingsKept: 1 }, copies: [copy('b'), copy('a', { recent: false })] },
  });
  assert.deepEqual(rows.map((row) => row.kind), ['folder', 'recoverable', 'unreadable', 'no-manifest', 'desktop-kept',
    'damaged-now', 'damaged-list', 'earlier-copies', 'missing-audio', 'in-doubt', 'left-out']);
});

test('from three on a kind is one row with its count, that holds the others', () => {
  const list = (count) => Array.from({ length: count }, (_, index) => missing(String(index)));
  assert.deepEqual(build({ missingAudio: list(2) }).rows.map((row) => row.kind), ['missing-audio', 'missing-audio']);
  const { rows, count } = build({ missingAudio: list(14) });
  assert.deepEqual([count, rows.length, rows[0].title, rows[0].items.length, rows[0].items[0].text],
    [14, 1, '14 recordings have no audio file', 14, 'Its transcript is still in History.']);
  const title = (kind) => build({ captures: ['a', 'b', 'c'].map((name) => capture(kind, name)) }).rows[0].title;
  assert.equal(title('recoverable'), '3 recordings were cut off before they were saved');
  assert.equal(title('unreadable'), '3 recordings cannot be read right now');
  assert.equal(title('no-manifest'), '3 folders contain audio without a recording index');
  assert.equal(title('desktop-kept'), '3 recordings were saved without their desktop audio');
  assert.equal(build({ damagedList: { current: null, copies: ['a', 'b', 'c'].map((name) => copy(name)) } }).rows[0].title, 'The list of recordings was damaged 3 times');
});

test('the recordings with a Recover in sight are known by their name', () => {
  const captures = ['a', 'b', 'c'].map((name) => capture('recoverable', name));
  const view = build({ captures });
  assert.deepEqual([...listShownCaptures(view, new Set())], []);
  assert.deepEqual([...listShownCaptures(view, new Set(['recoverable']))], ['a.capture', 'b.capture', 'c.capture']);
  assert.deepEqual([...listShownCaptures(build({ captures: captures.slice(1) }), new Set())], ['b.capture', 'c.capture']);
});

const lost = (tracks, more = {}) => ({ key: 'mic:1', tracks, ofSeveralTracks: tracks.length > 1, secondsLeft: 3661, ...more });

test('a recording without its end says what is missing and what is there, and saves only on its own button', () => {
  const missingEnd = lost([{ track: 'mic', seconds: 12.2, state: 'short' }]);
  const failure = { code: 'END_MISSING', message: 'x' };
  const row = one({ captures: [capture('recoverable', 'a', { missingEnd, failure })] });
  assert.deepEqual(said(row), ['The end of an interrupted recording is missing',
    'The last 12 seconds of this recording are missing. 1 hour 1 minute 1 second of audio can be saved to History, with silence for the missing part. Its files are kept until the recording is saved.']);
  assert.deepEqual([row.recover.label, row.recover.captureName, row.recover.acceptMissingEnd, row.failure], ['Save what is there', 'a.capture', 'mic:1', null]);
  assert.match(row.recover.name, /^Save what is there of the recording started/);
  const changed = one({ captures: [capture('recoverable', 'a', { missingEnd, failure: { code: 'END_MISSING_CHANGED', message: 'x' } })] });
  assert.match(changed.failure.message, /has changed, so nothing was saved/);
  assert.equal(one({ captures: [capture('recoverable', 'a')] }).recover.acceptMissingEnd, null);
});

test('each track is named when the recording has two', () => {
  const text = (...tracks) => one({ captures: [capture('recoverable', 'a', { missingEnd: lost(tracks, { ofSeveralTracks: true }) })] }).text.split('. ')[0];
  const mic = { track: 'mic', seconds: 200, state: 'short' };
  assert.equal(text(mic), 'The last 3 minutes 20 seconds of the microphone audio are missing');
  assert.equal(text(mic, { track: 'desktop', seconds: 0.4, state: 'short' }),
    'The last 3 minutes 20 seconds of the microphone audio are missing, and the last second of the desktop audio is missing');
  assert.equal(text({ ...mic, state: 'empty' }), 'None of the microphone audio is left');
  assert.match(text(mic, { track: 'desktop', seconds: 9, state: 'unreadable' }), /, and the desktop audio cannot be read$/);
});

test('a saved recording whose file is gone offers to save it again, in one row', () => {
  const view = build({
    captures: [capture('saved-gone', 'a', { meetingId: 7, title: 'Planning' })],
    missingAudio: [{ id: '7', title: 'Planning', hasTranscript: true }, { id: '8', title: 'Other', hasTranscript: true }],
  });
  assert.equal(view.count, 2);
  const [row, other] = view.rows;
  assert.deepEqual(said(row), ['The saved file of "Planning" is gone',
    'The original audio is still on this computer, so the recording can be saved again.']);
  assert.deepEqual([row.recover.label, row.recover.name, row.recover.saveAgain], ['Save again', 'Save "Planning" again', true]);
  assert.match(other.title, /"Other" has no audio file/);
  const failed = one({ captures: [capture('saved-gone', 'a', { failure: { code: 'SAVE_AGAIN_NOT_POSSIBLE', message: 'x' } })] });
  assert.match(failed.failure.message, /may have been deleted or moved/);
  assert.equal(failed.recover.label, 'Save again');
});

test('original audio that may belong to a deleted recording is named and not offered', () => {
  const row = one({ captures: [capture('raw-kept', 'a')] });
  assert.deepEqual([row.recover, row.title], [null, 'The original audio of a recording was kept']);
});

test('the question about lost files names them, and not all of very many', () => {
  const lostFiles = Array.from({ length: 7 }, (_, index) => ({ title: `T${index}`, startedAtIso: null }));
  const { title, message } = describeSavedFileGone(lostFiles);
  assert.equal(title, 'The saved files of 7 recordings are gone');
  assert.match(message[0], /"T4" and 2 more\.$/);
  assert.match(describeSavedFileGone([{ title: null, startedAtIso: null }]).message[0], /of "Recording without a title"\./);
  assert.match(describeSavedFileGone([{ title: null, startedAtIso: '2026-12-14T08:30:00.000Z' }]).message[0], /of the recording started /);
});
