// The live audio level visualizer.

// ============================================================================
// Audio Visualizer Class — continuously scrolling centered capsule-bar monitor
// ============================================================================

const VISUALIZER_BAR_WIDTH = 3;
const VISUALIZER_BAR_PITCH = 5;
const VISUALIZER_SCROLL_SPEED = 75;
const VISUALIZER_SAMPLE_MS = (1000 * VISUALIZER_BAR_PITCH) / VISUALIZER_SCROLL_SPEED;
const VISUALIZER_MIN_FRAME_INTERVAL_MS = 15; // cap redraws at ~60fps on 120Hz ProMotion displays
const VISUALIZER_MAX_CATCHUP_MS = 250;
const VISUALIZER_HEARTBEAT_TIMEOUT_MS = 5000;
const VISUALIZER_HEARTBEAT_FADE_TAU_MS = 300;
const VISUALIZER_HEARTBEAT_CLEAR_MS = 1500;
const VISUALIZER_LONG_HIDDEN_CLEAR_MS = 3000;
const VISUALIZER_MIN_BAR_HEIGHT = 1.5;

class AudioVisualizer {
  constructor() {
    this.container = document.getElementById('audio-visualizer');
    this.micCanvas = document.getElementById('mic-waveform');
    this.desktopCanvas = document.getElementById('desktop-waveform');
    this.micTrackEl = document.getElementById('mic-visualizer-track');
    this.desktopTrackEl = document.getElementById('desktop-visualizer-track');

    // Defer 2D canvas context creation until recording actually starts and the
    // visualizer is visible; collapse any initial HTML canvas backing store so
    // idle windows hold zero visualizer GPU textures/IOSurfaces.
    this.micCtx = null;
    this.desktopCtx = null;
    releaseCanvasBackingStore(this.micCanvas);
    releaseCanvasBackingStore(this.desktopCanvas);

    // Which tracks this recording actually captures. A source that was never
    // opened must not be shown as a flat, permanently silent meter.
    this.includeMic = true;
    this.includeDesktop = true;

    this.dpr = 1;
    this.micColor = '184, 168, 201';
    this.desktopColor = '168, 176, 200';

    const initialHistorySize = visualizerHistorySize(520);
    this._tracks = {
      mic: this._createTrackState('mic', this.micCanvas, this.micCtx, this.micTrackEl, 1.5, this.micColor, initialHistorySize),
      desktop: this._createTrackState('desktop', this.desktopCanvas, this.desktopCtx, this.desktopTrackEl, 0.9, this.desktopColor, initialHistorySize),
    };

    this.rafId = null;
    this.isRunning = false;
    this.reducedMotion = false;

    this.lastFrameTime = 0;
    this.lastDrawTime = -Infinity;
    this.accumulatorMs = 0;
    this.lastPacketTime = 0;
    this.heartbeatExpired = false;
    this.heartbeatHistoryCleared = false;
    this.warningShown = false;
    this.heartbeatTimerId = null;
    this.hiddenSince = null;
    this.tabVisible = this._isRecordTabActive();

    this._visibilityHandler = null;
    this._resizeHandler = null;
    this._resizeObserver = null;
    this._reducedMotionMedia = null;
    this._reducedMotionHandler = null;
    this._dprMedia = null;
    this._dprHandler = null;

    this._frame = this._frame.bind(this);
  }

  _createTrackState(id, canvas, ctx, trackEl, radius, color, historySize) {
    return {
      id,
      canvas,
      ctx,
      trackEl,
      radius,
      color,
      width: 0,
      height: 0,
      dpr: 1,
      history: new Float32Array(historySize),
      writeIndex: 0,
      sampleCount: 0,
      envelope: 0,
      target: 0,
      muted: false,
      gradient: null,
      gradientHeadX: 0,
      gradientColor: '',
    };
  }

  _ensureTrackContext(track) {
    if (!track || !track.canvas) return null;
    if (!track.ctx && typeof track.canvas.getContext === 'function') {
      track.ctx = track.canvas.getContext('2d');
      if (track.id === 'mic') {
        this.micCtx = track.ctx;
      } else if (track.id === 'desktop') {
        this.desktopCtx = track.ctx;
      }
    }
    return track.ctx;
  }

