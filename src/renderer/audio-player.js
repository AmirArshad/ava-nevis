// The player of the open recording.

// ============================================================================
// Custom Audio Player (drives the hidden native <audio id="audio-player">)
// ============================================================================

/**
 * The choice of speed. The audio element goes back to `defaultPlaybackRate` with every file it loads, so the
 * choice holds for all recordings until the app closes. A voice sample plays at 1 and goes back to it too.
 */
function buildPlaybackSpeedControl(audio, isSamplePlaying) {
  const speed = document.createElement('select');
  speed.id = 'cap-speed';
  speed.className = 'device-select cap-speed';
  speed.title = 'Playback speed';
  speed.setAttribute('aria-label', 'Playback speed');
  for (const { value, label } of window.audioPlayerHelpers.PLAYBACK_SPEEDS) {
    const option = document.createElement('option');
    option.value = String(value);
    option.textContent = label;
    speed.appendChild(option);
  }
  speed.value = '1';
  speed.addEventListener('change', () => {
    audio.defaultPlaybackRate = Number(speed.value);
    if (!isSamplePlaying()) audio.playbackRate = audio.defaultPlaybackRate;
  });
  return speed;
}

/**
 * The line that says why the audio does not play. When Play cannot help any more, it takes the place of the controls,
 * with a button that loads the file again.
 */
function buildPlaybackFailureLine(audio, controls, playButton) {
  const line = document.createElement('p');
  line.className = 'cap-message';
  line.setAttribute('role', 'status');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn btn-small cap-retry-btn';
  retry.textContent = 'Try again';
  retry.hidden = true;
  document.querySelector('.audio-player-section').append(line, retry);
  const show = (message, keepControls) => {
    if (line.textContent !== message) line.textContent = message;
    const losesFocus = !keepControls && controls.contains(document.activeElement);
    controls.hidden = !keepControls;
    retry.hidden = keepControls;
    if (losesFocus) retry.focus();
  };
  retry.addEventListener('click', () => {
    const { seconds } = window.__getRecordingPlayback();
    audio.load();
    show('', true);
    playButton.focus();
    // A place that was asked for while the audio did not load is still waiting.
    if (!pendingAudioSeekCleanup) seekMeetingAudio(seconds, { afterSeek() {} });
  });
  return {
    clear: () => show('', true),
    report(playError) {
      const failure = window.audioPlayerHelpers.describePlaybackFailure({ hasAudio: Boolean(audio.src), mediaError: audio.error, playError });
      if (!failure) return;
      if (failure.details) console.warn('Audio play failed:', failure.details);
      show(failure.message, failure.canRetry);
    },
  };
}

