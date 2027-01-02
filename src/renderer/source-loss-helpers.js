(function initSourceLossHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./recording-state-helpers').resolveRecordingMuteSummary);
    return;
  }

  root.sourceLossHelpers = factory(root.recordingStateHelpers.resolveRecordingMuteSummary);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSourceLossHelpers(resolveMuteSummary) {
  // From here on the user is told that no microphone audio arrives. The recorder only counts.
  const MIC_LOST_MS = 5000;

  /**
   * What one levels message says about the microphone: 'arriving', 'still' (its audio is late) or
   * 'lost'. A recorder that does not send `micOverdueMs` is taken as before: its audio arrives.
   */
  function getMicAudioState(levels) {
    const overdueMs = levels?.micOverdueMs;
    if (!(overdueMs > 0)) return 'arriving';
    return overdueMs >= MIC_LOST_MS ? 'lost' : 'still';
  }

  /**
   * Which traces are shown as lost, and the sentence for the Record card ('' for none).
   * `desktopDegraded` says that desktop audio is not recorded, `desktopFailed` that a problem was
   * the reason and not the choice of the user.
   */
  function getSourceLossView({ captureMode, mutedSources, micState, desktopDegraded = false, desktopFailed = false }) {
    const sources = resolveMuteSummary(captureMode, mutedSources, { desktopDegraded });
    const withDesktop = resolveMuteSummary(captureMode, mutedSources).activeDesktop;
    const mic = sources.activeMic && !sources.micMuted && micState === 'lost';
    const desktop = withDesktop && desktopDegraded && desktopFailed;
    let text = '';
    if (mic) {
      const rest = sources.activeDesktop && !sources.desktopMuted
        ? 'Desktop audio is still being recorded.'
        : 'Nothing is being recorded.';
      text = `No audio detected from your microphone. ${rest} Check the microphone.`;
    } else if (desktop && sources.activeMic) {
      text = sources.micMuted
        ? 'Desktop audio is not being recorded. The microphone is muted. Nothing is being recorded.'
        : 'Desktop audio is not being recorded. The microphone is still being recorded.';
    }
    return { mic, desktop, text };
  }

  /** The levels to draw. A source whose audio does not arrive has none, so its trace stands still. */
  function withoutLostLevels(levels, micState, lost) {
    if (!levels || (micState === 'arriving' && !lost.desktop)) return levels;
    const { micOverdueMs, ...drawn } = levels;
    if (micState !== 'arriving') delete drawn.mic;
    if (lost.desktop) delete drawn.desktop;
    return drawn;
  }

  return { MIC_LOST_MS, getMicAudioState, getSourceLossView, withoutLostLevels };
}));