  _releaseTrackBackingStore(track) {
    if (!track) return;
    releaseCanvasBackingStore(track.canvas);
    track.width = 0;
    track.height = 0;
    track.gradient = null;
    track.gradientHeadX = 0;
  }

  _getIncludedTracks() {
    const tracks = [];
    if (this.includeMic && this._tracks.mic.canvas) {
      tracks.push(this._tracks.mic);
    }
    if (this.includeDesktop && this._tracks.desktop.canvas) {
      tracks.push(this._tracks.desktop);
    }
    return tracks;
  }

  _clearTrackHistory(track) {
    track.history.fill(0);
    track.writeIndex = 0;
    track.sampleCount = 0;
    track.envelope = 0;
  }

  _clearAllHistory() {
    this._clearTrackHistory(this._tracks.mic);
    this._clearTrackHistory(this._tracks.desktop);
    this.accumulatorMs = 0;
  }

  _resizeTrackHistory(track, newSize) {
    const targetSize = Math.max(3, newSize);
    const oldBuf = track.history;
    const oldLen = oldBuf.length;
    if (oldLen === targetSize) return;

    const newBuf = new Float32Array(targetSize);
    const kept = Math.min(track.sampleCount, targetSize);
    for (let k = 0; k < kept; k += 1) {
      const age = kept - 1 - k;
      const srcIdx = (((track.writeIndex - 1 - age) % oldLen) + oldLen) % oldLen;
      newBuf[k] = oldBuf[srcIdx];
    }
    track.history = newBuf;
    track.writeIndex = kept % targetSize;
    track.sampleCount = kept;
  }

