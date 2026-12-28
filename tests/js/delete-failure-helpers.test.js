'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { describeFailedDeletes, describeFailedRename } = require('../../src/renderer/delete-failure-helpers');

/** What main throws after Python stopped: its log lines and the error that ended it. */
const fromPython = (...lines) => new Error(
  `Error invoking remote method 'delete-meeting': Error: Failed to delete meeting: ${lines.join('\n')}`,
);
const LOCKED = fromPython(
  'Traceback (most recent call last):',
  "RuntimeError: Failed to prepare audio file for deletion after 3 attempts: [WinError 32] The process cannot access the file because it is being used by another process: 'C:\\\\Users\\\\mina\\\\recordings\\\\a.opus' -> 'C:\\\\Users\\\\mina\\\\recordings\\\\.a.opus.deleting.1'",
);
const OTHER = fromPython('OSError: [Errno 28] No space left on device');

test('a recording whose file is open elsewhere is named with that reason', () => {
  const view = describeFailedDeletes([{ title: 'Budget review', error: LOCKED }]);
  assert.equal(view.message, '"Budget review" could not be deleted. One of its files is open in another program. Close that program, then try again.');
  assert.match(view.details, /^Failed to delete meeting: Traceback[\s\S]*WinError 32/);
  assert.doesNotMatch(view.details, /mina|remote method/);
});

test('each way Windows says that a file is open counts', () => {
  for (const text of [
    'RuntimeError: [WinError 5] Access is denied', 'RuntimeError: [WinError 33] locked a portion of the file',
    "EBUSY: resource busy or locked, unlink 'a.wav'", 'EPERM: operation not permitted',
  ]) {
    assert.match(describeFailedDeletes([{ title: 'A', error: new Error(text) }]).message, /open in another program/, text);
  }
});

test('a lock that was gone at the next try is not blamed on the recording', () => {
  for (const error of [
    fromPython('File locked (attempt 1/3), retrying... ([WinError 32] in use)', 'OSError: [Errno 28] No space left on device'),
  ]) {
    assert.equal(
      describeFailedDeletes([{ title: 'A', error }]).message,
      '"A" could not be deleted. If it is still in History, try again. Otherwise look for it in Recently Deleted.',
    );
  }
  assert.equal(
    describeFailedDeletes([{ title: 'A', error: fromPython('Meeting not found: 17') }]).message,
    'Deleting "A" did not finish, and it is no longer in History. Look for it in Recently Deleted.',
  );
});

test('a delete that the list of recordings stopped names the list, and says that the recording is still there', () => {
  const BUSY = fromPython('Traceback (most recent call last):', "filelock._error.Timeout: The file lock '/r/meetings.json.lock' could not be acquired.");
  const message = (...failures) => describeFailedDeletes(failures).message;
  assert.equal(message({ title: 'A', error: BUSY }), '"A" could not be deleted. The list of recordings is busy. It is still in History. Wait a moment, then try again.');
  const unsaved = [
    "PermissionError: [WinError 5] Access is denied: 'C:\\\\r\\\\meetings.a1.tmp' -> 'C:\\\\r\\\\meetings.json'",
    "PermissionError: [WinError 32] in use: 'C:\\\\r\\\\meetings.a1.tmp'",
    "PermissionError: [Errno 13] Permission denied: '/r/meetings.a1.tmp'",
  ].map((text) => ({ title: 'A', error: fromPython('Traceback (most recent call last):', text) }));
  for (const failure of unsaved) {
    assert.equal(
      message(failure),
      '"A" could not be deleted. The list of recordings could not be saved. Its file may be open in another program or protected from changes. It is still in History. Close any program using it, then try again.',
    );
  }
  assert.match(message({ title: 'A', error: BUSY }, { title: 'B', error: BUSY }), /is busy\. They are still in History\. Wait/);
  // One of them is gone, or was stopped by something else: only what is true for all is said.
  assert.doesNotMatch(message({ title: 'A', error: BUSY }, { title: 'B', error: BUSY, gone: true }), /still in History/);
  assert.match(message({ title: 'A', error: BUSY }, { title: 'B', error: OTHER }), /If they are still in History, try again\./);
  // A file of the recording that is refused says nothing about the list.
  assert.doesNotMatch(message({ title: 'A', error: fromPython('Traceback (most recent call last):', "PermissionError: [Errno 13] Permission denied: '/r/a.opus'") }), /list of recordings/);
});

test('a delete that main refused to begin says what stands in the way', () => {
  const refused = (code) => new Error(`Error invoking remote method 'delete-meeting': Error: ${code}: text for the log`);
  assert.equal(
    describeFailedDeletes([{ title: 'A', error: refused('RECORDINGS_MAINTENANCE_IN_PROGRESS') }]).message,
    '"A" could not be deleted. AvaNevis is still working in the recordings folder. It is still in History. Wait a moment, then try again.',
  );
  assert.equal(describeFailedDeletes([{ title: 'A', error: refused('QUIT_IN_PROGRESS') }]).message, '"A" could not be deleted. AvaNevis is closing. It is still in History.');
  const both = [{ title: 'A', error: refused('QUIT_IN_PROGRESS') }, { title: 'B', error: refused('QUIT_IN_PROGRESS') }];
  assert.match(describeFailedDeletes(both).message, /AvaNevis is closing\. They are still in History\.$/);
  both[1].gone = true;
  assert.match(describeFailedDeletes(both).message, /AvaNevis is closing\.$/, 'one of them is not there any more');
});

