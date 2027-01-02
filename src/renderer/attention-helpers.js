// What "Needs attention" says: the answer of main becomes rows in a fixed order. Nothing here touches the page.

(function initAttentionHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./error-message-helpers'), require('./recovery-ui-helpers'));
    return;
  }

  root.attentionHelpers = factory(root.errorMessageHelpers, root.recoveryUiHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildAttentionHelpers(
  { describeError }, { SAVE_SHORT_LABEL, describeMissingEnd, formatApproxDuration, formatBytesSafe, formatStartedAt },
) {
  /** From this many on, the items of a kind stand behind one row with their count. */
  const GROUP_FROM = 3;
  const SAVE_AGAIN_LABEL = 'Save again';
  const NAMED_IN_QUESTION = 5;

  const RECOVERY_FAILURE_SENTENCES = {
    RECOVERY_TIMEOUT: 'Recovering took too long and was stopped. The audio is kept. Try again.',
    SESSION_LOCKED: 'The recording is still in use. Its files are kept. Wait a moment, then try again.',
    INVALID_CAPTURE: 'This recording’s files could not be read. They are kept. Try again.',
    CAPTURE_NOT_FOUND: 'This recording is no longer waiting to be recovered. Refresh Library to see where it is.',
    RECORDING_IN_PROGRESS: 'It can be recovered when the current recording has ended. Its files are kept.',
    RECORDINGS_MAINTENANCE_IN_PROGRESS: 'AvaNevis is still working in the recordings folder. Wait a moment, then try again.',
    RECOVERY_IN_PROGRESS: 'Another recording is being recovered. Wait until that is done, then try again.',
    RECOVERY_UNAVAILABLE: 'Recovery isn’t available right now. Your audio files are safe. Restart AvaNevis, then try again.',
    QUIT_IN_PROGRESS: 'AvaNevis is closing. Your audio files are safe and can be recovered next time you open AvaNevis.',
    DISCOVERY_FAILED: 'Couldn’t check this recording. Its files are safe. Try again.',
    END_MISSING: 'More than 5 seconds are missing at the end, so nothing was saved yet. Open Needs attention in Library to review and save the available audio.',
    END_MISSING_CHANGED: 'The missing portion changed, so nothing was saved. Review what’s missing now, then try again.',
    SAVED_FILE_FOUND: 'A saved file for this recording reappeared, so nothing was overwritten. Refresh Library to see it.',
    SAVE_AGAIN_NOT_POSSIBLE: 'The recording may have been deleted or moved, so it was not saved again. Its original audio is kept.',
    SCAN_IMPORT_FAILED: 'The audio is recovered and kept, but it is not in Library yet. Refresh Library to add it.',
  };
  const RECOVERY_FAILURE_TEXTS = [
    [/\[Errno 28\]|\[WinError 112\]|No space left on device|ENOSPC/i, 'The disk is full. Free some space, then try again. The audio is kept.'],
  ];

  const UNREADABLE_TEXTS = {
    'newer-version': 'It was made with a newer version of AvaNevis. Update AvaNevis to recover it. Its files are kept.',
    'no-access': 'AvaNevis may lack permission to open its files, or another program may be using them. Its files are kept. Refresh Library to check again.',
  };

  const GROUP_TITLES = {
    recoverable: (count) => `${count} interrupted recordings`,
    'saved-gone': (count) => `${count} recordings are missing their saved audio file`,
    unreadable: (count) => `${count} recordings cannot be read right now`,
    'no-manifest': (count) => `${count} folders contain audio without a recording index`,
    'desktop-kept': (count) => `${count} recordings were saved without their desktop audio`,
    'raw-kept': (count) => `Original audio was kept for ${count} recordings`,
    'damaged-list': (count) => `The list of recordings was damaged ${count} times`,
    'missing-audio': (count) => `${count} recordings have no audio file`,
  };

  function describeRecoveryFailure(failure) {
    // The general code says nothing, so that the text gets its turn.
    const known = failure?.code === 'RECOVERY_FAILED' ? { message: failure.message } : failure;
    return describeError(known, {
      sentences: RECOVERY_FAILURE_SENTENCES, texts: RECOVERY_FAILURE_TEXTS,
      fallback: 'The audio could not be recovered. Its files are kept. Try again.',
    });
  }

  const row = (kind, key, title, text, more = {}) => ({
    kind, key, title, text, facts: [], recover: null, failure: null, details: '', quiet: false, items: null, ...more,
  });

  const nameOf = (title) => `"${String(title || '').trim() || 'Untitled recording'}"`;

  /** "14 December at 09:30" in the language of the system, or null. */
  function spokenStart(iso) {
    const date = new Date(iso || NaN);
    if (Number.isNaN(date.getTime())) return null;
    const day = date.toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
    return `${day} at ${date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
  }

  /** What is asked once about saved recordings whose file is gone. `lost` holds their `title` and `startedAtIso`. */
  function describeSavedFileGone(lost) {
    const names = lost.map(({ title, startedAtIso }) => {
      const start = spokenStart(startedAtIso);
      return String(title || '').trim() || !start ? nameOf(title) : `the recording started ${start}`;
    });
    const rest = names.length - NAMED_IN_QUESTION;
    const one = lost.length === 1;
    return {
      title: one ? 'Saved audio file is missing' : GROUP_TITLES['saved-gone'](lost.length),
      message: [
        `AvaNevis cannot find the audio ${one ? 'file' : 'files'} of ${names.slice(0, NAMED_IN_QUESTION).join(', ')}${rest > 0 ? ` and ${rest} more` : ''}.`,
        `The original audio is still on this computer, so ${one ? 'the recording' : 'they'} can be saved again. If you choose Later, you can recover this anytime in Library under Needs attention.`,
      ],
      saveLabel: SAVE_AGAIN_LABEL,
    };
  }

  function describeSaveAgain(capture, title, { recoveringName, recoveryBlocked }) {
    const busy = recoveringName === capture.folderName;
    return {
      captureName: capture.folderName, acceptMissingEnd: null, saveAgain: true,
      label: busy ? 'Saving…' : SAVE_AGAIN_LABEL,
      name: `${busy ? 'Saving' : 'Save'} ${title ? nameOf(title) : 'the recording'} again`,
      busy, disabled: recoveryBlocked && !busy,
    };
  }

  function captureFacts(capture, formatBytes) {
    const started = formatStartedAt(capture.startedAtIso);
    return [
      started && `Started ${started}`,
      formatApproxDuration(capture.approxDurationSeconds),
      capture.approxBytes === null ? null : formatBytesSafe(formatBytes, capture.approxBytes),
    ].filter(Boolean);
  }

  function describeRecover(capture, failed, { recoveringName, recoveryBlocked }) {
    const busy = recoveringName === capture.folderName;
    const start = spokenStart(capture.startedAtIso);
    const which = start ? `recording started ${start}` : 'recording';
    let label = failed ? 'Retry' : 'Recover';
    let name = `${failed ? 'Retry recovering' : 'Recover'} ${which}`;
    if (capture.missingEnd) {
      label = SAVE_SHORT_LABEL;
      name = `${SAVE_SHORT_LABEL} of the ${which}`;
    }
    if (busy) {
      label = 'Recovering…';
      name = `Recovering ${which}`;
    }
    return {
      captureName: capture.folderName, acceptMissingEnd: capture.missingEnd?.key ?? null,
      label, name, busy, disabled: recoveryBlocked && !busy,
    };
  }

  function describeCapture(capture, state) {
    const { kind, folderName } = capture;
    const more = { facts: captureFacts(capture, state.formatBytes) };
    if (kind === 'recoverable') {
      let failure = state.recoveringName === folderName ? null : state.failures.get(folderName) || capture.failure || null;
      if (capture.missingEnd) {
        // The row says itself what is missing.
        if (failure?.code === 'END_MISSING') failure = null;
        return row(kind, folderName, 'The end of an interrupted recording is missing',
          `${describeMissingEnd(capture.missingEnd)} Its files are kept until the recording is saved.`,
          { ...more, recover: describeRecover(capture, failure !== null, state), failure: failure && describeRecoveryFailure(failure) });
      }
      return row(kind, folderName, 'Interrupted recording',
        'It may not be in Library yet. Recover saves its audio to Library.',
        { ...more, recover: describeRecover(capture, failure !== null, state), failure: failure && describeRecoveryFailure(failure) });
    }
    if (kind === 'saved-gone') {
      const title = state.titles?.get(String(capture.meetingId)) || capture.title;
      const failure = state.recoveringName === folderName ? null : state.failures.get(folderName) || capture.failure || null;
      return row(kind, folderName, `${title ? `${nameOf(title)} is missing its saved audio file` : 'Saved audio file is missing'}`,
        'The original audio is still on this computer, so the recording can be saved again.',
        { ...more, recover: describeSaveAgain(capture, title, state), failure: failure && describeRecoveryFailure(failure) });
    }
    if (kind === 'raw-kept') {
      return row(kind, folderName, 'Original audio was kept',
        'The recording was saved once, and its original audio is still here. AvaNevis keeps it and does not save it again.', more);
    }
    if (kind === 'unreadable') {
      return row(kind, folderName, 'A recording cannot be read right now',
        UNREADABLE_TEXTS[capture.reason] || 'AvaNevis cannot tell whether its audio can be recovered. Its files are kept.', more);
    }
    if (kind === 'no-manifest') {
      return row(kind, folderName, 'A folder contains audio without a recording index',
        'It may be part of a discarded recording. AvaNevis keeps the audio and does not recover it automatically.', more);
    }
    const title = state.titles?.get(String(capture.meetingId)) || capture.title;
    return row('desktop-kept', folderName, `${title ? nameOf(title) : 'A recording'} was saved without its desktop audio`,
      'The desktop audio could not be mixed into the recording. The separate audio file was kept.', more);
  }

  function describeDamagedList(damagedList) {
    const { current, copies } = damagedList || { current: null, copies: [] };
    const rows = [];
    if (current && !current.copied) {
      const count = current.recordingsKept;
      rows.push(row('damaged-now', 'damaged-now', 'The list of recordings is damaged',
        `${count === 1 ? '1 recording' : `${count || 'No'} recordings`} can be read. AvaNevis could not save a copy of the damaged file yet, so it leaves that file unchanged and tries again at the next check.`));
    }
    for (const copy of copies.filter((item) => item.recent)) {
      const count = copy.recordingsKept;
      let kept = '';
      if (count === 0) kept = 'No recording could be read from it. ';
      else if (count !== null) kept = `${count === 1 ? '1 recording was' : `${count} recordings were`} kept. `;
      const found = formatStartedAt(copy.modifiedIso);
      rows.push(row('damaged-list', copy.name, 'The list of recordings was damaged',
        `${kept}An exact copy of the damaged file was saved as ${copy.name}.`, { facts: found ? [found] : [] }));
    }
    return rows;
  }

  function describeEarlierCopies(damagedList, formatBytes) {
    const earlier = (damagedList?.copies || []).filter((copy) => !copy.recent);
    if (earlier.length === 0) return [];
    const size = formatBytes(earlier.reduce((sum, copy) => sum + copy.sizeBytes, 0));
    return [row('earlier-copies', 'earlier-copies', '', earlier.length === 1
      ? `1 earlier copy of a damaged list is kept, ${size}.`
      : `${earlier.length} earlier copies of a damaged list are kept, ${size}.`, { quiet: true })];
  }

  function countFiles({ count, totalBytes }, formatBytes) {
    const files = count === 1 ? '1 file' : `${count} files`;
    return [totalBytes > 0 ? `${files}, ${formatBytes(totalBytes)}` : files];
  }

  function describeLeftOut(entry, formatBytes) {
    const one = entry.count === 1;
    const facts = countFiles(entry, formatBytes);
    if (entry.reason === 'empty') {
      return row('left-out', 'left-out-empty', one ? 'An empty audio file is not in Library' : 'Empty audio files are not in Library',
        one ? 'It holds no audio. The file is kept.' : 'They hold no audio. The files are kept.', { facts });
    }
    if (entry.reason === 'unreadable-name' || entry.reason === 'long-name') {
      const text = entry.reason === 'long-name'
        ? (one ? 'This filename is too long. Rename it to use it.' : 'These filenames are too long. Rename them to use them.')
        : (one ? 'This filename contains unsupported characters. Rename it to use it.' : 'These filenames contain unsupported characters. Rename them to use them.');
      return row('left-out', `left-out-${entry.reason}`, one ? 'An audio file is not in Library' : 'Audio files are not in Library', text, { facts });
    }
    return row('left-out', 'left-out-same-name',
      one ? 'An audio file has the name of another recording' : 'Audio files have the names of other recordings',
      `Your system’s file names aren’t case-sensitive, so ${one
        ? 'this file conflicts with another recording and was skipped. Rename it'
        : 'these files conflict with other recordings and were skipped. Rename them'}, then refresh Library.`, { facts });
  }

  function groupByKind(rows) {
    const grouped = [];
    for (const [kind, items] of Map.groupBy(rows, (item) => item.kind)) {
      if (items.length >= GROUP_FROM && GROUP_TITLES[kind]) {
        grouped.push(row(kind, `group-${kind}`, GROUP_TITLES[kind](items.length), '', { items }));
      } else {
        grouped.push(...items);
      }
    }
    return grouped;
  }

  /**
   * Returns `{ count, rows }` in the order in which they are shown. `count` is what needs attention, without the
   * quiet lines. A row with `items` stands for all of them and opens. `titles` maps the IDs of the recordings
   * that History shows now to their titles, or is null while it shows none. `failures` holds what the page
   * itself heard from main, by folder name. `recoveringName` is the recording that is being recovered, and
   * `recoveryBlocked` whether no other one can be. `recentlyDeleted` is what is to be said of the recordings
   * there that cannot be read, or ''.
   */
  function buildAttentionView({
    reply, formatBytes, titles = null, failures = new Map(), recoveringName = null, recoveryBlocked = false, recentlyDeleted = '',
  }) {
    if (!reply) return { count: 0, rows: [] };
    const state = { formatBytes, titles, failures, recoveringName, recoveryBlocked };
    const captures = (kind) => reply.captures.filter((capture) => capture.kind === kind).map((capture) => describeCapture(capture, state));
    // A recording that can be saved again has its row already.
    const savable = new Set(reply.captures.filter(({ kind }) => kind === 'saved-gone').map(({ meetingId }) => String(meetingId)));
    const listed = reply.missingAudio.filter(({ id }) => (!titles || titles.has(String(id))) && !savable.has(String(id)));

    const rows = [
      ...(reply.folderUnreadable || reply.scanFailure ? [row('folder', 'folder', 'The recordings folder could not be checked',
        'New recordings may not be listed until the next check.', { details: reply.scanFailure?.message || '' })] : []),
      ...captures('recoverable'), ...captures('saved-gone'), ...captures('unreadable'), ...captures('no-manifest'),
      ...captures('desktop-kept'), ...captures('raw-kept'),
      ...describeDamagedList(reply.damagedList),
      ...describeEarlierCopies(reply.damagedList, formatBytes),
      ...listed.map(({ id, title, hasTranscript }) => row('missing-audio', `missing-audio-${id}`,
        `${nameOf(titles?.get(String(id)) || title)} has no audio file`,
        hasTranscript ? 'Its transcript is still in Library.' : 'It is in Library with no transcript.')),
      ...(reply.keptInDoubt ? [row('in-doubt', 'in-doubt',
        reply.keptInDoubt.count === 1 ? 'A file that matches no recording' : 'Files that match no recording',
        `AvaNevis couldn’t match ${reply.keptInDoubt.count === 1
          ? 'this file to a recording, so it was left untouched' : 'these files to a recording, so they were left untouched'}.`,
        { facts: countFiles(reply.keptInDoubt, formatBytes) })] : []),
      ...reply.leftOut.map((entry) => describeLeftOut(entry, formatBytes)),
      ...(recentlyDeleted ? [row('recently-deleted', 'recently-deleted', 'Recently Deleted', recentlyDeleted)] : []),
    ];
    const count = rows.filter((item) => !item.quiet).length;
    return { count, rows: count === 0 ? [] : groupByKind(rows) };
  }

  /** The capture folders whose Recover is in sight. `openKinds` holds the kinds whose row is open. */
  function listShownCaptures({ rows }, openKinds) {
    return new Set(rows
      .flatMap((item) => (item.items ? (openKinds.has(item.kind) ? item.items : []) : [item]))
      .filter((item) => item.recover)
      .map((item) => item.recover.captureName));
  }

  return { buildAttentionView, describeRecoveryFailure, describeSavedFileGone, listShownCaptures };
}));
