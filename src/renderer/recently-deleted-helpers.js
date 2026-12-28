// What Recently Deleted says: the answers of main become rows, questions and messages. Nothing here touches the page.

(function initRecentlyDeletedHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./formatters'), require('./error-message-helpers'), require('./settings-preferences-helpers'));
    return;
  }

  root.recentlyDeletedHelpers = factory(root.formatters, root.errorMessageHelpers, root.settingsPreferencesHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildRecentlyDeletedHelpers(
  { formatDayMonthYear, formatRecordingLength, formatSpokenLength }, { describeError }, { formatStorageBytes },
) {
  const NAME = 'Recently Deleted';
  const RETENTION_DAYS = 30;
  const CITATION_LABEL = `In ${NAME}`;
  const CITATION_SENTENCE = `This recording is in ${NAME}. Restore it to open it.`;

  const titleOf = (title) => String(title || '').trim() || 'Recording without a title';
  const quote = (title) => `“${titleOf(title)}”`;
  const countRecordings = (count) => (count === 1 ? '1 recording' : `${count} recordings`);
  const countDays = (count) => (count === 1 ? '1 day' : `${count} days`);

  /** A list that can be shown. Anything else is a failure, never an empty list. */
  const isList = (reply) => reply?.success === true && Array.isArray(reply.entries) && Array.isArray(reply.unreadable);

  /** The IDs of the recordings that are here and not in History. An ID that is in both belongs to History. */
  function listOnlyHere(reply, meetings) {
    if (!isList(reply)) return new Set();
    const inHistory = new Set(meetings.map(({ id }) => String(id)));
    return new Set(reply.entries.map(({ recordingId }) => String(recordingId ?? '')).filter((id) => id && !inHistory.has(id)));
  }

  function describeDaysLeft({ due, daysLeft }) {
    if (due) return 'Due to be deleted';
    if (!Number.isFinite(daysLeft)) return '';
    return daysLeft < 1 ? 'Less than 1 day left' : `${countDays(daysLeft)} left`;
  }

  /** The library writes a length as minutes and seconds, and History reads it from there. */
  function describeLength(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    return formatRecordingLength(`${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`);
  }

  function describeEntry(entry) {
    const title = titleOf(entry.title);
    const length = describeLength(entry.durationSeconds);
    const describeFacts = (shownLength) => [
      formatDayMonthYear(entry.recordedAtIso),
      shownLength,
      Number.isFinite(entry.sizeBytes) ? formatStorageBytes(entry.sizeBytes) : '',
      describeDaysLeft(entry),
    ].filter(Boolean);
    return {
      token: entry.token,
      title,
      facts: describeFacts(length).join(' · '),
      /** The same for a screen reader, with units. */
      spokenFacts: describeFacts(formatSpokenLength(length)).join(', '),
      restoreName: `Restore ${title}`,
      deleteName: `Delete ${title} now`,
    };
  }

  function describeUnreadable(count) {
    if (count === 0) return '';
    return count === 1
      ? '1 recording cannot be read right now. It is kept.'
      : `${count} recordings cannot be read right now. They are kept.`;
  }

  /** What Needs attention says of it, or '' when every recording can be read or the list is not known. */
  const describeForAttention = (reply) => (isList(reply) ? describeUnreadable(reply.unreadable.length) : '');

  /**
   * What the view shows for the last answer. `state` is 'loading' while there is none, 'failed', 'empty' or
   * 'list'. Entries keep the order of main, and only main knows the days that are left.
   */
  function buildRecentlyDeletedView(reply) {
    const view = {
      state: 'loading', intro: '', title: '', text: '', details: '', entries: [], unreadable: '', canDeleteAll: false,
    };
    if (!reply) return { ...view, text: 'Loading…' };
    if (!isList(reply)) {
      return {
        ...view, state: 'failed', title: `${NAME} could not be read`, text: 'Nothing in it was changed. Try again.',
        details: describeError(reply).details,
      };
    }
    const days = countDays(reply.retentionDays ?? RETENTION_DAYS);
    if (reply.entries.length === 0 && reply.unreadable.length === 0) {
      return {
        ...view, state: 'empty', title: `Nothing in ${NAME}`,
        text: `A recording you delete in History is kept here for ${days}. After that it is deleted permanently.`,
      };
    }
    return {
      ...view,
      state: 'list',
      intro: `Recordings are kept here for ${days} and then deleted permanently. Until then they still use storage: ${formatStorageBytes(reply.totalBytes)} in total.`,
      entries: reply.entries.map(describeEntry),
      unreadable: describeUnreadable(reply.unreadable.length),
      canDeleteAll: reply.entries.length > 0,
    };
  }

  /** The row at the foot of the list of History, or null while Recently Deleted holds nothing or is not known. */
  function describeHistoryRow(reply) {
    if (!isList(reply)) return null;
    const count = reply.entries.length + reply.unreadable.length;
    return count === 0 ? null : { title: NAME, count: String(count), facts: `${countRecordings(count)} · ${formatStorageBytes(reply.totalBytes)}` };
  }

  /**
   * The entry whose title gets the focus once `token` is gone: the next one, else the one before it, else null.
   * `before` and `after` are the tokens in the order shown.
   */
  function findNextEntry(before, token, after) {
    const place = before.indexOf(token);
    return [...before.slice(place + 1), ...before.slice(0, Math.max(place, 0)).reverse()].find((other) => after.includes(other)) ?? null;
  }

  /** `tokens` are the entries that the question names, and the only ones that its answer may delete. */
  function buildDeleteQuestion({ token, title }) {
    return {
      tokens: [token],
      title: `Delete "${titleOf(title)}" now?`,
      message: ['The audio, transcript and any summary are deleted from this computer permanently. This cannot be undone.'],
      confirm: 'Delete now',
    };
  }

  function buildDeleteAllQuestion({ entries, unreadable }) {
    const count = countRecordings(entries.length);
    const kept = unreadable.length;
    return {
      tokens: entries.map(({ token }) => token),
      title: kept > 0 ? `Delete ${count} now?` : `Delete everything in ${NAME}?`,
      message: [
        `This deletes ${count} permanently. This cannot be undone.`,
        ...(kept > 0 ? [`${countRecordings(kept)} cannot be read and will stay in ${NAME}.`] : []),
      ],
      confirm: 'Delete all',
    };
  }

  function describeRestored({ title, filesRenamed, idChanged }) {
    return `${quote(title)} was restored to History.${filesRenamed
      ? ' Its files were renamed because the original names were already in use.' : ''}${idChanged
      ? ' Answers in Chat may no longer lead to it.' : ''}`;
  }

  const describeFilesLeft = (count) => (count === 1
    ? '1 file is in use and will be removed later.'
    : `${count} files are in use and will be removed later.`);

  const describeDeleted = (title, { filesLeft }) => (filesLeft > 0
    ? `Deleted. ${describeFilesLeft(filesLeft)}` : `${quote(title)} was deleted permanently.`);

  /**
   * What "Delete all" did, from the three lists of its answer. `entries` are those of the question. Returns null
   * when there is nothing to say, because all of them were gone before.
   */
  function describeDeletedAll({ deleted, failed, filesLeft }, entries) {
    const said = [];
    if (deleted.length > 0) said.push(`Deleted ${countRecordings(deleted.length)}${filesLeft > 0 ? '' : ' permanently'}.`);
    if (filesLeft > 0) said.push(describeFilesLeft(filesLeft));
    if (failed.length > 0) {
      said.push(`${countRecordings(failed.length)} could not be deleted and ${failed.length === 1 ? 'is' : 'are'} still in ${NAME}. Try again.`);
    }
    if (said.length === 0) return null;
    const titles = new Map(entries.map(({ token, title }) => [token, titleOf(title)]));
    return {
      message: said.join(' '),
      failed: failed.length > 0,
      details: failed
        .map((failure) => `${titles.get(failure.token) || failure.token}: ${describeError(failure).details || failure.code || 'no reason given'}`)
        .join('\n\n'),
    };
  }

  /** Who a failed action was about: one recording by its name, or those of "Delete all". */
  function nameSubject(action, entries) {
    const [name, one] = action === 'deleteAll'
      ? [entries.length === 1 ? 'The recording' : 'The recordings', entries.length === 1] : [quote(entries[0].title), true];
    return { name, one, was: one ? 'was' : 'were', still: `${one ? 'It is' : 'They are'} still in ${NAME}.` };
  }

  const nameOutcome = (action) => (action === 'restore' ? 'restored' : 'deleted');

  function describeGeneralFailure(action, entries) {
    const { name, still } = nameSubject(action, entries);
    return `${name} could not be ${nameOutcome(action)}. ${still} Try again.`;
  }

  /**
   * What a refusal says. `action` is 'restore', 'delete' or 'deleteAll', `entries` what it was about. Main has
   * changed nothing then, so each sentence says where the recording is, except when it is there no longer.
   */
  function describeRefusal(action, entries, reply) {
    const { name, one, was, still } = nameSubject(action, entries);
    const not = `${was} not ${nameOutcome(action)}`;
    const { message, details } = describeError(reply, {
      sentences: {
        RECORDINGS_MAINTENANCE_IN_PROGRESS: `AvaNevis is still working in the recordings folder. ${name} ${not}. ${still} Wait a moment, then try again.`,
        QUIT_IN_PROGRESS: `AvaNevis is closing. ${name} ${not}. ${still}`,
        RECENTLY_DELETED_UNAVAILABLE: `${NAME} cannot be used right now. ${name} ${not}. ${still} Try again.`,
        ENTRY_NOT_FOUND: `${name} ${one ? 'is' : 'are'} no longer in ${NAME}. ${one ? 'It' : 'They'} may already have been restored or deleted.`,
        ENTRY_UNREADABLE: `${name} cannot be read right now and ${not}. ${still}`,
        FILE_IN_USE: `A file is open in another program, so ${name.replace(/^The /, 'the ')} ${not}. ${still} Close that program, then try again.`,
        LIBRARY_UNREADABLE: `The list of recordings cannot be read right now. ${name} ${not}. ${still} Refresh History, then try again.`,
        STORAGE_FULL: `The disk is full. ${name} ${not}. ${still} Free some space, then try again.`,
      },
      fallback: describeGeneralFailure(action, entries),
    });
    return { message, details };
  }

  /**
   * What is said when the call itself broke off, so that main gave no answer. `reply` is the list as it was read
   * afterwards. Only when it still holds every entry is it known that nothing happened.
   */
  function describeBrokenCall(action, entries, error, reply) {
    const { details } = describeError(error);
    const isKept = isList(reply) && entries.every(({ token }) => reply.entries.some((entry) => entry.token === token));
    if (isKept) return { message: describeGeneralFailure(action, entries), details };
    const { name, was } = nameSubject(action, entries);
    return {
      message: action === 'restore'
        ? `AvaNevis could not check whether ${name} was restored. Look for it in History and in ${NAME}.`
        : `AvaNevis could not check whether ${name.replace(/^The/, 'the')} ${was} deleted. Check ${NAME} to see what is still there.`,
      details,
    };
  }

  return {
    CITATION_LABEL,
    CITATION_SENTENCE,
    buildDeleteAllQuestion,
    buildDeleteQuestion,
    buildRecentlyDeletedView,
    describeBrokenCall,
    describeDeleted,
    describeDeletedAll,
    describeForAttention,
    describeHistoryRow,
    describeRefusal,
    describeRestored,
    findNextEntry,
    isList,
    listOnlyHere,
  };
}));
