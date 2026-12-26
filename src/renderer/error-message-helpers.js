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

  // A user name may hold spaces, so it runs to the next separator. Without one it ends at the first space.
  const WINDOWS_HOME_RE = /\b[A-Za-z]:[\\/]+Users[\\/]+(?:[^\\/"'<>|:*?\r\n]+(?=[\\/])|[^\\/\s"'<>|:*?]+)/gi;
  const UNIX_HOME_RE = /(?<![\w.-])(?:\/mnt\/[a-z])?\/(?:Users|home)\/(?:[^/"'\r\n:]+(?=\/)|[^/\s"':]+)/g;

  /** A fault of the computer, by the number that Python or the system gives it. Only the last line counts. */
  const lastLine = (numbers) => new RegExp(`(?:${numbers})[^\\r\\n]*\\s*$`);
  const FILE_FAULTS = [
    [lastLine(String.raw`\[Errno 28\]|\[WinError 112\]|^ENOSPC\b`), 'full'],
    [lastLine(String.raw`\[Errno (?:1|13|16)\]|\[WinError (?:5|32|33)\]|^(?:EACCES|EPERM|EBUSY)\b`), 'denied'],
    [lastLine(String.raw`\[Errno 2\]|\[WinError [23]\]|^ENOENT\b`), 'missing'],
  ];

  /** The `texts` for a full disk, a denied file and a missing file, in the words of the place: `{ full, denied, missing }`. */
  const fileFaultTexts = (sentences) => FILE_FAULTS.map(([pattern, fault]) => [pattern, sentences[fault]]);

  // Electron wraps errors from main in its own prefix, which callers may have put mid-sentence.
  function stripIpcErrorPrefix(message) {
    return String(message || '')
      .replace(/Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)*/g, '')
      .trim();
  }

  /** The home folder of a path becomes "~", so details that are copied name no user. */
  function removePrivatePaths(text) {
    return String(text || '').replace(WINDOWS_HOME_RE, '~').replace(UNIX_HOME_RE, '~');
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
   * stays as it is. `fallback` is the sentence of that place for everything else. `details` is empty when it
   * would add nothing.
   */
  function describeError(error, { sentences = null, texts = [], fallback = '' } = {}) {
    const code = errorCodeOf(error);
    const raw = removePrivatePaths(rawErrorText(error));
    let sentence = code && sentences && Object.prototype.hasOwnProperty.call(sentences, code) ? sentences[code] : null;
    if (typeof sentence !== 'string') {
      const text = raw ? texts.find(([pattern]) => pattern.test(raw)) : null;
      sentence = text ? text[1] || raw : null;
    }
    const known = sentence !== null;
    const message = known ? sentence : (String(fallback || '').trim() || GENERAL_ERROR_SENTENCE);
    return { code, known, message, details: raw && raw !== message ? raw : '' };
  }

  return {
    GENERAL_ERROR_SENTENCE,
    describeError,
    errorCodeOf,
    fileFaultTexts,
    rawErrorText,
    removePrivatePaths,
    stripIpcErrorPrefix,
  };
}));
