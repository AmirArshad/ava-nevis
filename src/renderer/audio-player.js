// The player of the open recording.

// ============================================================================
// Custom Audio Player (drives the hidden native <audio id="audio-player">)
// ============================================================================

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

  if (!audio || !playBtn || !track) return;

  const PLAY_PATH = 'M8 5v14l11-7z';
  const PAUSE_PATH = 'M6 5h4v14H6zM14 5h4v14h-4z';

  const fmt = (s) => {
    if (!Number.isFinite(s) || s < 0) s = 0;
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${String(sec).padStart(2, '0')}`;
  };

  const setIcon = (path) => {
    const svg = playIcon;
    if (!svg) return;
    svg.innerHTML = `<path d="${path}"/>`;
  };

  let lastFormattedCurrent = '';
  let lastAriaValueNow = '';
  const updateProgress = () => {
    const dur = audio.duration || 0;
    const cur = audio.currentTime || 0;
    const pct = dur > 0 ? (cur / dur) * 100 : 0;
    fill.style.width = `${pct}%`;
    thumb.style.left = `${pct}%`;
    const formattedCurrent = fmt(cur);
    if (formattedCurrent !== lastFormattedCurrent) {
      lastFormattedCurrent = formattedCurrent;
      currentEl.textContent = formattedCurrent;
    }
    const roundedPct = String(Math.round(pct));
    if (roundedPct !== lastAriaValueNow) {
      lastAriaValueNow = roundedPct;
      track.setAttribute('aria-valuenow', roundedPct);
    }
  };

  // ---- Smooth, frame-driven progress (avoids the stuttery 4Hz `timeupdate` event) ----
  let rafId = null;
  const tick = () => {
    rafId = null;
    if (!audio.paused && !audio.ended && !document.hidden) {
      updateProgress();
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
    durationEl.textContent = fmt(audio.duration || 0);
  };

  audio.addEventListener('loadedmetadata', () => {
    updateDuration();
    updateProgress();
  });
  audio.addEventListener('durationchange', updateDuration);
  audio.addEventListener('play', () => {
    setIcon(PAUSE_PATH);
    startTicking();
  });
  audio.addEventListener('pause', () => {
    setIcon(PLAY_PATH);
    stopTicking();
  });
  audio.addEventListener('seeked', updateProgress);
  audio.addEventListener('ended', () => {
    setIcon(PLAY_PATH);
    stopTicking();
    audio.currentTime = 0;
    updateProgress();
  });

  playBtn.addEventListener('click', () => {
    if (!audio.src) return;
    if (audio.paused) {
      audio.play().catch((err) => console.warn('Audio play failed:', err));
    } else {
      audio.pause();
    }
  });

  // Seeking (click + drag on the track)
  let scrubbing = false;
  const seekFromEvent = (e) => {
    const rect = track.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const ratio = rect.width > 0 ? x / rect.width : 0;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      audio.currentTime = ratio * audio.duration;
      updateProgress();
    } else {
      // Allow visual feedback even before metadata loads
      fill.style.width = `${ratio * 100}%`;
      thumb.style.left = `${ratio * 100}%`;
    }
  };

  const seekBySeconds = (deltaSeconds) => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + deltaSeconds));
    updateProgress();
  };

  const seekToRatio = (ratio) => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    audio.currentTime = Math.max(0, Math.min(1, ratio)) * audio.duration;
    updateProgress();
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
    audio.volume = parseFloat(volume.value);
    volume.addEventListener('input', () => {
      audio.volume = parseFloat(volume.value);
    });
  }

  // Sync & reset hooks used by audio seeking / setMeetingAudioSource()
  window.__syncCustomAudioPlayer = () => {
    updateDuration();
    updateProgress();
  };

  window.__resetCustomAudioPlayer = () => {
    setIcon(PLAY_PATH);
    fill.style.width = '0%';
    thumb.style.left = '0%';
    lastFormattedCurrent = '0:00';
    lastAriaValueNow = '0';
    currentEl.textContent = '0:00';
    durationEl.textContent = '0:00';
    track.setAttribute('aria-valuenow', '0');
  };
}
