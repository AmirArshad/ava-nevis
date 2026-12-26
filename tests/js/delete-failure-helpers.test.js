'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { describeFailedDeletes } = require('../../src/renderer/delete-failure-helpers');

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
  assert.equal(view.message, '"Budget review" could not be deleted. One of its files is open in another program.');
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

test('a lock that was gone at the next try, and a locked library, are not blamed on the recording', () => {
  for (const error of [
    fromPython('File locked (attempt 1/3), retrying... ([WinError 32] in use)', 'OSError: [Errno 28] No space left on device'),
    fromPython("PermissionError: [WinError 5] Access is denied: 'meetings.json.tmp' -> 'meetings.json'"),
  ]) {
    assert.equal(
      describeFailedDeletes([{ title: 'A', error }]).message,
      '"A" could not be deleted. It is still in History. Try again.',
    );
  }
  assert.equal(
    describeFailedDeletes([{ title: 'A', error: fromPython('Meeting not found: 17') }]).message,
    '"A" could not be deleted. It is no longer in History.',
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
  assert.equal(reason(LOCKED, LOCKED), 'Some of their files are open in another program.');
  assert.equal(reason(LOCKED, OTHER), 'Some of the files are open in another program.');
  assert.equal(reason(OTHER, OTHER), 'Try again.');
});

test('a recording without a title or a reason still gets a sentence', () => {
  const view = describeFailedDeletes([{ title: '', error: new Error('') }]);
  assert.equal(view.message, '"Recording without a title" could not be deleted. It is still in History. Try again.');
  assert.equal(view.details, '');
});
