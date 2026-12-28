(function attachRecoveryUiHelpers(root) {
  const FINISHING_RECORDING_LABEL = 'Finishing recording…';
  const RECOVERING_BANNER_LABEL = 'Recovering interrupted recording…';

  function formatApproxDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) {
      return null;
    }
    const totalMinutes = Math.max(1, Math.round(seconds / 60));
    if (totalMinutes < 60) {
      return `about ${totalMinutes} min`;
    }
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (minutes === 0) {
      return `about ${hours} h`;
    }
    return `about ${hours} h ${minutes} min`;
  }

  function formatStartedAt(iso) {
    if (!iso || typeof iso !== 'string') {
      return null;
    }
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return null;
    }
    try {
      return date.toLocaleString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch (_) {
      return iso;
    }
  }

  function formatBytesSafe(formatBytes, bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) {
      return null;
    }
    if (typeof formatBytes === 'function') {
      return formatBytes(bytes);
    }
    return `${Math.round(bytes)} B`;
  }

  /** "1 hour 2 minutes 12 seconds". Never less than a second. */
  function spokenDuration(seconds) {
    const total = Math.max(1, Math.round(seconds));
    const parts = [[Math.floor(total / 3600), 'hour'], [Math.floor(total / 60) % 60, 'minute'], [total % 60, 'second']];
    return parts.filter(([count]) => count > 0)
      .map(([count, unit]) => `${count} ${unit}${count === 1 ? '' : 's'}`).join(' ');
  }

  /** What is missing at the end of a recording and what is still there, from the `missingEnd` of main. */
  function describeMissingEnd({ tracks, ofSeveralTracks, secondsLeft }) {
    const clauses = tracks.map(({ track, seconds, state }) => {
      let what = 'this recording';
      if (ofSeveralTracks) what = track === 'mic' ? 'the microphone audio' : 'the desktop audio';
      if (state === 'unreadable') return `${what} cannot be read`;
      if (state === 'empty') return `none of ${what} is left`;
      return Math.round(seconds) <= 1 ? `the last second of ${what} is missing` : `the last ${spokenDuration(seconds)} of ${what} are missing`;
    });
    const missing = clauses.join(', and ');
    return `${missing[0].toUpperCase()}${missing.slice(1)}. ${spokenDuration(secondsLeft)} of audio can be saved to History, with silence for the missing part.`;
  }

  const SAVE_SHORT_LABEL = 'Save what is there';

  /** The one waiting recording when it lacks its end: the banner and the question then offer to save the rest. */
  function getSoleMissingEnd(recoveryState) {
    const candidates = recoveryState.candidates || [];
    const { captureName, missingEnd } = candidates[0] || {};
    if (candidates.length !== 1 || !missingEnd || recoveryState.scanImportPending) return null;
    return { offer: { captureName, acceptMissingEnd: missingEnd.key }, text: describeMissingEnd(missingEnd) };
  }

  function buildCandidateDetailLine(candidate, formatBytes) {
    if (!candidate || typeof candidate !== 'object') {
      return null;
    }
    const parts = [];
    const started = formatStartedAt(candidate.startedAtIso);
    if (started) {
      parts.push(`Started ${started}`);
    }
    const duration = formatApproxDuration(candidate.approxDurationSeconds);
    if (duration) {
      parts.push(duration);
    }
    const size = formatBytesSafe(formatBytes, candidate.approxBytes);
    if (size) {
      parts.push(size);
    }
    if (candidate.missingEnd) {
      parts.push('the end is missing');
    }
    if (parts.length === 0) {
      return null;
    }
    return parts.join(' — ');
  }

  /**
   * Pure view model for the once-per-launch recovery prompt.
   * @returns {{ visible: boolean, title: string|null, body: string|null, detail: string|null, candidateLines: string[], footer: string|null, primaryLabel: string|null, secondaryLabel: string|null, offer: object|null }}
   */
  function getRecoveryPromptView(recoveryState, formatBytes) {
    const hidden = {
      visible: false,
      title: null,
      body: null,
      detail: null,
      candidateLines: [],
      footer: null,
      primaryLabel: null,
      secondaryLabel: null,
      offer: null,
    };

    if (!recoveryState || recoveryState.status !== 'available' || !recoveryState.promptEligible) {
      return hidden;
    }

    const count = Number(recoveryState.totals?.count) || 0;
    if (count <= 0) {
      return hidden;
    }

    const sizeText = formatBytesSafe(formatBytes, recoveryState.totals?.approxBytes);
    const body = count === 1
      ? 'This recording was not saved. The audio is still on this computer and can be recovered into History.'
      : `${count} recordings were not saved. The audio is still on this computer and can be recovered into History.`;

    let detail = `Interrupted recordings: ${count}`;
    if (sizeText) {
      detail += ` — about ${sizeText} on disk`;
    }

    const candidateLines = (recoveryState.candidates || [])
      .map((candidate) => buildCandidateDetailLine(candidate, formatBytes))
      .filter(Boolean);

    const short = getSoleMissingEnd(recoveryState);
    if (short) {
      return {
        visible: true,
        title: 'Save an interrupted recording without its end?',
        body: short.text,
        detail,
        candidateLines,
        footer: 'The files are kept until the recording is saved. Choosing "Later" changes nothing and asks again next launch.',
        primaryLabel: SAVE_SHORT_LABEL,
        secondaryLabel: 'Later',
        offer: short.offer,
      };
    }

    return {
      visible: true,
      title: 'Finish an interrupted recording?',
      body,
      detail,
      candidateLines,
      footer: 'Recovery runs locally on this computer. Choosing "Later" keeps the files safe and asks again next launch.',
      primaryLabel: 'Recover Now',
      secondaryLabel: 'Later',
      offer: null,
    };
  }

  /** The sentence that all these failures share, or '' when one is unknown or they differ. */
  function sharedFailureSentence(entries, describeFailure) {
    if (!describeFailure) return '';
    const sentences = new Set(entries.map((entry) => {
      const { known, message } = describeFailure(entry);
      return known ? message : '';
    }));
    return sentences.size === 1 ? [...sentences][0] : '';
  }

  /** While a recording starts, runs or ends. A countdown belongs to the start. */
  const CAPTURE_BUSY_STATES = new Set(['starting', 'countdown', 'recording', 'stopping', 'cancelling']);

  /**
   * Pure view model for the persistent recovery banner (never the live-capture pill).
   * `describeFailure` turns one failure into `{ known, message }`.
   * @returns {{ visible: boolean, text: string|null, showSpinner: boolean, primaryAction: string|null, secondaryAction: string|null, modifier: string|null, offer?: object }}
   */
  function getRecoveryBannerView(recoveryState, captureState, formatBytes, describeFailure = null) {
    const hidden = {
      visible: false,
      text: null,
      showSpinner: false,
      primaryAction: null,
      secondaryAction: null,
      modifier: null,
    };

    const capture = captureState && typeof captureState === 'object'
      ? captureState.state
      : captureState;
    if (CAPTURE_BUSY_STATES.has(capture)) {
      return hidden;
    }

    if (!recoveryState || !recoveryState.status) {
      return hidden;
    }

    const status = recoveryState.status;
    if (status === 'idle' || status === 'discovering') {
      return hidden;
    }

    const count = Number(recoveryState.totals?.count) || 0;
    const sizeText = formatBytesSafe(formatBytes, recoveryState.totals?.approxBytes);

    const short = status === 'recovering' ? null : getSoleMissingEnd(recoveryState);
    if (short) {
      const failure = (recoveryState.failed || []).find((entry) => entry?.code !== 'END_MISSING');
      const reason = failure ? `${sharedFailureSentence([failure], describeFailure) || "The recording couldn't be saved."} ` : '';
      return {
        visible: true,
        text: `${reason}${short.text}`,
        showSpinner: false,
        primaryAction: SAVE_SHORT_LABEL,
        secondaryAction: status === 'error' ? 'Dismiss' : null,
        modifier: status,
        offer: short.offer,
      };
    }

    if (status === 'available') {
      if (recoveryState.scanImportPending && count > 0) {
        const noun = count === 1 ? 'recovered recording' : 'recovered recordings';
        return {
          visible: true,
          text: `${count} ${noun} still ${count === 1 ? 'needs' : 'need'} to be added to History`,
          showSpinner: false,
          primaryAction: 'Recover',
          secondaryAction: null,
          modifier: 'available',
        };
      }
      if (count <= 0) {
        return hidden;
      }
      const noun = count === 1 ? 'interrupted recording' : 'interrupted recordings';
      let text = `${count} ${noun}`;
      if (sizeText) {
        text += ` — about ${sizeText} on disk`;
      }
      return {
        visible: true,
        text,
        showSpinner: false,
        primaryAction: 'Recover',
        secondaryAction: null,
        modifier: 'available',
      };
    }

    if (status === 'recovering') {
      // One recording can be recovered while others wait. Then its place among them says nothing.
      const total = recoveryState.lastBatchSize === 1 ? 1 : Math.max(count, 1);
      const index = total > 1 && Number.isInteger(recoveryState.activeCandidateIndex)
        ? recoveryState.activeCandidateIndex + 1
        : 1;
      let text = `${RECOVERING_BANNER_LABEL} (${index} of ${total})`;
      if (recoveryState.progressMessage) {
        text += ` — ${recoveryState.progressMessage}`;
      }
      return {
        visible: true,
        text,
        showSpinner: true,
        primaryAction: null,
        secondaryAction: null,
        modifier: 'recovering',
      };
    }

    if (status === 'error') {
      const failedEntries = Array.isArray(recoveryState.failed) ? recoveryState.failed : [];
      const ofRecordings = failedEntries.filter((entry) => Number.isInteger(entry?.candidateIndex));
      const failedCount = ofRecordings.length;
      const scanImportOnly = recoveryState.scanImportPending
        && failedCount === 0
        && failedEntries.some((entry) => entry?.code === 'SCAN_IMPORT_FAILED');
      if (scanImportOnly) {
        return {
          visible: true,
          text: 'Recovered audio still needs to be added to History.',
          showSpinner: false,
          primaryAction: 'Retry',
          secondaryAction: 'Dismiss',
          modifier: 'error',
        };
      }
      const discoveryFailed = failedEntries.some((entry) => entry?.code === 'DISCOVERY_FAILED');
      if (discoveryFailed && failedCount === 0) {
        return {
          visible: true,
          text: "Couldn't check for interrupted recordings. Your audio files were kept.",
          showSpinner: false,
          primaryAction: 'Retry',
          secondaryAction: 'Dismiss',
          modifier: 'error',
        };
      }
      const batchSize = Number(recoveryState.lastBatchSize) > 0
        ? Number(recoveryState.lastBatchSize)
        : Math.max(count, failedCount);
      const finished = Number.isFinite(recoveryState.lastSuccessCount)
        ? Math.max(0, Number(recoveryState.lastSuccessCount))
        : Math.max(0, batchSize - failedCount);
      const reason = sharedFailureSentence(ofRecordings, describeFailure);
      // A reason says itself that the audio is kept, and what to do.
      const rest = reason || 'Your audio files were kept.';
      let text;
      if (failedCount > 0 && finished > 0) {
        text = `${finished} of ${batchSize} recordings recovered. ${failedCount} still need${failedCount === 1 ? 's' : ''} another try. ${rest}`;
      } else if (failedCount > 1 || count > 1) {
        const retries = failedCount || count;
        text = `${retries} recording${retries === 1 ? '' : 's'} still need${retries === 1 ? 's' : ''} another try. ${rest}`;
      } else {
        text = reason || "Couldn't finish recovering — your audio files were kept.";
      }
      return {
        visible: true,
        text,
        showSpinner: false,
        primaryAction: 'Retry',
        secondaryAction: 'Dismiss',
        modifier: 'error',
      };
    }

    return hidden;
  }

  /**
   * Preserve a once-claimed prompt across queued recovery-state refreshes.
   */
  function mergeClaimedPromptIntoState(state, claimedPrompt) {
    if (!state || typeof state !== 'object') {
      return state;
    }
    if (claimedPrompt && state.status === 'available') {
      return { ...state, promptEligible: true };
    }
    return state;
  }

  function shouldRequeryRecoveryAfterCaptureIdle(previousState, nextState) {
    return nextState === 'idle' && CAPTURE_BUSY_STATES.has(previousState);
  }

  /**
   * Pure focus-trap decision for the recovery modal.
   * @returns {{ preventDefault: boolean, focusIndex: number|null }}
   */
  function resolveRecoveryFocusTrapAction(focusableCount, activeIndex, shiftKey) {
    const count = Number(focusableCount) || 0;
    if (count <= 0) {
      return { preventDefault: true, focusIndex: null };
    }
    const index = Number.isInteger(activeIndex) ? activeIndex : -1;
    if (shiftKey) {
      if (index <= 0) {
        return { preventDefault: true, focusIndex: count - 1 };
      }
      return { preventDefault: false, focusIndex: null };
    }
    if (index < 0 || index >= count - 1) {
      return { preventDefault: true, focusIndex: 0 };
    }
    return { preventDefault: false, focusIndex: null };
  }

  const helpers = {
    formatApproxDuration,
    formatStartedAt,
    formatBytesSafe,
    describeMissingEnd,
    SAVE_SHORT_LABEL,
    FINISHING_RECORDING_LABEL,
    RECOVERING_BANNER_LABEL,
    getRecoveryPromptView,
    getRecoveryBannerView,
    mergeClaimedPromptIntoState,
    shouldRequeryRecoveryAfterCaptureIdle,
    resolveRecoveryFocusTrapAction,
  };

  if (typeof module === 'object' && module.exports) {
    module.exports = helpers;
  }

  root.recoveryUiHelpers = helpers;
})(typeof globalThis !== 'undefined' ? globalThis : this);
