// What a person reads when recordings could not be deleted, or one could not be renamed.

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

  /** Main refused before anything was touched. `still` says where the recordings are. */
  const NOT_BEGUN = {
    RECORDINGS_MAINTENANCE_IN_PROGRESS: (still) => `AvaNevis is still working in the recordings folder.${still} Wait a moment, then try again.`,
    QUIT_IN_PROGRESS: (still) => `AvaNevis is closing.${still}`,
  };

  // Main ran the change to its end, but could not read the answer.
  const UNREAD_ANSWER_RE = /^Failed to parse updated meeting|^Process output exceeded/;

  /**
   * Python ends its report with the error that stopped it. The lines before it can name a lock that was gone
   * at the next try, so only the last line counts.
   */
  const lastLineOf = (error) => rawErrorText(error).split(/\r?\n/).filter((line) => line.trim()).pop() || '';

  // The list itself, or the new one that is about to take its place.
  const LIST_FILE_RE = /[\\/'"]meetings\.(?:[^\\/'"]+\.)?(?:json|tmp)\b/i;
  const LIST_BUSY_RE = /file lock .* could not be acquired/;
  const isDenied = (lastLine) => WINDOWS_LOCK_RE.test(lastLine) || /^PermissionError\b/.test(lastLine);

  /** The list of recordings is no file of the recording. */
  function isOpenElsewhere(error) {
    const lastLine = lastLineOf(error);
    if (LIST_FILE_RE.test(lastLine)) return false;
    return WINDOWS_LOCK_CODES.has(errorCodeOf(error)) || WINDOWS_LOCK_RE.test(lastLine);
  }

  /** What is said when the list of recordings stood in the way. `still` says where the recordings are. */
  const LIST_FAULTS = {
    busy: (still = '') => `The list of recordings is busy.${still} Wait a moment, then try again.`,
    denied: (still = '') => `The list of recordings could not be saved. Its file may be open in another program or protected from changes.${still} Close any program using it, then try again.`,
  };

  /** The fault of the list that stopped a delete, or ''. Python then has put every file back. */
  function listFaultOf(error) {
    const lastLine = lastLineOf(error);
    if (LIST_BUSY_RE.test(lastLine)) return 'busy';
    return isDenied(lastLine) && LIST_FILE_RE.test(lastLine) ? 'denied' : '';
  }

  const isGone = (error) => /Meeting not found: \S*\s*$|(?:Meeting|Recording) was not found\.$/.test(rawErrorText(error));

  const titleOf = (title) => String(title || '').trim() || 'Recording without a title';

  /** `"A"`, `"A" and "B"`, `"A", "B" and "C"`, and from the fourth on `"A", "B", "C" and 2 more`. */
  function nameRecordings(titles) {
    const names = titles.slice(0, MAX_NAMED).map((title) => `"${title}"`);
    if (titles.length > MAX_NAMED) names.push(`${titles.length - MAX_NAMED} more`);
    return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  }

  /** Nothing can be tried again for recordings that History no longer has. An open file is still named first. */
  const areAllGone = (failures) => failures.every(({ error, gone }) => gone || isGone(error))
    && !failures.some(({ error }) => isOpenElsewhere(error));

  function describeGone(names, one) {
    return one
      ? `Deleting ${names} did not finish, and it is no longer in History. Look for it in Recently Deleted.`
      : `Deleting ${names} did not finish, and they are no longer in History. Look for them in Recently Deleted.`;
  }

  function reasonFor(failures) {
    const errors = failures.map(({ error }) => error);
    const one = errors.length === 1;
    const areListed = !failures.some(({ gone }) => gone);
    const open = errors.filter(isOpenElsewhere).length;
    const close = areListed ? ' Close that program, then try again.' : '';
    if (open === errors.length) {
      return `${one ? 'One of its files is' : 'Some of their files are'} open in another program.${close}`;
    }
    if (open > 0) return `Some of the files are open in another program.${close}`;
    const stillThere = one ? ' It is still in History.' : ' They are still in History.';
    const still = areListed ? stillThere : '';
    const codes = new Set(errors.map(errorCodeOf));
    if (codes.size === 1 && NOT_BEGUN[errorCodeOf(errors[0])]) return NOT_BEGUN[errorCodeOf(errors[0])](still);
    const listFaults = new Set(errors.map(listFaultOf));
    if (listFaults.size === 1 && listFaultOf(errors[0])) return LIST_FAULTS[listFaultOf(errors[0])](still);
    // Python can be stopped after it saved the list without the recording, so nothing is certain about History here.
    return one
      ? 'If it is still in History, try again. Otherwise look for it in Recently Deleted.'
      : 'If they are still in History, try again. Otherwise look for them in Recently Deleted.';
  }

  /**
   * `failures` is `[{ title, error, gone }]`, with `gone` when the list was read again and no longer has the
   * recording. Returns `{ message, details }`: what names the recordings and says why and what is left to do, and
   * the raw texts without the home folder.
   */
  function describeFailedDeletes(failures) {
    const title = (failure) => titleOf(failure.title);
    const raw = ({ error }) => removePrivatePaths(rawErrorText(error));
    const names = nameRecordings(failures.map(title));
    return {
      message: areAllGone(failures) ? describeGone(names, failures.length === 1) : `${names} could not be deleted. ${reasonFor(failures)}`,
      details: failures.length === 1
        ? raw(failures[0])
        : failures.map((failure) => `${title(failure)}: ${raw(failure) || 'no reason given'}`).join('\n\n'),
    };
  }

  /** A rename writes only the library, so a file that cannot be written is the library. */
  function renameReasonFor(error) {
    const lastLine = lastLineOf(error);
    if (/\[Errno 28\]|\[WinError 112\]/.test(lastLine)) return 'The disk is full. Free some space, then try again.';
    if (LIST_BUSY_RE.test(lastLine)) return LIST_FAULTS.busy();
    if (isDenied(lastLine)) return LIST_FAULTS.denied();
    return 'Try again.';
  }

  /**
   * Returns `{ message, details, reload }`. `title` is the one that the recording had. `reload` is true when
   * trying again does not help, because the page may show a recording or a title that the library has not.
   */
  function describeFailedRename({ title, error }) {
    const name = `"${titleOf(title)}"`;
    const details = removePrivatePaths(rawErrorText(error));
    if (UNREAD_ANSWER_RE.test(rawErrorText(error))) {
      return {
        message: `AvaNevis could not check whether ${name} was renamed. Look at its title in History, and rename it again if it is still the old one.`,
        details,
        reload: true,
      };
    }
    const gone = isGone(error);
    return {
      message: `${name} could not be renamed. ${gone ? 'It is no longer in History.' : renameReasonFor(error)}`, details, reload: gone,
    };
  }

  return { describeFailedDeletes, describeFailedRename };
}));