test('a caller that read the list again and missed the recording there can say so', () => {
  const stopped = fromPython('Process was terminated.');
  assert.equal(describeFailedDeletes([{ title: 'A', error: stopped, gone: true }]).message, 'Deleting "A" did not finish, and it is no longer in History. Look for it in Recently Deleted.');
  assert.equal(describeFailedDeletes([{ title: 'A', error: LOCKED, gone: true }]).message, '"A" could not be deleted. One of its files is open in another program.');
});

test('several recordings that are all gone from History say so together, and one that is not changes that', () => {
  const missing = fromPython('Meeting not found: 17');
  const message = (...failures) => describeFailedDeletes(failures).message;
  assert.equal(
    message({ title: 'A', error: OTHER, gone: true }, { title: 'B', error: missing }),
    'Deleting "A" and "B" did not finish, and they are no longer in History. Look for them in Recently Deleted.',
  );
  assert.equal(
    message({ title: 'A', error: OTHER }, { title: 'B', error: missing }),
    '"A" and "B" could not be deleted. If they are still in History, try again. Otherwise look for them in Recently Deleted.',
  );
});

test('up to three recordings are named, the rest is counted, and the details name all of them', () => {
  const failures = (...titles) => titles.map((title) => ({ title, error: LOCKED }));
  const names = (list) => describeFailedDeletes(list).message.split(' could not')[0];
  assert.equal(names(failures('A', 'B')), '"A" and "B"');
  assert.equal(names(failures('A', 'B', 'C')), '"A", "B" and "C"');
  assert.equal(names(failures('A', 'B', 'C', 'D', 'E')), '"A", "B", "C" and 2 more');
  const { details } = describeFailedDeletes(failures('A', 'B', 'C', 'D', 'E'));
  assert.match(details, /^A: [\s\S]*\n\nE: /);
});

test('several recordings get one reason, which is true for all of them', () => {
  const reason = (...errors) => describeFailedDeletes(errors.map((error) => ({ title: 'A', error }))).message.split('deleted. ')[1];
  assert.equal(reason(LOCKED, LOCKED), 'Some of their files are open in another program. Close that program, then try again.');
  assert.equal(reason(LOCKED, OTHER), 'Some of the files are open in another program. Close that program, then try again.');
  assert.equal(reason(OTHER, OTHER), 'If they are still in History, try again. Otherwise look for them in Recently Deleted.');
});

test('a recording without a title or a reason still gets a sentence', () => {
  const view = describeFailedDeletes([{ title: '', error: new Error('') }]);
  assert.equal(view.message, '"Recording without a title" could not be deleted. If it is still in History, try again. Otherwise look for it in Recently Deleted.');
  assert.equal(view.details, '');
});

const renameError = (...lines) => new Error(`Error invoking remote method 'update-meeting': Error: ${lines.join('\n')}`);
const rename = (error, title = 'Budget review') => describeFailedRename({ title, error });

test('a rename that the library did not take says what stood in the way', () => {
  const trace = 'Traceback (most recent call last):';
  for (const [last, reason] of [
    ["PermissionError: [WinError 32] in use: 'C:\\\\r\\\\meetings.a.tmp' -> 'C:\\\\r\\\\meetings.json'", 'The list of recordings could not be saved. Its file may be open in another program or protected from changes. Close any program using it, then try again.'],
    ["PermissionError: [Errno 13] Permission denied: '/r/meetings.a.tmp'", 'The list of recordings could not be saved. Its file may be open in another program or protected from changes. Close any program using it, then try again.'],
    ["filelock._error.Timeout: The file lock '/r/meetings.lock' could not be acquired.", 'The list of recordings is busy. Wait a moment, then try again.'],
    ['OSError: [Errno 28] No space left on device', 'The disk is full. Free some space, then try again.'],
    ['OSError: [WinError 112] There is not enough space on the disk', 'The disk is full. Free some space, then try again.'],
    ['ValueError: something else', 'Try again.'],
  ]) {
    const view = rename(renameError(trace, last));
    assert.equal(view.message, `"Budget review" could not be renamed. ${reason}`, last);
    assert.equal(view.reload, false, last);
    assert.match(view.details, /^Traceback/);
  }
});

test('only the error that ended the rename counts, and a title needs no name', () => {
  const view = rename(renameError('Warning: [WinError 32] at the first try', 'OSError: [Errno 28] No space left on device'), '  ');
  assert.equal(view.message, '"Recording without a title" could not be renamed. The disk is full. Free some space, then try again.');
  assert.equal(rename(new Error('Failed to update meeting')).message, '"Budget review" could not be renamed. Try again.');
});

test('a rename of a recording that is gone, or that may have been saved, asks for a fresh list', () => {
  for (const text of ['Meeting not found: 17', 'Meeting was not found.']) {
    assert.deepEqual(rename(renameError(text)), {
      message: '"Budget review" could not be renamed. It is no longer in History.', details: text, reload: true,
    });
  }
  // Main had the answer of a program that ended well, but could not read it.
  for (const text of ['Failed to parse updated meeting: Unexpected token', 'Process output exceeded the maximum allowed size.']) {
    assert.deepEqual(rename(renameError(text)), {
      message: 'AvaNevis could not check whether "Budget review" was renamed. Look at its title in History, and rename it again if it is still the old one.', details: text, reload: true,
    });
  }
});
