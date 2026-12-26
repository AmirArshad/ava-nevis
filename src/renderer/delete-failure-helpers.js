// What a person reads when recordings could not be deleted.

(function initDeleteFailureHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./error-message-helpers'));
    return;
  }

  root.deleteFailureHelpers = factory(root.errorMessageHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildDeleteFailureHelpers({
  errorCodeOf, rawErrorText, removePrivatePaths,
}) {
  const MAX_NAMED = 3;
  const WINDOWS_LOCK_CODES = new Set(['EBUSY', 'EPERM']);
  // 5 is "access denied", 32 and 33 say that another program has the file open.
  const WINDOWS_LOCK_RE = /\[WinError (?:5|32|33)\]|\b(?:EBUSY|EPERM)\b/;

  /**
   * Python ends its report with the error that stopped the delete. The lines before it can name a lock that
   * was gone at the next try, so only the last line counts. The library itself is no file of the recording.
   */
  function isOpenElsewhere(error) {
    if (WINDOWS_LOCK_CODES.has(errorCodeOf(error))) return true;
    const lastLine = rawErrorText(error).split(/\r?\n/).filter((line) => line.trim()).pop() || '';
    return WINDOWS_LOCK_RE.test(lastLine) && !/meetings\.json/i.test(lastLine);
  }

  const isGone = (error) => /Meeting not found: \S*\s*$/.test(rawErrorText(error));

  /** `"A"`, `"A" and "B"`, `"A", "B" and "C"`, and from the fourth on `"A", "B", "C" and 2 more`. */
  function nameRecordings(titles) {
    const names = titles.slice(0, MAX_NAMED).map((title) => `"${title}"`);
    if (titles.length > MAX_NAMED) names.push(`${titles.length - MAX_NAMED} more`);
    return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  }

  function reasonFor(errors) {
    const one = errors.length === 1;
    const open = errors.filter(isOpenElsewhere).length;
    if (open === errors.length) {
      return one ? 'One of its files is open in another program.' : 'Some of their files are open in another program.';
    }
    if (open > 0) return 'Some of the files are open in another program.';
    if (errors.every(isGone)) return one ? 'It is no longer in History.' : 'They are no longer in History.';
    return one ? 'It is still in History. Try again.' : 'Try again.';
  }

  /**
   * `failures` is `[{ title, error }]`. Returns `{ message, details }`: one sentence that names the recordings
   * and one that says why, and the raw texts without the home folder.
   */
  function describeFailedDeletes(failures) {
    const title = (failure) => String(failure.title || '').trim() || 'Recording without a title';
    const raw = ({ error }) => removePrivatePaths(rawErrorText(error));
    return {
      message: `${nameRecordings(failures.map(title))} could not be deleted. ${reasonFor(failures.map(({ error }) => error))}`,
      details: failures.length === 1
        ? raw(failures[0])
        : failures.map((failure) => `${title(failure)}: ${raw(failure) || 'no reason given'}`).join('\n\n'),
    };
  }

  return { describeFailedDeletes };
}));