function setupCustomAudioPlayer() {
  const audio = document.getElementById('audio-player');
  const playBtn = document.getElementById('cap-play-btn');
  const playIcon = document.getElementById('cap-play-icon');
  const track = document.getElementById('cap-track');
  const fill = document.getElementById('cap-track-fill');
  const thumb = document.getElementById('cap-track-thumb');
  const currentEl = document.getElementById('cap-current');
  const durationEl = document.getElementById('cap-duration');
  const volume = document.getElementById('cap-volume');
  const controls = document.getElementById('custom-audio-player');
  const { formatClock, formatSpokenPosition } = window.audioPlayerHelpers;

  if (!audio || !playBtn || !track) return;

  const PLAY_PATH = 'M8 5v14l11-7z';
  const PAUSE_PATH = 'M6 5h4v14H6zM14 5h4v14h-4z';

  // Voice samples of speakers play through this element too.
  const isSamplePlaying = () => stopSpeakerPreview?.player === audio;
  const failureLine = buildPlaybackFailureLine(audio, controls, playBtn);
  controls.insertBefore(buildPlaybackSpeedControl(audio, isSamplePlaying), volume?.closest('.cap-volume') || null);

  const showPlaying = (playing) => {
    playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    if (playIcon) playIcon.innerHTML = `<path d="${playing ? PAUSE_PATH : PLAY_PATH}"/>`;
  };

  let lastFormattedCurrent = '';
  let lastAriaValueNow = '';
  const sayPosition = (seconds) => {
    lastAriaValueNow = String(seconds);
    track.setAttribute('aria-valuenow', lastAriaValueNow);
    track.setAttribute('aria-valuetext', formatSpokenPosition(seconds, audio.duration));
  };
  const updateProgress = ({ playingOn = false } = {}) => {
    const dur = audio.duration || 0;
    const cur = audio.currentTime || 0;
    const pct = dur > 0 ? (cur / dur) * 100 : 0;
    fill.style.width = `${pct}%`;
    thumb.style.left = `${pct}%`;
    const formattedCurrent = formatClock(cur);
    if (formattedCurrent !== lastFormattedCurrent) {
      lastFormattedCurrent = formattedCurrent;
      currentEl.textContent = formattedCurrent;
    }
    // A screen reader reads out every change of the slider that has the focus. Once a second would drown the recording.
    const seconds = Math.floor(cur);
    const step = playingOn && document.activeElement === track ? 10 : 1;
    if (Math.abs(seconds - Number(lastAriaValueNow)) >= step) sayPosition(seconds);
    window.__transcriptFollow?.progress();
  };

  // ---- Smooth, frame-driven progress (avoids the stuttery 4Hz `timeupdate` event) ----
  let rafId = null;
  const tick = () => {
    rafId = null;
    if (!audio.paused && !audio.ended && !document.hidden) {
      updateProgress({ playingOn: true });
      rafId = requestAnimationFrame(tick);
    }
  };
  const startTicking = () => {
    if (rafId === null && !document.hidden) rafId = requestAnimationFrame(tick);
  };
  const stopTicking = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    updateProgress();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    } else if (!audio.paused && !audio.ended) {
      updateProgress();
      startTicking();
    }
  });

  const updateDuration = () => {
    durationEl.textContent = formatClock(audio.duration);
    track.setAttribute('aria-valuemax', String(Number.isFinite(audio.duration) ? Math.floor(audio.duration) : 0));
    sayPosition(Math.floor(audio.currentTime || 0));
  };

  audio.addEventListener('loadedmetadata', () => {
    updateDuration();
    updateProgress();
  });
  audio.addEventListener('durationchange', () => {
    updateDuration();
    showAudioLengthInFacts();
  });
  audio.addEventListener('play', () => {
    showPlaying(true);
    window.__transcriptFollow.played();
    startTicking();
  });
  audio.addEventListener('playing', failureLine.clear);
  audio.addEventListener('pause', () => {
    showPlaying(false);
    stopTicking();
  });
  audio.addEventListener('error', () => {
    // Letting go of the file, as a delete does, is no failure.
    if (!audio.src || !audio.error) return;
    showPlaying(false);
    stopTicking();
    failureLine.report();
  });
  audio.addEventListener('seeked', () => updateProgress());
  audio.addEventListener('ended', () => {
    // A sample ran to the end of the file. The events before this one may have put the recording back already.
    if (isSamplePlaying() || !audio.ended) return;
    showPlaying(false);
    stopTicking();
    window.__transcriptFollow.ended();
    audio.currentTime = 0;
    updateProgress();
  });

  playBtn.addEventListener('click', () => {
    if (!audio.src) {
      failureLine.report();
      return;
    }
    if (!audio.paused) {
      audio.pause();
      return;
    }
    stopSpeakerPreview?.(); // One that still waits for the file.
    const source = audio.src;
    audio.play().catch((error) => {
      if (audio.src !== source) return;
      showPlaying(!audio.paused);
      failureLine.report(error);
    });
  });

  // Seeking (click + drag on the track)
  let scrubbing = false;
  const endSample = () => { if (isSamplePlaying()) stopSpeakerPreview(); };
  const seekTo = (seconds) => {
    endSample(); // The slider moves the recording.
    audio.currentTime = Math.max(0, Math.min(audio.duration, seconds));
    updateProgress();
    window.__transcriptFollow.moved(audio.currentTime);
  };
  const seekFromEvent = (e) => {
    const rect = track.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const ratio = rect.width > 0 ? x / rect.width : 0;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      seekTo(ratio * audio.duration);
    } else {
      // Allow visual feedback even before metadata loads
      fill.style.width = `${ratio * 100}%`;
      thumb.style.left = `${ratio * 100}%`;
    }
  };

  const seekBySeconds = (deltaSeconds) => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    endSample();
    seekTo(audio.currentTime + deltaSeconds);
  };

  const seekToRatio = (ratio) => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    seekTo(ratio * audio.duration);
  };

  const beginScrub = (e) => {
    scrubbing = true;
    track.classList.add('scrubbing');
    seekFromEvent(e);
  };

  const endScrub = () => {
    if (scrubbing) {
      scrubbing = false;
      track.classList.remove('scrubbing');
    }
  };

  track.addEventListener('mousedown', (e) => {
    beginScrub(e);
  });
  window.addEventListener('mousemove', (e) => {
    if (scrubbing) seekFromEvent(e);
  });
  window.addEventListener('mouseup', endScrub);

  track.addEventListener('touchstart', (e) => {
    e.preventDefault();
    beginScrub(e);
  }, { passive: false });
  window.addEventListener('touchmove', (e) => {
    if (!scrubbing) return;
    e.preventDefault();
    seekFromEvent(e);
  }, { passive: false });
  window.addEventListener('touchend', endScrub);
  window.addEventListener('touchcancel', endScrub);

  track.addEventListener('keydown', (e) => {
    if (e.altKey) return; // Alt+Up and Alt+Down step through the segments.
    switch (e.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        e.preventDefault();
        seekBySeconds(-5);
        break;
      case 'ArrowRight':
      case 'ArrowUp':
        e.preventDefault();
        seekBySeconds(5);
        break;
      case 'Home':
        e.preventDefault();
        seekToRatio(0);
        break;
      case 'End':
        e.preventDefault();
        seekToRatio(1);
        break;
      case 'PageDown':
        e.preventDefault();
        seekBySeconds(-30);
        break;
      case 'PageUp':
        e.preventDefault();
        seekBySeconds(30);
        break;
      default:
        break;
    }
  });

  // Volume
  if (volume) {
    // The slider shows no handle, so its bar is filled up to the volume.
    const applyVolume = () => {
      audio.volume = parseFloat(volume.value);
      volume.style.setProperty('--cap-volume', `${Math.round(audio.volume * 100)}%`);
    };
    applyVolume();
    volume.addEventListener('input', applyVolume);
  }

  /** Whether the recording itself plays, and where. A voice sample on the same element is not the recording. */
  window.__getRecordingPlayback = () => ({
    playing: !audio.paused && !audio.ended && !audio.error && !isSamplePlaying(),
    seconds: (isSamplePlaying() ? stopSpeakerPreview.recordingSeconds : audio.currentTime) || 0,
  });

  // Sync & reset hooks used by audio seeking / setMeetingAudioSource()
  window.__syncCustomAudioPlayer = () => {
    updateDuration();
    updateProgress();
  };

  window.__resetCustomAudioPlayer = () => {
    showPlaying(false);
    failureLine.clear();
    fill.style.width = '0%';
    thumb.style.left = '0%';
    lastFormattedCurrent = '0:00';
    lastAriaValueNow = '0';
    currentEl.textContent = '0:00';
    durationEl.textContent = '0:00';
    track.setAttribute('aria-valuenow', '0');
    track.setAttribute('aria-valuemax', '0');
    track.setAttribute('aria-valuetext', formatSpokenPosition(0));
    window.__transcriptFollow.reset();
  };
  setupTranscriptFollow(audio, controls, playBtn, currentEl);
}