  _setupTrackCanvas(track) {
    if (!track || !track.canvas) return false;
    const rect = track.canvas.getBoundingClientRect();
    const sized = computeCanvasBackingSize(rect.width, rect.height, window.devicePixelRatio, 2);
    if (!sized) {
      return false;
    }
    const ctx = this._ensureTrackContext(track);
    if (!ctx) return false;

    const { cssWidth, cssHeight, dpr, backingWidth, backingHeight } = sized;
    const dimensionsChanged = track.width !== cssWidth
      || track.height !== cssHeight
      || track.dpr !== dpr
      || track.canvas.width !== backingWidth
      || track.canvas.height !== backingHeight;

    this.dpr = dpr;
    if (dimensionsChanged) {
      track.width = cssWidth;
      track.height = cssHeight;
      track.dpr = dpr;
      track.canvas.width = backingWidth;
      track.canvas.height = backingHeight;
      track.gradient = null;
      this._resizeTrackHistory(track, visualizerHistorySize(cssWidth));
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }

  _measureIncludedTracks() {
    for (const track of this._getIncludedTracks()) {
      this._setupTrackCanvas(track);
    }
  }

  _ensureTrackGradient(track, headX) {
    const gradEnd = Math.max(1, headX);
    if (track.gradient && track.gradientHeadX === gradEnd && track.gradientColor === track.color) {
      return track.gradient;
    }
    const grad = track.ctx.createLinearGradient(0, 0, gradEnd, 0);
    grad.addColorStop(0, `rgba(${track.color}, 0.38)`);
    grad.addColorStop(0.2, `rgba(${track.color}, 0.70)`);
    grad.addColorStop(0.8, `rgba(${track.color}, 0.78)`);
    grad.addColorStop(1, `rgba(${track.color}, 0.90)`);
    track.gradient = grad;
    track.gradientHeadX = gradEnd;
    track.gradientColor = track.color;
    return grad;
  }

  _readReducedMotionPreference() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    try {
      return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (_error) {
      return false;
    }
  }

  _clearHeartbeatTimer() {
    if (this.heartbeatTimerId !== null) {
      clearTimeout(this.heartbeatTimerId);
      this.heartbeatTimerId = null;
    }
  }

  _isRecordTabActive() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') {
      return true;
    }
    const recordPane = document.getElementById('record-tab');
    if (!recordPane || !recordPane.classList || typeof recordPane.classList.contains !== 'function') {
      return true;
    }
    return recordPane.classList.contains('active');
  }

  _isSuspended() {
    return Boolean(document.hidden || !this.tabVisible);
  }

  _syncSuspendedState(now = performance.now()) {
    if (!this.isRunning) return;
    if (this._isSuspended()) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      this._clearHeartbeatTimer();
      if (this.hiddenSince === null) {
        this.hiddenSince = now;
      }
      return;
    }

    if (this.hiddenSince !== null && (now - this.hiddenSince) >= VISUALIZER_LONG_HIDDEN_CLEAR_MS) {
      this._clearAllHistory();
    }
    this.hiddenSince = null;
    this._measureIncludedTracks();
    this.lastFrameTime = now;
    this.lastDrawTime = -Infinity;
    this.accumulatorMs = 0;
    this.lastPacketTime = now;
    this.heartbeatExpired = false;
    this.heartbeatHistoryCleared = false;
    this.warningShown = false;

    if (this.reducedMotion) {
      this._drawIncludedTracks(now);
      this._scheduleIdleHeartbeat();
    } else {
      this._scheduleFrame();
    }
  }

  setTabVisible(visible) {
    const nextVisible = Boolean(visible);
    if (this.tabVisible === nextVisible) return;
    this.tabVisible = nextVisible;
    this._syncSuspendedState(performance.now());
  }

  _scheduleIdleHeartbeat() {
    this._clearHeartbeatTimer();
    if (!this.isRunning || this._isSuspended() || this.rafId !== null || this.heartbeatExpired) return;
    const now = performance.now();
    const remaining = Math.max(0, VISUALIZER_HEARTBEAT_TIMEOUT_MS - (now - this.lastPacketTime));
    this.heartbeatTimerId = setTimeout(() => {
      this.heartbeatTimerId = null;
      if (!this.isRunning || this._isSuspended()) return;
      if (!this.reducedMotion && this.rafId !== null) return;
      this._handleHeartbeatExpiry();
      if (!this.reducedMotion) {
        this.heartbeatHistoryCleared = true;
      }
      this._drawIncludedTracks(performance.now());
    }, remaining);
  }

  _areAllIncludedTracksQuiet() {
    for (const track of this._getIncludedTracks()) {
      if (track.muted) continue;
      if (track.target > 0 || track.envelope > 0) return false;
      const buf = track.history;
      const bufLen = buf.length;
      const height = track.height > 0 ? track.height : 28;
      for (let age = 0; age < track.sampleCount; age += 1) {
        const idx = (((track.writeIndex - 1 - age) % bufLen) + bufLen) % bufLen;
        if (visualizerBarHeight(buf[idx], height) >= VISUALIZER_MIN_BAR_HEIGHT) {
          return false;
        }
      }
    }
    return true;
  }

  _handleHeartbeatExpiry() {
    if (!this.heartbeatExpired) {
      this.heartbeatExpired = true;
      this.heartbeatHistoryCleared = false;
      this._tracks.mic.target = 0;
      this._tracks.desktop.target = 0;
      if (!this.warningShown && recordingState === 'recording') {
        console.warn('Visualizer: No audio levels for 5s - recording may be paused');
        addLog('⚠️ Warning: Audio visualization paused (no data from recorder)', 'warning');
        this.warningShown = true;
      }
    }
  }

  _attachDprWatcher() {
    this._detachDprWatcher();
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const currentDpr = window.devicePixelRatio || 1;
    try {
      const mql = window.matchMedia(`(resolution: ${currentDpr}dppx)`);
      if (!mql) return;
      this._dprMedia = mql;
      this._dprHandler = () => {
        if (!this.isRunning) return;
        if (!this._isSuspended()) {
          this._measureIncludedTracks();
          this._drawIncludedTracks(performance.now());
        }
        this._attachDprWatcher();
      };
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', this._dprHandler);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(this._dprHandler);
      }
    } catch (_error) {
      this._dprMedia = null;
      this._dprHandler = null;
    }
  }

  _detachDprWatcher() {
    if (this._dprMedia && this._dprHandler) {
      if (typeof this._dprMedia.removeEventListener === 'function') {
        this._dprMedia.removeEventListener('change', this._dprHandler);
      } else if (typeof this._dprMedia.removeListener === 'function') {
        this._dprMedia.removeListener(this._dprHandler);
      }
    }
    this._dprMedia = null;
    this._dprHandler = null;
  }

  _teardownListeners() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._clearHeartbeatTimer();
    if (this._visibilityHandler) {
      document.removeEventListener('visibilitychange', this._visibilityHandler);
      this._visibilityHandler = null;
    }
    if (this._resizeHandler) {
      window.removeEventListener('resize', this._resizeHandler);
      this._resizeHandler = null;
    }
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (this._reducedMotionMedia && this._reducedMotionHandler) {
      if (typeof this._reducedMotionMedia.removeEventListener === 'function') {
        this._reducedMotionMedia.removeEventListener('change', this._reducedMotionHandler);
      } else if (typeof this._reducedMotionMedia.removeListener === 'function') {
        this._reducedMotionMedia.removeListener(this._reducedMotionHandler);
      }
    }
    this._reducedMotionMedia = null;
    this._reducedMotionHandler = null;
    this._detachDprWatcher();
  }

  _scheduleFrame() {
    if (!this.isRunning || this._isSuspended() || this.reducedMotion || this.rafId !== null) {
      return;
    }
    this._clearHeartbeatTimer();
    this.rafId = requestAnimationFrame(this._frame);
  }

  _frame(now) {
    this.rafId = null;
    if (!this.isRunning || this._isSuspended() || this.reducedMotion) {
      return;
    }
    const ts = Number.isFinite(now) ? now : performance.now();
    if (this.lastDrawTime > -Infinity && (ts - this.lastDrawTime) < VISUALIZER_MIN_FRAME_INTERVAL_MS) {
      this._scheduleFrame();
      return;
    }
    this._advanceTo(ts);
    this._drawIncludedTracks(ts);
    this.lastDrawTime = ts;

    if (this.heartbeatHistoryCleared) {
      return;
    }
    if (!this.heartbeatExpired && this._areAllIncludedTracksQuiet()) {
      this._scheduleIdleHeartbeat();
      return;
    }
    this._scheduleFrame();
  }

  _stepEnvelopes(dtMs) {
    for (const track of this._getIncludedTracks()) {
      if (track.muted) {
        track.envelope = 0;
        continue;
      }
      track.envelope = advanceVisualizerEnvelope(track.envelope, track.target, dtMs);
    }
  }

  _commitHistorySamples() {
    for (const track of this._getIncludedTracks()) {
      const value = track.muted ? 0 : track.envelope;
      track.history[track.writeIndex] = value;
      track.writeIndex = (track.writeIndex + 1) % track.history.length;
      if (track.sampleCount < track.history.length) {
        track.sampleCount += 1;
      }
    }
  }

  _advanceTo(now) {
    const packetAgeMs = now - this.lastPacketTime;
    if (packetAgeMs >= VISUALIZER_HEARTBEAT_TIMEOUT_MS) {
      this._handleHeartbeatExpiry();
      if (packetAgeMs >= VISUALIZER_HEARTBEAT_TIMEOUT_MS + VISUALIZER_HEARTBEAT_CLEAR_MS) {
        if (!this.heartbeatHistoryCleared) {
          this._clearAllHistory();
          this.heartbeatHistoryCleared = true;
        }
        this.lastFrameTime = now;
        this.accumulatorMs = 0;
        return;
      }
    }

    let dt = now - this.lastFrameTime;
    if (!Number.isFinite(dt) || dt < 0) {
      dt = 0;
    } else if (dt > VISUALIZER_MAX_CATCHUP_MS) {
      dt = VISUALIZER_MAX_CATCHUP_MS;
    }
    this.lastFrameTime = now;

    if (dt === 0) return;

    let remaining = dt;
    while (remaining > 1e-9) {
      const toBoundary = VISUALIZER_SAMPLE_MS - this.accumulatorMs;
      if (remaining + 1e-9 >= toBoundary) {
        this._stepEnvelopes(toBoundary);
        this._commitHistorySamples();
        remaining = Math.max(0, remaining - toBoundary);
        this.accumulatorMs = 0;
      } else {
        this._stepEnvelopes(remaining);
        this.accumulatorMs += remaining;
        remaining = 0;
      }
    }
  }

  // Future mute hook: clears the muted source's history and renders a quiet
  // centerline while keeping the source row and 88px label column in place.
  setSourceMuted(sourceId, muted) {
    const track = this._tracks[sourceId];
    if (!track) return;
    const nextMuted = Boolean(muted);
    if (track.muted === nextMuted) return;
    track.muted = nextMuted;
    if (track.muted) {
      track.target = 0;
      this._clearTrackHistory(track);
    }
    if (this.isRunning && !this._isSuspended()) {
      this._drawIncludedTracks(performance.now());
    }
  }

  start(captureMode) {
    this._teardownListeners();

    const sources = getCaptureModeSources(captureMode);
    this.includeMic = sources.includeMic;
    this.includeDesktop = sources.includeDesktop;
    if (this.micTrackEl) {
      this.micTrackEl.hidden = !this.includeMic;
    }
    if (this.desktopTrackEl) {
      this.desktopTrackEl.hidden = !this.includeDesktop;
    }
    if (!this.includeMic) {
      this._releaseTrackBackingStore(this._tracks.mic);
    }
    if (!this.includeDesktop) {
      this._releaseTrackBackingStore(this._tracks.desktop);
    }

    this.isRunning = true;
    if (this.container) {
      this.container.style.display = 'flex';
    }

    const rootStyles = getComputedStyle(document.documentElement);
    this.micColor = rootStyles.getPropertyValue('--accent-rgb').trim() || this.micColor;
    this.desktopColor = rootStyles.getPropertyValue('--sky-rgb').trim() || this.desktopColor;
    this._tracks.mic.color = this.micColor;
    this._tracks.desktop.color = this.desktopColor;
    this._tracks.mic.gradient = null;
    this._tracks.desktop.gradient = null;
    this._tracks.mic.target = 0;
    this._tracks.desktop.target = 0;
    this._tracks.mic.muted = false;
    this._tracks.desktop.muted = false;
    this._clearAllHistory();

    const now = performance.now();
    this.lastFrameTime = now;
    this.lastDrawTime = -Infinity;
    this.lastPacketTime = now;
    this.heartbeatExpired = false;
    this.heartbeatHistoryCleared = false;
    this.warningShown = false;
    this.tabVisible = this._isRecordTabActive();
    this.hiddenSince = this._isSuspended() ? now : null;
    this.reducedMotion = this._readReducedMotionPreference();

    if (!this._isSuspended()) {
      this._measureIncludedTracks();
    }

    this._visibilityHandler = () => {
      this._syncSuspendedState(performance.now());
    };
    document.addEventListener('visibilitychange', this._visibilityHandler);

    this._resizeHandler = () => {
      if (!this.isRunning || this._isSuspended()) return;
      this._measureIncludedTracks();
      this._drawIncludedTracks(performance.now());
    };
    window.addEventListener('resize', this._resizeHandler);

    if (typeof ResizeObserver === 'function') {
      this._resizeObserver = new ResizeObserver(() => {
        if (!this.isRunning || this._isSuspended()) return;
        this._measureIncludedTracks();
        this._drawIncludedTracks(performance.now());
      });
      for (const track of this._getIncludedTracks()) {
        const target = (track.canvas && track.canvas.parentElement) || track.canvas;
        if (target) {
          this._resizeObserver.observe(target);
        }
      }
    }

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
        if (mql) {
          this._reducedMotionMedia = mql;
          this._reducedMotionHandler = (event) => {
            if (!this.isRunning) return;
            const nextReduced = Boolean(event && typeof event.matches === 'boolean' ? event.matches : mql.matches);
            if (nextReduced === this.reducedMotion) return;
            this.reducedMotion = nextReduced;
            const ts = performance.now();
            if (this.reducedMotion) {
              if (this.rafId !== null) {
                cancelAnimationFrame(this.rafId);
                this.rafId = null;
              }
              this._tracks.mic.envelope = this._tracks.mic.target;
              this._tracks.desktop.envelope = this._tracks.desktop.target;
              if (!this._isSuspended()) {
                this._drawIncludedTracks(ts);
                this._scheduleIdleHeartbeat();
              }
            } else {
              this._clearHeartbeatTimer();
              this._clearAllHistory();
              this.lastFrameTime = ts;
              this.lastDrawTime = -Infinity;
              if (!this._isSuspended()) {
                this._scheduleFrame();
              }
            }
          };
          if (typeof mql.addEventListener === 'function') {
            mql.addEventListener('change', this._reducedMotionHandler);
          } else if (typeof mql.addListener === 'function') {
            mql.addListener(this._reducedMotionHandler);
          }
        }
      } catch (_error) {
        this._reducedMotionMedia = null;
        this._reducedMotionHandler = null;
      }
    }

    this._attachDprWatcher();

    if (this.reducedMotion) {
      if (!this._isSuspended()) {
        this._drawIncludedTracks(now);
        this._scheduleIdleHeartbeat();
      }
    } else if (!this._isSuspended()) {
      this._scheduleFrame();
    }
  }

  stop() {
    this.isRunning = false;
    this._teardownListeners();
    this._tracks.mic.target = 0;
    this._tracks.desktop.target = 0;
    this._tracks.mic.muted = false;
    this._tracks.desktop.muted = false;
    this._clearAllHistory();
    this.heartbeatExpired = false;
    this.heartbeatHistoryCleared = false;
    this.warningShown = false;
    this.hiddenSince = null;
    this.lastDrawTime = -Infinity;
    this._releaseTrackBackingStore(this._tracks.mic);
    this._releaseTrackBackingStore(this._tracks.desktop);
    if (this.container) {
      this.container.style.display = 'none';
    }
  }

  updateLevels(levels) {
    if (!levels || typeof levels !== 'object') return;
    const now = performance.now();

    if (this.isRunning && this.heartbeatExpired) {
      // Recovery: discard stale pre-outage history and resume cleanly.
      this._clearAllHistory();
      this.heartbeatExpired = false;
      this.heartbeatHistoryCleared = false;
      this.warningShown = false;
      this.lastFrameTime = now;
      this.lastDrawTime = -Infinity;
    } else if (this.isRunning && !this.reducedMotion && !this._isSuspended() && this.rafId !== null) {
      // Advance using the previous targets up to this packet's timestamp so
      // incoming peaks never bleed retroactively into earlier history.
      this._advanceTo(now);
    }

    this.lastPacketTime = now;
    this.warningShown = false;

    const nextMicTarget = (this.includeMic && !this._tracks.mic.muted)
      ? mapVisualizerLevel(levels.mic)
      : 0;
    const nextDesktopTarget = (this.includeDesktop && !this._tracks.desktop.muted)
      ? mapVisualizerLevel(levels.desktop)
      : 0;

    this._tracks.mic.target = nextMicTarget;
    this._tracks.desktop.target = nextDesktopTarget;

    if (!this.isRunning) return;

    if (this.reducedMotion) {
      this._tracks.mic.envelope = nextMicTarget;
      this._tracks.desktop.envelope = nextDesktopTarget;
      this._scheduleIdleHeartbeat();
      if (!this._isSuspended()) {
        this._drawIncludedTracks(now);
      }
      return;
    }

    if (this._isSuspended()) return;

    if (this.rafId === null) {
      if (this._areAllIncludedTracksQuiet()) {
        this._scheduleIdleHeartbeat();
        return;
      }
      this.lastFrameTime = now;
      this.lastDrawTime = -Infinity;
      this.accumulatorMs = 0;
    }

    this._scheduleFrame();
  }

  _drawIncludedTracks(now = performance.now()) {
    for (const track of this._getIncludedTracks()) {
      this._drawTrack(track, now);
    }
  }

  _drawTrack(track, now) {
    if (!track || !track.canvas) return;
    const rawDpr = Number(window.devicePixelRatio);
    const currentDpr = Math.max(1, Math.min(Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1, 2));
    if (!track.ctx || track.width <= 0 || track.height <= 0 || track.dpr !== currentDpr) {
      if (!this._setupTrackCanvas(track)) return;
    }
    if (!track.ctx) return;

    const { ctx, width, height, color, radius } = track;
    const midY = height / 2;

    ctx.clearRect(0, 0, width, height);

    if (track.muted) {
      ctx.strokeStyle = `rgba(${color}, 0.08)`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(width, midY);
      ctx.stroke();
      return;
    }

    if (this.reducedMotion) {
      const railX = 6;
      const railWidth = Math.max(0, width - 12);
      const railHeight = 4;
      const railY = (height - railHeight) / 2;
      if (railWidth > 0) {
        ctx.fillStyle = `rgba(${color}, 0.12)`;
        ctx.beginPath();
        roundedBar(ctx, railX, railY, railWidth, railHeight, 2);
        ctx.fill();

        const meterLevel = this.heartbeatExpired ? 0 : track.target;
        const fillWidth = railWidth * Math.max(0, Math.min(1, meterLevel));
        if (fillWidth >= VISUALIZER_MIN_BAR_HEIGHT) {
          ctx.fillStyle = `rgba(${color}, 0.85)`;
          ctx.beginPath();
          roundedBar(ctx, railX, railY, fillWidth, railHeight, 2);
          ctx.fill();
        }
      }
      return;
    }

    // 1. Stationary 1px horizontal centerline at 0.16 opacity.
    ctx.strokeStyle = `rgba(${color}, 0.16)`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(width, midY);
    ctx.stroke();

    let fadeFactor = 1;
    if (this.heartbeatExpired) {
      const outageMs = Math.max(0, now - this.lastPacketTime - VISUALIZER_HEARTBEAT_TIMEOUT_MS);
      fadeFactor = outageMs >= VISUALIZER_HEARTBEAT_CLEAR_MS
        ? 0
        : Math.exp(-outageMs / VISUALIZER_HEARTBEAT_FADE_TAU_MS);
    }

    const headX = width - 7;
    const phasePx = (this.accumulatorMs / VISUALIZER_SAMPLE_MS) * VISUALIZER_BAR_PITCH;
    const gradient = this._ensureTrackGradient(track, headX);
    const buf = track.history;
    const bufLen = buf.length;
    const halfBar = VISUALIZER_BAR_WIDTH / 2;

    // 2. Historical bars, oldest to newest, in a single batched path.
    let emergingBar = null;
    let hasBatchedBars = false;
    ctx.beginPath();
    for (let age = track.sampleCount - 1; age >= 0; age -= 1) {
      const centerX = visualizerBarX(headX, age, phasePx);
      if (centerX + halfBar < 0) continue;

      const distance = headX - centerX;
      if (distance < 3) continue;

      const idx = (((track.writeIndex - 1 - age) % bufLen) + bufLen) % bufLen;
      const level = buf[idx] * fadeFactor;
      const h = visualizerBarHeight(level, height);
      if (h < VISUALIZER_MIN_BAR_HEIGHT) continue;

      if (distance < 5) {
        emergingBar = { centerX, h, alpha: (distance - 3) / 2 };
      } else {
        roundedBar(ctx, centerX - halfBar, (height - h) / 2, VISUALIZER_BAR_WIDTH, h, radius);
        hasBatchedBars = true;
      }
    }
    if (hasBatchedBars) {
      ctx.fillStyle = gradient;
      ctx.fill();
    }

    if (emergingBar && emergingBar.alpha > 0) {
      ctx.save();
      ctx.globalAlpha = emergingBar.alpha;
      ctx.fillStyle = gradient;
      ctx.beginPath();
      roundedBar(
        ctx,
        emergingBar.centerX - halfBar,
        (height - emergingBar.h) / 2,
        VISUALIZER_BAR_WIDTH,
        emergingBar.h,
        radius,
      );
      ctx.fill();
      ctx.restore();
    }

    // 3. Active live-head capsule at 0.98 opacity.
    const headLevel = track.envelope * fadeFactor;
    const headH = visualizerBarHeight(headLevel, height);
    if (headH >= VISUALIZER_MIN_BAR_HEIGHT) {
      ctx.fillStyle = `rgba(${color}, 0.98)`;
      ctx.beginPath();
      roundedBar(ctx, headX - halfBar, (height - headH) / 2, VISUALIZER_BAR_WIDTH, headH, radius);
      ctx.fill();
    }
  }
}
