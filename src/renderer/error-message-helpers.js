// What a failure becomes before a person reads it. A code that the caller knows becomes the caller's
// sentence, anything else the sentence of the place it happened in. The raw text is kept as details,
// without Electron's prefix and without the home folder, for the caller to put behind "Details".

(function initErrorMessageHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.errorMessageHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildErrorMessageHelpers() {
  const GENERAL_ERROR_SENTENCE = 'Something went wrong. Try again.';

  const CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
  // "EBUSY: resource busy or locked": the code that Node and the engines put before their own text.
  const LEADING_CODE_RE = /^([A-Z][A-Z0-9_]{2,63}):\s/;

  /*
   * The home folder of a user, whose name can hold spaces, dots, apostrophes and any letters. In doubt more is hidden.
   * - In quotes the name goes on to the next separator or the closing quote. An apostrophe closes a single quote only
   *   where no name goes on after it: "O'Connor" and "D' Souza" do.
   * - Without quotes it goes on to the next separator. A space or an opening bracket or quote before that separator says
   *   that another path starts there. Without a separator it is one word, and each next word that starts like a name:
   *   with a capital, or in a script that has none.
   * Every part ends at a character that the next cannot take, so a long line costs no more than its length.
   */
  const buildHomePatterns = ({ start, separator, never, flags }) => {
    const any = String.raw`[^${separator}"“”${never}\r\n]`;
    const noQuote = String.raw`[^${separator}"“”'’${never}\r\n]`;
    const goesOn = String.raw`['’](?=[\p{L}\p{N}${separator}]| \p{Lu})`;
    const word = String.raw`(?:[^${separator}\s"“”'’=${never}]|['’](?=[\p{L}\p{N}]| \p{Lu}))+`;
    return [
      [new RegExp(String.raw`(["“])${start}${any}+(?<!\s)(?=[${separator}"”])`, flags), '$1~'],
      [new RegExp(String.raw`(['‘])${start}(?:${noQuote}|${goesOn})+(?<!\s)(?=[${separator}'’])`, flags), '$1~'],
      [new RegExp(String.raw`${start}(?:${any}+(?<![\s=]|[\s(\[]['‘(\[])(?=[${separator}])|${word}(?:(?<![.,;!?)\]]) +(?=[\p{Lu}\p{Lo}])(?!\S*=)${word})*(?<![.,;!?)\]${'`'}]))`, flags), '~'],
    ];
  };
  const HOME_PATTERNS = [
    // Windows takes a path in any case, and writes the capital of a name as it likes.
    ...buildHomePatterns({
      start: String.raw`(?<![A-Za-z0-9_])[A-Za-z]:[\\/]+[Uu][Ss][Ee][Rr][Ss][\\/]+`, separator: String.raw`\\/`, never: '<>|:*?', flags: 'gu',
    }),
    // "/var/home" is the home of an unchangeable Fedora, "/System/Volumes/Data" the whole path on a Mac.
    ...buildHomePatterns({
      start: String.raw`(?<![\w.-])(?:/mnt/[a-z]|/var|/System/Volumes/Data)?/(?:Users|home)/`, separator: '/', never: ':', flags: 'gu',
    }),
  ];

  /** A fault of the computer, by the number that Python or the system gives it. Only the last line counts. */
  const lastLine = (numbers) => new RegExp(`(?:${numbers})[^\\r\\n]*\\s*$`);
  const FILE_FAULTS = [
    [lastLine(String.raw`\[Errno 28\]|\[WinError 112\]|^ENOSPC\b`), 'full'],
    [lastLine(String.raw`\[Errno (?:1|13|16)\]|\[WinError (?:5|32|33)\]|^(?:EACCES|EPERM|EBUSY)\b`), 'denied'],
    [lastLine(String.raw`\[Errno 2\]|\[WinError [23]\]|^ENOENT\b`), 'missing'],
  ];

  /** The `texts` for a full disk, a denied file and a missing file, in the words of the place: `{ full, denied, missing }`. */
  const fileFaultTexts = (sentences) => FILE_FAULTS.map(([pattern, fault]) => [pattern, sentences[fault]]);

  const TRY_LATER = 'Try again later.';
  /**
   * What a download or a set-up of any engine or model can run into, as `texts` for describeError. Main writes
   * these texts in `src/ai-addon/download-helpers.js`.
   */
  const DOWNLOAD_FAULT_TEXTS = Object.freeze([
    [/^Download failed: could not connect /, 'The download server could not be reached. Check your internet connection, then try again.'],
    [/^Download failed: the connection was interrupted/, 'The internet connection was interrupted during the download. Check your connection, then try again.'],
    [/^Download failed: the download could not be resumed/, 'The download could not go on from where it stopped. Try again.'],
    [/^Download failed: the file is larger than expected/, `The download server sent a file of the wrong size, so it was not used. ${TRY_LATER}`],
    [/^Download failed: (?:.* returned HTTP \d+\.|the server )/, `The download server did not answer as expected. ${TRY_LATER}`],
    [/^Download failed: (?:the download source does not use HTTPS|.* is not an approved download source)/, 'The download was refused, because it did not come from a source that AvaNevis trusts. Update AvaNevis, then try again.'],
    [/^Download failed: could not save the file/, 'The downloaded file could not be saved. Check the free space on this computer and close other programs that may use the AvaNevis folder, then try again.'],
    [/^Download failed: not enough free disk space/, 'There is not enough free space on this computer. Free some space, then try again.'],
    [/^Not enough (?:free )?disk space (?:for|to) .*Free (\d[\d.]* [KMGT]?B) and retry\.$/, 'There is not enough free space on this computer. Free $1, then try again.'],
    [/(?:download(?:ed)?\b.*(?:checksum|SHA-256|truncated|did not produce)|did not produce the expected artifact|does not match the pinned size and checksum|could not verify the file)/i, 'The downloaded files did not pass a check, so they were not used. Try again.'],
    ...fileFaultTexts({
      full: 'There is not enough free space on this computer. Free some space, then try again.',
      denied: 'A file that is needed could not be opened or saved. Close other programs that may use it, then try again.',
      missing: 'A file that is needed was not found. Try again.',
    }),
  ]);

  /** What a place shows about a failure: a text is a sentence without details, an object holds both. */
  function shownError(error) {
    if (error && typeof error === 'object') return { message: String(error.message || ''), details: String(error.details || '') };
    return { message: String(error || '').trim(), details: '' };
  }

  // Electron wraps errors from main in its own prefix, which callers may have put mid-sentence.
  function stripIpcErrorPrefix(message) {
    return String(message || '')
      .replace(/Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)*/g, '')
      .trim();
  }

  /** The home folder of a path becomes "~", so details that are copied name no user. */
  function removePrivatePaths(text) {
    return HOME_PATTERNS.reduce((shown, [pattern, home]) => shown.replace(pattern, home), String(text || ''));
  }

  /** The text of a thrown error, of a `{ success: false, error }` reply, or the text itself. */
  function rawErrorText(error) {
    let text = '';
    if (typeof error === 'string') {
      text = error;
    } else if (error && typeof error === 'object') {
      if (typeof error.message === 'string' && error.message) text = error.message;
      else if (typeof error.error === 'string') text = error.error;
    }
    return stripIpcErrorPrefix(text);
  }

  /** The code of a failure, or null. An error from main arrives as text only, so the text is read too. */
  function errorCodeOf(error) {
    if (error && typeof error === 'object' && typeof error.code === 'string' && CODE_RE.test(error.code)) {
      return error.code;
    }
    const text = rawErrorText(error);
    if (CODE_RE.test(text)) {
      return text;
    }
    const leading = LEADING_CODE_RE.exec(text);
    return leading ? leading[1] : null;
  }

  /**
   * `sentences` maps the codes a place knows to what a person should read and do. `texts` does the same for
   * errors without a code: `[pattern, sentence]`, or only `[pattern]` for a text that is already plain and
   * stays as it is. In a sentence, `$1` stands for the first group of the pattern. `fallback` is the sentence of
   * that place for everything else. `details` is empty when it would add nothing.
   */
  function describeError(error, { sentences = null, texts = [], fallback = '' } = {}) {
    const code = errorCodeOf(error);
    const raw = removePrivatePaths(rawErrorText(error));
    let sentence = code && sentences && Object.prototype.hasOwnProperty.call(sentences, code) ? sentences[code] : null;
    if (typeof sentence !== 'string') {
      const text = raw ? texts.find(([pattern]) => pattern.test(raw)) : null;
      sentence = text ? (text[1] || raw).replace('$1', () => text[0].exec(raw)[1] || '') : null;
    }
    const known = sentence !== null;
    const message = known ? sentence : (String(fallback || '').trim() || GENERAL_ERROR_SENTENCE);
    return { code, known, message, details: raw && raw !== message ? raw : '' };
  }

  return {
    DOWNLOAD_FAULT_TEXTS,
    GENERAL_ERROR_SENTENCE,
    describeError,
    errorCodeOf,
    fileFaultTexts,
    rawErrorText,
    removePrivatePaths,
    shownError,
    stripIpcErrorPrefix,
  };
}));
