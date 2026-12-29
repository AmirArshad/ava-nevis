'use strict';

/**
 * What a failure becomes before a person reads it: a sentence for a known code, a general sentence
 * for the rest, and the raw text as details without Electron's prefix and without the home folder.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  GENERAL_ERROR_SENTENCE,
  describeError,
  errorCodeOf,
  rawErrorText,
  removePrivatePaths,
  stripIpcErrorPrefix,
} = require('../../src/renderer/error-message-helpers');

const SENTENCES = Object.freeze({
  EXAMPLE_ENGINE_FAILED: 'The engine stopped before it finished. Try again.',
  EBUSY: 'One of its files is open in another program.',
});

test('a known code becomes its sentence, and the raw text stays as details', () => {
  const view = describeError(new Error('EXAMPLE_ENGINE_FAILED'), { sentences: SENTENCES });
  assert.deepEqual(view, {
    code: 'EXAMPLE_ENGINE_FAILED',
    known: true,
    message: 'The engine stopped before it finished. Try again.',
    details: 'EXAMPLE_ENGINE_FAILED',
  });
});

test('the code is read from the error, from a reply, from the whole text and from the start of the text', () => {
  assert.equal(errorCodeOf({ code: 'EBUSY', message: 'resource busy' }), 'EBUSY');
  assert.equal(errorCodeOf({ success: false, error: 'EXAMPLE_ENGINE_FAILED' }), 'EXAMPLE_ENGINE_FAILED');
  assert.equal(errorCodeOf('EXAMPLE_ENGINE_FAILED'), 'EXAMPLE_ENGINE_FAILED');
  assert.equal(errorCodeOf(new Error("EBUSY: resource busy or locked, unlink 'a.wav'")), 'EBUSY');
  assert.equal(
    errorCodeOf(new Error("Error invoking remote method 'delete-meeting': Error: EBUSY: resource busy or locked")),
    'EBUSY',
  );
});

test('a sentence, a lower-case error name and a code in the middle of a text are not codes', () => {
  assert.equal(errorCodeOf(new Error('The recording could not be found.')), null);
  assert.equal(errorCodeOf(new Error('TypeError: x is not a function')), null);
  assert.equal(errorCodeOf(new Error('The job ended with EXAMPLE_ENGINE_FAILED')), null);
  assert.equal(errorCodeOf({ code: 'not a code', message: 'plain' }), null);
  assert.equal(errorCodeOf({ code: 42 }), null);
  assert.equal(errorCodeOf(null), null);
  assert.equal(errorCodeOf('OK'), null);
});

test('an unknown failure gets the sentence of its place, or the general one, never the raw text', () => {
  const raw = new Error("Error invoking remote method 'delete-meeting': Error: [WinError 5] Access is denied");
  const placed = describeError(raw, { sentences: SENTENCES, fallback: '“Budget review” could not be deleted.' });
  assert.equal(placed.known, false);
  assert.equal(placed.code, null);
  assert.equal(placed.message, '“Budget review” could not be deleted.');
  assert.equal(placed.details, '[WinError 5] Access is denied');

  const general = describeError(raw);
  assert.equal(general.message, GENERAL_ERROR_SENTENCE);
  assert.equal(general.details, '[WinError 5] Access is denied');
});

test('a code without a sentence is unknown, and stays in the details', () => {
  const view = describeError('EXAMPLE_NEW_CODE', { sentences: SENTENCES, fallback: 'Transcription failed.' });
  assert.deepEqual(view, { code: 'EXAMPLE_NEW_CODE', known: false, message: 'Transcription failed.', details: 'EXAMPLE_NEW_CODE' });
});

test('a table is read by its own keys only', () => {
  const view = describeError('constructor', { sentences: SENTENCES });
  assert.equal(view.known, false);
  assert.equal(describeError({ code: 'TO_STRING' }, { sentences: SENTENCES }).message, GENERAL_ERROR_SENTENCE);
});

test('nothing to show gives no details, and details never repeat the sentence', () => {
  assert.equal(describeError(null).details, '');
  assert.equal(describeError(new Error('')).details, '');
  assert.equal(describeError({}).details, '');
  assert.equal(describeError(new Error(GENERAL_ERROR_SENTENCE)).details, '');
  assert.equal(describeError('Could not save.', { fallback: 'Could not save.' }).details, '');
});

test('the raw text is the message of an error, the error of a reply, or the text itself', () => {
  assert.equal(rawErrorText(new Error('  spaced  ')), 'spaced');
  assert.equal(rawErrorText({ success: false, error: 'No engine' }), 'No engine');
  assert.equal(rawErrorText('plain'), 'plain');
  assert.equal(rawErrorText({ message: 12 }), '');
  assert.equal(rawErrorText(undefined), '');
  assert.equal(rawErrorText(404), '');
});

test("Electron's prefix goes, wherever a caller put it", () => {
  assert.equal(stripIpcErrorPrefix("Error invoking remote method 'ask-history': Error: The local model quit."), 'The local model quit.');
  assert.equal(
    stripIpcErrorPrefix("Could not refresh chats: Error invoking remote method 'list-chat-threads': TypeError: Busy."),
    'Could not refresh chats: Busy.',
  );
  assert.equal(stripIpcErrorPrefix(null), '');
});

test('the home folder is taken out of a path on each system, and the rest of the path stays', () => {
  assert.equal(
    removePrivatePaths("unlink 'C:\\Users\\mina\\AppData\\Roaming\\AvaNevis\\recordings\\a.wav'"),
    "unlink '~\\AppData\\Roaming\\AvaNevis\\recordings\\a.wav'",
  );
  assert.equal(removePrivatePaths('c:/users/mina/Documents/a.wav'), '~/Documents/a.wav');
  assert.equal(removePrivatePaths('C:\\\\Users\\\\mina\\\\a.wav'), '~\\\\a.wav');
  assert.equal(
    removePrivatePaths('open /Users/mina/Library/Application Support/AvaNevis/a.wav failed'),
    'open ~/Library/Application Support/AvaNevis/a.wav failed',
  );
  assert.equal(removePrivatePaths('/home/mina/.config/AvaNevis/a.wav: No such file'), '~/.config/AvaNevis/a.wav: No such file');
  assert.equal(removePrivatePaths('file:///C:/Users/mina/a.wav'), 'file:///~/a.wav');
  assert.equal(removePrivatePaths('file:///Users/mina/a.wav'), 'file://~/a.wav');
  assert.equal(removePrivatePaths('/mnt/c/Users/mina/a.wav'), '~/a.wav');
});

test('a user name with spaces goes whole, and a home folder at the end of a text goes too', () => {
  assert.equal(removePrivatePaths('C:\\Users\\Mina Example\\Music\\a.wav is locked'), '~\\Music\\a.wav is locked');
  assert.equal(removePrivatePaths('/Users/Mina Example/Music/a.wav'), '~/Music/a.wav');
  assert.equal(removePrivatePaths('No access to C:\\Users\\mina'), 'No access to ~');
  assert.equal(removePrivatePaths('No access to /home/mina and nothing else'), 'No access to ~ and nothing else');
});

test('a home folder of any name goes whole, with and without quotes, and the rest of the line stays', () => {
  const names = ["O'Connor", "Mina O'Connor", 'O’Connor', "D' Souza", 'mina.rahimi', 'J. R. Smith', 'Mina van der Berg', 'Smith, Mina', 'مینا رحیمی', '田中 太郎', 'Émile Zola', 'Мина Рахими', "Hawai'i Ko'olau", 'mina-r_2 (work)'];
  for (const name of names) {
    for (const [before, separator] of [['C:\\Users\\', '\\'], ['c:/users/', '/'], ['C:\\\\Users\\\\', '\\\\'], ['/Users/', '/'], ['/home/', '/'], ['/var/home/', '/'], ['/mnt/c/Users/', '/']]) {
      const home = before + name;
      const file = [home, 'My Music', 'a b.wav'].join(separator);
      const rest = `~${separator}My Music${separator}a b.wav`;
      const say = (text) => `${home}: ${text}`;
      assert.equal(removePrivatePaths(`Transcript saved to ${file}`), `Transcript saved to ${rest}`, say('no quotes'));
      for (const [open, close] of [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’']]) {
        assert.equal(removePrivatePaths(`unlink ${open}${file}${close} failed`), `unlink ${open}${rest}${close} failed`, say(open));
        assert.equal(removePrivatePaths(`open ${open}${home}${close} failed`), `open ${open}~${close} failed`, say(`${open} and nothing after it`));
        assert.equal(removePrivatePaths(`rename ${open}${home}${close} -> ${open}${file}${close}`), `rename ${open}~${close} -> ${open}${rest}${close}`, say(`two in ${open}`));
      }
      assert.equal(removePrivatePaths(`copy ${file} -> ${file}, then stop`), `copy ${rest} -> ${rest}, then stop`, say('two without quotes'));
    }
  }
});

test('a home folder alone and without quotes takes each next word that starts like a name, and leaves what follows', () => {
  for (const [text, shown] of [
    ["No access to C:\\Users\\O'Connor", 'No access to ~'],
    ["No access to /Users/Mina O'Connor and nothing else", 'No access to ~ and nothing else'],
    ['No access to /home/مینا رحیمی', 'No access to ~'],
    ['No access to /home/mina.rahimi. Try again.', 'No access to ~. Try again.'],
    ['No access (/home/mina) to /tmp/a.wav', 'No access (~) to /tmp/a.wav'],
    ['copy /home/mina and /tmp/a.wav', 'copy ~ and /tmp/a.wav'],
    ["copy /home/mina ('/tmp/a.wav')", "copy ~ ('/tmp/a.wav')"],
    ['HOME=/home/mina PATH=/usr/bin', 'HOME=~ PATH=/usr/bin'],
    ["mkdir '/home/mina' '/tmp/a'", "mkdir '~' '/tmp/a'"],
    ["PermissionError: [Errno 13] Permission denied: \"/home/mina o'connor/a.wav\"", 'PermissionError: [Errno 13] Permission denied: "~/a.wav"'],
    ['/home/mina: one\n/home/reza/a.wav: two', '~: one\n~/a.wav: two'],
  ]) assert.equal(removePrivatePaths(text), shown, text);
});

test('a long text is cleaned in a moment, whatever it is made of', () => {
  const size = 200000;
  for (const part of ['/home/', "/home/a'", 'C:\\Users\\', "'C:\\Users\\a' ", '"/home/a b ', '/home/A B ', "/home/A' B", '\\/', 'C:', "'", '" ', 'a ', 'A ', '. ', ') ']) {
    for (const text of [part.repeat(size / part.length), `'/home/${part.repeat(size / part.length)}`, `C:\\Users\\${part.repeat(size / part.length)}`]) {
      const start = performance.now();
      removePrivatePaths(text);
      const took = performance.now() - start;
      assert.ok(took < 1500, `${JSON.stringify(text.slice(0, 30))}: ${Math.round(took)} ms`);
    }
  }
});

test('a path outside a home folder, and an address on the web, stay as they are', () => {
  assert.equal(removePrivatePaths('D:\\Recordings\\a.wav'), 'D:\\Recordings\\a.wav');
  assert.equal(removePrivatePaths('https://example.com/home/page'), 'https://example.com/home/page');
  assert.equal(removePrivatePaths('/usr/lib/libfoo.so'), '/usr/lib/libfoo.so');
  assert.equal(removePrivatePaths(''), '');
  assert.equal(removePrivatePaths(null), '');
});

test('details of a described failure carry neither the prefix nor the home folder', () => {
  const error = new Error(
    "Error invoking remote method 'delete-meeting': Error: EBUSY: resource busy or locked, unlink 'C:\\Users\\mina\\AppData\\Roaming\\AvaNevis\\recordings\\a.wav'",
  );
  const view = describeError(error, { sentences: SENTENCES, fallback: 'The recording could not be deleted.' });
  assert.equal(view.code, 'EBUSY');
  assert.equal(view.message, 'One of its files is open in another program.');
  assert.equal(view.details, "EBUSY: resource busy or locked, unlink '~\\AppData\\Roaming\\AvaNevis\\recordings\\a.wav'");
});

test('a text without a code can have its own sentence, or stay when it is plain already', () => {
  const texts = [[/^Audio file was not found\.$/, 'The audio file is missing.'], [/^Choose another folder\./]];
  const options = { sentences: SENTENCES, texts, fallback: 'It did not work.' };
  assert.deepEqual(describeError('Audio file was not found.', options), {
    code: null, known: true, message: 'The audio file is missing.', details: 'Audio file was not found.',
  });
  assert.deepEqual(describeError(new Error('Choose another folder. Not C:\\Users\\mina\\x'), options), {
    code: null, known: true, message: 'Choose another folder. Not ~\\x', details: '',
  });
  assert.equal(describeError('Something else.', options).message, 'It did not work.');
});
